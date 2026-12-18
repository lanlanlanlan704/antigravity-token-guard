# antigravity-token-guard

给 Antigravity 桌面端用的上下文用量监控 Hook：接近上限时提醒 Agent 归档进度，超限时让当前这轮自然跑完、下一轮自动刹停，避免无人值守时继续消耗额度。

**纯官方 Hook 实现**：只依赖 Antigravity 官方的 `hooks.json` + `PreInvocation` 契约，读本地 transcript 文件算 token，不发任何网络请求，不调用任何非公开 RPC。

## 核心流程

| 触发点 | 行为 |
|---|---|
| 上下文达到 130k（默认） | 注入一次 `systemMessage`，提示 Agent 继续完成当前任务、方便时把进度写进项目根目录的 `.agents/HANDOFF.md`（只提醒，不叫停） |
| 上下文达到 150k（默认） | 若当前轮次仍在运行中（`invocationNum > 0`），只注入一次提示、不打断，让本轮完整跑完；**下一轮**（`invocationNum === 0`）返回 `terminationBehavior: "terminate"` 阻止发送，提示执行 `/compact` 或新开会话 |
| 宿主连环自动重试（3 秒内） | 静默返回 `terminationBehavior: "terminate"`（不再重复注入报错），避免把 transcript 尾部灌满错误记录 |
| 用户执行 `/compact` | 同时支持显式白名单（优先读 `payload.lastUserInput`，兜底 4MB transcript 尾部）与隐式识别（兼容 Antigravity 客户端不将 `/compact` 传入 `lastUserInput` 的行为），敲一次即可放行压缩 |
| transcript 尾部出现 `SYSTEM/CHECKPOINT` | 判定为刚压缩完，清除状态并放行。`CHECKPOINT` 自带的 token 是压缩前的旧值，不能用它判断 |
| 读数回落到 130k − 10k 以下 | 视为已手动压缩，自动解锁本会话，下次触顶时重新生效 |

token 的计算方式是 transcript 尾部最近一条 `MODEL/PLANNER_RESPONSE` 的
`input_tokens + cache_read_tokens`。只加 `input_tokens` 会严重低估，因为大部分上下文在缓存里。

## 目录结构

```
scripts/token-guard.mjs              监控脚本（零依赖，Node 18+）
skills/auto-compact-guard/SKILL.md   归档格式与规则
config/hooks.example.json            PreInvocation 配置模板
```

## 安装

### 1. 放置文件

把 `scripts/` 和 `skills/` 放到任意**纯英文、无空格**的路径下。建议：

- Windows：`D:/tools/antigravity-token-guard/`
- macOS / Linux：`~/tools/antigravity-token-guard/`

> **Windows 中文用户目录避坑**：全局配置在 `~/.gemini/config/`，当用户名含中文时（例如 `<系统盘>/Users/张三/`），
> `cmd /c` 拉起脚本时中文路径可能被编码破坏。因此脚本本身**不要**放在用户目录下，
> 而是放在 `D:/...` 或 `C:/tools/...` 这类纯英文路径，`hooks.json` 里用绝对路径指向它。

### 2. 配置 Hook

编辑全局配置 `~/.gemini/config/hooks.json`（没有就新建），把
`config/hooks.example.json` 中的两个占位符替换成实际值：

| 占位符 | 替换为 |
|---|---|
| `<NODE_BIN>` | Node 可执行文件的绝对路径，Windows 反斜杠要写成 `/` 或转义 |
| `<ABSOLUTE_PATH_TO>` | 本仓库/脚本所在的纯英文路径 |

Windows 示例：

```json
{
  "token-guard": {
    "PreInvocation": [
      {
        "type": "command",
        "command": "D:/nodejs/node.exe D:/tools/antigravity-token-guard/scripts/token-guard.mjs",
        "timeout": 15
      }
    ]
  }
}
```

macOS / Linux 示例：

```json
{
  "token-guard": {
    "PreInvocation": [
      {
        "type": "command",
        "command": "/usr/local/bin/node /Users/me/tools/antigravity-token-guard/scripts/token-guard.mjs",
        "timeout": 15
      }
    ]
  }
}
```

### 3. 安装 Skill

把 `skills/auto-compact-guard/` 整个目录复制到全局 skills 目录：

```
~/.gemini/config/skills/auto-compact-guard/SKILL.md
```

### 4. 验证

重启 Antigravity 后，在任意会话里对话一次，然后查看语言服务器日志里是否出现：

```
command_hook_executor.go:107] JSON hook command stderr: [token-guard] conversation=... tokens=...
```

看到类似一行就说明 Hook 已经跑起来了。若日志提示 `hooks.json has no "hooks" object`，
说明你的版本要求 Agent Plugins 1.1 包装格式，把整个对象包成
`{"$schema": "...", "hooks": { ...原内容... }}` 即可。

## 调参

优先用环境变量（在 `hooks.json` 的 `command` 前加即可，或写进系统环境变量）：

| 变量 | 默认值 | 作用 |
|---|---|---|
| `TOKEN_GUARD_HANDOFF` | `130000` | 归档提醒阈值 |
| `TOKEN_GUARD_SWITCH` | `150000` | 下一轮刹停阈值 |
| `TOKEN_GUARD_RESET_MARGIN` | `10000` | 回落多少后自动解锁 |
| `TOKEN_GUARD_TAIL_BYTES` | `262144` (256KB) | 默认尾部扫描字节数 |
| `TOKEN_GUARD_EXTENDED_TAIL_BYTES` | `4194304` (4MB) | 找不到用户输入时的扩大扫描字节数 |
| `TOKEN_GUARD_STATE_FILE` | 系统临时目录 | 状态文件路径 |

例如 100k 触发：

```json
"command": "TOKEN_GUARD_HANDOFF=100000 TOKEN_GUARD_SWITCH=110000 /usr/local/bin/node .../token-guard.mjs"
```

Windows 下可用 `set` / `$env:` 包装，或直接改 `scripts/token-guard.mjs` 顶部的默认常量。

## 设计取舍

- **只读、不写业务数据**：脚本只读 transcript、只写自己的状态文件（默认在系统临时目录，采用原子替换写入）。
- **失败不阻塞对话**：任何异常只打到 stderr，stdout 永远输出合法 `{}` 并退出 0。
- **每个会话只提醒一次**：状态按 `conversationId` 记录，避免每轮重复注入。
- **不中途掐断正在跑的轮次**：150k 仅在下一轮起点拦截，让正在执行的任务完整收尾后再手动压缩。
- **手动压缩优先**：不自动压缩、不自动建会话，所有破坏性动作都由用户决定。

## 许可

MIT © lazylan
