#!/usr/bin/env node
/**
 * token-guard.mjs — Antigravity PreInvocation hook（纯官方 Hook 版）
 *
 * 读取 transcript 尾部（默认 256KB，找不到用户输入时自动扩大到 4MB），
 * 算出真实上下文规模（input_tokens + cache_read_tokens），分两段控制：
 *   HANDOFF（默认 130k）：注入一次 systemMessage，提示 Agent 继续完成当前任务、
 *                        方便时把进度归档到 .agents/HANDOFF.md（只提醒，不叫停）
 *   SWITCH （默认 150k）：本轮仍在运行中（invocationNum > 0）时只注入一次提示、
 *                        不打断，让本轮完整跑完；下一轮（invocationNum === 0）
 *                        拦截并提示执行 /compact 或新开会话
 *
 * 不发起任何网络请求、不调用任何本地 RPC。压缩或新开会话由用户手动完成，
 * 本脚本只负责“提醒”和“刹车”。
 *
 * 实测避坑与放行机制：
 *   1. 显式 /compact 白名单：优先读 payload.lastUserInput，兜底 transcript 尾部
 *   2. 隐式 /compact 放行：Antigravity 客户端的 /compact 命令通常不更新 lastUserInput、
 *      也不写新的 USER_INPUT step；拦截 3 秒后若在轮次起点再次触发且无新用户输入，
 *      放行一次完成压缩（带 15 秒冷却）
 *   3. 连环重试消音：terminate 注入 errorMessage 后，宿主可能在 ~250ms 内自动重试；
 *      3 秒内的重复触发静默返回 { terminationBehavior: "terminate" }（不附带 injectSteps），
 *      防止重复报错灌满 transcript
 *   4. SYSTEM/CHECKPOINT 与读数回落解锁：压缩完成后自动清状态放行
 *
 * 调参：优先用环境变量，其次改下面常量（单位：tokens / bytes）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------- 可调参数 ----------
function envInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(String(raw).replace(/[_,]/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const HANDOFF_THRESHOLD = envInt('TOKEN_GUARD_HANDOFF', 130_000);          // 注入“请归档”提示
const SWITCH_THRESHOLD = envInt('TOKEN_GUARD_SWITCH', 150_000);            // 下一轮拦截阈值
const RESET_MARGIN = envInt('TOKEN_GUARD_RESET_MARGIN', 10_000);           // 回落到 HANDOFF - MARGIN 以下即解锁
const TAIL_BYTES = envInt('TOKEN_GUARD_TAIL_BYTES', 256 * 1024);           // 默认尾部扫描窗口
const EXTENDED_TAIL_BYTES = envInt('TOKEN_GUARD_EXTENDED_TAIL_BYTES', 4 * 1024 * 1024); // 找不到用户输入时的兜底窗口
const RETRY_BURST_MS = 3_000;                                              // terminate 后 3 秒内的重复触发视为宿主重试
const IMPLICIT_COMPACT_COOLDOWN_MS = 15_000;                               // 隐式 /compact 放行冷却
// --------------------------------

// 状态文件放系统临时目录，避免污染仓库工作区
const STATE_FILE = process.env.TOKEN_GUARD_STATE_FILE
  || path.join(os.tmpdir(), 'antigravity-token-guard.state.json');

function log(msg) {
  try { process.stderr.write(`[token-guard] ${msg}\n`); } catch { /* ignore */ }
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    let settled = false;
    let timer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { process.stdin.pause(); } catch { /* ignore */ }
      try { if (!process.stdin.destroyed) process.stdin.destroy(); } catch { /* ignore */ }
      resolve(data);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    // 保险：hook 超时前必须返回，最多等 5 秒
    timer = setTimeout(done, 5_000);
  });
}

/** 只读文件末尾 N 字节，返回完整的行（起点被截断的残行丢弃） */
function readTailLines(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim().length > 0);
  } finally {
    fs.closeSync(fd);
  }
}

/** 倒序找最近一条用户输入及其 step_index；找不到返回 null */
function findLastUser(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (!obj || obj.type !== 'USER_INPUT' || typeof obj.content !== 'string') continue;
    if (!/^USER/i.test(String(obj.source || ''))) continue;
    return {
      text: obj.content,
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : null,
    };
  }
  return null;
}

