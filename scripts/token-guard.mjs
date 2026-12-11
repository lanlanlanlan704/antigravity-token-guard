#!/usr/bin/env node
/**
 * token-guard.mjs — Antigravity PreInvocation hook（纯官方 Hook 版）
 *
 * 读取 transcript 末尾 256KB，算出真实上下文规模
 * （input_tokens + cache_read_tokens），在阈值处分两段提醒：
 *   HANDOFF：注入一次 systemMessage，提示 Agent 把进度归档到 .agents/HANDOFF.md
 *   SWITCH ：注入一次错误提示 + terminationBehavior: "terminate"，本轮不再调用模型
 *
 * 不发起任何网络请求、不调用任何本地 RPC。压缩或新开会话由用户手动完成，
 * 本脚本只负责“提醒”和“刹车”。
 *
 * 放行规则（都在阈值判断之前）：
 *   1. 本轮用户输入是 /compact（允许带参数）→ 放行，否则超限会话将永远无法压缩
 *   2. transcript 尾部先出现 SYSTEM/CHECKPOINT → 刚压缩过，清状态并放行
 *   3. 读数回落到 HANDOFF - RESET_MARGIN 以下 → 视为已手动压缩，解锁
 *
 * 调参：优先用环境变量，其次改下面三个常量（单位：tokens）。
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

const HANDOFF_THRESHOLD = envInt('TOKEN_GUARD_HANDOFF', 130_000); // 注入“请归档”提示
const SWITCH_THRESHOLD = envInt('TOKEN_GUARD_SWITCH', 150_000);   // 刹车，提示手动压缩/新开会话
const RESET_MARGIN = envInt('TOKEN_GUARD_RESET_MARGIN', 10_000);  // 回落到 HANDOFF - MARGIN 以下即解锁
const TAIL_BYTES = 256 * 1024;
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

/**
 * 扫描 transcript 尾部，同时拿到两样东西：
 *   - 最近一条 MODEL/PLANNER_RESPONSE 的 input + cache（真实上下文规模）
 *   - 最近一条用户输入文本（用来识别 /compact 这类界面命令）
 *
 * 倒序先遇到 SYSTEM/CHECKPOINT 时返回 { compacted: true }：CHECKPOINT 自带的
 * token 是压缩前生成摘要的旧值，不能拿来判断，交由调用方直接解锁放行。
 */
function scanTail(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const lines = readTailLines(transcriptPath, TAIL_BYTES);
  let lastUserText = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (!obj) continue;

    // 只记录倒序遇到的第一个用户输入，即“当前这一轮”的用户内容
    if (lastUserText === null && obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT'
        && typeof obj.content === 'string') {
      lastUserText = obj.content;
    }

    if (obj.type === 'CHECKPOINT') {
      return { compacted: true, stepIndex: obj.step_index, lastUserText };
    }
    if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE'
        && typeof obj.input_tokens === 'number') {
      return {
        total: (obj.input_tokens || 0) + (obj.cache_read_tokens || 0),
        stepIndex: obj.step_index,
        input: obj.input_tokens || 0,
        cache: obj.cache_read_tokens || 0,
        lastUserText,
      };
    }
  }
  return { compacted: false, lastUserText, total: null };
}

/** 从 <USER_REQUEST>…</USER_REQUEST> 取出用户实际输入；没有该标签时返回原文 */
function extractUserRequest(content) {
  if (typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  return (m ? m[1] : content).trim();
}

// 只认界面命令本身：/compact 或 /compact --flag ...
// 不匹配裸写的 compact（那是普通聊天），也不匹配 /compact 后面跟普通句子。
const COMPACT_RE = /^\/compact(?:\s+--[\w-]+)*\s*$/i;

/** 当前轮次是否是用户触发的压缩命令 */
function isCompactRequest(lastUserText) {
  if (!lastUserText) return false;
  return COMPACT_RE.test(extractUserRequest(lastUserText));
}

// ---------- 状态文件（按 conversationId 记录已触发阶段） ----------
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  try {
    const ids = Object.keys(state);
    if (ids.length > 40) ids.slice(0, ids.length - 40).forEach((k) => delete state[k]);
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) { log(`saveState failed: ${e.message}`); }
}

// ---------- 主流程：返回要输出的对象（null = 输出 {}） ----------
function decide(raw) {
  if (!raw.trim()) return null;

  let payload;
  try { payload = JSON.parse(raw); } catch (e) {
    log(`bad stdin json: ${e.message}`);
    return null;
  }

  const conversationId = payload.conversationId || '';
  const usage = scanTail(payload.transcriptPath || '');
  if (!usage) { log('no usable tail entries'); return null; }

  // ---- compact 白名单：必须在一切阈值/状态拦截之前 ----
  if (isCompactRequest(usage.lastUserText)) {
    log(`compact request detected; passing through (${conversationId})`);
    return null;
  }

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
  log(`conversation=${conversationId} tokens=${total} (in=${usage.input}, cache=${usage.cache})`);

  let rec = state[conversationId];

  // ---- 状态解锁：手动压缩后总量明显回落，清掉本会话的触发记录 ----
  if (rec && total < HANDOFF_THRESHOLD - RESET_MARGIN) {
    delete state[conversationId];
    saveState(state);
    log(`state unlocked for ${conversationId} at ${total} tokens (was switched=${!!rec.switched})`);
    return null;
  }

  if (total < HANDOFF_THRESHOLD) return null;

  // ---- 已刹停过的会话继续刹停，直到用户手动压缩使总量回落 ----
  if (rec && rec.switched) {
    return {
      injectSteps: [{
        errorMessage: {
          userMessage:
            `[token-guard] 上下文 ${total.toLocaleString()} tokens，已超过上限（${SWITCH_THRESHOLD.toLocaleString()}）。` +
            '本会话已停止调用模型。请手动压缩此对话，或新建会话继续。',
        },
      }],
      terminationBehavior: 'terminate',
    };
  }

  // ---- 首次越线，记录并刹停 ----
  if (total >= SWITCH_THRESHOLD) {
    rec = {
      switched: true,
      switchedAt: new Date().toISOString(),
      tokensAtSwitch: total,
    };
    state[conversationId] = rec;
    saveState(state);
    return {
      injectSteps: [{
        errorMessage: {
          userMessage:
            `[token-guard] 上下文已达 ${total.toLocaleString()} tokens（上限 ${SWITCH_THRESHOLD.toLocaleString()}），本轮已停止，避免继续消耗额度。` +
            '请手动压缩此对话，或新建会话继续；压缩后本监控会自动解除锁定。',
        },
      }],
      terminationBehavior: 'terminate',
    };
  }

  // ---- 交接提示（每会话一次，直到被解锁） ----
  if (!rec || !rec.handoffInjected) {
    rec = rec || {};
    rec.handoffInjected = true;
    rec.handoffAt = new Date().toISOString();
    rec.tokensAtHandoff = total;
    state[conversationId] = rec;
    saveState(state);
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage:
            `[token-guard] 当前上下文约 ${total.toLocaleString()} tokens，接近上限。` +
            '请调用 auto-compact-guard skill，把当前进度归档到项目根目录的 `.agents/HANDOFF.md` ' +
            '（当前目标 / 已修改文件 / 关键约束与踩坑 / 下一步精确动作）。只需写一次，不要每轮重复。',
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
