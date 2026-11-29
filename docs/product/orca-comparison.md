# CodexRemote 与 Orca 深度对比与借鉴指南

> 本文基于 **CodexRemote** 当前仓库实现，以及 **Orca（`stablyai/orca`，MIT 开源）** 的公开仓库文档与产品形态梳理而成。重点从**平板/移动端远控办公**与**多 Agent 协同**的真实使用路径出发，说明两者在定位、底层架构、远控体验上的核心差异，以及值得借鉴和明确不照搬的设计。

---

## 一、一句话看懂两者的核心区别

* **CodexRemote 的核心是「面向远控与平板的结构化多 Agent 工作台」**：主机继续运行本地原有的官方 Codex App Server 与 Antigravity，接收端（Web / Android）通过原生结构化协议直连，主打精细模型与权限控制、同目录热会话互调、右侧分屏围观接管，以及主机产物（APK、PDF、压缩包）下载到本地验收。
* **Orca 的核心是「以桌面为中心的并行 Agent 开发环境（ADE）」**：桌面端（Electron）用 Git Worktree / 容器与持久化 PTY Daemon 同时拉起多个 CLI Agent（Claude Code、Codex、OpenCode、Pi、Grok 等），再通过轻量移动伴侣 App（Orca Mobile）做实时终端/会话镜像、空闲推送与随时回复接管。

简言之，**CodexRemote 把移动端/远控端当作一等工作台，不取代主机本地桌面端；Orca 先接管桌面端并行开发工作流，再把手机当作桌面 Agent 舰队的第二屏与遥控器。**

---

## 二、核心维度对比

| 对比维度 | CodexRemote 现状 | Orca（`stablyai/orca`）现状 |
| :--- | :--- | :--- |
| **产品形态与主战场** | **远控接收端优先**：Web（Windows / Linux 本地服务）+ Android 应用（WebView + 嵌入式 Node），面向在平板或另一台电脑上完整干活。 | **桌面 ADE 优先**：Electron 桌面工作台 + 持久化后台 Daemon，配官方原生 iOS / Android 伴侣 App。 |
| **Agent 接入机制** | **原生结构化协议直连**（Codex App Server RPC + Antigravity ACP），与电脑上原生会话历史、配置和额度天然互通。 | **BYOA / CLI 进程封装 + PTY Daemon**，辅以 Chat 与 Terminal 双视图切换，直接托管用户本机已认证的 CLI 工具。 |
| **支持的 Agent 范围** | 深度聚焦 **Codex + Antigravity**，细粒度覆盖逐轮模型速度、推理强度、原生 Goal 目标卡、分支 `sideChat`、上下文圆环与账号额度。 | 广度更高，通吃 **Claude Code、Codex、OpenCode、Pi、Grok 及自定义 CLI**；但对单一后端专属特性（如 AGY ACP、Codex 原生 Goal 与逐轮速度档）不如原生协议细。 |
| **多 Agent 并发与隔离** | **同项目目录常驻热会话复用（Warm Session Pool）+ `writePaths` 路径锁**，在聚合层控制面统一调度与自动回传，省去频繁建 Worktree 和合并分支的开销。 | **Git Worktree / 容器强隔离**，每个任务独占分支与工作目录，支持多个 Agent 并行改动同一仓库或同题竞速，最后走 Diff / PR 合并。 |
| **远端算力与后台运行** | 依赖已开机的被控主机；Android 端通过可选系统前台服务保活并在切网、锁屏、冷启动后按任务 ID 续接。 | 支持 **SSH Worktree、云 VM 与无头服务端 `orca serve`**，可将重计算放到 Linux 服务器或云主机，本地合盖后继续运行。 |
| **网络连接与加密模型** | 基于 `ds-harness-remote`：**局域网直连 / WebRTC P2P / TURN 优先，加密 Relay 兜底**；Receiver 与主机间具备独立的 **Noise IK 应用层端到端加密**，无海外云账号硬依赖，国内网络与自部署友好。 | 支持 **局域网 Wi-Fi / Tailscale / 开源 Orca Cloud Relay**（双端出站 WebSocket 帧拼接 + X25519 QR 扫码配对 E2EE）；跨网主要依赖中继或用户自配 Tailscale，不走 P2P 打洞。 |
| **移动端平台与推送** | 支持 **Web + Android**（暂缺原生 iOS 客户端）；依赖 Android 前台服务保活，**暂无 APNs / FCM 离线系统推送**。 | 提供 **原生 iOS + Android App**；开源推送网关（`cloud/apps/push`）接入 **APNs / FCM**，Agent 跑完或卡在审批时即便 App 不在前台也能弹系统通知。 |
| **代码审查与周边闭环** | 强项在**平板验收闭环**：文件树预览、≤64 MiB 双向文件传/下载（直存 Android 系统「下载」目录）、放行端口的网页预览、简中离线听写与语音会话。**缺按回合 Diff 审查、行级批注与工作台通用交互终端**。 | 强项在**桌面工程闭环**：高性能 WebGL 终端（Ghostty 级体验）、**原生 Diff 审查与行级评论回传**、**内置 Chromium + Design Mode**（点选页面元素直接提取 HTML/CSS/截图注入提示词）、**Linear / GitHub Issues 联动**。 |