/**
 * 扫描 transcript 尾部：
 *   - 最近一条 MODEL/PLANNER_RESPONSE 的 input + cache（真实上下文规模）
 *   - 最近一条用户输入及其 step_index（256KB 找不到时扩大到 4MB 兜底）
 *   - 末尾是否为本 hook 注入的 ERROR_MESSAGE（兼容升级前已锁定的会话）
 *
 * 倒序先遇到 SYSTEM/CHECKPOINT 时返回 { compacted: true }，交由调用方直接解锁放行。
 */
function scanTail(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const lines = readTailLines(transcriptPath, TAIL_BYTES);

  let anchor = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (!obj) continue;
    if (obj.type === 'CHECKPOINT') {
      anchor = { compacted: true, stepIndex: obj.step_index };
      break;
    }
    if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE'
        && typeof obj.input_tokens === 'number') {
      anchor = {
        total: (obj.input_tokens || 0) + (obj.cache_read_tokens || 0),
        stepIndex: obj.step_index,
        input: obj.input_tokens || 0,
        cache: obj.cache_read_tokens || 0,
      };
      break;
    }
  }

  let lastUser = findLastUser(lines);
  let userTextSource = lastUser ? 'tail' : 'none';
  if (!lastUser) {
    const size = fs.statSync(transcriptPath).size;
    if (size > TAIL_BYTES) {
      lastUser = findLastUser(readTailLines(transcriptPath, Math.min(size, EXTENDED_TAIL_BYTES)));
      if (lastUser) userTextSource = 'extended';
    }
  }

  let tailIsTokenGuardError = false;
  let tailAgeMs = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (!obj) continue;
    if (obj.type === 'ERROR_MESSAGE' && typeof obj.error === 'string' && obj.error.includes('[token-guard]')) {
      tailIsTokenGuardError = true;
      const ts = Date.parse(obj.created_at || '');
      if (Number.isFinite(ts)) tailAgeMs = Math.max(0, Date.now() - ts);
    }
    break;
  }

  const meta = {
    lastUserText: lastUser ? lastUser.text : null,
    lastUserStepIndex: lastUser ? lastUser.stepIndex : null,
    userTextSource,
    tailIsTokenGuardError,
    tailAgeMs,
  };
  if (!anchor) return { compacted: false, total: null, ...meta };
  return { ...anchor, ...meta };
}

