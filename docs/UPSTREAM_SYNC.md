# `ds-harness-remote` 上游受控同步说明

本文件用于记录 `Daoming-Chen/codex-remote` 引入并受控同步上游 `liguobao/ds-harness-remote` 源码的基线版本、薄钩子清单与日常同步流程。

## 当前状态

- **上游仓库**：`https://github.com/liguobao/ds-harness-remote.git`
- **计划合入路径**：`vendor/ds-harness-remote/`
- **当前兼容补丁基线**：`ds-harness-remote@0.6.8`（`scripts/host-compat/ds-harness-remote-0.6.8-*.patch`）
- **核心扩展目录**：`packages/orchestrator/`（独立包，与上游代码解耦）
- **状态**：待当前工作区已有改动整理提交后执行首次 `git subtree add`

---

## 首次受控合入步骤（需在干净工作区执行）

```bash
# 1. 添加只读上游源
git remote add dsh-upstream https://github.com/liguobao/ds-harness-remote.git
git fetch dsh-upstream --tags

# 2. 锁定选定基线版本（例如 v0.6.8 或指定 commit）以 subtree 导入
git subtree add --prefix=vendor/ds-harness-remote dsh-upstream <tag-or-commit> --squash

# 3. 将现有 scripts/host-compat 改动整理为独立提交，并挂载 packages/orchestrator 薄钩子
#    所有对上游文件的改动行均加注释标记：// [codex-remote-hook]
```

## 后续按需同步上游更新（审核制，绝不盲目跟进）

### 场景 A：整版挑选升级
```bash
git fetch dsh-upstream --tags
# 先审查上游在 plugin / protocol 目录下的改动，决定是否需要合并
git log <last-synced-ref>..dsh-upstream/<target-ref> --oneline -- packages/plugin packages/protocol

# 在独立同步分支合并并剔除不需要的上游改动
git checkout -b sync/dsh-<target-ref>
git subtree merge --prefix=vendor/ds-harness-remote dsh-upstream/<target-ref> --squash
# 审核 diff、保留 // [codex-remote-hook] 薄钩子、跑通构建与测试后再合并回 main
```

### 场景 B：仅挑拣 1~2 个上游修复
无需整版合并，直接查看上游目标 commit diff 并精准移植到 `vendor/ds-harness-remote/`，在下表补登记录即可。

## 同步账本

| 日期 | 操作类型 | 上游基线 / Commit | 纳入内容 | 明确跳过的内容 |
| :--- | :--- | :--- | :--- | :--- |
| 2026-11-28 | 初始化规划 | `0.6.8` (compat patches) | 确立 `packages/orchestrator` 独立分层与薄钩子边界 | 待首次 `subtree add` 后登记 |