---

## 三、架构分歧拆解

### 1. 原生结构化协议 vs. 通用 CLI / PTY 封装

* **CodexRemote** 选择深度对接 Codex App Server 和 Antigravity ACP。优势在于移动端可以直接呈现原生控件（模型速度档、推理强度滑块、原生 Goal 卡片、结构化权限审批、账号额度进度条）并与桌面端共享同一套原生会话记录；代价是每接入一个新后端都需要做协议适配，且部分高阶能力依赖主机插件版本同步。
* **Orca** 以通用 CLI + 持久化 PTY Daemon 为底座，只要终端里能跑的编码 Agent 都能快速纳入舰队，且进程可脱离 UI 重启持续存活；代价是移动端在很多场景下更偏终端镜像和按键转发（带 Ctrl / Alt 快捷键），在平板上做复杂表单、原生参数调节和结构化分支对话时不如原生协议工作台顺手。

### 2. 同目录热会话协同 vs. Git Worktree 强隔离

* **CodexRemote** 面向「同一项目里 Codex 与 Antigravity 频繁交叉协作」的高频场景，默认复用主机上已有的常驻热会话并用 `writePaths` 守卫写冲突，避免重依赖大项目每次派小任务都重新拉 Worktree、装依赖、合并分支，且点击委派卡即可在右侧分屏实时旁观、审批或接管。
* **Orca** 面向「同时放出多路 Agent 各自开发独立需求或同题赛马」的重并行场景，强依赖 Git Worktree / 容器隔离写操作，并把 Issue 拉起、Diff 审查、提交与 PR 合并串成标准 Git 工程流。

### 3. P2P 优先的 Noise 隧道 vs. 出站 WebSocket Relay + 系统推送

* **CodexRemote** 依托 `ds-harness-remote` 在局域网和跨网场景优先尝试直连与 WebRTC P2P / TURN，Relay 仅作兜底，并在应用层使用 Noise IK 加密，减少对单一云中继的带宽依赖，也更契合国内直连和自部署环境。
* **Orca** 的 `cloud/` 同样开源，采用「Director 分配 + Relay Cell 双端出站 WebSocket 拼接 + X25519 E2EE」方案，省去 NAT 打洞复杂度，并把 **APNs / FCM 推送网关** 做成一等基础设施，让移动端不必靠常驻后台保活来等 Agent 完成。

---

## 四、实事求是：双方各自的优势与短板

### CodexRemote 更顺手的 4 个点

