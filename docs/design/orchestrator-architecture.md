# Orchestrator 架构与前端工作台交互设计

本文档定义 `Daoming-Chen/codex-remote` 的多 Agent 编排架构（一期：**模式 A — 单机多后端主控调度子 Worker**），涵盖 `ds-harness-remote` 上游受控整合、Host 端 Orchestrator Daemon、Codex 风格并行策略，以及会话内子 Worker 可视化交互设计。

> 后续演进路线见 GitHub Issues：
> - 模式 B（多 Agent 共享讨论）与模式 C（人为主导聚合交接）：`Daoming-Chen/codex-remote#1`
> - 跨多台 Host 机器的网络层 Agent 通讯：`Daoming-Chen/codex-remote#2`

---

## 1. 仓库边界与 `ds-harness-remote` 受控整合

将上游 `liguobao/ds-harness-remote` 以源码形式纳入本仓库，逐步替代 `scripts/host-compat/*.patch` 补丁模式，同时确保所有上游更新由维护者按需挑拣、受控合并。

### 1.1 「薄钩子、厚扩展」目录分层

```text
codex-remote/
├── docs/
│   ├── design/orchestrator-architecture.md  # 本设计文档
│   └── UPSTREAM_SYNC.md                     # 上游同步账本与受控合并流程
├── vendor/ds-harness-remote/                # 通过 git subtree 受控引入的上游源码
├── packages/
│   ├── protocol/                            # 共享类型与校验（orchestration.ts / devices.ts）
│   └── orchestrator/                        # [独立核心包] Orchestrator Daemon / MCP / Mailbox / Adapters
├── apps/
│   ├── receiver/                            # 接收端服务（对接 Host orchestrator.*，兼容过渡期本地桥接）
│   └── workbench/                           # Web / Android WebView 工作台（会话内子 Worker 可视化）
└── tests/                                   # 单元、编排状态机与 Playwright UI 回归测试
```

**解耦铁律**：
1. 95% 编排实现（状态机、Mailbox、Goal 追踪、MCP Server、并发护栏、Adapter 接口）集中在 `packages/orchestrator/`，与上游 `ds-harness-remote` 保持清晰包边界。
2. `vendor/ds-harness-remote/` 中仅留极少数薄钩子（注释统一标记 `// [codex-remote-hook]`）：插件启动挂载 `OrchestratorDaemon`、RPC 放行 `orchestrator.*`、暴露本机 Codex / Antigravity 适配器句柄。
3. 同步上游时永远在独立分支（`sync/dsh-vX.Y.Z`）审核 diff，拒绝不需要的上游改动，同步记录写入 `docs/UPSTREAM_SYNC.md`。

---

## 2. 后端架构：Orchestrator Daemon（Host 层）

基于对本机 Codex（MultiAgent V2、`core/src/agent/control.rs`、`thread_goals` SQLite 状态机）与 Antigravity（`CascadeManager.scheduleDeferredAgentWakeup`、`GoalStopHook`）的逆向分析，采用 **不对称混合架构**：

- **主控 Agent（Coordinator，如 Antigravity）**：通过本地精简 **MCP Server** 下达强 Schema 异步指令，替代容易误触发的 Markdown 代码块解析。
- **子 Agent（Worker，如 Codex / Antigravity）**：**完全透明**，不注入任何编排 MCP；由 Daemon 直接走原生协议以**最高权限**驱动，优先启用原生 **Goal 自治闭环**，并优先支持 **`interrupt` / `steer`**。
- **事件驱动异步唤醒（Reactive Wakeup）**：主控派单立刻返回 `dispatchId`，绝不在工具调用内长阻塞等待；Daemon 订阅原生事件流（`turn/completed`、`thread/goal/updated`、ACP `prompt_completed`），待子 Worker 收敛到终态后自动注入结构化回执唤醒主控。

### 2.1 系统数据流

