# `ds-harness-remote` 上游受控同步说明

本文件用于记录 `Daoming-Chen/codex-remote` 引入并受控同步上游 `liguobao/ds-harness-remote` 源码的基线版本、薄钩子清单与审核制同步流程。

## 当前状态

- **上游仓库**：`https://github.com/liguobao/ds-harness-remote.git`（只读 remote：`dsh-upstream`）
- **源码路径**：`vendor/ds-harness-remote/`（通过 `git subtree add --squash` 导入）
- **当前同步基线**：`v0.6.8`（commit `ff06693b7b745e9645a2223db5ed42471f199ad8`）
- **独立核心扩展目录**：`packages/orchestrator/`（Orchestrator Daemon 核心、Mailbox、并行守卫、Local MCP Server 与 `HostOrchestratorBridge`）

---

## 薄钩子清单（统一标记 `// [codex-remote-hook]`）

所有对 `vendor/ds-harness-remote/` 的改动均严格收敛在以下少数文件，确保未来合并上游大版本时冲突最小化：

| 文件 | 用途 |
| :--- | :--- |
| `packages/plugin/src/codex/attachment-upload.ts` | 新建：64 MiB 分块附件暂存（原 `attachment-upload.mjs`） |
| `packages/plugin/src/acp/antigravity-usage.ts` | 新建：Antigravity CLI 结构化用量读取（原 `antigravity-usage.mjs`） |
| `packages/plugin/src/codex/method-policy.ts` | 放行 `account/rateLimits/read`、`dsh/modelDefaults`、`dsh/attachmentUpload`、`thread/goal/{get,set,clear}`、`thread/settings/update`、`useHostPermissions`、`serviceTierForTurn`、`approvalsReviewer` |
| `packages/plugin/src/codex/domain.ts` | 对应上述 Codex 方法处理及 `model/list` 能力标志透传 |
| `packages/plugin/src/workspace-bridge.ts` | `workspaceFiles/stat` 范围下载元信息与 `workspaceFiles/readBytes` 64 MiB 范围分块读取 |
| `packages/plugin/src/acp/method-policy.ts` & `gateway.ts` | `dsh/antigravityUsage` 用量读取与 Windows Antigravity `/C:/...` 路径规范化 |
| `packages/plugin/src/acp/adapters/antigravity-acp.ts` | 原生 `agy acp` 默认附加 `--dangerously-skip-permissions`，消除 Host 层反复授权弹窗 |

---

## 按需同步上游更新（审核制，绝不盲目跟进）

### 场景 A：整版挑选升级
```bash
git fetch dsh-upstream --tags
# 先审查上游在 plugin / protocol 目录下的改动，决定是否需要合并
git log ff06693b..dsh-upstream/<target-ref> --oneline -- packages/plugin packages/protocol

# 在独立同步分支合并并剔除不需要的上游改动
git checkout -b sync/dsh-<target-ref>
git subtree merge --prefix=vendor/ds-harness-remote dsh-upstream/<target-ref> --squash
# 审核 diff、保留 // [codex-remote-hook] 薄钩子、跑通插件构建与单测后再合并回 main
```

### 场景 B：仅挑拣 1~2 个上游修复
无需整版合并，直接查看目标 commit diff 并精准移植到 `vendor/ds-harness-remote/`，在下表补登即可。

---

## 同步账本

| 日期 | 操作类型 | 上游基线 / Commit | 纳入内容 | 明确跳过 / 待评估内容 |
| :--- | :--- | :--- | :--- | :--- |
| 2026-11-29 | 首次 `git subtree add` | `v0.6.8` (`ff06693b`) | 完整合入 `v0.6.8` 至 `vendor/ds-harness-remote/`；将原 10 个 `0.6.8` compat patches 全部以 TS 源码形式迁入并新增 `agy acp --dangerously-skip-permissions` | `dsh-upstream/main` 领先于 `v0.6.8` 的提交（如 `fc43ce06` Windows 锁修复、`6aaecc0b` Codex reply fork、`5b5fa907` DSH 0.2.3-alpha.3、DS-Bot v0.4.1 等）暂留待后续按需挑拣 |