1. **平板与远控端是一等工作台**：针对大屏触控与移动端设计的三栏/分屏布局、原生 `sideChat`、模型/速度/推理/权限精细菜单和简中离线语音，远比在小屏幕上操作终端镜像轻松。
2. **Codex 与 Antigravity 原生深度融合**：共享桌面原生会话历史与额度视图，同目录热会话互调启动快、上下文热、右侧分屏围观接管流畅。
3. **完整的移动端交付物验收链路**：支持主机大文件（APK、PDF、压缩包等，≤64 MiB）带进度下载到 Android 系统目录并本地打开验收，同时支持平板本地文件上传至主机项目。
4. **自适应直连传输与国内环境友好**：LAN / WebRTC P2P / TURN / Relay 自动切换配合 Noise E2EE，不绑定海外商业云服务，自部署门槛低。

### Orca 明显更强的 4 个点

1. **强隔离大规模并行与云端无头续跑**：Git Worktree + SSH / 云 VM + `orca serve`，适合同时跑多路重改动任务并在合盖后通宵执行。
2. **更广的 Agent 生态覆盖**：天然覆盖 Claude Code、Codex、OpenCode、Pi、Grok 等各类 CLI Agent，不受单一厂商协议限制。
3. **完整的代码审查与前端调试闭环**：原生按行 Diff 审查与批注回传、内置浏览器 Design Mode 选元素喂上下文、Linear / GitHub Issues 直接拉起 Worktree。
4. **真正的移动端离线系统推送与 iOS 覆盖**：官方 iOS + Android 双端应用配合 APNs / FCM 推送，在 Agent 空闲、完成或卡审批时主动唤醒用户，省电且不漏消息。

---

## 五、对 CodexRemote 的借鉴优先级

结合 [t3code-comparison.md](t3code-comparison.md) 的分析，Orca 的产品形态进一步验证了我们当前最紧迫的短板并非「缺少桌面 IDE 壳子」，而是**验收闭环、离线触达与重并行隔离选项**。

### 第一批：高优先级借鉴

1. **补齐按回合 Diff 审查与行级批注回传**
   * **做什么**：在回合消息与右侧工作台补齐改动文件清单、按行 Diff 视图以及选中代码行直接写批注发回 Agent 的能力。
   * **原因**：与 T3 Code、Orca 对比下来，这是平板远控里「改完代码后如何快速验收并精准返工」的最大共性短板。
2. **补齐轻量级离线推送（审批 / 完成 / 异常提醒）**
   * **做什么**：在 Receiver 或主机侧增加事件驱动的外部通知能力（如先支持 Webhook / Bark / 飞书等轻量通道，后续按需对接系统推送），当 Agent 等待审批、目标收敛或任务异常中断时主动推送提醒。
   * **原因**：把「等待长任务」从依赖 Android 前台常驻服务硬扛保活，升级为低功耗的事件触达。

### 第二批：中长期可选增强

1. **把 Git Worktree 做成显式可选模式**：保持「同目录热会话 + `writePaths` 锁」为默认轻快模式，仅在用户发起大型重构或明确需要并行改动同一模块时提供可选的 Worktree 隔离。
2. **右侧工作台按需开放交互终端**：复用底层已有的远程终端能力，在右侧分屏提供按需开启的交互终端面板。
3. **增强网页预览的轻量选元素反馈**：基于现有本机开发服务网页预览能力，探索轻量级「截图 + 元素信息回传给当前会话」，降低移动端反馈前端样式问题的成本。

### 第三批：明确不照搬

* **不放弃原生结构化协议退回纯 PTY 封装**：原生协议带来的精细参数控制、原生会话互通与平板结构化体验，正是 CodexRemote 相比 Orca 移动端最核心的差异化壁垒。
* **不把所有任务默认强制改造成 Git Worktree**：重依赖项目的 Worktree 冷启动与合并成本高，会直接削弱我们日常轻量协同的优势。
* **不推倒重写为重型 Electron 桌面 IDE**：继续聚焦「轻快多端远控 + 平板结构化多 Agent 协同」，比正面复制桌面重型 ADE 更有区分度。