```mermaid
flowchart LR
  subgraph Client["工作台与接收端 (Workbench / Android / Receiver)"]
    UI["当前 Session 视图 (内联子 Worker 卡片 + 顶部/底部后台状态条 + 右侧实时围观)"]
  end

  subgraph Host["被控主机后端 (ds-harness-remote Host + packages/orchestrator)"]
    RPC["Noise 加密通道 (codex.app.* / agent.acp.* / orchestrator.*)"]
    subgraph Orch["packages/orchestrator"]
      MCP["Local MCP Server (5 个极简异步工具，绑定调用方 Session)"]
      Core["OrchestratorDaemon (Concurrency / Disjoint Write Guard / Ledger)"]
      MB["Per-Session Mailbox (Interrupt 优先 / Steer / Queue / 幂等账本)"]
      Wake["Reactive Wakeup Engine (订阅原生事件 -> 结构化回执唤醒主控)"]
    end
    CodexAdp["Codex Adapter (danger-full-access + thread/goal/* + turn/interrupt + turn/steer)"]
    AgyAdp["Antigravity Adapter (--dangerously-skip-permissions + auto + session/cancel)"]
  end

  UI <--> RPC
  RPC <--> Core
  RPC <--> CodexAdp
  RPC <--> AgyAdp
  AgyAdp -- "主控调 MCP" --> MCP
  MCP --> Core
  Core --> MB
  MB --> CodexAdp
  MB --> AgyAdp
  CodexAdp -- "turn / goal 事件" --> Wake
  AgyAdp -- "ACP session/update 事件" --> Wake
  Wake -- "结构化回执唤醒主控" --> AgyAdp
  Wake -- "实时状态流推送" --> RPC
```

### 2.2 主控侧 MCP 工具契约（5 个原语）

Local MCP Server 通过 loopback / stdio 暴露以下 5 个工具，并在工具描述中直接内嵌 Codex 风格的委派约定（不相交写集合、大粒度 Goal 自治、少用 `wait_workers`）：

| 工具名 | 模式 | 核心参数 | 返回与行为 |
| :--- | :--- | :--- | :--- |
| `list_workers` | 同步 | `agent?`, `includeCompleted?` | 列出当前项目下已派生/活跃的 Worker Session、状态、Goal 进度与声明的 `writePaths` |
| `dispatch_worker` | **异步非阻塞** | `targetAgent` (`codex`\|`antigravity`), `sessionId?`, `objective`, `prompt`, `writePaths?` (`string[]`), `useGoal` (默认 `true`), `tokenBudget?`, `model?`, `effort?`, `serviceTier?`, `onBusy` (`interrupt`\|`steer`\|`queue`, 默认 `interrupt`) | 校验 `maxThreads` / `maxDepth` / `maxHops` 与写范围冲突后立刻落盘并投递，**马上返回** `{ dispatchId, workerSessionId, status }` |
| `interrupt_worker` | 同步 | `dispatchId` 或 `workerSessionId`, `redirectPrompt?`, `mode?` (`interrupt`\|`steer`, 默认 `interrupt`), `reason?` | 优先发送原生中断（Codex `turn/interrupt` 或无缝 `turn/steer`；AGY `session/cancel`）；若带 `redirectPrompt`，中断后立即注入新方向 |
| `read_worker_status` | 同步 | `dispatchId` 或 `workerSessionId` | 返回实时状态、Goal 状态、最近工具动作、改动文件列表与最后输出摘要 |
| `wait_workers` | 短等待（可选） | `dispatchIds?`, `timeoutMs` (上限 60s) | 参照 Codex V2 `wait_agent`：等待任意子 Worker 的 Mailbox/终态变化，若外部有新输入到达立刻提前返回。常规情况下主控派单后可直接结束本轮，等待 Daemon 异步唤醒 |

### 2.3 并行策略（直接对齐 Codex MultiAgent V2）

不采用高维护成本的 per-worker `git worktree` 默认拷贝方案，而是直接复刻 Codex 线上验证过的并行模型：