/** 从 <USER_REQUEST>…</USER_REQUEST> 取出用户实际输入；没有该标签时返回原文 */
function extractUserRequest(content) {
  if (typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  return (m ? m[1] : content).trim();
}

/**
 * 当前输入是否是用户手动触发的压缩命令。
 * 兼容 `/compact`、`/compact --flag`、`/compact 附带说明` 与裸词 `compact`；
 * 不做子串匹配，避免普通聊天提到 `/compact` 误放行。
 */
function isCompactRequest(text) {
  if (typeof text !== 'string') return false;
  const t = extractUserRequest(text).replace(/^[\s"'`]+|[\s"'`]+$/g, '');
  if (!t) return false;
  if (t.toLowerCase() === 'compact' || t.toLowerCase() === '/compact') return true;
  return /^\/compact\s/i.test(t);
}

// ---------- 状态文件（按 conversationId 记录已触发阶段，原子写入） ----------
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function saveState(state) {
  try {
    const entries = Object.entries(state);
    if (entries.length > 40) {
      entries.sort((a, b) => ((a[1] && a[1].updatedAt) || 0) - ((b[1] && b[1].updatedAt) || 0));
      for (const [k] of entries.slice(0, entries.length - 40)) {
        delete state[k];
      }
    }
    const serialized = JSON.stringify(state, null, 2);
    const tmpFile = `${STATE_FILE}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpFile, serialized, 'utf8');
      fs.renameSync(tmpFile, STATE_FILE);
    } catch {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      fs.writeFileSync(STATE_FILE, serialized, 'utf8');
    }
  } catch (e) {
    log(`saveState failed: ${e.message}`);
  }
}

function terminate(userMessage) {
  return {
    injectSteps: [{ errorMessage: { userMessage } }],
    terminationBehavior: 'terminate',
  };
}

/**
 * 统一终止入口：
 *   1) 3 秒内宿主自动连环重试 → 静默终止（不附带 injectSteps），杜绝报错刷屏
 *   2) 3 秒后且无新用户输入（invocationNum === 0） → 判定为客户端 /compact，放行一次
 *   3) 正常终止 → 记录拦截指纹并返回错误提示
 */
function finishOrPassCompact({ conversationId, state, payload, payloadInput, usage }, rec, message) {
  const now = Date.now();

  if (rec.lastTerminateAt && (now - rec.lastTerminateAt) < RETRY_BURST_MS) {
    rec.lastTerminateAt = now;
    rec.updatedAt = now;
    state[conversationId] = rec;
    saveState(state);
    log(`retry burst suppressed (${conversationId}), silent terminate`);
    return { terminationBehavior: 'terminate' };
  }

  const isTurnStart = payload.invocationNum === 0 || payload.invocationNum === undefined;
  if (isTurnStart) {
    const cooldownOk = !rec.compactPassAt || (now - rec.compactPassAt) >= IMPLICIT_COMPACT_COOLDOWN_MS;
    const sameInput = Boolean(rec.lastTerminateAt)
      && payloadInput === (rec.lastTerminateInput || '')
      && usage.lastUserStepIndex === rec.lastTerminateUserStep;
    const legacyLocked = !rec.lastTerminateAt
      && Boolean(rec.switched)
      && Boolean(usage.tailIsTokenGuardError)
      && (usage.tailAgeMs >= RETRY_BURST_MS);

    if (cooldownOk && (sameInput || legacyLocked)) {
      rec.compactPassAt = now;
      rec.updatedAt = now;
      state[conversationId] = rec;
      saveState(state);
      log(`implicit /compact detected (${legacyLocked ? 'legacy-locked' : 'unchanged-input'}); passing through once (${conversationId})`);
      return null;
    }
  }

  rec.switched = true;
  rec.switchedAt = rec.switchedAt || new Date().toISOString();
  rec.lastTerminateAt = now;
  rec.lastTerminateInput = payloadInput;
  rec.lastTerminateUserStep = usage.lastUserStepIndex;
  rec.updatedAt = now;
  state[conversationId] = rec;
  saveState(state);
  return terminate(message);
}

// ---------- 主流程：返回要输出的对象（null = 输出 {}） ----------
function decide(raw) {
  if (!raw.trim()) return null;

  let payload;
  try { payload = JSON.parse(raw); } catch (e) {
    log(`bad stdin json: ${e.message}`);
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  const conversationId = payload.conversationId || '';
  const usage = scanTail(payload.transcriptPath || '');

  // ---- 显式 compact 白名单：优先读 payload.lastUserInput，必须在一切拦截之前 ----
  const payloadInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput.trim() : '';
  const userInput = payloadInput || (usage ? usage.lastUserText : '');
  const inputSource = payloadInput ? 'payload' : `transcript:${(usage && usage.userTextSource) || 'none'}`;
  if (isCompactRequest(userInput)) {
    log(`compact request detected via ${inputSource}; passing through (${conversationId})`);
    return null;
  }

  if (!usage) { log('no usable tail entries'); return null; }

  const state = loadState();

  // ---- 刚发生压缩（倒序先遇到 CHECKPOINT）：无条件解锁并放行 ----
  if (usage.compacted) {
    if (state[conversationId]) {
      delete state[conversationId];
      saveState(state);
    }
    log(`checkpoint detected (step ${usage.stepIndex}); unlocked ${conversationId}, passing`);
    return null;
  }

  if (usage.total === null) { log('no token-bearing PLANNER_RESPONSE in tail'); return null; }
  const { total } = usage;
  const unlockAt = Math.max(0, HANDOFF_THRESHOLD - RESET_MARGIN);
  log(`conversation=${conversationId} tokens=${total} (in=${usage.input}, cache=${usage.cache}) inputSource=${inputSource}`);

  let rec = state[conversationId];

  // ---- 状态解锁：手动压缩后总量明显回落，清掉本会话的触发记录 ----
  if (rec && total < unlockAt) {
    delete state[conversationId];
    saveState(state);
    log(`state unlocked for ${conversationId} at ${total} tokens (was switched=${!!rec.switched})`);
    return null;
  }

  if (total < HANDOFF_THRESHOLD) return null;

  // ---- 150k 红牌（或曾锁定且尚未回落到解锁线以下） ----
  const alreadySwitched = Boolean(rec && rec.switched);
  if (alreadySwitched || total >= SWITCH_THRESHOLD) {
    // 当前这一轮仍在运行中（invocationNum > 0）：不中途掐断，只提示一次，让本轮完整跑完
    if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
      rec = rec || {};
      if (!rec.redInjected) {
        rec.redInjected = true;
        rec.redAt = new Date().toISOString();
        rec.updatedAt = Date.now();
        state[conversationId] = rec;
        saveState(state);
        log(`mid-turn (invocationNum=${payload.invocationNum}) letting current turn finish (${conversationId}) at ${total}`);
        return {
          injectSteps: [{
            systemMessage: {
              systemMessage:
                `[token-guard] 上下文已达 ${total.toLocaleString()} tokens，超过 ${SWITCH_THRESHOLD.toLocaleString()} 上限。` +
                '当前轮次不打断，请继续把本轮任务做完，不要执行压缩。' +
                '本轮结束后再发新消息会被拦截，届时请用户执行 `/compact` 压缩或手动开启新会话。',
            },
          }],
        };
      }
      log(`mid-turn (invocationNum=${payload.invocationNum}) letting current turn finish (${conversationId}) at ${total}`);
      return null;
    }

    rec = rec || {};
    rec.tokensAtSwitch = rec.tokensAtSwitch || total;

    const msg = total >= SWITCH_THRESHOLD
      ? `[token-guard] 上下文已达 ${total.toLocaleString()} tokens（上限 ${SWITCH_THRESHOLD.toLocaleString()}），本轮已停止，避免继续消耗额度。` +
        '请执行 `/compact` 压缩此对话，或新建会话继续；压缩后本监控会自动解除锁定。'
      : `[token-guard] 当前上下文 ${total.toLocaleString()} tokens，尚未回落至解锁线（${unlockAt.toLocaleString()}）以下，本会话仍处于锁定状态。` +
        '请执行 `/compact` 压缩此对话，或新建会话继续。';

    return finishOrPassCompact({ conversationId, state, payload, payloadInput, usage }, rec, msg);
  }

  // ---- 130k 交接提示（每会话一次，直到被解锁；只提示，不叫停） ----
  if (!rec || !rec.handoffInjected) {
    rec = rec || {};
    rec.handoffInjected = true;
    rec.handoffAt = new Date().toISOString();
    rec.tokensAtHandoff = total;
    rec.updatedAt = Date.now();
    state[conversationId] = rec;
    saveState(state);
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage:
            `[token-guard] 当前上下文约 ${total.toLocaleString()} tokens，接近上限。` +
            '请继续完成当前任务，不要执行压缩；方便时把当前进度写入项目根目录的 `.agents/HANDOFF.md`' +
            '（当前目标 / 已修改文件 / 关键约束与踩坑 / 下一步精确动作）。只需写一次，不要每轮重复。' +
            '本轮结束后可提示用户执行 `/compact` 压缩或手动开启新会话。',
        },
      }],
    };
  }

  return null;
}

(async () => {
  let out = null;
  try {
    out = decide(await readStdin());
  } catch (e) {
    log(`unhandled: ${e && e.stack ? e.stack : e}`);
    out = null;
  }
  try {
    // 回调形式结束：Windows 上先 process.exit 会撞上 libuv 异步句柄断言
    process.stdout.write(JSON.stringify(out ?? {}), () => {
      try { process.stdin.pause(); } catch { /* ignore */ }
      process.exitCode = 0;
    });
  } catch {
    process.exitCode = 0;
  }
})();
