---
name: auto-compact-guard
description: >-
  Use this skill when token-guard (a PreInvocation hook) injects a message saying
  context is near the limit and asks you to archive progress, or when the user asks
  to "归档进度 / 写交接文档 / 交接给新会话" before a conversation runs out of context.
  It writes a single high-density handoff snapshot to `.agents/HANDOFF.md` in the
  project root so a fresh conversation can resume without re-discovery.
---

# Auto Compact Guard — 上下文交接快照

## 何时使用

- PreInvocation hook 注入 `[token-guard] 当前上下文约 N tokens，接近上限` 时。
- 用户明确要求"归档进度""写交接文档""准备开新会话"时。

**只写一次**。若 `.agents/HANDOFF.md` 已存在且内容与本次进度一致，直接覆盖为最新版本，不要追加重复段落，也不要每轮对话都重写。

## 做什么

把当前工作的**全部可恢复信息**压缩写进项目根目录的 `.agents/HANDOFF.md`。目标是：一个有经验但完全不了解本次对话的 Agent，只读这一个文件就能继续干活。

## 写入前：确保目录存在

若项目根目录没有 `.agents/`，**自行创建**（例如 `mkdir -p .agents`）后再写入 `.agents/HANDOFF.md`；不要因为目录缺失而跳过归档，也不要改写到其他位置。

## 写入格式（严格照此）

```markdown
# HANDOFF — <一句话任务名>

> 生成时间：<ISO 时间> ｜ 会话：<conversationId> ｜ 上下文：<约 N tokens>

## 1. 当前目标

<本次任务的最终交付物，2–4 句。只写目标，不写过程。>

## 2. 已完成

- <可验证的完成项，每条一句，带文件路径或命令>

## 3. 已修改文件

| 文件 | 改了什么 | 状态 |
|---|---|---|
| `path/to/file` | <一句话> | 已改/未测/已测通过 |

## 4. 关键约束与踩坑

- <不写进代码就一定会再踩一次的坑：路径限制、字段名、环境特性、契约要求>
- <已排除的错误方向，说明为什么排除，避免新会话重复试错>

## 5. 下一步精确动作

1. <可直接执行的动作：读哪个文件、跑哪条命令、改哪个函数>
2. <…按优先级排列，第一条必须能立刻执行>

## 6. 未决问题 / 需要用户确认

- <没有就写"无">
```

## 规则

1. **高密度**：用表格和短句，不写背景叙述、不复述需求原文。
2. **可执行**：第 5 节的每条动作要具体到文件与命令，不写"继续完善"这类空话。
3. **不丢坑**：第 4 节必须包含"踩过的坑"和"已排除的方向"，这是新会话最容易重复浪费的地方。
4. **项目根定位**：文件固定在**当前项目仓库根目录**的 `.agents/HANDOFF.md`（不是全局目录，也不要在子目录另建）；目录不存在时先创建。
5. **写完回报**：向用户一句话说明"已写入 `.agents/HANDOFF.md`"，不要贴全文。