1. **共享工作目录 + 不相交写集合（Shared CWD + Disjoint Write Sets）**：
   - 所有子 Worker 继承主控所在项目的同一 `cwd`，零依赖重装、零分支合并负担。
   - **只读调研/排查任务**：允许无限制并发（受 `maxThreads` 上限保护）。
   - **写入/编码任务**：主控必须把并行任务切分为**不相交的文件/目录切片**，并在 `dispatch_worker` 中声明 `writePaths`（如 `["packages/orchestrator/"]` 与 `["apps/workbench/"]`）。
   - **Daemon 侧路径重叠守卫**：若新派发的写任务与正在运行中的另一 Worker 的 `writePaths` 存在目录前缀重叠（或均未声明写范围视为全仓写）：
     - 若目标为**同一个 Worker Session**且 `onBusy === 'interrupt'`，按中断重派处理；
     - 若为**不同 Worker Session** 存在写路径冲突，默认排队等待冲突 Worker 结束（`status: 'queued'`，附 `blockedByDispatchId`），严禁双写踩踏。
2. **双硬限额（对齐 Codex `max_threads` / `max_depth`）**：
   - `maxThreads`（默认 `4`，可配置 `1..8`）：同一根会话下同时活跃的子 Worker 上限，超出返回 `AGENT_LIMIT_REACHED`。
   - `maxDepth`（一期默认 `1`）：嵌套派生深度上限，防止子 Worker 再次套娃派生。

### 2.4 大粒度 Goal 自治闭环与权限策略

为避免主控与 Worker 之间高频碎步拉锯、陷入返工死循环：

1. **默认最高权限（不打扰人类）**：
   - Codex Worker 默认 `sandbox: 'danger-full-access'`、`approvalPolicy: 'never'`。
   - Antigravity 主控与 Worker：Host 启动原生 `agy acp` 时启用 `--dangerously-skip-permissions`（补齐原 `AntigravityNativeAcpClient` 仅传 `['acp']` 的遗漏）；Receiver 侧在默认完全访问模式下收到 `session/request_permission` 自动回 `allow-once`，仅在用户显式切回「请求批准」时才弹窗，同时运行中发普通消息默认静默进 `queue: true` 排队，不误触发 `interrupt-next`。
   - 仅当底层硬策略仍触发审批或运行异常熔断时，才通过状态事件冒泡给人类 UI。
2. **大粒度目标驱动（Goal Mode 优先）**：
   - 派给 Codex Worker 且 `useGoal !== false` 时，Daemon 通过原生 `thread/goal/set` 写入 `objective`（及可选 `tokenBudget`），由 Codex App Server 原生 `GoalContinuation` 自主执行「发现问题 → 编码修改 → 跑测试 → 修复剩余问题」，直到收敛到明确终态（`Complete` / `Blocked` / `BudgetLimited` / `UsageLimited`）后，Daemon 再一次性汇总结果并唤醒主控。
   - 派给 Antigravity Worker 时，以完整验收目标下发并订阅 ACP `prompt_completed` / `prompt_failed`。
3. **优先支持 `interrupt`（Mailbox 三态投递）**：
   - 每个 Worker Session 维护独立 Mailbox，优先响应 `interrupt`（Codex `turn/interrupt`，AGY `session/cancel`）；
   - Codex 额外支持 `steer`（`turn/steer`），在不清空当前上下文的前提下中途纠偏；
   - 所有下发与中断操作均带 `operationId` 幂等去重，网络抖动绝不重放。
4. **防无限返工预算**：
   - 整条协作链受 `maxHops`（默认 `5`）与 `tokenBudget` 双约束；
   - 子 Worker 达到 `blocked` / `budget_limited` / `interrupted` / `failed` 时，Daemon 停止自动重派，将诊断摘要回传主控并提示人类介入。

---

## 3. 前端工作台 UX 设计（Codex 风格：会话内子 Worker 视角）

**核心原则**：**左侧边栏保持干净平铺，不做父子层级缩进树**；让用户在**当前正在聊天的 Session 内部**，像 Codex Desktop 一样自然直观地看到派生的子 Worker 正在干活，并能随时一键查看实时流或打断。

### 3.1 界面布局与 3 个核心交互触点

1. **当前 Session 对话流内的「子 Worker 活动卡片（Inline Sub-Worker Card）」**
   - 当主控（例如 Antigravity）派生了一个 Codex 子代理去实现功能时，就在当前会话流内渲染紧凑、信息密度高的活动卡：
     - 标题行：`[Codex 徽标] 子 Worker · <objective>` + 实时状态胶囊（`Goal 运行中` / `排队中` / `已完成` / `已打断` / `阻塞`）+ 权限标记（`完全访问`）+ 实时耗时；
     - 动态摘要行：单行实时滚动子 Worker 当前动作（如 `正在运行 npm run typecheck...`、已改文件数、Goal 状态）；
     - 快捷操作区：
       - **「右侧查看」**：一键在现有 `#workbench` 右侧分屏面板打开该 Codex 原生 Session，实时围观完整命令流、diff 与 Goal 卡片；
       - **「打断」**：直接触发 `interrupt` 中止该子 Worker；
       - 完成后可展开查看结构化回执摘要（结论、修改文件、退出码）。
2. **输入框上方的「后台子 Worker 状态条（Background Sub-Workers Strip）」**
   - 参考 Codex Desktop 的 `BackgroundSubagentsPanel`：只要当前 Session 存在活跃（`running` / `queued` / `waiting_approval`）的派生子 Worker，就在底部输入框正上方渲染一条轻量常驻状态条：
     ```text
     ◉ 1 个子 Worker 正在工作 · [Codex] 实现 Mailbox 与 Interrupt (01:12 · Goal)   [右侧查看] [打断]
     ```
   - 即使主会话消息很长、用户已滚动查看上方讨论内容，依然能一眼确认后台子 Worker 是否还在跑、跑了多久，点一下就能在右侧实时围观或立刻打断。
3. **左侧边栏保持简洁、不破坏原生直觉**
   - 左侧边栏仍然按项目展示平铺会话列表，不强加复杂的父子树折叠结构；
   - 派生出来的 Codex Worker 本身是一条真实合法的 Codex Session，因此用户在当前项目下同样可以看到它、点开它（或在右侧 `#workbench` 中与主会话同屏对照），彻底告别黑盒脚本不可见的问题。
4. **右侧分屏监控与无缝接管**
   - 复用 `apps/workbench` 已有的 `#workbench` 右侧 `workspaceSession` 标签页：
     - 左屏继续和 Antigravity 聊设计，右屏同步直播派生出的 Codex Session 全过程；
     - 在右屏可直接向 Codex 发起 `interrupt` 或输入纠偏指令（`turn/steer` / 续发），人类随时接管。

---

## 4. 实施阶段划分

- **Phase 1（本轮落地）**：
  1. 新建 `packages/orchestrator/` 独立核心包：强类型状态机、Per-Session Mailbox（`interrupt` 优先 / `steer` / `queue`）、Codex 风格并行守卫（共享 `cwd` + `writePaths` 重叠排队 + `maxThreads` / `maxDepth`）、Codex 原生 Goal (`thread/goal/set`) 与 `danger-full-access` 默认策略、Reactive Wakeup 事件引擎、以及标准 Local MCP Server（5 个工具）。
  2. 提供清晰的 Host 插件挂载薄钩子接口（`HostOrchestratorHostBridge` + `orchestrator.*` 路由注册器），方便 `vendor/ds-harness-remote` 引入后直接挂载，同时在过渡期无缝接入 `apps/receiver/src/orchestrator.mts` 与 `server.mts`（升级现有轮询与默认值，全面兼容既有接口与单测）。
  3. 升级 `apps/workbench`：保持左侧栏简洁平铺，在当前 Session 内落地 **Codex 风格的内联子 Worker 活动卡 + 输入框上方后台子 Worker 常驻状态条**（带实时耗时、Goal 状态、一键右侧 `#workbench` 围观与一键 `interrupt`）。
  4. 补齐 `packages/orchestrator` 完整单元测试（含 MCP 5 工具 JSON-RPC、Mailbox 中断/插话/排队、Goal 状态收敛、并发上限与 `writePaths` 冲突排队）并通过 `npm run build`、`tests/orchestrator.test.mjs`、`npm run test:ui`。
- **Phase 2（工作区提交整洁后执行）**：
  - 按 `docs/UPSTREAM_SYNC.md` 使用 `git subtree add --prefix=vendor/ds-harness-remote dsh-upstream <tag> --squash` 将 `ds-harness-remote` 源码正式合入主仓库，挂载 `packages/orchestrator` 薄钩子并移除 `scripts/host-compat/*.patch`。
