# OpenCode 智能体团队插件（agent-team）

`agent-team` 是 OpenCode 的确定性多智能体团队编排插件：顶层会话作为负责人创建团队、提交计划，人类批准后由引擎按角色物化子会话执行任务，经独立审查、证据校验与人工验收完成交付。

> **定位说明**：本插件是流程编排、协作与安全增强工具，**不是面向所有工具的完整安全沙箱**。启用 `sandboxMode` 后，团队成员通过 `team_exec` 执行的命令受 macOS Seatbelt 内核约束（默认拒网、写入白名单，fail-closed）；读策略为放开（可读 `.env`、HOME 与系统可读文件），仅限制写入与网络。原生 edit/read/glob/grep 等工具并非内核沙箱，负责人和非团队成员也不在沙箱与成员 hook 管辖内。详见[权限与安全边界](#7-权限与安全边界)。

## 1. 概述与定位

核心能力：

- **确定性编排**：负责人提交团队/计划，由引擎按任务状态、依赖、并发上限、写入范围冲突与人工门禁决定派发顺序；支持派发暂停/恢复。
- **按根会话团队模式与自动建团**：根会话默认开启「团队」模式，显式开关持久化到 `team-mode:<rootSessionID>`；子会话继承根会话且不显示开关；草稿态关闭可记录在工作目录的待生效键，由首个符合条件的新根会话在模型请求前认领；关闭时从模型请求中移除全部 12 个 `team_*` 工具并在 `execute.before` 硬拦截，开启时由 `context` hook 注入系统指引，提示模型对执行型任务自动建团（简单问答可直接回答；依赖模型遵循，非强制）。详见 3.7。
- **同一会话同一团队**：每个顶层根会话只绑定一个团队；`team_add_task` 可从 `awaiting_acceptance` 或 `completed` 归档上一份最终报告并重新激活同一团队继续追加任务；`cancelled` 仍为不可复活终态。并行团队重启要求工作区干净并按当前 HEAD 重建集成分支与工作树；`team_add_task` 的 `supersedes` 可在同一事务内原子替代 `blocked`/`pending`/`rework` 旧任务。详见 4.4、4.5。
- **角色与模板**：角色是责任席位（架构、后端、前端、测试、审查、文档、全栈），按模板组合成团队；成员会话按需创建而不是一次性为所有角色建会话。
- **独立审查**：每个任务由独立审查者会话（默认 `review` 角色）审查，实现者与审查者不能是同一角色；审查者只读，并行模式下工作树快照须保持干净。
- **结构化证据**：实现者提交结果必须附带证据数组；引擎校验证据形状、必需类型和退出码，审查者 pass 时再次校验必需证据覆盖。
- **任务生命周期（Phase 1）**：人类可从根会话暂停/恢复派发、编辑尚未派发的 pristine pending 任务、软取消任务（含下游级联）、重试 blocked 任务、改派实现者或独立审查者，以及通过 `team_add_task` 的 `supersedes` 原子替代并取消旧任务；旧成员会话被退休，任务改派自动进入新 assignment round。
- **任务看板与人工门禁**：团队面板、右侧边栏任务看板、输入框胶囊与设置页提供计划批准/退回、高风险任务确认、阻塞重试、暂停/恢复、任务编辑/取消/改派、最终验收、终态清理/删除与设置修改。
- **团队协作消息**：`team_message` 支持负责人与成员、同任务实现者与审查者之间发送持久化消息；消息即时尝试投递，失败由 reconcile 重试，`team_status` 与 GUI 展示最近消息与投递状态。
- **成员命令沙箱（macOS Seatbelt MVP）**：`sandboxMode` 非 `off` 时为团队成员提供 `team_exec`，命令在 `/usr/bin/sandbox-exec` 的内核沙箱内执行；按任务/阶段解析只读或工作区可写模式，默认拒网、写路径受限、可选 narrow Git 写；后端/hook 不可用时 fail-closed，绝不回退裸跑。
- **事件日志与 Checkpoint**：每个团队维护不可变完整快照事件流、v1 兼容投影缓存、manifest 与周期 checkpoint；支持旧 v1 记录迁移、pending 恢复、损坏诊断、显式投影重建与带删除 tombstone 的物理清理。
- **并行写入（可选）**：`parallelWrites=true` 时为写任务创建独立 Git worktree 与任务分支；审查通过后合入团队集成分支，全部任务解决且有交付物后通过三方树合并回写主工作区（不修改真实索引、不创建提交）。
- **持久化与多实例协调**：设置与投影/日志保存在 `ctx.storage`；多个插件实例（不同 location 加载）通过进程内全局队列 + 文件锁串行化状态读写，后台 reconcile 兜底追踪成员、通知与消息投递。

## 2. 安装、启用与依赖

插件目录即 `agent-team` 包，通过 `plugin.toml` 声明并由 OpenCode 插件目录加载：

```toml
# plugin.toml（实际内容）
id = "agent-team"
name = "智能体团队"
version = "0.1.0"
contract = "1.22"
entry = "gui/init.ts"
description = "确定性智能体团队编排：团队面板、任务看板、独立验证与人工审批"
capabilities = ["server-write", "windows"]
```

- **GUI 入口**：`plugin.toml` 的 `entry = "gui/init.ts"`；依赖宿主提供的 `@opencode/plugin` 与 `@opencode/ui` 运行时模块。
- **服务端入口**：`server.ts` 重新导出 `src/index.ts` 的插件默认导出，负责注册 permission hook、工具 execute.before hook（会话团队模式硬拦截 + 沙箱工具 hook）、三个 session hook（`context`/`compaction`/`generate`）、子代理、模型工具和 25 个 RPC。插件通过 `ctx.storage` 的 `settings` 键读写自身设置（含 `sidebar`、`memberAvatars` 与 `memberActions` 字段）；团队模式与团队数据使用独立的 `ctx.storage` 键。
- **RPC 导出**：根目录 `rpc.ts` 重新导出 `src/rpc.ts` 的 `AgentTeamRpc` 定义。
- **包信息**：`package.json` 中 `"type": "module"`，运行时依赖 `@opencode/plugin`；源码直接以 TypeScript 运行（Bun），不包含编译产物。
- **外部要求**：启用并行写入时要求本机 `git >= 2.38`；启用成员沙箱时当前仅支持 macOS 且存在可执行的 `/usr/bin/sandbox-exec`（Linux/Windows 尚无后端，启用即 fail-closed）。串行模式与日志功能不依赖 worktree 功能。插件不读取或写入私有凭证，不包含写死的本机路径，状态通过 `ctx.storage` 持久化。
- **加载方式**：将插件放在 OpenCode 可加载插件的位置（目录或宿主支持的插件目录），由宿主依据 `plugin.toml` 注册。仓库没有内置安装脚本或热重载命令，重载注意事项见[开发与测试](#11-开发与测试)。

## 3. 核心概念

### 3.1 角色（`src/templates.ts`）

| 角色 ID | 名称 | 子代理 ID | 可做实现任务 | 只读审查 | 责任帽 |
| --- | --- | --- | --- | --- | --- |
| `architect` | 架构师 | `team-architect` | 是 | 否 | 边界、接口、技术方案与风险 |
| `backend` | 后端 | `team-backend` | 是 | 否 | 服务端逻辑、数据与接口实现 |
| `frontend` | 前端 | `team-frontend` | 是 | 否 | 界面、交互与客户端实现 |
| `test` | 测试/质量 | `team-test` | 是 | 否 | 验证策略、测试与质量门禁 |
| `review` | 审查与安全 | `team-review` | 否 | 是 | 独立审查、安全与交付把关 |
| `docs` | 文档 | `team-docs` | 是 | 否 | 使用说明、变更记录与交付文档 |
| `builder` | 全栈工程师 | `team-backend` | 是 | 否 | 精简团队中的端到端实现 |

- 角色是席位，不是独立 LLM 人格；实现者/审查者会话共享对应子代理（`builder` 与 `backend` 共用 `team-backend`）。
- 实际注册的子代理共 6 个：`team-architect`、`team-backend`、`team-frontend`、`team-test`、`team-review`、`team-docs`；均设置为 `mode = "subagent"`、`hidden = true`，并注入团队工作规则。
- `reviewerRole` 默认为 `review`；当前只有 `review` 角色 `canReview = true`，且必须属于团队模板、不能与实现者角色相同。

### 3.2 团队模板

| 模板 ID | 名称 | 角色成员 | 默认并发 | 备注 |
| --- | --- | --- | --- | --- |
| `standard` | 标准小队 | `architect`、`backend`、`frontend`、`test`、`review`、`docs` | 4 | 6 个责任席位，实现与审查分离 |
| `lean` | 精简小队 | `builder`、`review`、`docs` | 2 | 全栈实现 + 独立审查 + 可选文档 |
| `high-risk` | 高风险小队 | 同 `standard` | 2 | 标记 `requireGatesForHighRisk: true`；当前实际门禁由**任务级** `risk`/`requiresApproval` 决定，模板标记本身未被引擎读取 |

- `team_create` 未传 `template` 或传入无效值时使用设置项 `defaultTemplate`。
- 任务角色必须属于团队模板；例如 `lean` 模板中不能使用 `backend`。

### 3.3 团队、计划与任务状态

**团队状态（`team.status`）**

| 状态 | 含义 |
| --- | --- |
| `planning` | 已创建，等待负责人提交计划；计划被退回后也回到此状态 |
| `active` | 计划已批准，允许派发/重试/追加/改派/编辑任务（仍受 `dispatchPaused` 影响） |
| `blocked` | 没有在途任务且无可派发任务，但尚有阻塞任务或失效依赖；并行回写/集成准备失败；或全部任务已取消且没有可交付的已完成任务 |
| `integration_ready` | 全部任务已解决（`done` 或 `cancelled`）且至少一个 `done`，并行改动已回写（串行即全部解决且有交付物），等待负责人提交最终报告 |
| `awaiting_acceptance` | 最终报告已提交，等待人类「接受交付」或「退回返工」 |
| `completed` | 人类接受最终交付；可被 `team_add_task` 归档最终报告并重新激活同一团队（见 4.4），并非绝对不可变终态；取消、删除、清理与生命周期 RPC 仍按终态规则处理 |
| `cancelled` | 被人类取消或根会话被删除，不可复活终态（`team_add_task` 拒绝） |

**计划状态（`team.planStatus`）**：`draft` → `awaiting_approval` → `approved`；退回后为 `rejected`（团队回到 `planning`），可重新提交并整体替换任务列表。计划批准后不能整体重提，只能通过 `team_add_task` 追加单个任务（含从 `awaiting_acceptance`/`completed` 重新激活同一团队）、`team_editTask` 编辑尚未派发的 pending 任务等。

**任务状态（`task.status`）**

| 状态 | 含义 |
| --- | --- |
| `pending` | 待派发（可能受依赖、门禁、并发或写入范围冲突限制） |
| `in_progress` | 已派发给实现者执行（含返工/改派后派发） |
| `review` | 实现者已提交，等待独立审查者结论 |
| `rework` | 审查未通过，等待重新派发给原实现者 |
| `blocked` | 因阻塞上报、会话失败/删除、派发失败、合并冲突、集成错误、返工耗尽、沙箱不可用 `sandbox_unavailable` 等阻塞 |
| `done` | 独立审查通过且（并行写任务）已合入集成分支；终态，不可再取消/改派（Phase 1 不支持重开） |
| `cancelled` | 人类 `cancelTask` 级联取消或团队取消/根会话删除时软取消；保留任务对象、证据、verdict 与工作树审计；不可作为新依赖引用 |

**解决/交付谓词**：`allTasksResolved = 全部任务状态为 done 或 cancelled`；`hasDeliverable = 至少一个 done`。`integration_ready`、`finalize`、`retryApply` 要求全部任务已解决且至少一个 `done`；全部任务均取消时团队进入 `blocked`（`team.no_deliverable`），不能提交最终报告。

**状态字段**：

- 团队：`dispatchPaused`、`pausedAt`、`pauseReason`；`sandboxMode`、`sandboxNetwork`、`sandboxGitWrites`；并行 `repoRoot/relativeDir/baseCommit/baseRef/integrationState/integrationBranch/integrationWorktreePath/integrationHead/appliedHead/applyError/retainedWork`；`messages`、`leadOutbox`、`notified`、`activity`、`metrics`、当前 `finalReport` 与历史归档 `finalReports`（最多保留 10 份，超出截断最旧）等。
- 任务：`acceptanceCriteria`、`writeScopes`、`requiredEvidence`、`risk`、`requiresApproval`、`gateApproved/gateApprovedAt`、`blockedBy`；阻塞字段 `blockedReason/blockedKind/blockedStage/conflictFiles/mergeConflict`；执行字段 `ownerSessionID/ownerRole/reviewerSessionID/reviewerRole/authorMemberID/reviewerMemberID/evidence/verdicts/submissionSummary/submittedAt/completedAt/firstPass/cycleTimeMs`；改派/取消审计字段 `assignmentRound`、`assignmentHistory`（最多 50 条）、`editHistory`（最多 50 条）、`cancelReason`、`cancelAt`、`retryCount/retriedFromBlocked/reworkCount`。
- 成员：`status`（`running/waiting/idle/done/blocked/error/cancelled`）、`cleanup`（`session_moved/session_kept/session_missing/session_no_worktree`）、退休字段 `retiredAt`、`retiredReason`、`retiredSeat`（`owner`/`reviewer`）；退休成员状态为 `cancelled`，其迟到事件、消息、提交/结论与 `team_exec` 会被拒绝。`team_status` 摘要会显示团队暂停状态、任务 `assignmentRound` 与取消原因。
- 人工门禁：任务 `requiresApproval` 为真时 `gateApproved=false`，不会被派发，直到人类调用 `approveTaskGate`。`requiresApproval: true` 一定需要门禁；`risk: "high"` 且未显式传入 `requiresApproval: false` 时自动设为需要门禁；其他情况默认不需要。团队级 `risk` 仅记录和展示，不参与派发判断。

### 3.4 角色成员会话与模型

- 派发实现任务时创建新的子会话（`parentID` 为根会话），复用负责人的模型或角色模型；返工复用原实现者会话；改派会退休旧实现者并等待创建全新的成员会话，不复用空闲旧会话。审查任务每次创建新的独立审查者会话。
- 模型优先级：设置 `roleModels[roleId]` → 根会话的 `model`；都没有则创建时不下发模型字段。
- 成员创建后会通过 `ctx.session.move` 迁移到工作树目录（并行模式），并校验 location；并行模式依赖宿主支持 `session.move`。
- 成员会话标题包含团队标题、任务 ID 与角色标签；成员记录累积在 `team.members` 中，没有单独删除成员会话的 RPC。
- 会话创建时下发的权限规则：非沙箱团队保持旧版 edit 规则；启用沙箱的团队成员使用 deny-all + 只读/编辑/团队工具 allowlist（见 7.1）。

### 3.5 团队消息

- 团队消息保存在团队快照的 `team.messages` 中（最多 200 条，超出时丢弃最旧记录），记录发送方与接收方的 session、role、taskID、phase、正文、创建时间、`attempts`、`deliveredAt`、`stoppedAt`、`stoppedReason`。
- 接收目标：`lead`（团队负责人根会话）、`owner:<任务ID>`、`reviewer:<任务ID>`。负责人可以向任意可解析目标发消息；普通成员只能发给负责人或同一任务（同 taskID）的 owner/reviewer；不能发给自己；已取消/退休成员不能发送消息（成员记录仍保留用于审计）。发送时校验收件人仍有效：lead 始终有效；owner/reviewer 必须是存在且未取消/未退休的成员、任务未取消、绑定为当前 `ownerSessionID`/`reviewerSessionID`；owner 在任务未 `done`/`cancelled` 时均有效（含 `blocked`，阻塞期间的当前实现者仍可收消息）；reviewer 在 `review` 或 `blocked` 且 `blockedStage === "review"` 时有效；否则直接报错不发送。
- 发送后立即尝试向目标会话投递；失败的消息保留在队列中，由 reconcile 重试（每条最多 3 次总尝试）。**通过 `retireMember`/`retireSeat` 退休席位（如单任务取消 `cancelTask`、改派、审查替换等）时**，会将该会话尚未投递的消息立即标记 `stoppedAt`/`stoppedReason`（如“收件人已退休”）；reconcile 重试前再次校验收件人，失效则标记停止且不调用 `safePrompt`。**团队进入 `cancelled`/`completed` 终态**后拒绝新消息、停止重试未投递消息；未单独写 `stoppedAt` 的未投递消息在标签上仍显示“已停止”。（团队级 `cancelTeam` 是终态停投路径，不逐个调用 `retireMember`。）
- 团队消息只用于协作沟通，不改变任务归属、状态或派发；不提供已读回执、附件或广播。`team_status` 向当前会话展示发给它的最近 5 条消息，GUI 面板/看板展示整个团队最近 5 条消息；投递状态按 `deliveredAt`（已投递）→ `stoppedAt`（已停止）→ 终态团队未投递（已停止）→ `attempts >= 3`（投递失败）→ 未投递/待投递 的优先级判定（见 4.2）。

### 3.6 交接、退休与审计

- 改派实现者/审查者都会中断并退休旧席位成员（记录 `retiredAt/retiredReason/retiredSeat`），并行模式下 active 旧成员会话会 best-effort 迁回团队目录；旧会话不再能 `team_message`、`team_submit_result`、`team_record_verdict`、`team_report_blocker` 或 `team_exec`（成员已 cancelled/retired，任务 owner/reviewer 已切换）。
- 改派实现者会归档上一轮 assignment 的成员、证据、摘要、提交与工作树/分支信息到 `assignmentHistory`，将 `reassignRound` 递增并重置下一轮的运行时状态；审查改派保留实现者提交与证据，仅替换审查席位并清理旧审查快照。详细保留/清空字段见 5.3。
- 软取消与改派都不删除任务对象或已完成审计历史；并行写入留下的旧 worktree/分支由终态 `cleanupRetained` / `deleteTeam` 收敛清理（见 6.5）。

### 3.7 按根会话团队模式、草稿待生效与自动建团

核心实现位于 `src/team-mode.ts`，由 `src/index.ts` 在 setup 中注册 session hooks 与工具硬拦截，RPC 入口在 `src/engine.ts` / `src/rpc.ts`。

**模式状态与继承**

- 根会话默认开启团队模式；无显式记录即 `enabled=true`（`defaultEnabled: true`）。显式选择持久化到 `ctx.storage` key `team-mode:<rootSessionID>`，值为 `{ version: 1, enabled: boolean, updatedAt }`。
- 子会话沿 `parentID ?? parentId` 向上解析根会话（防环、最多 64 层），继承根会话模式且不写入自己的记录；GUI 不显示子会话开关，`setTeamMode` 对子会话返回“只有顶层根会话可以切换团队模式，子会话继承根会话设置”。
- 记录格式不合法（版本不符、`enabled` 非布尔等）、`storage`/`session.get` 读取失败、找不到父会话或出现环/超深时安全降级为默认开启，不认领草稿、不误写根会话记录；`snapshot` 返回的 `rootSessionID`/`isRoot` 仍如实反映解析结果（无法解析根时 `isRoot: false`）。
- 根会话显式关闭时：若已有未结束团队（`status` 为 `planning`/`active`/`blocked`/`integration_ready`/`awaiting_acceptance`）则拒绝关闭并提示先完成最终验收、取消或删除团队；`completed`/`cancelled` 或无团队允许关闭。`completed` 团队关闭后若还想用 `team_add_task` 重启，需先重新开启团队模式。

**草稿待生效（仅 GUI 草稿态）**

- 在尚未创建会话的草稿输入框关闭「团队」时，不修改任何现有会话，而是把待生效记录写入 `team-mode-draft:<dirKey>`，值为 `{ version: 1, enabled: false, at, token }`；`dirKey` 为目录经 `resolve` 规范化（去尾斜杠，POSIX 路径）后的绝对路径。`token` 为随机标识，用于防止旧窗口误删新草稿。
- 草稿重新开启或离开/取消草稿时清除服务端草稿（`setDraftTeamMode` 传 `enabled: true` 与 `token`；token 不匹配返回 `{ ok: true, cleared: false, reason: "token_mismatch", draft }` 且保留较新草稿）。GUI 本地还维护按目录的草稿缓存：离开草稿切到既有会话、切换目录或路由会话变化时安排清除；若检测到切换到“草稿提交后新建的根会话”，则只清本地缓存、保留服务端草稿给该新会话的 session hook 在模型请求前认领。
- 首个符合条件的新根会话在模型请求前认领：`session.time.created` 必须晚于 `draft.at`、当前时间距 `draft.at` 不超过 TTL 10 分钟（`DRAFT_TTL_MS = 600000`）、该根会话尚无显式 `team-mode` 记录、目录匹配（无目录时扫描草稿前缀）；认领后写入 `team-mode:<rootSessionID>`（`enabled: false`），并在草稿仍为同一 token 时删除草稿（并发窗口写入的新草稿不会被误删）。显式记录优先于草稿；过期、时钟倒置（`at` 在未来）、格式不合法的草稿会清除但不认领。
- 多窗口同目录没有存储层 CAS/事务，冲突依靠 `token` 校验与时间判断尽量收敛，边界见第 10 节。

**Session hooks（`context` / `compaction` / `generate`）**

- `src/index.ts` 通过 `ctx.session.hook("context"|"compaction"|"generate", ...)` 注册三个 hook（同时保存 registration 以便 teardown `dispose`）；任一注册失败只告警并令 `ctx.__teamSessionHooksReady = false`，不阻塞插件启动。`context` hook 额外开启系统指引注入。
- 三个 hook 均只做无锁读取：`ctx.session.get` + `ctx.storage.get`（及根会话解析/草稿认领），**绝不调用 `engine.exclusive`、`snapshot` 或依赖引擎内存锁**，避免与“引擎持锁发送 prompt”形成死锁；测试通过在持锁状态下调用 hook 验证。读取当前团队状态仅同步读取引擎内存 Map（`findTeamBySession`），不做加锁 RPC。
- 模式关闭时，三个 hook 都从 `event.tools` 删除全部 12 个 `team_*` 工具（`TEAM_TOOL_NAMES`），不修改其他工具；开启时保留原工具集合。子会话按继承结果同样过滤。
- 开启且为根会话时，仅 `context` hook 向 `event.system` 追加纯文本 `SystemPart`（`{ type: "text", text }`）系统指引；`compaction`/`generate` 不注入指引。指引内容按状态分支：
  - 无团队：对需要实际执行/改文件/交付的任务，自动调用 `team_create`（从用户提示词提炼 `title`/`brief`/`acceptanceCriteria` 等）并紧接着立即调用 `team_propose_plan`（提炼可执行的任务、角色、验收标准、`writeScopes` 与必需证据），不要要求用户手动叫它建团；简单问答、解释、方案讨论或只读查阅可直接回答，无需建团。
  - 已有团队：明确禁止再次调用 `team_create`，同一根会话始终复用同一团队。`planning` 提示按计划状态提交 `team_propose_plan`（`awaiting_approval` 等待人类批准、`rejected` 按退回原因重提）；`active`/`blocked`/`integration_ready` 提示按团队流程处理阻塞/裁决、用 `team_add_task` 补充遗漏或 `supersedes` 替代旧任务、按人类要求用 `team_retry_task` 重试 blocked 任务或 `team_cancel_task` 取消任务，并在全部通过后 `team_finalize`；`awaiting_acceptance`/`completed` 明确要求用户要求继续交付或补充遗漏时直接调用 `team_add_task` 在同一团队追加任务重新激活（不调用 `team_create`，上一份最终报告归档，历史任务/证据/审查结论保留）；`cancelled` 明确为终态、当前会话不能复活或重建团队，如需新团队应在新的根会话开始。
- **自动建团是提示词级引导而非强制**：模型可能不遵循指引（例如未自动调用 `team_create`）或在简单问答中过度建团；插件不自动替模型调用工具，也不阻止模型忽略指引直接回答。

**硬拦截与 `createTeam` 二次校验**

- `ctx.tool.hook("execute.before", ...)` 先执行 `evaluateToolGuard`，再执行原有 `evaluateSandboxToolHook`。`evaluateToolGuard` 对 12 个 `team_*` 工具（支持 `event.tool` 与 `event.info.name`）检查根会话模式：关闭时直接抛中文错误“当前根会话已关闭「团队」模式，团队工具不可用；请在根会话打开「团队」开关后重试（子会话继承根会话设置）”；非团队工具不拦截，开启时继续交给沙箱 hook。
- 引擎 `createTeam` 在确认顶层会话后再次调用 `assertTeamModeEnabled`，模式关闭时抛错拒绝，即使绕过工具/插件 hook 或直接调用内部入口也不能建团。
- 模式关闭只影响 `team_*` 工具的可见性与调用；permission hook、沙箱 permission allowlist 与沙箱 execute.before 行为不变。团队模式不是安全沙箱或权限边界，不限制非团队工具。

## 4. 模型工具（12 个）

工具通过 `ctx.tool.transform` 全局注册（`options: { codemode: false }`）；每次模型请求由 session hooks 按根会话团队模式过滤 `event.tools`：关闭时移除全部 12 个 `team_*`，开启时保留。具体调用权限仍由引擎身份/阶段/模式校验（`createTeam` 另做模式二次校验）。启用沙箱的成员因权限 allowlist 与 execute.before hook 只能调用只读/团队工具和条件允许的编辑工具。

| 工具 | 调用方 | 职责与关键约束 |
| --- | --- | --- |
| `team_create` | 仅顶层主会话 | 创建并绑定团队。根会话团队模式关闭时拒绝（`createTeam` 二次校验）；子会话或已有团队的会话会被拒绝；每个顶层根会话始终只能复用一个团队。根会话默认开启模式且尚无团队时，系统指引提示模型对需要实际执行/交付的任务自动调用本工具并立即提交计划，无需用户手动要求；简单问答可直接回答。参数：`title`、`brief`、`acceptanceCriteria`（至少 1 条）、可选 `template`、`risk`、`concurrency`（1-8）、`maxRetries`（0-5）。并发取 `min(模板/入参, 全局 maxConcurrency)`，锁定创建时的模板、并行写入与沙箱配置。启用沙箱但 hook/后端不可用时拒绝创建（fail-closed）。 |
| `team_propose_plan` | 仅团队负责人会话 | 提交或重新提交计划。仅 `team.status === "planning"` 时可调用；计划包含 `summary` 与 1-80 个任务，整体替换旧任务并生成新 `planRevision`。校验任务 ID、角色归属、验收标准、依赖引用与环、实现/审查独立性、`writeScopes` 合法性和证据类型。 |
| `team_add_task` | 仅团队负责人会话 | 在同一根会话的已批准计划团队中追加一个任务，用于处理退回、补充遗漏或交付后继续新需求。`awaiting_acceptance` 与 `completed` 会归档上一份 `finalReport` 到 `finalReports`（上限 10）并重新激活同一团队（serial 直接 `active` 追加；parallel 要求工作区干净并预检后基于当前 HEAD 重建集成分支/工作树，工作区不干净返回可执行中文错误）；`cancelled` 拒绝且不可复活；非重开场景下并行 `apply_failed`/`pending_apply` 拒绝。重开后清除当前 `finalReport`/验收状态与 `approvals.final`/`completedAt`/`dispatchPaused`，保留全部历史任务/证据/verdict；新任务初始为 `pending`，随后遵守 `autoDispatch`/并发/依赖/门禁；依赖不能引用已取消任务。可选 `supersedes`（旧任务 ID 数组）在同一事务内原子取消这些旧任务并记录 `supersededBy`（仅 `blocked`/`pending`/`rework`；遇已完成下游拒绝、未完成下游须一并列入；新任务 `blockedBy` 不能引用被替代任务）。没有任务总数上限。详见 4.4、4.5。 |
| `team_cancel_task` | 仅团队负责人会话 | 软取消任务（`taskID` 必填，可选 `reason`、`cascade`、`expectedRevision`）。`done` 拒绝；`cancelled` 幂等成功。存在未完成下游时须传 `cascade: true` 一并取消，否则拒绝并返回 `affectedTaskIDs`；存在已完成下游时拒绝。退休 owner/reviewer 席位、清理并行审查快照、写入 `cancelReason`/`cancelAt` 并保留任务对象、证据、verdict 与工作树路径（不物理删除）。返回 `{ ok, team, cancelledTaskIDs, message }`（拒绝时含 `affectedTaskIDs`）。取消不可逆。 |
| `team_retry_task` | 仅团队负责人会话 | 重试 `blocked` 任务（`taskID` 必填）。仅 `blocked` 任务可重试；合并冲突任务先校验冲突文件是否都在 `writeScopes` 内，并行审查阶段阻塞会清理旧审查快照并重新派发独立审查；其他任务恢复为 `rework`（有 owner）或 `pending`（无 owner）并递增 `retryCount`（无上限）。返回 `{ ok, team, message }`；非根会话/非 blocked 任务返回 `{ ok: false, error }`。详见 4.5。 |
| `team_finalize` | 仅团队负责人会话 | 提交最终报告（`summary`、`acceptance` 映射、`residualRisks`、可选 `changedFiles`）。要求计划已批准、非取消/完成、全部任务已解决（`done`/`cancelled`）且**至少一个 `done`**，并行团队必须已成功回写。`acceptance` 至少 1 条，`met: false`/`status: "not_met"` 拒绝；`taskIDs` 不能引用不存在或已取消的任务。全部取消时拒绝提交。成功后进入 `awaiting_acceptance`。 |
| `team_status` | 负责人或团队成员 | 查看当前会话所属团队的状态摘要（计划、并发、暂停及原因、沙箱状态、任务、证据计数、依赖、阻塞、assignmentRound、取消原因、最近审查意见、最终报告等）。摘要末尾列出 `toSessionID` 等于当前会话的最近至多 5 条消息及投递状态。 |
| `team_message` | 负责人或团队成员（已退休/取消成员拒绝） | 发送团队消息。输入：`text`（必填，trim 后 1-2000 字）、`to`（可选，默认 `"lead"`；支持 `"lead"`、`"owner:<任务ID>"`、`"reviewer:<任务ID>"`）、`teamID`（可选，防串）。负责人可发给任意可解析目标；普通成员仅可发给负责人或同一任务（同 `taskID`）的 owner/reviewer；不能发给自己。发送时验证收件人绑定/活跃阶段（lead 始终有效；owner/reviewer 必须是有效在职成员、任务未取消且仍为当前席位；owner 含 blocked 当前绑定，reviewer 含 review 或 blocked review 阶段）；终态团队拒绝。消息写入 `team.messages`（最多 200 条）并立即尝试投递；失败保留待重试，收件人退休/失效时停止投递。 |
| `team_submit_result` | 仅当前任务的实现者会话 | 提交 `summary` 与 `evidence`。任务必须处于 `in_progress` 或 `rework`；证据至少 1 条、最多 24 条、无 `failed`、覆盖任务 `requiredEvidence`。并行写任务在此阶段自动提交工作树改动、校验范围与合并预检，并冻结 `headCommit`；随后任务进入 `review`，引擎自动派发审查（自动派发开启时）。 |
| `team_record_verdict` | 仅任务指定的独立审查者会话 | 提交 `decision`（`pass`/`fail`）、`summary`、`findings` 与 `evidence`。审查者角色须与任务 `reviewerRole` 一致且不能等于实现者角色；任务必须处于 `review`；证据只能为 `review`/`test`/`diff`/`note` 且不得为 `failed`。`pass` 需至少一条 `kind: "review"` 证据并复核实现者 `requiredEvidence`；`fail` 必须至少一条可执行 `findings`。并行审查快照须 HEAD 等于冻结提交且工作树干净。 |
| `team_report_blocker` | 当前任务实现者或审查者 | 报告无法继续的阻塞原因。任务须处于 `in_progress`/`rework`/`review`，记录 `blockedStage` 并阻塞任务、通知负责人一次，然后尝试继续派发其他可推进任务。 |
| `team_exec` | 仅启用沙箱团队的在职活跃成员（实现者/审查者对应活跃阶段） | 在 macOS Seatbelt 沙箱内执行命令（`/bin/sh -c`，非交互）。输入：`command`（必填，trim 非空、最多 20000 字符）、`timeoutMs`（可选整数 1000..600000，默认 120000）。每次独立，无持久 shell/后台；默认拒网。**读放开（可读 `.env`、HOME、系统可读文件），仅限制写入与网络**；只读任务/审查者仅 tmp 与 `/dev/null` 可写；写任务只允许任务工作树（并行）或 `writeScopes` 解析后的绝对路径（串行）。返回结构化 `exitCode/signal/timedOut/cancelled/mode/backend/stdout/stderr/stdoutTruncated/stderrTruncated`；非零退出码正常返回，供证据引用；未启用沙箱、成员退休/任务取消、hook/后端不可用或参数错误明确报错（`SANDBOX_UNAVAILABLE` 等），绝不裸跑。 |

### 4.1 任务输入与证据规则

- 任务 ID：`^[a-z0-9][a-z0-9_-]{0,31}$`，团队内唯一；`blockedBy` 只能引用已有/计划内任务，不能自依赖，不能成环，不能引用已取消任务；全图 DAG 校验。
- `acceptanceCriteria` 至少 1 条（最多 12 条）；`blockedBy` 最多 32 项；`writeScopes` 最多 24 项；任务 `maxRetries` 取 0-5，省略时取团队默认值。
- `mode` 默认 `write`；`write` 模式必须提供非空 `writeScopes`；`read` 模式为只读/设计任务，不允许修改仓库文件。
- `requiredEvidence` 不含 `review`（由独立审查自动产生）；引擎按角色/模式补全：
  - `write` + `docs`：保证含 `doc`；
  - `write` + `architect`：若没有 `design`/`diff`/`typecheck`/`lint`/`build` 之一，补 `diff`；
  - `write` + 其他实现角色：若没有 `test`/`typecheck`/`lint`/`build`/`diff` 之一，补 `diff`；
  - `read` 且未指定：补 `note`。
- 证据元素字段：`kind`、`status`（`passed`/`failed`）、`summary` 必填；可选 `command`、`exitCode`、`paths`、`commit`、`url`、`by`。
- 对 `test`/`typecheck`/`lint`/`build` 四类可执行证据：`passed` 必须提供真实 `command` 且 `exitCode === 0`；`failed` 必须提供非 0 的整数 `exitCode` 且带 `command`。`submitResult` 和 `recordVerdict` 均拒绝包含 `failed` 的证据数组（失败时要求修复后重提或报告阻塞）。
- **证据是模型自报的文本与结构化字段**：引擎只校验形状、类型、必需类型和退出码，不执行证据中的命令，也不独立验证证据真实性；`team_exec` 的结果可供模型据实填写，但引擎不会强制或用它自动生成证据。

### 4.2 团队消息规则

- `sendMessage`（`team_message` 引擎入口）：会话必须属于某团队且 `teamID`（若传入）匹配；团队不能为 `cancelled`/`completed`；若是成员，其状态不能为 `cancelled` 且不能已退休。负责人（根会话）可解析任意目标；普通成员必须能查到成员记录，且目标为 `lead` 或与自身成员记录 `taskID` 相同的任务目标。
- 目标解析：`lead` → 根会话，`toRole=lead`；`owner:<任务ID>` → 当前 `task.ownerSessionID`（未派发时报“当前没有实现者”）；`reviewer:<任务ID>` → 当前 `task.reviewerSessionID`（无审查者时报“当前没有独立审查者”）。`to` 为空/省略时取 `lead`；其他格式、未知任务或给自己发送均报错。非 lead 目标写入前经 `messageRecipientError` 校验收件人：成员须存在且非 `cancelled`/非 `retiredAt`；任务须存在且非 `cancelled`；reviewer 须 `phase="review"`、`task.reviewerSessionID === toSessionID` 且任务为 `review` 或 `blocked && blockedStage === "review"`；owner 须 `task.ownerSessionID === toSessionID` 且任务非 `done`/`cancelled`（含 `in_progress`/`rework`/`review`/`blocked`）；否则发送失败且不写入消息。
- 消息记录：`id`、`fromSessionID`、`fromRole`、`fromTaskID`、`fromPhase`、`toSessionID`、`toRole`、`toTaskID`、`toPhase`、`text`、`createdAt`、`attempts`、`deliveredAt`、`stoppedAt`、`stoppedReason`。追加到 `team.messages` 并保留最后 200 条；写入活动 `team.message`，递增团队 `revision`。
- 投递与停止：调用时立即尝试 `safePrompt` 发给目标会话并递增 `attempts`；成功写入 `deliveredAt`，失败保留并返回“已入队，稍后重试投递”。成员被退休（取消任务、改派、团队取消等触发 `retireMember`）时，`stopPendingMessagesForSession` 立即把发给该会话且未投递的消息标 `stoppedAt`、`stoppedReason`（如“收件人已退休”）。后续 reconcile 的 `flushTeamMessages` 对非终态团队跳过已投递/已停止消息与 `attempts >= 3` 的消息，重试前再次调用 `messageRecipientError`；收件人已失效则标记 `stoppedAt`、`stoppedReason="收件人已退休或不再负责该任务"`（不调用 prompt、不增加 attempts），有效时最多每次尝试 5 条。终态团队不重试未投递消息，也不清空 `messages`。
- 投递状态标签（`team_status` 与 GUI 共用同一优先级）：`deliveredAt` 存在 → `已投递`；`stoppedAt` 存在 → `已停止`；无 `deliveredAt`/`stoppedAt` 且团队为 `cancelled`/`completed` → `已停止`；无停止且 `attempts >= 3` → `投递失败`；其余 → `未投递`（GUI 显示「待投递」且仍可重试）。
- 工具返回 `{ ok, messageID, delivered, to, toSessionID, toRole, toTaskID, message }`；`team_status` 读取当前会话作为接收方的消息并输出 `[已投递|已停止|投递失败|未投递] 时间 来自 角色（任务 ID）：正文前 200 字`。GUI 对“已停止”消息在可用时显示截断的停止原因（`stoppedReason`）。
- `workerPrompt` 与 `reviewerPrompt` 均提示：需求不清或需与负责人/同任务成员确认时调用 `team_message`，不要因此直接阻塞，只有确实无法继续时才调用 `team_report_blocker`。消息不会改变任务归属/状态，也不会触发派发。

### 4.3 `team_exec` 工具契约

- 工具定义带 `options: { codemode: false, permission: "team_exec" }`；执行前如宿主提供 `ctx.permission.assert`，会对当前会话调用 `permission.assert({ action: "team_exec", resources: [command], metadata: { timeoutMs } })`。
- 执行结果内容包含 `exitCode=...`、`signal=...`、`timedOut=...`、`cancelled=...`、`mode=...`、`backend=...`、`stdoutTruncated=...`、`stderrTruncated=...`、`stdout:`、`stderr:`，并以工具 `metadata` 暴露 `exitCode/signal/timedOut/cancelled/stdoutTruncated/stderrTruncated/mode/backend`。`exitCode` 可为整数或 `null`（被信号终止/无退出码），`signal` 为信号名或 `null`。
- 非零退出码、超时（`timedOut: true`）与取消（`cancelled: true`）在命令启动并正常回收后都作为正常结构化结果返回（不抛工具错误），并附带提示文本；只有参数、权限、沙箱未启用/后端/hook 不可用、profile 构建或启动失败、终止宽限后仍未回收（`SANDBOX_EXEC_FAILED`）等才抛错返回错误字符串。
- 输入校验：`command.trim()` 非空且长度 ≤ 20000；`timeoutMs` 为整数时 clamp 到 1000..600000，否则使用默认 120000。成员/任务/阶段校验见 7.4。

### 4.4 同会话同一团队：`team_add_task` 重新激活

根会话始终只对应一个团队；需要继续交付时不再新建团队，而是在**同一团队**追加重开：

- **允许重开的状态**：`awaiting_acceptance`（人类尚未验收，负责人追加遗漏任务）与 `completed`（已验收后继续新需求）。`cancelled` 仍为终态，`addTask` 直接报错“团队已取消，取消是终态，不能追加任务”；`planning`/`active`/`blocked`/`integration_ready` 维持原有“追加任务”行为（需 `planStatus === "approved"`）。
- **归档与保留**：重开时把当前 `finalReport` 深拷贝并写入 `finalReports` 尾部（每条附加 `archivedAt`，超过 10 条截断最旧；`normalizeStoredTeam` 加载时也归一化上限 10），清空当前 `finalReport`、`approvals.final`、`completedAt`、`metrics.completedAt`，重置 `dispatchPaused/pausedAt/pauseReason`，团队置 `active` 并写 `team.reopened` 活动。所有历史任务、证据、verdict、`finalReports` 保留；不会清空或重开已 `done` 的旧任务。`rejectFinal` 不归档（只清当前报告回到 `active`）。
- **输入校验与原子性**：新任务先复用 `validateTaskGraph`、角色/证据/scope 与 DAG 校验，校验失败或并行预检/清理失败时不会进入重开流程、原团队状态与报告保持不变；并发 `team_add_task` 在引擎 `exclusive` 锁内串行，最终报告只归档一次。
- **串行模式**：直接 `status = "active"` 追加新任务，不改动主工作区旧文件，旧任务保持原状态；新任务按现有 `autoDispatch`、并发上限、依赖、人工门禁与写入范围锁派发（`autoDispatch=false` 时保持 `pending`，直到 `dispatchNow` 或重新开启自动派发）。
- **并行模式**：重开成为 `active` 前必须通过 `validateParallelRepo` 预检（工作区必须干净、含未跟踪文件；仓库根/相对目录须与团队记录一致，否则报错），随后 `purgeParallelArtifacts` best-effort 移除本团队旧 worktree（`retainedWork`、当前/历史成员与任务/审查/集成路径）并删除 `agent-team/<teamID>/` 下全部分支（含旧版本残留分支），再把 `baseCommit/baseRef` 更新为当前 HEAD/分支、`integrationHead/appliedHead` 设为当前 `baseCommit`、`integrationState = "pending"`、清理 `applyError`/`integrationWorktreePath`/`retainedWork` 与旧任务的 worktree 路径字段，并基于当前 HEAD 重新创建集成分支与集成工作树（`ensureParallelIntegration`）。若清理后仍有残留 worktree 或分支，返回可执行中文错误（提示残留数量并请处理占用或手动清理后重试）；此时团队状态尚未改写，但清理过程为 best-effort，失败前可能已移除部分旧工作树/分支。新的写任务工作树以当前 HEAD 为基线，后续回写从当前 `appliedHead` 继续增量应用。
- **返回值与工具描述**：成功返回 `{ ok: true, team, reopened: true, message: "任务 <id> 已追加并等待派发。" }`（普通追加 `reopened: false`；带 `supersedes` 时额外返回 `supersededTaskIDs` 并在消息中列出被替代取消的任务）；`team_add_task` 工具描述、`team_create` 的 leadWorkflow 说明与系统指引均明确“同一会话复用同一团队、不要重复 `team_create`”。
- **相关守卫**：`completed`/`cancelled` 团队仍拒绝生命周期 RPC（暂停/恢复/取消任务/编辑/改派/取消团队等，见 5.3）；`acceptFinal`、`cleanupRetained`、`deleteTeam` 等终态语义保持不变；`finalize` 与 `retryApply` 仍要求全部任务已解决且至少一个 `done`，重开后旧 `done` 任务仍算交付物但新任务未解决前不能提交报告或回写。

### 4.5 `team_add_task(supersedes)` 与任务取消/重试

- **原子替代（`supersedes`）**：`addTask` 接受 `{ task, supersedes }`。新任务先按既有 `validateTaskGraph`、角色/证据/scope 与 DAG 校验；`supersedes` 仅允许引用 `blocked`/`pending`/`rework` 任务，`done`/`in_progress`/`review`/`cancelled` 与不存在 ID 直接拒绝。被替代任务的下游闭包中若存在 `done` 任务则拒绝；存在未完成下游（`pending`/`rework`/`blocked`/`in_progress`/`review`）时必须由调用方把这些下游也全部列入 `supersedes`，不静默级联；新任务的 `blockedBy` 不能引用被替代任务。
- **同一事务内提交**：校验与并行重开预检通过后，在 `exclusive` 事务内把被替代任务标为 `cancelled`（`cancelReason="被新任务 <id> 替代"`、`cancelAt`、`supersededBy=<新任务 ID>`，清 `mergeConflict` 与阻塞字段）、退休 owner/reviewer 席位（`retiredReason` 同上；并行任务清理审查快照但保留任务/工作树路径与分支供审计与终态清理）、追加新任务并只调用一次 `commit`/emit（事件 reason 为 `task.added`，活动文本包含替代信息，另写一条 `task.cancelled` 审计活动）；不会因中间态触发 `afterAllDone`/`integration_ready`。
- **取消（`team_cancel_task` → `cancelTask`）**：底层语义见 5.3「取消任务」；工具要求根会话并做 `expectedRevision` 校验，`ok:false` 时输出 `错误：...` 与受影响任务列表，`cascade` 未开启时提示可传 `cascade=true`。任务不物理删除，取消不可逆。
- **重试（`team_retry_task` → `retryTask`）**：工具层要求根会话（`retryTask` 使用 `rootTeam` 校验，成员/其他会话返回“只有团队根会话可以执行该操作”），仅 `blocked` 任务可重试；合并冲突校验 `conflictFiles` 是否都在 `writeScopes` 内，并行审查阻塞清理旧审查快照并重新派发独立审查，其他任务恢复为 `rework`（有 owner）或 `pending`（无 owner），`retryCount` 递增且无次数上限。成功后按 `autoDispatch` 派发或 `afterAllDone`。

## 5. 标准工作流

### 5.1 串行模式（默认，`parallelWrites=false`）

1. **创建团队**：根会话团队模式默认开启，模型按系统指引对需要实际执行/交付的任务自动调用 `team_create`（简单问答可直接回答），团队处于 `planning`、`planStatus: "draft"`；模式关闭时 `team_create` 被硬拦截。沙箱若启用则创建前校验就绪（fail-closed）。
2. **提交计划**：负责人调用 `team_propose_plan`；计划进入 `awaiting_approval`，等待人类在面板/看板批准。
3. **人工审批**：人类批准 → `planStatus: "approved"`、`status: "active"`，自动派发（若 `autoDispatch=true` 且未暂停）或手动 `dispatchNow`；批准后若计划任务已全部解决（如规划阶段被 `cancelTask` 全部取消），无论 `autoDispatch` 开关都会调用 `afterAllDone` 使团队收敛为 `blocked/no_deliverable`（不重复产生活动），正常 pending 计划仍保持 active 并按设置派发；人类退回 → `planStatus: "rejected"`、回到 `planning`，负责人收到修订提示并重新提交。
4. **派发执行**：引擎按优先级选择任务：先 `rework`，再 `pending`，然后处理 `review` 审查派发；执行槽位 `in_progress + review` 达到团队并发上限后不再启动新的开始/返工任务，但审查仍可派发（审查任务本身已占槽位）。依赖必须全部 `done`；需门禁任务必须已由人类批准；`write` 任务之间满足写入范围不冲突；`dispatchPaused` 时整个 `dispatch` 早退不派发任何新阶段。沙箱不可用且团队启用沙箱时，待派发/返工/待审查任务被标记 `blockedKind: "sandbox_unavailable"` 并阻塞。
5. **成员在主工作区工作**：实现者子会话在团队工作目录（主工作区）中按任务说明和 `writeScopes` 修改文件，完成后调用 `team_submit_result`，任务进入 `review`。执行或审查过程中，成员可用 `team_message` 询问负责人或同任务席位；启用沙箱时通过 `team_exec` 运行命令。发给已退休/失效收件人的新消息会被拒绝；单任务取消/改派等经 `retireMember` 退休席位时，发给旧席位的在途未投递消息标记“已停止”并记录原因，reconcile 重试前也会再次校验收件人；团队终态则停止重试未投递消息。
6. **独立审查**：引擎创建只读审查者会话，提供任务、验收标准、实现者摘要与证据；审查者检查真实代码并调用 `team_record_verdict`。
   - `pass`：任务变为 `done`；若全部任务已解决且有可交付任务，团队进入 `integration_ready` 并通知负责人。
   - `fail`：`reworkCount` 加 1，任务退回原实现者进入 `rework`；当 `reworkCount > maxRetries` 时任务变为 `blocked`，通知负责人。
7. **阻塞与恢复**：会话执行失败/中断/被删除、成员主动报告阻塞、提示发送失败、返工次数耗尽、并行合并失败、沙箱不可用等都会使任务 `blocked`；没有在途且无可派发任务时团队变为 `blocked`。人类可对阻塞任务调用 `retryTask`（并行审查阶段阻塞会先清理旧审查快照并重新派发审查；合并冲突进入返工；其他情况恢复为 `rework` 或 `pending`）。
8. **最终报告**：负责人检查整体交付并调用 `team_finalize`；要求全部任务已解决且至少一个 `done`，`acceptance` 映射不含未满足项且 `taskIDs` 不引用已取消任务，团队进入 `awaiting_acceptance`。
9. **人工最终验收**：人类「接受交付」→ `completed`，引擎进入终态清理；「退回返工」→ 清除 `finalReport`、团队回到 `active`，负责人收到反馈后可追加任务或重新提交报告。`awaiting_acceptance` 或 `completed` 状态下，负责人也可按需用 `team_add_task` 在同一团队追加任务：归档上一份最终报告、清空当前验收状态并重新激活为 `active`（详见 4.4）。终态团队可由根会话在面板/看板/输入框胶囊中「清理保留工作树」或「删除团队记录」（规则见 [6.5](#65-清理取消删除与保留现场) 与 [8.3](#83-gui-能力guiinitts)）。全部任务被取消时团队停在 `blocked`、没有交付物，不能进入最终验收；`cancelled` 为不可复活终态。

> 串行模式下成员直接修改主工作区，没有 worktree 隔离，也没有自动回滚或清理；失败、退回、取消或改派旧实现者都不会自动撤销已写入的文件。

### 5.2 并行写入流程（`parallelWrites=true`）

创建团队时会记录 `repoRoot`、`relativeDir`、`baseCommit`、`baseRef`、`integrationBranch`、`integrationWorktreePath`、`integrationHead`、`appliedHead`、`integrationState`（`pending` → `applied` / `apply_failed`）等字段。计划批准时重新校验仓库并确保集成分支/工作树存在。

1. **任务派发**：`write` 任务获得独立工作树 `tasks/<taskID>` 和任务分支 `agent-team/<teamID>/tasks/<taskID>`（基线为当前 `integrationHead` 或 `baseCommit`）；`read` 任务获得基于当前 `integrationHead` 的 detached 只读快照。改派后的新一轮写任务使用 `tasks/<taskID>-a<round>` 与 `agent-team/<teamID>/tasks/<taskID>-a<round>`（见 5.3）。成员会话被迁移到对应工作树。
2. **实现与提交**：实现者在工作树内修改文件并运行验证，调用 `team_submit_result`。引擎：
   - 自动暂存并提交工作树内未提交改动（`git commit --no-verify`，禁用 hooks / 签名）；
   - 校验改动路径全部在 `writeScopes` 内、无禁止路径、无越界符号链接、无自定义 merge/filter 属性（如 LFS）；
   - 冻结任务 `headCommit` 并做与集成分支的合并预检。若预检冲突，工具返回错误，任务保持在 `in_progress`/`rework`，实现者需按提示解决冲突后重新提交（沙箱启用且 `sandboxGitWrites=off` 时提示改为报告阻塞，而不是尝试裸 Git）。
3. **独立审查快照**：审查派发时创建 detached 工作树 `reviews/<taskID>-r<round>`，检出冻结的 `headCommit`；审查者会话迁移到该目录。审查者调用 `team_record_verdict` 前，引擎校验审查工作树 HEAD 仍等于 `headCommit` 且工作树保持干净（无未提交改动），被修改或切换会拒绝结论。`retryTask` 在并行 `blockedStage === "review"` 分支会先 `cleanupReviewWorktree` 清理旧快照（仅在目录不存在时清空 `task.reviewWorktreePath`），再重新派发新审查轮次。
4. **审查结论**：
   - `fail`：清理审查工作树，任务返工，原任务工作树与分支保留供修复后重提；
   - `pass`（`write` 任务）：将冻结提交以 `--no-ff` 合入团队集成分支（禁用 hooks、强制 ort 策略、禁用 rename），成功后将任务置为 `done`；若合并冲突或合并失败，清理审查工作树、将任务置为 `blocked`（`merge_conflict` / `integration_error`），通知负责人并保留集成分支现状。`merge_conflict` 的冲突文件若超出任务 `writeScopes`，`retryTask` 会拒绝并提示人工处理。
   - `pass`（`read` 任务）：清理审查快照，任务完成。
5. **自动回写主工作区**：全部任务解决（`done`/`cancelled`）且至少一个 `done` 后，引擎在 `afterAllDone` 中自动执行三方树合并，把集成分支相对 `appliedHead` 的变更应用到主工作区工作树（不提交、不动真实 index，详见第 6 节）。若全部任务被取消、没有交付物，则不回写，团队进入 `blocked`（`team.no_deliverable`）。
   - 成功：`integrationState = "applied"`、`appliedHead = integrationHead`，团队进入 `integration_ready`，负责人收到集成检查提示。
   - 失败：`integrationState = "apply_failed"`、记录 `applyError`、团队 `blocked` 并通知负责人；GUI 显示「重试回写」，人类/负责人可通过 `retryApply` 重试（要求全部任务已解决且至少一个 `done`）。
6. **负责人汇总与最终验收**：负责人调用 `team_finalize` → `awaiting_acceptance`；人类接受后 `completed`，引擎执行终态清理（评估成员清理状态、迁移成员会话、删除工作树与分支，并以**实际残留**写入或清除 `retainedWork`，见 6.5）；仍可由根会话在终态继续 `cleanupRetained`。人类退回则回到 `active`，**不回滚主工作区已有改动**。`awaiting_acceptance` 或 `completed` 时也可用 `team_add_task` 追加任务重新激活同一团队（4.4）：并行重开会先要求仓库干净、清理旧工作树/分支，并以当前 HEAD 重建集成分支/工作树（之后增量回写从新的 `appliedHead` 开始）；串行则直接追加，旧已应用改动保留在主工作区。
7. **沙箱与合并冲突**：启用沙箱时，并行写任务默认 `sandboxGitWrites=off`，提示词明确要求在提交冲突/合并冲突时调用 `team_report_blocker` 由负责人或人工处理，禁止尝试绕过沙箱执行 `git merge`/`commit`。只有**并行写入团队**（`parallelWrites=true`）的有效模式为 `workspace-write` 且 `sandboxGitWrites=narrow` 时，提示才通过 `team_exec` 在当前任务工作树执行 `git merge`/`commit`；在 read 任务、审查者或 `read-only` 模式下提示词实际打印 `git 写：off`（不显示 narrow）并走 blocker 路径。启用沙箱且串行/非并行团队设置 `narrow` 会在创建团队时直接被拒绝（见 7.4）。

### 5.3 任务生命周期操作（Phase 1）

生命周期 RPC 均要求调用者 `sessionID` 是团队根会话且团队非终态（完成/取消均拒绝；`completed` 团队如需继续工作应通过 `team_add_task` 重新激活，见 4.4），支持可选 `expectedRevision` 乐观并发检查（不匹配返回 `{ok:false,error:"状态已更新，请刷新后再试",conflict:true,team}`）；成员/其他会话返回“只有团队根会话可以执行该操作”。GUI 的团队操作统一使用根会话 ID。

**派发暂停/恢复（`pauseTeam` / `resumeTeam`）**

- `pauseTeam`：设置 `dispatchPaused=true`、`pausedAt`、`pauseReason`（`reason` 默认“人类暂停派发”），写活动 `team.paused`；重复暂停幂等返回“团队已处于暂停派发状态”。
- 暂停语义为 **dispatch drain pause**：只阻止派发新阶段（`pending` 启动、`rework` 返工、`review` 审查派发）；**不中断**在途成员/进程，不阻止提交、审查、门禁审批、`team_finalize`/人工验收、并行回写与清理等流程。`dispatch` 在 `dispatchPaused` 时直接返回；`dispatchNow` 暂停时返回“团队已暂停派发，请先恢复”。
- 暂停期间 reconcile 仍读取成员 busy/状态更新（running/idle 等），但**跳过静置提醒和静置自动阻塞**；真实的执行失败/中断/删除事件仍会被处理并阻塞任务。
- `resumeTeam`：清除 `dispatchPaused/pausedAt/pauseReason`，为仍活跃的 owner（in_progress/rework）与 reviewer（review）成员重置 `idleSince`、`promptedAt=now`、`stallReminders=0`，写活动 `team.resumed`；若 `autoDispatch=true` 且团队 `active`，立即 `dispatch + afterAllDone`。重复恢复幂等返回“团队当前没有暂停派发”。

**编辑任务（`editTask`）**

- 仅对 **pristine pending** 任务有效，即同时满足：`status === "pending"`、无 `ownerSessionID`/`reviewerSessionID`、无 `authorMemberID`/`reviewerMemberID`、无 `worktreePath`/`worktreeBranch`/`reviewWorktreePath`、无 `headCommit`、`evidence` 与 `verdicts` 为空、`attempts === 0`、无 `startedAt`/`submittedAt`。已派发/执行过/阻塞/完成/取消的任务拒绝，提示改派或取消后新建任务。
- 输入 `patch` 必须是非数组对象，仅允许字段：`title`、`description`、`acceptanceCriteria`、`requiredEvidence`、`writeScopes`、`role`、`reviewerRole`、`risk`、`requiresApproval`、`maxRetries`、`blockedBy`；未知字段（包括 id、mode、运行时/锁字段等）直接拒绝。`maxRetries` 必须是 0-5 整数。生效的 `risk` 为 `high`（patch 指定或任务当前已是 high）且显式 `requiresApproval: false` 时拒绝。
- 复用计划校验：`normalizeTaskDraft`（角色属于模板、实现/审查独立、证据类型与自动补全、writeScopes 安全校验）、并行团队 `relativeDir` 仅重新归一化一次（先从当前 scoped 形式还原再到新 scope）、全图 `validateDependencyGraph`（引用存在、自依赖/环/已取消依赖均拒）。未提供字段沿用当前值（`requiresApproval` 在把 risk 调高且未显式提供时按需要审批处理，不继承旧豁免）。
- 应用变更后：若 `draft.requiresApproval` 为真则 `gateApproved=false`，否则 `gateApproved=true`（`gateApprovedAt` 清空）；`ownerRole = role`；写入 `editHistory`（最多 50 条：时间、原因、changedFields 与截断预览 before/after）；提交 `task.edited` 活动。无字段变化时返回“没有变化”且不写历史。自动派发开启且团队 active 时派发，否则 `afterAllDone`。

**取消任务（`cancelTask`）**

- 输入 `taskID`、可选 `reason`、`cascade`。`done` 拒绝（“已完成任务不能取消；Phase 1 不支持重开已完成任务”）；`cancelled` 幂等成功。沿 `blockedBy` 反向求传递下游闭包：
  - 任一包含 `done` 下游 → 拒绝并返回 `affectedTaskIDs`（已完成下游不允许被上游取消）；
  - 存在非取消下游且未传 `cascade: true` → 拒绝并返回 `affectedTaskIDs`（提示传 `cascade=true` 一并取消）；
  - `cascade: true` 时待取消集合为任务自身及全部非 `done`/非 `cancelled` 下游。
- 对每个待取消任务：退休 owner/reviewer 两个席位（interrupt + 退休字段，`retiredReason` 取取消原因；`retireMember` 同时把发给该席位的未投递消息标记 `stoppedAt`/`stoppedReason`="收件人已退休"）；并行清理审查快照（仅目录不存在才清字段）；任务置为 `cancelled`，写 `cancelReason`、`cancelAt`，清 `mergeConflict` 与阻塞字段；**保留**任务对象、标题/描述/验收、证据、verdict、assignment/edit 历史以及 worktree/分支路径（供审计与终态清理，不立即删除/回滚 worktree 或文件）。
- 调用 `prepareTeamForRetry`（团队 blocked 且非并行 `apply_failed` 时恢复 active）；提交 `task.cancelled` 活动；若自动派发开启且 active 则派发，随后 `afterAllDone`。返回 `{ ok, team, cancelledTaskIDs, message }`。

**改派任务（`reassignTask`）**

- 输入 `taskID`、`seat`（`"owner"` 或 `"reviewer"`）、可选 `role`（留空保持当前角色）、可选 `discardWip`、可选 `reason`。`done`/`cancelled` 与终态团队拒绝（“Phase 1 不支持重开”）。
- **改派 owner**：
  - 仅当 `pending` 且 `ownerSessionID`/`reviewerSessionID` 都为空时（无 live owner）：校验新 `role`（合法、属于模板、可实现、不等于当前 reviewerRole）、按需补全 `requiredEvidence`；`role/ownerRole/requiredEvidence` 更新，`assignmentRound+1`，写 `assignmentHistory`（action `role_updated`），不创建/中断会话；`prepareTeamForRetry` 后派发或 `afterAllDone`。
  - 已有执行会话/工作树时：并行旧写任务工作树存在时，若未传 `discardWip: true` 且工作树不干净 → 拒绝并提示“旧任务工作树存在未提交改动…或显式传 discardWip=true”；显式 `discardWip: true` 会 `removeWorktree` 移除旧工作树（移除失败返回错误），但旧分支保留在历史，待终态清理。**串行模式不会回滚或删除主工作区旧文件**。
  - 计算 `newRound = assignmentRound+1`；并行写任务新工作树为 `tasks/<taskID>-a<newRound>`、分支 `agent-team/<teamID>/tasks/<taskID>-a<newRound>`、基线为当前 `integrationHead || baseCommit`；并行读任务/串行任务清空任务上的 worktree 字段。
  - 将旧一轮成员、角色、证据、提交摘要/时间、`headCommit`、`changedFiles`、旧 worktree/branch/base、`worktreeRemoved`、`reviewWorktreePath`/`reviewWorktreeRemoved`、`discardedWip` 归档进 `assignmentHistory`（最多 50 条）；退休 owner 与 reviewer 两席位（interrupt，并行活跃旧成员 best-effort 迁回团队目录；`retireMember` 将发给旧席位的未投递消息标记 `stoppedAt`/`stoppedReason`="收件人已退休"），并行清理旧审查快照。
  - 重置任务：`assignmentRound=newRound`、`role/ownerRole=newRole`、`requiredEvidence`、`evidence=[]`、`submissionSummary=""`、`submittedAt/headCommit/changedFiles/mergeConflict/blocked*` 清空、`reviewRound=0`、`startedAt/completedAt/cycleTimeMs/firstPass` 清空、`ownerSessionID/authorMemberID/reviewerSessionID/reviewerMemberID` 清空、`status="pending"`、`attempts=0`、worktree 字段设为新一轮路径或空。**保留** `verdicts`、`reworkCount`、`retryCount`、`maxRetries` 等审计/计数（改派不能清零历史以绕过返工限制）。`prepareTeamForRetry` 后提交 `task.reassigned` 并派发/`afterAllDone`，等待全新成员会话。
- **改派 reviewer**：
  - 校验可选新 `reviewerRole`（合法、属于模板、可审查、不能等于当前 ownerRole）；未提供则保持原角色。
  - 当任务在 `review`，或 `blocked` 且 `blockedStage === "review"` 时：退休旧 reviewer（interrupt + 迁回主目录 best-effort；同时停止发给其的未投递消息），并行清理旧审查快照；清空 `reviewerSessionID/reviewerMemberID`；有传 role 则更新 `reviewerRole`；若原为 blocked review 则恢复 `status="review"` 并清 `mergeConflict`/阻塞字段（保持实现者提交、证据与 verdicts，不重开实现）；写 `assignmentHistory`，`prepareTeamForRetry` 后派发新审查轮次（`ensureReviewWorktreeFor` 使用下一 reviewRound，避免旧快照遗留）。
  - 其他未进入审查/无 live reviewer 的状态：仅校验/更新 `reviewerRole`、记录 `assignmentHistory`，不替换现有实现者会话，派发/`afterAllDone`；后续进入审查时使用新角色创建新审查者。
- Phase 1 **未实现**：重开单个 `done` 任务（任务级 reopen；团队级重新激活已由 `team_add_task` 支持，见 4.4）、硬删除单任务、成员自助 claim/release、任务级暂停/改派前人工审批等。

**依赖/交付/清理与取消的关系**

- `addTask`/`editTask` 写入的 `blockedBy` 不能引用 `cancelled` 任务；若任务依赖已取消/不存在，`afterAllDone` 将其计为失效依赖并使团队在无可推进任务时进入 `blocked`。
- 全部任务取消 → `afterAllDone` 将 active 团队置 `blocked` 并发送 `no-deliverable` 通知；即使任务在规划阶段已被全部取消，批准计划 `approvePlan` 后也会在 `autoDispatch` 开/关两种情况下调用 `afterAllDone` 收敛到 `blocked/no_deliverable`（不会重复写活动）。`finalize` 拒绝且 `acceptance[].taskIDs` 拒绝引用 cancelled；`retryApply` 要求全部解决且至少一个 `done`；并行 `cleanupRetained`/`deleteTeam` 与终态清理会遍历 `task.assignmentHistory` 中的旧 worktree/branch 路径。

## 6. 并行写入与 Git 要求

### 6.1 预检条件（`preflightParallelWrites`）

启用并行写入（`createTeam` 时）以及计划批准时会执行仓库预检；任一条件不满足即拒绝：

- 本机 `git` 可用且版本 `>= 2.38`；
- 团队工作目录存在、可访问、位于 Git 工作树内；不能是 bare 仓库或 shallow 仓库；仓库不是空仓库（HEAD 必须可解析为提交）；
- 主工作区必须处于某个分支上（不能 detached HEAD），且不能已经位于 `refs/heads/agent-team/` 下的团队工作树分支；
- 团队目录必须在仓库内；若团队目录是仓库子目录，该目录必须已存在于当前 HEAD 树中（受版本控制，不能是空目录或被忽略目录）；插件工作树目录（含 `/.opencode-agent-team` 或 `/agent-team-worktrees`）不能作为团队目录；
- 工作区干净：包括未跟踪文件在内没有任何未提交改动；
- 不存在进行中的 Git 操作（`MERGE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、rebase merge/apply、sequencer、BISECT_LOG）；
- 索引中无未合并冲突；
- 索引中不存在 `160000` 的 submodule/gitlink，也不存在 `.gitmodules` 文件（`git ls-files -s` 检查）；
- 同一仓库根目录同一时间只允许一个未结束（非 `completed`/`cancelled`）的并行写入团队；
- 计划批准时会重新校验，并要求仓库根目录与相对目录未变化；主工作区 HEAD/分支在回写时必须仍等于团队基线，否则回写失败；
- 并行团队在 `awaiting_acceptance`/`completed` 通过 `team_add_task` 重新激活时会再次执行同一预检：要求工作区干净（含未跟踪文件）且仓库根/相对目录未变化，否则拒绝并不修改团队状态；通过后清理本团队旧 worktree/分支并按当前 HEAD 重建集成分支与工作树（见 4.4）。

### 6.2 工作树、分支与布局

- 默认工作树根目录：`~/.local/share/opencode/agent-team-worktrees/<仓库路径哈希>/<teamID>/`（测试或嵌入场景可通过内部字段 `ctx.__teamWorktreeRoot` 覆盖；团队 ID 即根会话 ID）。
- 典型子目录：`integration/`（集成分支工作树）、`tasks/<taskID>/`（首次 assignment 写任务工作树）、`tasks/<taskID>-a<round>/`（改派后的新一轮 assignment 工作树）、`reviews/<taskID>-r<round>/`（detached 审查快照）。
- 分支命名：集成 `agent-team/<teamID>/integration`；任务 `agent-team/<teamID>/tasks/<taskID>`；改派轮次 `agent-team/<teamID>/tasks/<taskID>-a<round>`。并行团队重开时会清理本团队全部旧 worktree 与该命名空间下的旧分支（含残留分支），再按当前 HEAD 重新创建集成分支与工作树。
- 受管目录清理前会校验目标位于托管根内，并避免删除托管根自身；清理工作树会解锁并 `worktree remove --force`，必要时清理残留目录与 prune。
- 审查工作树清理（`cleanupReviewWorktree`）仅在目录已不存在时清空 `task.reviewWorktreePath`；删除失败会保留路径供后续重试。`retryTask` 在并行团队 `blockedStage === "review"` 分支、审查改派与最终清理都会先调用它，避免遗留 `reviews/<taskID>-rN`。
- Git 子进程统一重置环境（移除 `GIT_*` 变量、禁用交互提示与编辑器、禁用 hooks、签名、auto-gc、fsmonitor、submodule recurse 等），单次操作有超时与输出上限。
- 工作树只检出受版本控制文件；被 `.gitignore` 忽略的依赖或产物（如 `node_modules`）不会自动出现在工作树中，这是已知使用限制（需要项目自行准备或改用串行模式）。

### 6.3 `writeScopes` 归一化与路径安全

- 输入校验（任务归一化阶段）：去除前导 `./`；拒绝绝对路径、`~` 开头、盘符/Windows 反斜杠、通配符（`* ? [ ] { }`）、冒号、控制字符，以及空段、`.`、`..`、`.git` 段；写入任务必须非空。
- 并行团队若工作目录是仓库子目录（`relativeDir` 非空），任务 `writeScopes` 会统一加上 `relativeDir/` 前缀并调用 `normalizeScope`，转为仓库根相对路径；串行团队保持相对团队工作目录的路径。`editTask` 会先还原成团队目录相对形式再重新归一化，避免重复前缀。
- `pathInScopes`：路径不得为绝对路径或包含 `..`，必须等于某个 scope 或位于 `scope/` 前缀下；`scopesOverlap` 将前缀按小写比较用于冲突判断（保守处理大小写）。
- 提交和合并时额外检查：
  - 禁止路径：任何 `.git` 路径段、文件名为 `.gitmodules` 或 `.gitattributes`；
  - 符号链接逃逸：逐段检查路径及最终文件（相对工作树根目录），解析后不得越出工作树根；
  - Git 属性：拒绝自定义 merge driver（允许 `unspecified`/`unset`/`set`/`text`/`binary`/`union`，其余拒绝）；拒绝任何非 `unspecified`/`unset` 的 filter（如 LFS clean/smudge filter）；
  - 合并通过、回写也检查禁止路径、submodule/gitlink 和符号链接。
- 冲突/写入锁：状态为 `in_progress`、`review`、`rework` 的写任务，以及 `blocked` 且 `blockedKind === "merge_conflict"` 的写任务持有写入范围锁；其他写任务若 scope 前缀重叠则不得派发。串行团队另外限制同一时间只有一个 `in_progress` 写任务。`cancelled` 任务不持有锁。

### 6.4 提交、合并与三方回写

- **任务提交（`commitTaskWorktree`）**：要求当前分支精确等于任务分支、基线提交是 HEAD 祖先、无进行中 Git 操作、无未解决冲突；将所有 dirty 路径（含未跟踪文件）加入并提交；计算实际净改动路径并再次校验 scope、禁止路径、符号链接和属性；空改动会被拒绝。
- **合入集成（`mergeIntoIntegration`）**：要求集成工作树干净；若任务提交已是当前集成 HEAD 祖先则直接成功；否则先 `merge-tree` 预检，再以 `--no-ff` 合并。失败时尝试收集冲突文件并 `merge --abort`，返回 `merged:false` 由上层阻塞任务或记为集成错误。
- **回写主工作区（`applyIntegrationToWorkspace`）**：
  - 若 `appliedHead === targetHead` 直接成功；
  - 校验主工作区当前 HEAD 仍为 `baseCommit`、当前分支仍为 `baseRef`、无进行中 Git 操作、索引无未合并冲突；
  - 使用临时索引目录复制真实 index（不存在则从 HEAD 读入），在临时索引中 `git add -A` 计算主工作区当前树 `oursTree`；因此运行期间用户在主工作区的已跟踪未提交改动会参与三方合并，而不是被简单覆盖；
  - 以 `baseTree`（`appliedHead` 的树）、`oursTree` 与 `targetTree`（`integrationHead` 的树）执行 `git merge-tree --write-tree`；冲突则返回冲突文件并记录回写失败；
  - 校验合并结果的变更条目无 submodule/gitlink、无禁止路径、新增文件不会覆盖已存在的未跟踪/被忽略文件、写路径不经过越界符号链接、不删除目录；
  - 通过 `git restore --source=<mergedTree> --worktree` 分批写入工作树文件并删除应删除文件；
  - **不修改真实 index，不创建提交**；成功后主工作区表现为未提交的工作区改动，index 仍停留在基线。
- **失败处理**：回写失败会设置 `integrationState = "apply_failed"`、保存 `applyError`、将团队置为 `blocked` 并通知负责人一次。用户需修复主工作区（例如恢复被改动的分支/HEAD、解决冲突或删除阻碍新增文件的未跟踪文件）后调用 `retryApply`；成功后才允许 `team_finalize` / `acceptFinal`（且要求全部任务已解决、至少一个 `done`）。

### 6.5 清理、取消、删除与保留现场

- **成员清理状态（`member.cleanup`）**：`evaluateMemberCleanup` 对每个成员依次判断会话存在性、迁移结果与 worktree 实际存在性：
  - `session_moved`：会话存在且 `moveSessionSafely` 迁回 `team.directory` 成功；
  - `session_kept`：会话存在、迁移失败且其 worktree 实际存在——保留该 worktree，并在条件满足时保留占用的任务分支；
  - `session_missing`：会话不存在（`ctx.session.get` 失败或无结果）——不再保留其 worktree，清理该资源；
  - `session_no_worktree`：会话存在、迁移失败，但 worktree 实际不存在——无需保留。
- **最终接受（`acceptFinal`）**：并行团队变为 `completed` 后执行 `cleanupParallelTeam`：`prepareMemberCleanup` 逐成员更新 `cleanup` 并收集 `keptPaths`；删除未保留的审查工作树和任务工作树（`reviewWorktreePath` 仅在目录实际不存在时清空；`task.worktreePath` 等历史字段保留），对未保留的任务工作树删除任务分支（按 `headCommit`），清理 `team.retainedWork.worktrees` 与成员旧路径等遗留路径，删除集成工作树与集成分支。随后以 `pathExists` 计算实际残留 worktree（任务/审查/集成、`retainedWork` 与所有成员路径），以 `listTeamBranches` 计算 `agent-team/<teamID>/` 实际残留分支：**均为空则 `retainedWork = undefined`，否则写入 `{ worktrees, branches, lastCleanupAt }`**。因此即使没有成员迁移失败，分支删除失败等实际残留也会写入 `retainedWork`，`acceptFinal` 仍可继续在终态清理；清理异常只记录警告，不阻止团队变为 `completed`。
- **取消（`cancelTeam`）与根会话删除**：并行团队通过 `collectRetainedWork` 记录 `retainedWork = { worktrees, branches }`（工作树含任务、审查、集成及已有 `retainedWork` 路径；分支含任务、集成及已有 `retainedWork` 分支），**保留工作树与分支**，不自动删除；取消只中断成员、取消 `pending`/`rework`/`review`/`in_progress` 任务并写入活动记录。根会话删除取消团队时同样记录 `collectRetainedWork` 并 best-effort 中断成员会话，不自动清理（见 9.5）。
- **清理保留工作树（`cleanupRetained` RPC）**：仅团队**根会话**可调用（成员会话返回“只有团队根会话可以清理保留的工作区”）；仅并行写入团队且 `status` 为 `cancelled`/`completed` 时可执行（无团队、非并行、非终态分别返回错误）。行为：
  - 逐成员执行 `evaluateMemberCleanup` 并更新 `member.cleanup`（四种值）；仅 `session_kept` 且 worktree 实际存在时进入 `keptPaths`；`session_missing`、`session_no_worktree` 及已不存在的旧路径不保留。
  - 清理任务/审查/集成路径、任务 `assignmentHistory` 中未移除的旧 worktree 路径、`team.retainedWork.worktrees` 遗留路径与成员旧路径；未保留的审查/任务/集成工作树执行删除，`reviewWorktreePath`/`integrationWorktreePath` 仅在目录不存在时清空字段；未保留的任务分支/assignments 分支按历史预期（任务分支用 `headCommit`，历史分支按当前 tip）删除，集成分支按预期删除；再遍历 `agent-team/<teamID>/` 分支删除未被保留工作树或仍存在工作树占用的分支（保留 `session_kept` 且实际存在的 worktree 及其对应任务分支）。没有保留会话时尝试移除插件托管团队工作树目录。
  - 仅操作插件记录的 worktree 路径、插件托管团队目录与该命名空间分支，不扫描/不统计仓库其它手工目录或其它命名空间分支。
  - 以 `pathExists`/`listTeamBranches` 重新计算实际残留 `residualWorktrees`/`residualBranches`：均为空则 `team.retainedWork = undefined`，否则 `{ worktrees, branches, lastCleanupAt }`；追加 `team.retained.cleaned` 活动。
  - 返回 `{ ok: true, team, cleaned: { worktrees, branches }, retained, message }`；`cleaned` 为前后对比减少数量；`retained` 为是否存在实际残留（worktree 或分支任一非空）。仍有残留时 `message` 为“清理完成，但仍有保留的工作树或分支残留，请处理后重试”；全部清理时为“保留的工作树与分支已清理”。可幂等重复调用（已无残留时返回 0/0 并清除 `retainedWork`）。
- **删除团队记录（`deleteTeam` RPC）**：仅团队**根会话**可调用（成员会话返回“只有团队根会话可以删除团队记录”）；仅 `completed`/`cancelled` 终态可调用（运行中团队要求先取消）。并行团队删除前重新检查**实际残留**：`existingWorktreePaths(team, { allMembers: true })` 找到的任务/审查/集成、`retainedWork.worktrees`、任务 `assignmentHistory` 未移除旧路径、成员路径中仍存在的 worktree，以及 `listTeamBranches` 返回的 `agent-team/<teamID>/` 分支；任一非空则拒绝并提示“请先清理保留的工作树与分支，再删除团队记录”。不再因为历史 `cleanup === "session_kept"` 字段或已不存在的旧路径阻塞删除。通过后执行 `journal.deleteTeam`：先写 `deleting` tombstone manifest（该 tombstone/初始写失败如 `manifest_write_failed` 不会带 `cleanupPending`）→ 分页清理全部 incarnation 的事件、checkpoint 与 `team:<id>` 投影 → 写 `deleted` manifest。**两类失败语义不同**：
  - tombstone 写失败等未提交删除：引擎返回 `{ ok:false, error }`，团队、投影与内存记录保留；
  - tombstone 已落盘后的清理失败（删事件/投影或最终 `deleted` manifest 失败）抛 `JournalError("delete_cleanup_failed", { cleanupPending: true })`：引擎视为**删除已提交**，仍从内存移除团队、清理诊断并 best-effort 广播 `team.deleted`，返回 `{ ok:true, deleted:true, cleanupPending:true, teamID, rootSessionID, message:"团队已标记删除，清理将在后续自动重试", warning }`；后续加载/再次 `deleteTeam` 幂等续清，`deleting` 状态不会复活为团队。
  - 正常完全清理成功返回 `{ ok:true, deleted:true, teamID, rootSessionID, message:"团队记录已删除" }`，不返回 `team`。删除后同一根会话可重新 `createTeam`（获得新 incarnation，旧流不会复活），原记录不再出现在快照/列表/看板（清理待定期间 `deleting` 也不加载为团队）；此操作不删除 OpenCode 会话本身。
- **退回最终报告（`rejectFinal`）**：只清除 `finalReport` 并把团队改回 `active`、提示负责人；不会撤销已回写到主工作区的改动。

## 7. 权限与安全边界

### 7.1 会话创建时的静态权限规则

`permissionsForTask(task, isReviewer, team)` 会随 `session.create` 下发原生权限规则：

- **非沙箱团队（`sandboxMode === "off"`，保持旧行为）**：
  - 默认规则：`edit * => deny`；
  - 实现者（非审查者）且任务 `mode === "write"`：为每个 `writeScope` 追加 `edit <scope> allow` 与 `edit <scope>/** allow`；
  - `read` 任务实现者与所有审查者会话：仅保留 `edit * => deny`。
- **启用沙箱团队（`sandboxMode !== "off"`）**：由 `buildSandboxTaskPermissions` 返回 deny-all + allowlist，顺序为：
  - `* * => deny`；
  - `read * => allow`、`read *.env => allow`、`read *.env.* => allow`、`read *.env.example => allow`；
  - `grep * => allow`、`glob * => allow`；
  - 全部 12 个团队工具（含 `team_exec`）`allow`；
  - `edit * => deny`；
  - 非审查者且任务为 `write` 时，对每个 `writeScope` 追加 `edit <scope> allow` 与 `edit <scope>/** allow`（这仍只是原生 edit 规则的 allowlist，不是 OS 内核沙箱）。

这些是 OpenCode 会话级权限，不是文件系统级强制隔离；**沙箱读策略为放开**：原生 `read`/`grep`/`glob` 对包括 `.env`、`.env.*`、`.env.example`、HOME 与系统可读文件在内一律允许（`.env` 规则显式 `allow`，**不再请求审批、不假装保密**），读取不受工作树边界限制。原生 edit 路径/scope 约束依赖 7.2 的权限 hook。

### 7.2 团队成员 permission hook（`src/permission.ts`）

`src/index.ts` 在 setup 时通过 `ctx.permission.hook("evaluate", ...)` 注册 hook。当前实现识别带 `metadata.agentTeam` 的团队成员会话（串行与并行团队均生效），仅跳过：

- 团队状态为 `completed` 或 `cancelled`（终态团队不再受成员 hook 管理：已完成团队会被迁回主目录，已取消团队保留的旧 worktree 路径可能已失效）。

**活跃（非终态）团队里的退休/取消收权**：若成员 `status === "cancelled"` 或存在 `retiredAt`，或任务 `status === "cancelled"`，hook 在路径检查前对**所有 action**（包括 `read`、`execute`、MCP、未知或空 action）直接 `deny`，消息为 `成员已退休或任务已取消，禁止继续操作`。仅当成员或任务记录缺失/未绑定、且不满足上述退休/取消条件时，继续按原有方式处理（`edit`/`shell`/`external_directory` 拒绝“已失效或未绑定任务”）。

hook 行为：

| 事件动作 | 行为 |
| --- | --- |
| 任意动作（活跃团队中退休/取消成员或取消任务） | 直接 `deny`，消息 `成员已退休或任务已取消，禁止继续操作`；不再因 `status === "cancelled"` 被跳过；仅终态团队整体跳过。 |
| 沙箱禁用动作（仅 `sandboxMode !== "off"`） | 在路径检查前直接拒绝 `shell`、`execute`、`webfetch`、`websearch`、`subagent`、`browser`，消息为“沙箱模式禁止使用该工具；请通过 team_exec 在 OS 沙箱内执行命令”。 |
| `edit` | 拒绝审查者（`phase === "review"`）与只读任务（`mode !== "write"`）修改文件；其余成员按会话当前目录解析资源路径（相对路径取 realpath），要求目标位于当前成员根目录内且相对路径不含 `.git` 段；若任务声明了 `writeScopes`，还要求相对路径满足 `pathInScopes`，否则拒绝。全部编辑校验通过后，若 `event.effect === "ask"` 仍会拒绝（“团队成员会话禁止交互式权限审批”）；`effect` 为 allow/未设置时保持原行为。沙箱团队读 `.env` 等规则为 `allow`，不会进入 ask 分支。 |
| `external_directory` | 去除资源尾部 `/*`，按根目录解析目标；任一资源越出根目录则拒绝；全部在内部则允许（原事件已为 deny 时保持 deny）。 |
| `shell` | `effect === "ask"` 的交互式审批直接拒绝；否则对 `resources` 字符串做**启发式文本检查**：命令文本包含主工作区目录（团队目录且不同于自身根目录）则拒绝；包含其他任务的 `worktreePath`/`reviewWorktreePath` 则拒绝；命中 `..` 路径段启发式（如 `../`、`..\`、`cd ..`，排除 `a..b`、`HEAD..main` 等）也拒绝；否则放行（只读成员/审查者的只读命令不因只读身份被额外禁止）。沙箱启用时 `shell` 已在更早分支被拒。 |
| 其他动作 | `effect === "ask"` 时拒绝交互式权限审批（ask 降级为 deny 仍用于其它交互式审批；沙箱 `.env read` 的 effect 是 allow，不触发该降级）。 |

- **根目录选择**：并行团队审查者取 `task.reviewWorktreePath`，并行实现者取 `task.worktreePath`；缺少路径时不回退到更宽的目录，而是拒绝相关操作。串行团队统一取 `team.directory`（realpath）；无法解析目录时拒绝 `edit`/`shell`/`external_directory`。
- 若成员记录或任务记录失效/未绑定（不满足退休/取消条件），仅同样拒绝 `edit`、`shell`、`external_directory`。
- **终态例外**：`completed`/`cancelled` 团队整体跳过 hook（旧会话不保证受限）；活跃团队中的退休/取消成员与取消任务则被所有动作拒绝，详见 7.3/10。

### 7.3 这不是完整安全沙箱

- **沙箱启用时**：团队成员通过 `team_exec` 运行的命令由 macOS `sandbox-exec` 的 Seatbelt profile 施加内核级文件写、网络、Git 写和进程继承约束；失败时 fail-closed。但这只覆盖 `team_exec` 这一路径，不是对整个 OpenCode 会话或主机的完全隔离。
- **原生工具不是内核沙箱**：原生 `edit`/`write`/`patch` 仍由 OpenCode 在宿主机直接执行，仅依赖会话权限 allowlist 与 permission hook 的路径/scope 检查；原生 `read`/`grep`/`glob` 读取默认不受工作树限制（可读 `.env`、HOME 与系统文件；沙箱团队显式 allow `.env*`，不请求审批，也不把 `.env` 当保密边界）。
- **hook 是 best-effort 文本约束**：`shell` 检查只是对事件资源文本做路径子串与 `..` 段启发式匹配，不是命令解析或系统调用拦截；脚本、外部工具、环境变量/字符串拼接、符号链接、未被模式覆盖的路径或其他工具都可能绕过；hook 不校验 shell 实际工作目录。`edit` 依赖 OpenCode 触发权限事件，绕过 edit 工具直接写文件不受该规则保护。
- **串行模式无隔离、退休成员收权边界**：成员直接在团队目录（主工作区）写入，无 worktree 隔离或自动回滚；取消、改派、退回或失败不会撤销已写入文件。旧成员会话创建时获得的静态会话权限本身**不能由插件动态撤回**，但活跃团队中退休/取消成员或取消任务仍被：①引擎 interrupt + `retireMember/retireSeat` 标记退休并停止其未投递消息；②permission hook 对所有动作直接 deny；③沙箱启用时 `execute.before` hook 对所有工具抛错；④引擎身份/阶段校验拒绝 `team_submit_result`、`team_record_verdict`、`team_report_blocker`、`team_message` 发送与 `team_exec`、任务 claim/派发绑定。**终态团队**（completed/cancelled）仍按迁移/清理语义跳过成员 hook，旧会话不保证受限。
- **负责人及未登记后代不在管辖内**：负责人（根会话）自身、负责人创建的其他子代理、成员创建但未写入 `agentTeam` metadata 的后代会话不受成员 hook 与工具 hook 管辖；工具对负责人只做业务状态校验，不限制其 shell/编辑权限。
- **第三方插件副作用**：`ctx.tool.hook("execute.before", ...)` 只约束 OpenCode 工具执行管线；第三方插件在 hook 之外直接产生的副作用（直接文件/网络/进程操作）不在沙箱或 hook 控制范围内。
- **并行工作树不含 ignored 文件**；审查者与实现者看到的是工作树内容。引擎不独立复验证据中的命令；`team_exec` 提供结构化执行结果，但证据仍是模型自报。
- **回写并发**：回写前会检查 Git 状态与路径属性，但运行期间外部进程并发修改同一仓库仍可能造成冲突或回写失败（失败会阻塞团队而不是静默覆盖冲突；已跟踪文件三方合并尽量保留用户未提交改动）。
- **会话团队模式不是安全边界**：关闭模式只过滤模型请求中的 `team_*` 工具并在 execute.before 拦截 `team_*`，同时 `createTeam` 二次校验；不会限制非团队工具、读文件、网络或模型回答，不改变 permission hook 与沙箱策略。自动建团依赖模型遵循系统指引，不是硬强制；session hooks 注册失败时只保留工具硬拦截与 `createTeam` 模式校验，工具过滤/系统指引会缺失。

### 7.4 成员命令沙箱（macOS Seatbelt MVP）

**设置与固化**

| 设置 | 取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `sandboxMode` | `off` / `auto` / `read-only` / `workspace-write` | `off` | 非 `off` 即启用成员沙箱与 `team_exec`；无效值回退 `off` |
| `sandboxNetwork` | `deny` / `allow` | `deny` | `deny` 时 profile 不授予网络；`allow` 时加入 `(allow network*)`；无效值回退 `deny` |
| `sandboxGitWrites` | `off` / `narrow` | `off` | `off` 禁止沙箱内所有 Git 元数据写；`narrow` 仅允许**同时启用沙箱且 `parallelWrites=true`** 的新团队（串行/非并行 + 启用沙箱 + narrow 在 `createTeam` 直接报错拒绝；`sandboxMode=off` 时不因 narrow 拒绝，视为忽略）；无效值回退 `off` |

- 启用团队在 `team_create` 时从全局设置固化 `sandboxMode/sandboxNetwork/sandboxGitWrites` 到团队记录；之后修改全局设置只影响新团队。`normalizeStoredTeam` 为旧/缺省团队补 `off`/`deny`/`off`。
- **模式组合创建校验**：`createTeam` 若发现启用沙箱（`sandboxMode !== "off"`，含 `auto`）、`parallelWrites=false` 且 `sandboxGitWrites === "narrow"`，直接抛错拒绝创建且不写团队：`narrow Git 写沙箱仅支持并行写入团队（parallelWrites=true）；请改用 off 或开启并行写入`。`sandboxMode=off` 时不因 `narrow` 拒绝（沙箱未启用，narrow 被忽略）。旧存量数据归一化：`normalizeStoredTeam`/加载时若发现非并行团队同时启用沙箱且 `sandboxGitWrites === "narrow"`，会将其规范化为 `off`（已入日志团队首次检测时追加一次 `team.snapshot` 归一化事件，原因 `team.sandbox.normalized`；之后不重复），避免旧团队写任务所有 `team_exec` 失败）。新建团队仍由 `createTeam` 直接拒绝。有效提示词按模式约束输出。
- **有效模式解析**（`resolveEffectiveSandboxMode`）：`off` → `off`；`read-only` → 永远 `read-only`；`auto` → 写任务且非 review 阶段为 `workspace-write`，读任务/审查阶段为 `read-only`；`workspace-write` → 写任务且非 review 阶段为 `workspace-write`，读任务/审查阶段为 `read-only`。
- **沙箱读策略（读放开）**：沙箱只限制写入与网络，不把 `.env` 当保密边界。`team_exec` 的 Seatbelt profile 允许全局 `file-read*`，原生会话权限也显式允许 `read/grep/glob` 以及 `read *.env`、`read *.env.*`、`read *.env.example`（`allow`，不再 ask）；成员可读 `.env`、HOME、系统可读文件等。`.env`/密钥 secrecy 不应依赖沙箱。

**启用条件与 fail-closed**

- 启用沙箱的团队需要：① 平台为 `darwin`；② `/usr/bin/sandbox-exec` 存在且可执行；③ 插件 setup 中 permission evaluate hook 与 tool execute.before hook 均注册成功（`ctx.__teamSandboxHookReady === true`）。任一不满足即错误码 `SANDBOX_UNAVAILABLE`，Linux/Windows 当前无后端。
- `team_create` 在设置启用沙箱且就绪检查失败时直接抛错，不创建团队。
- 已存在沙箱团队在 `dispatch`/创建成员会话/`team_exec` 时若就绪检查失败：`dispatch` 以 fail-closed 将需要席位的 `pending`/`rework`/待派发 `review` 任务标记 `blocked`（`blockedKind: "sandbox_unavailable"`，stage 为 work/review），通知负责人并 `afterAllDone`；`team_exec` 抛出 `SANDBOX_UNAVAILABLE` 错误；**绝不回退到无沙箱裸跑**。
- `team_exec` 调用会先经 `ctx.permission.assert`（若宿主支持），再到引擎校验：会话属于团队且是在职成员（非 cancelled/非 retired）、团队非终态、任务非 cancelled、成员当前处于活跃执行阶段（owner 在 `in_progress`/`rework` 且 `ownerSessionID===sessionID`，或 reviewer 在 `review` 且 `reviewerSessionID===sessionID`）；负责人或其他成员/子代理调用被拒。

**权限与工具 hook 双层约束**

- 会话权限规则见 7.1：启用沙箱的成员默认 deny 全部，只允许 `read/grep/glob`（含显式 `.env*` allow，读放开）、12 个团队工具以及 workspace-write 写任务的 edit scopes；原生 shell/execute（Code Mode）/subagent/webfetch/websearch/browser/MCP/未知工具不在 allowlist。
- `ctx.tool.hook("execute.before", ...)` 的注册顺序为 `evaluateToolGuard`（会话团队模式，见 3.7）→ `evaluateSandboxToolHook`。模式关闭时 `team_*` 先在模式守卫抛中文错误；其余工具再进入沙箱 hook。沙箱 hook 仅对非终态沙箱团队生效：若成员/任务记录显示成员已取消/退休或任务已取消，则对该会话的**任何工具调用**（包括已知/未知/空工具名）直接抛错 `成员已退休或任务已取消，禁止调用任何工具`（不再 no-op 放行）；对在职活跃成员，`codemode === true` 一律拒绝；允许的调用为 `read`/`grep`/`glob`、全部 12 个团队工具，以及在有效模式 `workspace-write`、非 review 阶段、`task.mode === "write"` 时的 `edit`/`write`/`patch`；其余（`shell`、`execute`、`subagent`、`webfetch`、`websearch`、`browser`、MCP、未知）抛错阻断，提示使用 `team_exec` 或允许的只读/团队工具并调用 `team_report_blocker`。未知会话（无 `agentTeam` metadata/读取失败）、非沙箱团队、终态团队在沙箱 hook 中直接放行 no-op；活跃沙箱团队中找不到 member/task 且不满足退休/取消条件时也 return。
- `permission.ts` hook 对启用沙箱的活跃成员额外拒绝 `shell/execute/webfetch/websearch/subagent/browser`；`team_exec` 本身作为工具与 permission 动作由引擎校验并运行在沙箱内。

**`team_exec` 执行细节（`runSandboxedCommand` + Seatbelt profile）**

- 执行计划在引擎 `exclusive` 全局锁内计算并返回后，**在实际启动沙箱命令前释放锁**；命令运行期间不持有引擎全局锁。
- 并行团队：工作目录（workspacePath/cwd）为当前任务工作树（实现者 `task.worktreePath` 或审查者 `task.reviewWorktreePath`），要求目录存在；read-only 模式一律只读，workspace-write 并行写任务允许整个工作树写入（profile 仍禁止写工作树根 `.git` 指针/目录）。串行团队：workspacePath/cwd 为 `team.directory`；workspace-write 时把任务 `writeScopes` 解析为工作目录内、非根、无 `.git` 段、经 canonicalize 的绝对路径列表（`writableScopes`），只有这些 scope 可写；空/越界/根目录/含 `.git` 抛错。
- **Seatbelt profile**：`(version 1)`、`(deny default)`、允许 `process-exec/process-fork/signal(self)/sysctl-read/file-read*`；`file-write*` 仅允许：本次调用独立临时目录（`TMP`）、`/dev/null`、workspace-write 时的整个工作树（并行）或精确 writableScopes（串行）。只读任务/审查者/`read-only` 模式下工作树不可写，仅 TMP 与 `/dev/null` 可写；**读取完全放开**（`file-read*`）。
- **网络**：`sandboxNetwork=deny`（默认）不加入任何网络 allow；`allow` 加入 `(allow network*)`。无更细域名/端口限制。
- **Git 写**：`sandboxGitWrites=off`（默认）时工作树内 Git 元数据禁止写入，仅可执行只读 Git 命令；`narrow` 仅允许同时启用沙箱与并行写入的团队（串行/非并行 + 启用沙箱 + narrow 在 `createTeam` 即抛错拒绝；旧存量串行/narrow 团队加载时归一化为 `off`，不会等到执行阶段失败，不会降级裸跑），且要求当前 HEAD 精确在任务分支上；profile 允许写 linked worktree 的 `gitDir`（`<common>/worktrees/<name>`）和 `common/objects`，并只允许精确任务 branch ref、其 `.lock`、对应 reflog 与 reflog lock；同时 deny 工作树 `.git` 文件/目录、`gitDir/commondir`、`gitDir/gitdir`、`common/hooks`、`common/config`、`config.worktree`、`packed-refs` 及 `.lock`、`main`/`master` 引用及锁等受保护路径。`narrow` 复用共享 objects，存在完整性/污染风险，须谨慎，不构成完整 Git 隔离。
- **执行环境**：每次调用创建独立 `runDir`（0700）与 `tmpDir`（0700）、`profile.sb`（0600），`TMPDIR/TMP/TEMP` 指向该临时目录；命令通过 `sandbox-exec -f profile -D key=value ... /bin/sh -c <command>` 启动，`detached` 进程组便于终止；结束时清理 runDir。非 `narrow` 时设置 `GIT_OPTIONAL_LOCKS=0`。
- **超时/取消/输出**：默认超时 120000ms，整数 `timeoutMs` clamp 到 1000..600000ms；超时或 `AbortSignal` 取消会 kill `-pid`（SIGKILL）整个进程组并在 3 秒宽限后兜底返回（若宽限后仍无退出事件，则该次运行以 `SANDBOX_EXEC_FAILED` 失败）；每流输出上限默认 64 KiB（字节截断并设置 `stdoutTruncated`/`stderrTruncated`）。无持久 shell、非交互 stdin（忽略）、不提供后台作业语义。
- **错误码与结果**：正常启动并回收后，即使非零退出码也返回 `ok: true` 结构化结果；超时/取消通常返回带 `timedOut`/`cancelled` 标志的结果（启动前已取消返回 `SANDBOX_CANCELLED` 失败，终止宽限失败返回 `SANDBOX_EXEC_FAILED`）。失败码包括 `SANDBOX_UNAVAILABLE`（平台/后端/不可执行）、`SANDBOX_MODE_OFF`、`SANDBOX_INVALID_OPTIONS`（未解析模式/缺参数/坏 scope/坏 git 信息/profile 构建失败）、`SANDBOX_SETUP_FAILED`（临时目录/profile/初始化失败）、`SANDBOX_SPAWN_FAILED`、`SANDBOX_EXEC_FAILED`（如 sandbox-exec 以 65/71 且 stderr 为 `sandbox-exec:` 前缀拒绝 profile/命令）、`SANDBOX_CANCELLED`；这些失败抛错而不是返回正常结果。

**提示词**

- `workerPrompt` 与 `reviewerPrompt` 在团队启用沙箱时追加沙箱说明（有效模式、网络、实际 git 写设置）：原生 shell、Code Mode、子代理、MCP 等不可用；命令必须通过 `team_exec`；无持久 shell；只读/可写边界；默认拒网时需联网应报告阻塞；**沙箱读策略为放开（可读 `.env` 等可读文件），不要把 `.env` 当保密边界**；`team_exec` 返回字段与真实退出码要求。
- 提示词中的有效 `git 写` 值按有效模式归一化：只有有效模式为 `workspace-write` 时才显示 `sandboxGitWrites`（可能 `narrow`），**读任务/审查者/`read-only` 模式强制显示为 `off`（不打印 narrow）**。并行工作树冲突说明仅在并行 workspace-write 且实际 `narrow` 时提示通过 `team_exec` 执行 `git merge`/`commit` 解决并重新提交；其他沙箱情形（包括 effective off 的 read/review/read-only、并行 off）一律提示调用 `team_report_blocker` 交由负责人/人工处理，不要尝试绕过沙箱。
- 未启用沙箱（`off`）时提示词保持旧行为，不注入沙箱说明。

**沙箱已知限制**

- 仅 macOS 可用，且当前实测环境为 macOS 27；`sandbox-exec` 已被 Apple 标记为废弃，未来系统可能移除；Linux/Windows 尚无后端（fail-closed，不能使用 `team_exec`/沙箱团队）。
- **读权限默认完全放开**（`file-read*` 且权限显式 allow `.env*`），可读 `.env`、HOME、系统文件，不能靠沙箱隐藏密钥或阻止读取机密；网络仅二值 deny/allow，`allow` 无域名/端口限制。
- 原生 edit/read 等非 kernel 沙箱；只读任务仍可能持有原生 edit allow 规则依赖 hook（沙箱会话仍给写任务 edit scopes allow）；原生 edit 的路径安全由 permission hook 路径/scope 实现；MCP/第三方插件若绕过 tool execute.before、或负责人/未登记后代执行操作，不受该沙箱约束。活跃团队中已退休/取消成员会被 permission hook 全动作拒绝且 execute.before 对所有工具抛错；终态团队仍跳过这些 hook。
- `narrow` Git 写只覆盖有限元数据且共享 objects 可被写入，不能防御恶意构造对象污染共享仓库；只有并行写入团队可启用 `narrow`（串行/非并行 + 启用沙箱 + narrow 在创建团队时即拒绝，不会等到执行阶段；旧存量团队加载时归一化为 `off`）；`off` 下并行合并冲突需要人工处理。
- 输出每流截断 64KiB、timeout 上限 10 分钟、命令 20000 字符；大输出/长任务体验受限；未对高并发大量 `team_exec` 或大临时输出做压力基准。

## 8. 设置、RPC 与 GUI

### 8.1 设置字段（`settings`）

| 字段 | 默认值 | 取值与校验 | 生效范围 |
| --- | --- | --- | --- |
| `defaultTemplate` | `"standard"` | `standard` / `lean` / `high-risk`；无效值回退 `standard` | 仅影响之后 `team_create` 未显式指定模板的新团队 |
| `maxConcurrency` | `4` | 整数截断到 1-8；非整数回退默认值 4 | 新团队创建时作为全局上限取较小值；已有团队保留自身 `concurrency` |
| `maxRetries` | `2` | 整数截断到 0-5；非整数回退默认值 2 | 新团队创建时的默认返工上限；已有团队保留自身 `maxRetries`（任务显式 `maxRetries` 优先） |
| `autoDispatch` | `true` | 仅 `false` 会关闭自动派发 | 全局、动态生效：关闭后需 `dispatchNow` 启用；从关闭切回开启时自动派发现有 `active` 且计划已批准的团队 |
| `parallelWrites` | `false` | 仅 `true` 会开启 | 仅影响之后创建的新团队（创建时写入团队自身 `parallelWrites`）；已有团队不变 |
| `sandboxMode` | `"off"` | `off`/`auto`/`read-only`/`workspace-write`；无效值回退 `off` | 仅在 `team_create` 时固化到新团队；已有团队保留创建时值，旧记录归一化为 `off` |
| `sandboxNetwork` | `"deny"` | `deny`/`allow`；无效值回退 `deny` | 仅随沙箱在团队创建时固化到新团队；已有团队不变 |
| `sandboxGitWrites` | `"off"` | `off`/`narrow`；无效值回退 `off` | 仅随沙箱在团队创建时固化到新团队；`narrow` 需要同时启用沙箱且 `parallelWrites=true`，否则 `createTeam` 报错拒绝；旧存量串行+narrow 加载时归一化为 `off`；`sandboxMode=off` 时不因 narrow 拒绝 |
| `roleModels` | `{}` | 仅接受 `ROLES` 中的角色 ID，值为 `{ providerID, id, variant? }` | 全局；影响之后新建的成员会话，已有会话保持原模型；未配置时继承根会话模型 |
| `sidebar` | `{"layout":"awake","names":{},"fill":{},"needsPlace":"above","needsSize":"small","news":"words","size":"medium"}` | `layout` 必须是 12 种布局之一（`cards` 映射为 `grid`，非法值回退 `awake`）；`names`/`fill` 仅保留合法布局键的布尔值；`needsPlace` 为 `above`/`below`，`needsSize` 为 `small`/`large`，`news` 为 `words`/`icon`/`off`，`size` 为 `small`/`medium`/`large`；非法值逐项回退默认；旧配置中已废弃的动效字段与已移除的旧字段静默忽略 | 全局；控制侧栏分组件的布局/外观与团队面板成员头像卡片排布，修改后 GUI 重绘；详见 8.4 |
| `memberAvatars` | 7 个角色席位的默认头像（见 8.4） | 仅接受 `ROLES` 中的 7 个角色键，值为 `{ avatarId, material, color }`：`avatarId` 去空白后非空、≤64 字符且不含控制字符；`material` ∈ `flat/solid/glass/metal/plush/sticker/matrix`；`color` 匹配 `^#[0-9a-fA-F]{6}$`；非法或缺失字段回退该角色默认值，未知角色丢弃、缺失角色补齐 | 全局；按角色统一配置侧栏头像，同角色所有成员共享头像（同角色多位成员加序号徽标，见 8.4） |
| `memberActions` | 7 个角色 → 动作 id（默认全部 `auto`） | 仅接受 `ROLES` 中的 7 个角色键，值为 `auto/typing/review-paper/terminal/blueprint/writing/testing/design/inspect/off`；非法值回退 `auto`，未知角色丢弃，缺失角色补齐 `auto`；旧配置无此字段自动补 `auto` | 全局；控制团队面板成员头像「进行中（working）」成员的道具动作场景，`auto` 按角色默认映射，`off` 关闭道具；详见 8.4 |

`setSettings` 会把传入对象与当前设置合并（浅合并），经 `sanitizeSettings` 清洗后整体写入存储；例如只传 `{ autoDispatch: false }` 不会清空其他字段。设置修改会广播 `reason: "settings"` 的 changed 事件。GUI 设置页说明“这里修改的是新团队的默认值与全局上限；已创建的团队保留自身创建时的并发与重试设置”，沙箱三组设置也仅影响新团队。

### 8.2 RPC 方法（25 个，`AgentTeamRpc`）

RPC 命名空间为 `agent-team`。方法表共 25 个：除 `listTeams`、`getSettings`、`setSettings`、`setDraftTeamMode`（`looseInput`，不要求 `sessionID`，按目录操作）外，请求 schema 均要求 `sessionID`（`setTeamMode` 要求 `sessionID`）；输入/输出 schema 使用 `additionalProperties: true`，整体较宽松。返回值通常为 `{ ok: true, ... }` 或 `{ ok: false, error }`（`src/index.ts` 的统一包装把抛出的异常转为 `{ ok: false, error }`）。

**根会话语义**：`cleanupRetained`、`deleteTeam`、五个 Phase 1 生命周期 RPC（`pauseTeam/resumeTeam/cancelTask/editTask/reassignTask`）、两个日志 RPC（`getTeamJournalStatus/rebuildTeamProjection`）以及 `setTeamMode` 都只允许根会话（`setTeamMode` 对子会话返回“只有顶层根会话可以切换团队模式，子会话继承根会话设置”，不写记录）；`setDraftTeamMode` 按 `directory` 操作草稿键，不需要会话。其余带 `sessionID` 的既有 RPC 仍沿用 `findTeamBySession`（根会话或成员会话都可能反查团队），不要假定它们都做了根会话校验。生命周期 RPC 支持可选 `expectedRevision`，不匹配返回 `conflict: true`。

| 方法 | 主要输入 | 说明 |
| --- | --- | --- |
| `snapshot` | `sessionID` | 返回当前会话所属团队的完整公开快照（含计算字段：成员/负责人 token 与 cost、活跃计数、暂停/沙箱/assignment 等全部公开状态）、设置、模板和角色，以及**无论有无团队都返回**的 `teamMode`：`{ enabled, explicit, rootSessionID, isRoot, defaultEnabled: true }`。`enabled` 为根会话当前模式（子会话继承根设置），`explicit` 表示根会话是否存在显式 `team-mode` 记录，`rootSessionID` 为解析出的根会话（无法解析根时 `isRoot: false`、回退请求会话 ID，不认领草稿并按默认开启降级），`isRoot` 表示请求会话是否为根，`defaultEnabled` 恒为 `true`。无团队时返回 `team: null` 及 `teamMode`/模板/角色。成员会话查询也会解析到根团队。 |
| `listTeams` | 无必需字段 | 返回所有已加载团队的摘要（标题、状态、计划、revision、任务完成数、运行成员数等既有字段保持向后兼容，按更新时间倒序）与设置；新增 `members`（`id/role/phase/status/taskID/sessionID/createdAt`，退休成员附带 `retiredAt/retiredReason/retiredSeat`）与 `needs`（`awaitingPlan`、`pendingGates: [{ taskID, title, role? }]`、`awaitingAcceptance`、`blocked`、`dispatchPaused`），供侧栏映射成员头像与“需要你”摘要。隔离/降级团队不进入加载列表；`cancelled` 团队摘要仍会返回，由侧栏过滤不展示。 |
| `approvePlan` | `sessionID`、可选 `expectedRevision` | 批准待审批计划；已取消或已完成团队直接拒绝；并行团队重新预检仓库并确保集成分支/工作树。`expectedRevision` 与当前 `team.revision` 不一致时返回 `conflict: true` 且不修改。批准后按 `autoDispatch` 派发；若 `team.tasks.length > 0 && allTasksResolved(team)`（包括规划阶段全部取消），无论 auto 开/关都再调用 `afterAllDone` 收敛为 `blocked/no_deliverable`（不重复活动）；正常 pending 计划保持 active/按设置派发。 |
| `rejectPlan` | `sessionID`、`reason` | 退回待审批计划，记录原因并通过负责人通知队列提示修订重提；已取消或已完成团队直接拒绝。 |
| `approveTaskGate` | `sessionID`、`taskID` | 人工批准任务门禁；幂等。若团队因只剩待确认任务/其他原因阻塞且非并行回写失败，会恢复 `active` 并在自动派发开启时派发。 |
| `acceptFinal` | `sessionID` | 接受最终交付：要求 `awaiting_acceptance`，并行团队要求已成功回写；置为 `completed`，并行团队执行终态清理（按成员迁移结果与实际残留 worktree/分支写入或清除 `retainedWork`，见 `cleanupRetained`）。 |
| `rejectFinal` | `sessionID`、`reason` | 退回最终报告：清除 `finalReport`、回到 `active` 并提示负责人；不回滚主工作区。 |
| `cancelTeam` | `sessionID`、可选 `reason` | 取消团队（已完成拒绝，已取消幂等）；取消未终结任务、中断成员，并行团队通过 `collectRetainedWork` 记录工作树（任务/审查/集成）与分支（任务/集成）但不删除。 |
| `cleanupRetained` | `sessionID`（**必须为根会话**） | 仅并行且 `cancelled`/`completed` 团队可调用；成员会话返回 `{ ok: false, error: "只有团队根会话可以清理保留的工作区" }`。逐成员更新清理状态（四种），清理插件记录的 worktree（含 assignmentHistory 旧路径、旧 `retainedWork.worktrees` 与成员旧路径）及 `agent-team/<teamID>/` 分支，按实际残留更新/清除 `retainedWork` 并记录 `team.retained.cleaned` 活动。返回 `{ ok, team, cleaned: { worktrees, branches }, retained, message }`；可幂等重试。 |
| `deleteTeam` | `sessionID`（**必须为根会话**） | 成员会话返回 `{ ok: false, error: "只有团队根会话可以删除团队记录" }`；仅 `completed`/`cancelled` 可调用。并行团队按**实际残留**（含 assignmentHistory 旧路径）判定是否拒绝；通过后调用 `journal.deleteTeam`（写 deleting tombstone → 分页清理全部 incarnation 的事件/checkpoint/投影 → deleted manifest）。tombstone 写失败（无 `cleanupPending`）返回 `{ok:false,error}` 并保留团队；tombstone 后清理失败抛 `delete_cleanup_failed`（`cleanupPending:true`）视为删除已提交，移除内存/诊断、best-effort 广播 `team.deleted`，返回 `{ ok:true, deleted:true, cleanupPending:true, teamID, rootSessionID, message:"团队已标记删除，清理将在后续自动重试", warning }`，后续自动续清。完全成功返回 `{ ok:true, deleted:true, teamID, rootSessionID, message }`（`reason:"team.deleted"`）；之后同一根会话可重新创建团队。 |
| `retryTask` | `sessionID`、`taskID` | 仅重试 `blocked` 任务：合并冲突进入返工（冲突文件超出 scope 拒绝）；并行审查阻塞先清理旧审查快照再重新派发审查；其他阻塞恢复为 `rework`（有原实现者）或 `pending`。 |
| `nudgeLead` | `sessionID`、可选 `reason` | 仅在 `integration_ready`（重新发送集成交付提示）或 `blocked`（列出阻塞任务）时提示负责人；其他状态返回错误。`reason` 当前未使用。 |
| `dispatchNow` | `sessionID` | 仅在团队 `active` 且计划已批准、未暂停时执行一次派发与 `afterAllDone`；团队 `dispatchPaused` 时返回“团队已暂停派发，请先恢复”；用于关闭自动派发后的手动推进。 |
| `retryApply` | `sessionID`、可选 `expectedRevision` | 仅并行团队且全部任务已解决（`done`/`cancelled`）且至少一个 `done` 时重试主工作区回写；非并行直接成功返回；全部取消/无可交付任务拒绝；`expectedRevision` 不匹配 `conflict: true`；成功后转 `integration_ready`，失败置 `blocked` 并返回错误。 |
| `getSettings` | 无必需字段 | 返回当前清洗后的设置对象。 |
| `setSettings` | `settings`（也兼容直接传字段） | 合并、清洗并保存设置；广播 changed 设置事件；若从手动派发切回自动派发会推进可执行的已批准团队。 |
| `pauseTeam` | `sessionID`（**根会话**）、可选 `expectedRevision`、可选 `reason` | 非终态团队设置 `dispatchPaused=true`、`pausedAt`、`pauseReason`（默认“人类暂停派发”）；阻止新阶段派发但不中断在途成员、不阻止提交/审查/审批/最终验收/回写；重复调用幂等；返回 `{ ok, team, message }`。 |
| `resumeTeam` | `sessionID`（**根会话**）、可选 `expectedRevision` | 清除暂停字段，重置活跃 owner/reviewer 的静置计时与 `stallReminders`；若自动派发开启且 `active` 立即派发并 `afterAllDone`；重复调用幂等。 |
| `cancelTask` | `sessionID`（**根会话**）、`taskID`、可选 `expectedRevision`、`reason`、`cascade` | 软取消任务（及可选下游闭包）：`done` 拒绝、`cancelled` 幂等；存在 `done` 下游拒绝并返回 `affectedTaskIDs`；存在非取消下游时需 `cascade: true` 否则拒绝并返回 `affectedTaskIDs`；退休席位、清理审查快照、任务置 `cancelled` 并写 `cancelReason/cancelAt`；保留任务/证据/verdict/工作树审计；返回 `{ ok, team, cancelledTaskIDs, message }`。 |
| `editTask` | `sessionID`（**根会话**）、`taskID`、`patch`、可选 `expectedRevision`、`reason` | 仅编辑 pristine pending 任务；`patch` 仅允许 `title/description/acceptanceCriteria/requiredEvidence/writeScopes/role/reviewerRole/risk/requiresApproval/maxRetries/blockedBy`，拒绝未知字段；校验角色/独立性/scope/证据/DAG；需要审批时重置 `gateApproved=false`，否则 `true`；记录 `editHistory`；返回 `{ ok, team, message }`。 |
| `reassignTask` | `sessionID`（**根会话**）、`taskID`、`seat`（`owner`/`reviewer`）、可选 `expectedRevision`、`role`、`discardWip`、`reason` | 改派实现者或审查者席位：校验角色/独立性；退休旧成员并清理旧审查快照；owner 改派归档 `assignmentHistory`、递增 `assignmentRound`、并行写任务创建 `-a<round>` 新工作树/分支（旧脏工作树需 `discardWip: true`，串行不回滚旧文件）；reviewer 改派在审查/阻塞审查时替换并进入新一轮审查，其他状态仅校验/记录/更新角色；`done`/`cancelled` 拒绝。返回 `{ ok, team, message }`。 |
| `getTeamJournalStatus` | `sessionID`（**根会话**）、可选 `teamID` | 只读查询团队日志状态，不修复不扫描事件。成功返回 `{ ok: true, status, degraded, diagnostics }`；`status` 含 `teamID/exists/state/incarnation/lastSeq/checkpointSeq/lastEventID/revisionHighWater/degraded/projectionPresent/projectionMatches/diagnostic/manifest`（`projectionMatches` 按权威哈希口径）。无日志返回 `{ ok:false, error:"未找到团队「…」的日志" }`；成员/子会话/其他根会话传 `teamID` 被拒（“只有团队根会话可以访问团队日志”）。 |
| `rebuildTeamProjection` | `sessionID`（**根会话**）、可选 `teamID`、`allowDataLoss` | 显式校验并从日志/checkpoint 重建 `team:<id>` 投影；默认 `allowDataLoss=false`，存在缺口/损坏时返回 `{ ok:false, error, degraded, dataLoss:false, seq, status, diagnostics }` 且不覆盖现有投影；无数据丢失且当前投影有效、权威哈希匹配时保留当前遥测（tokens/cost/lastSeenAt），否则用重建快照。`allowDataLoss:true` 允许回退到最后连续有效点/保留可用投影、清理尾部事件后写入恢复事件并提升 revision。成功后 `syncState` 并广播 `team.projection.rebuilt` 或 `team.projection.rebuilt.data_loss`；返回 `{ ok, recovered, dataLoss, seq, revision, status, team, diagnostics }`；已删除/清理完成返回 `deleted: true`；日志不存在先报错。 |
| `setTeamMode` | `sessionID`（**根会话**）、`enabled`（boolean；仅 `false` 视为关闭） | 在 `exclusive` 锁内设置根会话团队模式并写入 `team-mode:<rootSessionID>`（`{ version:1, enabled, updatedAt }`），广播 changed `reason: "team.mode"`（载荷附 `enabled`、`explicit: true`）。子会话或无法读取会话时抛错（统一返回 `{ ok:false, error }`）。关闭时若根会话存在未结束团队（`planning`/`active`/`blocked`/`integration_ready`/`awaiting_acceptance`）则拒绝并返回含 `status` 的中文错误“当前根会话有未结束的团队…不能关闭团队模式；请先完成最终验收、取消或删除团队”；`completed`/`cancelled` 或无团队允许关闭。成功返回 `{ ok, teamMode, message }`；并发调用按 `exclusive` 串行（后写生效）。 |
| `setDraftTeamMode` | `directory`（可选；空/缺省回退 `ctx.location.directory`）、`enabled`（boolean；仅 `false` 写入草稿）、`token`（可选，清除时校验） | 目录级草稿待生效开关，不要求 `sessionID`。在 `exclusive` 内读/写 `team-mode-draft:<normalizedDir>`：`enabled:false` 写入 `{ version:1, enabled:false, at, token }`（已有同 token 复用，否则生成新 token；重复关闭会刷新 `at`/token）；`enabled:true` 删除草稿，若传入 `token` 与当前草稿 token 不匹配则返回 `{ ok:true, cleared:false, reason:"token_mismatch", draft }` 并保留新草稿。目录为空且无 `ctx.location.directory` 时报“设置草稿团队模式需要有效的目录”。返回 `{ ok:true, cleared, draft, token?, directory, reason? }`。 |

**RPC 事件**：`changed`（事件名由宿主暴露为 `rpc.agent-team.changed`），载荷 `{ rootSessionID, revision, reason }`（schema `additionalProperties: true`，可附带 `enabled`/`explicit` 等额外字段）；当对应活动带 `type` 时额外携带 `detail`，字段为 `type/taskID/role/sessionID/fromRole/toRole/toSessionID/toTaskID` 以及可选的 `fromSessionID/authorMemberID/reviewerMemberID/reviewerRole/evidenceCount/reworkCount`。仅作刷新提示，不持久化，客户端收到后应重新调用 `snapshot` 获取权威状态。常见 reason 含 `settings`、`team.mode`、`team.deleted`、`team.projection.rebuilt`、`team.projection.rebuilt.data_loss`、`team.message.delivery`、`member.updated` 等。设置变更事件为 `{ rootSessionID: "", revision: 0, reason: "settings" }`；删除团队事件为 `{ rootSessionID: team.id, revision: 0, reason: "team.deleted" }`；团队模式切换事件为 `{ rootSessionID: <根会话>, revision: 0, reason: "team.mode", enabled, explicit: true }`，GUI 监听后更新本地模式缓存并刷新快照。

### 8.3 GUI 能力（`gui/init.ts`）

- **输入框工具栏团队开关（`composer.toolbar`，slot id `team-mode-toggle`，order 12）**：常驻的紧凑原生开关 `ui.switch` + 固定「团队」标签（开关 key 稳定为 `team-mode-toggle`，外层 `team-mode-toggle-host:draft/session` 也保持稳定，不随 `enabled`/`busy` 重建以保留应用原生过渡动效；`checked` 反映当前开启/关闭，`busy` 时 `disabled` 防重复点击，`label`/`help` 提供无障碍与状态说明；状态更新通过 `view.Memo` 版本、`changed.Fire()`、`refreshTeamModeSlot()` 与 `kickRepaint()`（同步刷新 + `task.defer`/短延时兜底）提交；点击开关时先 `Layout.Focus("team-mode-toggle")` 触发宿主焦点事件强制当帧重绘，再执行乐观切换，约 80ms 后通过 `Composer.Focus()` 将键盘焦点还给输入框，空白新会话下也无需点击外部即可即时看到开关切换）。
  - 根会话：按快照 `teamMode` 显示开/关；快照加载前默认按开启展示，子会话依据宿主 `Sessions` 的 `parentId/parentID` 在首帧即隐藏开关（`return null`），`teamMode.isRoot === false` 也隐藏。点击调用 `setTeamMode({ sessionID, enabled })`，先写 10 秒乐观覆盖值刷新 UI；成功用返回的 `teamMode` 更新本地缓存、`Toast.Success` 并 `changed.Fire()`/刷新快照；RPC 异常或 `ok:false`（例如有未结束团队时后端拒绝关闭）时移除乐观覆盖、`changed.Fire()` 回滚视觉状态并 `Toast.Error` 展示后端中文错误。
  - 草稿态（`props.sessionId` 为空）：显示草稿开关，默认开启，本地按规范化目录维护 `draftMode`；点击调用 `setDraftTeamMode({ directory, enabled, token? })`，成功后写入本地草稿缓存/更新 token 并刷新，失败恢复上一状态并 Toast；清除时服务端返回 `token_mismatch` 则保留关闭视觉、更新为较新 token 并 Toast 提示“其他窗口已更新草稿待生效状态，未能自动清除，请重试”。草稿目录为空导致无法确定目录时 Toast 报错。离开草稿切到既有会话、切换目录或路由会话变化时异步清除服务端草稿（带 token）；若检测到切到“草稿提交后新建的根会话”，只清本地缓存、保留服务端草稿给 session hook 认领；RPC 在途时到达的离开动作排队（`pendingDepartures`）并在完成后补清，避免旧窗口误删新草稿。
  - 监听 `rpc.agent-team.changed` 且 `reason === "team.mode"`：用载荷 `enabled`/`explicit` 更新对应根会话的 `sessionMode` 与乐观覆盖，刷新快照并触发 `changed.Fire()`。其余既有 composer 团队状态胶囊、团队面板、看板与设置页布局和文案保持不变；GUI 不提供 `team_add_task`/团队重开按钮（重开由模型工具触发）。
- **团队面板（侧边栏 `team`）**：从 `snapshot` 展示团队摘要、状态/风险/并行/沙箱/暂停/回写失败徽章、进度条（分母排除已取消任务）、计划待批准卡片、最终报告待验收卡片、自动派发关闭时的手动派发按钮、暂停横幅（含原因/时间与「恢复派发」按钮；顶部/输入框胶囊显示「暂停派发」）、成员列表、任务卡片、团队消息区、最近动态（按任务分组 + 可折叠组头，最多 24 条）、指标（首次通过率按 done/已完成任务计算）以及打开看板/取消团队入口。
- **暂停/恢复入口**：面板摘要、看板摘要与输入框胶囊按 `dispatchPaused` 显示「恢复派发」或「暂停派发」；暂停调用带可选原因 Prompt 与 `expectedRevision`；恢复调用确认后带 `expectedRevision`；暂停中 `dispatchNow` 入口隐藏/不可用。
- **任务卡片**：显示状态、实现/审查角色、依赖及状态（cancelled 显示为取消）、`writeScopes` 摘要、分支与提交哈希、证据/审查计数、冲突文件、集成错误、阻塞原因、取消原因/时间、审查反馈、首次通过标记、改派/编辑次数；提供「批准高风险任务」「重试任务」；任务非 `done`/`cancelled` 且团队非终态时提供「改派实现者」「改派审查者」「取消任务」；仅 pristine pending 且非终态团队显示「编辑任务」（JSON patch Prompt，必填非空对象、合法 JSON、至少一个字段）。改派 Prompt 可留空保持角色或输入新角色 id；遇到旧工作树未提交 WIP 拒绝时弹出破坏性二次确认「丢弃并改派」并以 `discardWip: true` 重试；其他失败提示错误。
- **终态操作（面板最终卡片、看板最终卡片、输入框胶囊）**：`completed`/`cancelled` 团队显示终态横幅；若为并行团队且 `hasRetainedWork(team)` 为真（存在非空 `retainedWork.worktrees/branches`、`retainedWork` 缺少数组字段，或任一成员 `cleanup === "session_kept"`），显示「清理保留工作树」（破坏性确认，调用 `cleanupRetained`）；无保留工作时显示「删除团队记录」（破坏性确认，调用 `deleteTeam`）。操作使用团队根会话 ID（`actSession`）；删除确认文案说明记录删除后同根会话可重新创建。`runAction` 成功提示与删除均优先展示后端返回的 `message`：清理部分残留（`retained:true`）展示残留提示，删除返回 `cleanupPending:true` 时提示“团队已标记删除，清理将在后续自动重试”且**仍按成功处理**、继续清理本地缓存/刷新；只有 `ok:false`（如 tombstone 写失败）才报错并保留团队。
- **删除竞态处理**：删除成功后 GUI 写入单调时间戳的删除墓碑（`deletedTeamAt`），会丢弃删除前发起的旧快照（拒绝应用），避免旧团队回写；等待该团队根会话、成员、任务会话及别名相关 in-flight 快照请求结束后，清除本地 cache/alias/相关 `activeRootKey`/`boardPinnedRoot` 并刷新根会话。收到 `rpc.agent-team.changed` 且 `reason === "team.deleted"`（或 `team.projection.rebuilt*` 时刷新）也会触发刷新/清理逻辑；删除后同一根会话新建的团队快照（请求时间戳晚于墓碑）可正常进入并清除墓碑。
- **成员显示**：退休/已取消成员行不可点击打开旧会话；退休行显示“已退休（原因）· 会话已停用”与任务号，状态列显示“已退休”；已取消成员显示“已取消 · 会话已停用”；若所有成员都不可点击，成员区标题提示“成员会话已停用”。任务卡片可打开当前实现/审查会话（旧会话已退休后不再能从行内跳转）；`cancelled` 任务或对应成员已退休/取消时链接改为不可点击的“实现会话已停用/审查会话已停用”文本。
- **团队消息区**：团队侧边面板展示 `team.messages` 尾部最多 5 条（倒序），任务看板不展示团队消息分区；每项含发送方/接收方角色与任务标签（`负责人`、角色名、`#任务ID`）、正文截断 200 字、时间与投递状态：已投递（accent 点、无文字 badge）、已停止（subtle badge：`stoppedAt` 存在，或团队终态下未投递；若 `stoppedReason` 存在则展示 `停止原因：…` 截断 80 字）、投递失败（danger badge，未停止且未投递且 `attempts >= 3`）、待投递（warning badge，未停止且未投递且仍可重试）；无消息时不渲染该区域。GUI 不提供发送消息入口。
- **任务看板（右侧边栏面板 `team-board`）**：作为右侧边栏标签页与「团队」面板并列打开，不再弹出独立辅助窗口；顶部提供状态筛选下拉框（全部 / 未完成 / 待办 / 进行中 / 审查中 / 已阻塞 / 已完成 / 已取消，按团队记忆；未完成显示四列未结束状态，单状态只显示对应列并沿用列内滚动）；支持多团队切换（基于已缓存团队）、刷新列表、刷新快照、打开团队面板、暂停/恢复派发、查看计划与最终报告卡片；六列布局（待办、进行中含 `rework`、审查中、已阻塞、已完成、已取消），在侧边栏宽度下自适应列数；终态团队的清理保留工作树/删除团队记录按钮位于其最终卡片中；进度与计数排除已取消任务并单独显示“已取消 N”。
- **输入框胶囊（`team`）**：显示团队状态摘要（含暂停徽章）并展开快捷操作（打开面板、打开看板、刷新快照、按状态显示批准计划、批准门禁、接受/退回最终报告、暂停/恢复派发、继续派发、提醒负责人、取消团队，以及终态下的清理保留工作树或删除团队记录）。任务级编辑/改派/取消入口在面板/看板任务卡片中。
- **会话头部徽章**：展示当前团队运行成员数，点击切换团队面板。
- **左侧栏提醒区（`team-reminders`）**：`gui/init.ts` 在 `sidebar.section`（`order: 0`，在插件分区中尽量靠前；能否位于宿主「置顶」区之上取决于宿主排序）注册轻量只读提醒区 `team-reminders`，由 `gui/sidebar-reminders.ts` 的 `renderTeamReminders` 渲染，**方案 I「需要你操作卡 + 进行中胶囊」**：外层容器与标题行均不加水平内边距（`px: 0`，与宿主侧栏导航项左对齐）；标题行 = `team` 图标（16px `text-weak`）+ 「智能体团队」（14px `text-base` medium，与「自动化」等导航项同字号）+ 间距 8；需要你的团队（待验收/待处理）各占一张淡色卡片，前置 logo 为**责任成员的 Bots 头像**（`avatarThumbnail`，配置取 `settings.memberAvatars[role]`，缺失回退默认；无成员时回退 `team` 图标），随后团队名（13.5px semibold）+ 第二行短状态文案（11px 状态色）+ 右侧圆形 ✓ 按钮（`go`，状态色填充 + `check` 图标，静态视觉；整卡 `role=button` 可点）；进行中团队压缩为一行：蓝色胶囊 `[◐ 运行成员/总成员]`（无运行成员时显示团队数，数字合并为单个文本节点如 `2/5`）+ 弱化文字「<团队名> 进行中」（多团队以 `、` 连接，单行截断；该文字用宿主原生 `ui.shimmer` 流光，宿主缺少 `ui.shimmer` 时安全降级为 `ui.text` 并保留颜色/截断属性）。责任成员选择（`pickResponsibleMember`）：计划审批/验收/派发暂停取负责人（`architect` 优先，否则首位未退休成员）；高风险门禁优先匹配门禁 `taskID` 或 `role` 的成员（如审查门禁用审查成员头像）；阻塞优先匹配 `blocked`/`error` 成员；已退休成员不参与。分类与文案：待验收（`status=awaiting_acceptance` 或 `needs.awaitingAcceptance`，短文案「待你接受交付 · 已完成/总数」）；待处理（待批准计划「计划待你审批」/ 含门禁时「计划待你审批 · N 项待确认」、高风险门禁「高风险任务 #id 待确认」或「N 个高风险任务待确认」、阻塞「团队已阻塞，等待处理」、派发暂停「派发已暂停」，仅阻塞且无计划/门禁时 `dot=status-danger`，其余 `status-warning`）；进行中（`active`/`integration_ready`/`planning`，说明回退「运行/总成员 成员运行中」→「已完成/总数 任务完成」→「待集成回写」→「规划中」→「等待派发」）；已完成/已取消不进入提醒区。完整说明写入卡片 `help` tooltip 与 `label`（含责任成员角色名）。卡片填充用 `status-success-bg` / `status-warning-bg` / `status-danger-bg`。`buildReminderChips` 仍保留待验收/待处理/进行中胶囊聚合（测试与复用；渲染层只消费进行中胶囊）。没有任何可提醒团队时返回 `null` **整块隐藏**。点击卡片切到该团队根会话（`Tabs.Open`）并打开「团队」面板，点击进行中胶囊只打开团队面板（不打断当前会话）。渲染用 `view.Memo("team-reminders", reminderSignature(items, chips), ...)`，版本只随条目集合（含短文案/责任成员角色与头像配置/运行数）与胶囊聚合变化，无轮询重绘。团队新进入待验收时弹一次 Toast「团队待你接受交付」（`acceptanceSeen` 去重，离开待验收后清除，再次进入可重新提醒）。旧 Bots 风格团队分区（成员头像与审批行）仍不挂载，团队状态、成员头像与审批按钮集中在右侧「团队」面板与「任务看板」；`gui/sidebar.ts` 的 12 布局引擎仍驱动团队面板头像墙与设置页预览。
- **设置页（`settings`）**：分为「通用」「角色模型」「侧栏」三个页签。通用页修改全局设置（默认模板、并发上限、最大返工次数、自动派发、并行写入）与「沙箱」设置组（沙箱模式/沙箱网络/沙箱 Git 写三个下拉及说明）；角色模型页提供 7 个角色模型下拉（“默认（继承主会话模型）”或可选模型）；侧栏页提供 Bots 风格预览、侧栏外观设置（布局、成员名称、`awake`/`pile` 的填充开关、需要你位置/尺寸、新消息显示方式、成员头像尺寸）、7 个角色头像选择器与「成员动作」分组（7 个角色各一个动作下拉：`自动（按角色默认）` / 全部动作中文名 / `关闭`，见 8.4）。设置页根节点不自带 `scrollY` 与 `h: "full"`，由宿主设置页统一滚动页头、页签与当前页签内容，避免嵌套滚动造成卡顿；其他面板/看板的滚动配置保持不变。设置搜索目标为 `team.roleModel.*` 时自动切到「角色模型」，为 `team.sidebar.*`/`team.memberAvatar.*`/`team.memberAction.*` 时自动切到「侧栏」。包含读写失败提示与保存并发控制。沙箱说明明确：**读策略为放开**（可读 `.env`/HOME 等可读文件，仅限制写入与网络，不要依赖沙箱隐藏 `.env`/密钥）；启用沙箱需 macOS `sandbox-exec` 可用，否则创建团队报错；`narrow` 仅适用于同时启用沙箱与并行写入的新团队，串行/非并行团队启用沙箱时保持 `off`，否则创建团队报错；沙箱设置仅对新团队生效（创建时固化）。
- **命令与提及**：注册命令/斜杠命令 `/team`（切换团队面板）、`/team-board`（打开任务看板）、`/team-settings`（打开设置）；提供「团队角色」mention provider，在输入框中补全角色文本（仅文本补全，不直接创建会话）。
- **日志诊断 GUI**：当前**没有**团队日志状态/重建的 GUI 按钮或面板；`getTeamJournalStatus` / `rebuildTeamProjection` 仅通过 RPC 调用（见 8.2）。
- GUI 通过 RPC 拉取快照并以短间隔轮询兜底，同时监听 `rpc.agent-team.changed` 事件提示刷新（含 `team.mode` 更新模式缓存）；渲染层以 `team.revision` 做旧快照丢弃。

### 8.4 团队侧栏与成员头像（Bots 风格）

- **左侧栏仅保留轻量提醒区**：左侧栏不再挂载 Bots 风格团队分区（无「智能体团队」成员头像墙、无审批行），只在 `sidebar.section` 挂载 `team-reminders` 提醒区（见 8.3：待验收/待处理/进行中行，空时整块隐藏）；计划审批、门禁与成员查看均在右侧「团队」面板完成。
- **状态映射与“需要你”分组**：团队级 `needs` 优先落地到成员——`awaitingPlan`/`awaitingAcceptance` 使主代表（架构师或首位成员）进入 `waiting`；`pendingGates` 中与成员 `taskID` 或 `role` 匹配的成员进入 `blocked`；`blocked` 团队全部在职成员进入 `blocked`；`completed` 团队全部休眠（按成员状态 `done`/`idle`，不进入“需要你”）；其余成员按 `status` 映射（`blocked/error` → `blocked`，`running/waiting` → `working`，`done` → `done`，否则 `idle`）。任务面板成员头像墙中，`needsYou(state)`（`waiting`/`blocked`）的成员从主布局 faces 中分离出来单独成组：`needsPlace` 控制该组在主布局上方（`above`）或下方（`below`），`needsSize` 取 `small`（基准头像的 2/3，下限 22）或 `large`（与主位大头像一致的 40–60 尺寸，按宽度自适应）；组内采用 name-aware 网格自动换行（名称显隐遵循 `names` 设置），并为每个需要你成员在名称/头像下方预留 14px 状态行（`waiting` → 黄色 `status-warning`「需要你」，`blocked` → 红色 `status-danger`「已阻塞」，与设置页预览一致；隐藏名称时状态行仍显示在头像下方），计入舞台总高且不重叠不溢出，无需要你成员时不影响布局。
- **团队面板“成员头像”卡片（纯展示不可点击）**：团队面板（`team`）在摘要下渲染独立「成员头像」卡片（`gui/init.ts` 的 `renderMemberAvatarsSection` 调用 `gui/sidebar.ts` 的 `renderMemberFlowCard`，导出名保持不变），依次呈现：标题「成员头像」+「<任务数> 任务 · <成员数> 成员 · <动态数> 条动态」统计（已移除旧的展示模式提示标签）、团队名称、最近任务条（`t7-review | 标题 · 状态`）、成员头像墙、真实动态行（最近活动文案 + `HH:MM`）与步骤进度轨（只渲染已到达的 `done`/`current` 步骤，未到达的 `todo` 步骤完全不出现，分隔符「—」只插在可见步骤之间，无可见步骤时不渲染 `steps` 行；仅按卡片当前展示任务的 `status`、`reworkCount`（或 `verdicts` 含 fail 兜底）与 `blockedStage` 推导真实进度：`done` 为蓝点 `accent` + `text-weak`（通过步为绿点 `status-success`），`current` 为蓝/绿点 + `text-base` + `weight: medium`；`pending`/`cancelled`/无任务不显示步骤轨，`in_progress` 仅「派发」，首次 `review`「派发 — 提交审查」，`rework`「派发 — 提交审查 — 返工 — 修订」，返工后再 `review` 追到「重新提交」，首次 `done`「派发 — 提交审查 — 通过」（跳过未发生的返工/修订/重新提交），返工后 `done`（`reworkCount>0`）显示全六步，任何 `blocked` 均不显示绿色通过；不再取决于全队 `team.activity` 最大步骤或 `team.messages` 条数）。任务条在任务状态为活动状态（`in_progress` 进行中、`review` 审查中、`rework` 返工中）时，id、标题与状态三处文字均使用宿主原生 `ui.shimmer(formatted, props)` 流光（保留标题 `truncate`+`grow`、状态 `noWrap` 原布局）；非活动状态仍用普通 `ui.text`；宿主/测试桩缺少 `ui.shimmer` 时安全降级为 `ui.text` 并保留原颜色。整张卡片与头像墙均**纯展示不可点击**（`cursor: default`，无 `onPress`/`role`），成员会话跳转保留在下方「成员」分区；直接渲染 `renderMemberAvatarWall` 且传入 `onOpenFace` 时仍支持可点击头像（测试覆盖）。展示成员由 `selectCurrentTeamMembers` 计算：每个任务只保留当前实现者（`authorMemberID`/`ownerSessionID`）与当前审查者（`reviewerMemberID`/`reviewerSessionID`），隐藏被返工/改派替代的旧成员，另保留未绑定任务且 `running/waiting/blocked` 的在职成员；排除退休（`retiredAt`）与 `status=cancelled` 成员，无任务引用时按“任务+席位”取最新成员兜底。
- **最近动态按任务分组与可折叠组头（含时间线流光与运行点闪烁）**：团队面板「最近动态」取样最近 24 条（`renderPanel` 调用 `renderActivitySection(view, actSession, team, 24)`，最新在前；不足 24 条时 hint 显示实际条数 `来自任务板与成员会话 · 共 N 条`，无动态时保持「暂无动态。」与 hint「来自任务板与成员会话」）。24 条内按 `at` 倒序，并按 `decomposeActivity(item, team).taskID`（缺失时回退 `item.taskID`）分组：同一 taskID 的动态汇为一组；无 taskID 的团队级动态（建队、计划审批、最终验收、团队消息等）归入「团队」组。组间按组内最新一条动态的 `at` 倒序，组内按 `at` 倒序（最新在上），组与组之间用 1px `border-weak` 细分割线（`mx: 5, my: 8`）区分。组头为整行可点击的折叠条（`role: "button"`、`cursor: "pointer"`、`hover: "surface-hover"`、`px: 5, py: 4, radius: 6`、`gap: 6`），依次包含：折叠箭头（`chevron-down` 展开 / `chevron-right` 折叠）、`#taskID` subtle 徽标（「团队」组用「团队」徽标）、任务标题（从 `team.tasks` 按 `task.id === taskID` 取 `task.title`，12px medium 单行 `truncate` 并带 `help` 全名；找不到任务时回退最新动态的 `ev.title` 或原文；团队组无任务标题）、`N 条` 与最新时间（`fmtTime`）。点击组头切换收起/展开，默认展开；状态保存在 `activityGroupCollapsed`，按 `${sectionSessionID}:${groupKey}` 记忆（`groupKey` 为 `task:<taskID>` 或 `team`）并触发 `changed.Fire()`；折叠后该组内部动态行完全不渲染。组内动态行容器统一 `px: 5`（去掉纵向 `pt/pb`），与组头 `px: 5` + 12px chevron 图标组成同一水平列：12px 状态槽中心为 `5 + 12/2 = 11px`，与组头箭头中心完全对齐，正文左起点为 `5 + 12 + 6 = 23px`（`activity-content` 为 `gap: 4`，并承担行间纵向留白 `pt: 4`、`pb: 4`，行间距视觉效果仍为 8px）；组内容由 `activity-group-body:<group.key>`（`pt: 4`）包装，组头与首条动态留 4px、行与行之间由内容列 `pt/pb` 与分割线 `my: 8` 拉开呼吸感；行容器移除 `pt/pb` 后 gutter 的 connector（`grow: 1`）+ 3px tail 撑满整行并连续接到下一行圆点，静态竖线不再出现行间空隙；行级时间线只保留静态元素——12px 状态槽 + 6px 圆点（`tone` 配色）、组内非末行的 1px `clip: true` 静态连接线（底色 `border-weak`）及底部 3px 尾段，动态行尾不再重复渲染 `#taskID` 徽标（统一由组头展示）。流光改为「每个运行中的展开分组仅一条组级连续流光轨道」：只有运行时分组（`activityGroupRunning`：有 `taskID` 的分组须对应任务为 `in_progress`/`review`/`rework`；无 `taskID` 的团队组须 `team.planStatus === "awaiting_approval"` 或 `needs.awaitingPlan` / `needs.pendingGates` 非空，且团队活跃）且组内 ≥2 条动态时才渲染 `activity-flow-track:<group.key>`——该轨道 `pin: { left: 5, top: 10, bottom: 最后一行估算高度 - 6 }`（组内容 `pt: 4` + 槽中心 `6` = 首行圆点中心 `10`，行无 `pt`；末行圆点中心距底为末行估算高减 `6`）、`w: 12`、`align: "center"`、`justify: "start"`、`clip: true`、无 `loop`，与圆点/竖线共用同一 gutter 中心线；其 in-flow 子节点 `activity-flow:<group.key>` 为 `ui.col` 流光容器（`w: 1`、`align: "center"`、`shrink: false`、不带 `loop`，因宿主 UI 契约中 `ui.col` 不支持 `loop`）；容器内三层柔光层各自作为 `ui.box` 携带相同的 `loop: "slide:<秒>:0:<正 dy>"`（宿主契约仅 `ui.box`/`ui.frame`/`ui.shader`/`ui.canvas` 支持 `loop`），从各自自然位置同步向下移动、相对间距不变，从组内第一个点连续向下流到最后一个点，不再每行一段各自循环。流光不再是短硬竖条，而是向任务条 `ui.shimmer` 渡光观感靠拢的「亮核 + 渐隐拖尾」多层柔光：容器内自上而下堆叠三层同色 `#86efac`（比 `status-success` 更亮的绿色常量 `ACTIVITY_FLOW_COLOR`）光带——拖尾层高 18px、`opacity: 0.18`，中层高 12px、`opacity: 0.42`，底部亮核高 10px、`opacity: 1`、`radius: 1`，总高 40px（36–52px），底部亮核领先向下、上方拖尾渐隐，形成连续渡光；各层均为 `ui.box` 且不带 `pin`，`loop` 直接施加在各层 `ui.box` 上（容器 `ui.col` 不带 `loop`）。`dy` 与时长按组内各行 `activityFlowDistance(ev, expanded)`（32–144px，含内容列 `pt/pb` 4，视紧凑单行/元信息/展开收起正文而定）求和估算：轨道跨度为组内行高总和减去最后一行高度，光团从顶边进入并完整滑出底边，`dy = 跨度 + 光团总高度`，时长 `clamp(dy/30, 3, 12)` 秒（比旧的 `clamp(dy/60, 2, 6)` 慢约一半以上，上限放宽到 12 秒）并随展开/收起正文重算；`clip` 保证不溢出、不越过组边界、不跨组。运行点闪烁同样限定在运行中的分组：仅在活跃运行团队中，取「最靠上的可见运行中分组」（跳过折叠组与已完成/静态组）的第一条动态状态点使用宿主原生 `loop: "blink:1.2:0.25"` 持续闪烁；折叠最顶运行中组后运行点移到下一个可见运行中组的首条动态，全部折叠或没有任何运行中分组时全树没有 `blink`/`slide` `loop`。`loop` 只施加在 in-flow 子节点上，绝不施加在 `ui.image` 或任何带 `pin` 的定位节点上；不引入 JS 定时器/轮询重绘，减少动效模式下由宿主自动暂停。
- **头像墙排布与空态**：舞台宽度随面板宽度自适应：`renderMemberFlowCard` 先扣除卡片自身水平 padding（`pad: 10`，左右共 20）再把宽度传给 `renderMemberAvatarWall`，`flowStageWidth(width,narrow)` 取 `max(200, round(width - (narrow ? 20 : 24)))`（宽度未知时按 340，去掉 520 上限，宽窗口下头像墙随面板宽度线性增长），因此团队面板卡片（测试同样覆盖宽度 340 调用）中 `stageWidth = props.width - 44`，`face-wall` 本身不再依赖 `clip` 裁切溢出；非布局感知模式按最多 4 列的等宽网格排布，1–4 成员只占一行、随行数增长，0 成员显示紧凑空态（高度不超过 100）；`layoutAware=true`（团队面板卡片）时按设置里的「侧栏布局」（12 种）、「成员头像尺寸」（三档）、「成员名称」（`sidebar.names`）、「填满大尺寸位置」（`sidebar.fill`）、「“需要你”的位置/尺寸」（`needsPlace`/`needsSize`）与「新消息」（`news`）排布：`computeLayoutGeometry` 使用 **name-aware 网格引擎**，列宽按成员名字实际像素宽度（CJK/全角按字号、西文约 0.58 字号估算）加间距计算（单格最小约 56px），头像尺寸在 22–60 之间自适应，行高 = 头像 + 名称行（约 `size + 28`；开启 words 气泡带时 +19px；需要你分组额外 +14px 状态行，并为状态文字保留最小列宽 34px），高度随行数增长、不重叠不越界；所有成员都展示（不分页不隐藏；`pile` 的超出部分以「+N」呈现），同角色序号徽标与休眠成员压暗 0.55 保留。`names` 控制非列表布局是否显示头像下名称（`sidebar.names[layout] ?? NAMES_DEFAULT[layout]`，默认 `teams/spotlight/orbit` 显示、其余隐藏），列表布局（`chats`/`names`/`status`）恒显；隐藏名称时行高/列宽/舞台高度重算，不保留空行，头像节点保留完整 `label`/`help` 名称。名字单行显示并带 `help` 全名；单格宽不足约 56px 或名字放不下时隐藏名字（仅保留头像与 `label`/`help` tooltip），不再出现「审查…」这类截断名字；名字宽度足够时完整显示不截断。`fill` 只对 `awake`（默认开）/`pile`（默认关）生效：`awake` 活跃成员或 `pile` 主成员+置顶不足 3 且 `fill=true` 时，按 faces 顺序把最靠前的睡眠成员提升为主位大头像（最多补到 3 个），其余仍在休眠栏/堆叠，提升后的成员保持原状态（仍压暗，不强制唤醒动画），`fill=false` 不提升；不会与需要你分组重复。**新消息摘要**由 `memberNewsText` 为每位成员派生：优先 `team.messages` 中与该成员相关（from/to 角色或 taskID 匹配）的最新一条，否则 `team.activity` 按 `taskID === member.taskID`（无 taskID 时按 role 匹配）从新到旧的第一条可读文本，再否则用任务状态/阶段兜底（如“审查中 · 等待审查”“返工第 N 次”“已完成”）；文本去掉任务前缀并截到约 40 字；需要你（waiting/blocked）成员不显示，无摘要不显示。展示按 `sidebar.news`：`words` 在头像上方渲染圆角气泡（`h:17`、`px:5`、`radius:6`、`surface-2` 填充、`border-weak` 描边、10px `text-strong` 单行省略摘要，`truncate` + `help` 完整摘要，与设置页预览一致），名称仍在头像下方（若该 cell 显示名称），列宽不足（约 <72px）或头像过小（<28px）时自动降级为 `icon` 角标，行高/格高包含 +19px 气泡带；`chats` 行的 words 气泡同样位于头像上方（与预览 `spokenRow` 一致）；`icon` 仅在头像左上角显示成员头像色（`face.color || "accent"`，缺失回退 accent）的圆形 speech-bubble 角标（不占布局空间，图标仍为 `bg-base`、`help` 为摘要），不同成员配色不同且不与右下角序号徽标或右上角需要你标记重叠；设置页预览角标同步取成员色；`off` 不显示。12 种布局语义：`grid` 等大 name-aware 网格（窄屏约 40–48 且 4 列上限，宽屏按 `wideGridMaxCols` 放宽到 6–8 列、头像放大至 53–60 并居中不拉出巨大空白；人多自动加行；旧值 `cards` 映射为 `grid`，非法设置值在清洗与 `layoutOf` 中回退默认 `awake`，`computeLayoutGeometry` 的未知分支仅作防御性 `grid` 兜底）；`dock` 最小 28px 按列宽自动换行并保留名字（名称开关遵循 `names`，宽屏上限放大到 56，不再压扁）；`chats` 行布局（`words` 模式在行上方/头像上方显示圆角摘要气泡 + 约 28px 小头像 + 名字，名称恒显，摘要优先取该成员派生摘要并回退角色/状态；`news=off` 时不显示）；`names` 紧凑列表（18px 小头像 + 名字，一行一人，纵向增长，名称恒显，消息摘要退化为角标）；`status` 分「进行中」（`working/thinking`）与「最近」（其余）两组（需要你成员已单独成组），名称恒显，组标题 + name-aware 网格；`awake` 有活跃与休眠时左右分栏——左区活跃成员大头像 name-aware 网格（`fill` 开启且活跃不足 3 时按顺序提升睡眠成员进左区，无休眠时活跃区占满整宽），休眠卡片 `sleep-rail-card` 的顶部与左区活跃摘要气泡外框/活跃 cell 顶部对齐（同一 `padTop + cardPad` 基准，不再按内容高度垂直居中；活跃成员均无摘要气泡的 `icon`/`off` 布局同样顶部对齐且不越界），左区内水平居中保持不变，且单元格最大宽 240–280px（宽屏不过度拉伸稀疏）；休眠区改为独立弱化卡片 `sleep-rail-card`（`fill: "surface-2"`、`border: "border-weak"`、`radius: 10`，四周 `pad: 8`、与左区间距 ≥8px，替代旧的裸竖向 `awake-divider`），标题「休眠 · N」在卡片内顶部（已去掉标题右侧的 `grow` 横线，仅保留标题文字，宽度严格在卡片内），网格在标题下方且完全落在卡片 bounds 内；窄屏（舞台 ≤520）卡片宽度按实际网格自适应而非固定 42%：`names` 开启、休眠 ≤6 且左区仍保留 ≥160px 宽度时采用 2 列带完整名字，`cardW = 2*cellW + gap(7) + 2*pad(8)`；否则头像-only，可用宽度足够时 `cols=4`、否则 `cols=3`，`cardW = cols*(mini+6) + (cols-1)*7 + 2*pad(8)`（极窄时按可用宽度收缩，右缘保留 4px 安全距离），舞台高度随更高一栏重算；休眠网格 `gapX/gapY = 7`（原 4），mini 头像随 `sidebar.size` 与舞台宽度自适应（小/窄 22、中 26、宽屏/大 28–32），头像-only 仍保留全名 `label`/`help` tooltip；宽屏（舞台 >520）卡片宽约占 28–35%（`round(stageWidth * 0.32)`，左区保留 ≥240），头像-only 列数按可用宽度提升至 5（舞台 ≥700）/6（舞台 ≥1000），活跃大头像分档放大（常规 40–60，舞台 ≥700 上限 72、≥1000 上限 96），`layoutNameGrid` 的 `sizeCap` 跟随请求尺寸而不再硬压回 60；无活跃成员时同样使用整宽 `sleep-rail-card` 弱化卡片（标题在卡片内顶部，网格在卡片内），舞台高度随休眠卡片内容增长（含顶部偏移与底部 8px 留白）；`pile` 主/置顶成员大头像（`fill` 开启且不足 3 时提升睡眠成员补齐）+ 其余最多 5 个重叠堆叠（超出显示「+N」），高度固定可控不溢出；`starters` 中间主成员大头像 + 左右各 1 名首发 + 其余下方替补 name-aware 网格，窄宽度自动缩小头像保证不重叠；`recent` 左侧主成员大头像 + 右侧最近成员（最多 4 人，按最近活动/创建时间排序）+ 其余下方 name-aware 网格；`spotlight` 1 位焦点成员（`working` 优先，其次主成员）居中大头像 + 其余 22px 头像-only 行自动换行（保留全名 tooltip）；`orbit` 主成员居中（主卡片高度含名称/头像上方 words 气泡带，轨道半径按主卡片实际矩形避让）+ 最多 6 人椭圆轨道（头像-only、tooltip 全名、不重叠）+ 超出成员进入下方 name-aware 小网格；`teams` 团队标题行 + 成员 name-aware 网格（单团队场景，名称默认开启，宽屏列数随 `wideGridMaxCols` 增长并适度放大头像）。**进行中头像动作场景库（`memberActions`）**：`face.state === "working"`（`running/waiting`）的成员使用 `Avatar.frame(..., { seed: 0, time: 0, state: "working", age: 0 }, px)` 的 working 姿态静帧（age=0 避免引擎彩带/转身）；头像尺寸 ≥32px 时按角色设置（`resolveMemberAction(role, memberActions)`）在 `art-box` 内叠加动作道具场景（`renderMemberScene(face, size, actionId)`，实现于 `gui/member-scenes.ts`）。动作库：`typing` 桌前打字（迷你桌板 + 闪烁键帽 + 两侧小手）；`review-paper` 审卷打勾（右下小卷子/清单 + 上方微动笔 + 绿色 `check` ✓ 闪烁）；`terminal` 终端敲命令（小终端窗口 + 横条 + `›` 提示符与光标闪烁）；`blueprint` 蓝图搭积木（小图纸网格 + 闪烁积木 + 尺子轻移）；`writing` 翻书写字（`file-document` 小书页 + 笔微动 + 文字行闪烁）；`testing` 跑测试/清单（`checklist` 小清单 + 数个绿色通过点错落闪烁）；`design` 调色盘/小屏幕（`monitor` 小窗口 + 色块闪烁）；`inspect` 放大镜巡查（`magnifying-glass` 小幅滑动 + 闪烁点）；`off` 关闭动作（仅保留 working 姿态静帧，无道具）。`auto` 默认映射：architect→blueprint、backend→terminal、frontend→design、test→testing、review→review-paper、docs→writing、builder→typing；未知角色回退 `typing`。所有道具仅用 `ui.box` / `ui.icon` / `ui.text` / `ui.row` / `ui.col` 等自包含节点叠在 `art-box` 内，底部场景为右下角序号徽标留白，不越出画框、不遮挡名字、序号徽标、需要你标记与新消息角标；`loop` 动画只用 `blink`/`slide` 且仅施加在 in-flow 子节点，绝不施加在 `ui.image` 或带 `pin` 的定位节点上；非 `working` 成员与头像尺寸 <32px 不画任何道具；不引入 JS 定时器或帧循环。**其中 `typing` 场景（桌前打字）**： `Avatar.frame(..., { seed: 0, time: 0, state: "working", age: 0 }, px)` 的 working 姿态静帧（age=0 避免引擎彩带/转身），头像尺寸 ≥32px 时在头像底部叠加迷你桌板 + 闪烁键帽 + 两侧小手（颜色取该成员 `face.color`）；头像本身不再上下位移（无 `art-bob` 包装，working 与 idle 分支结构一致：`ui.image` 直接作为 `art-box` 子节点并 `pin` 在 (3,3)），桌前打字的动效改由 in-flow 键帽/小手的宿主原生 `blink` `loop`（键帽 `blink:<s>:<low>` 错落闪烁、小手 `blink:<s>:<low>` 轻敲）实现；桌板为普通定位节点（无 `loop`），键帽位于已定位的 `keys` 行内、两只小手位于同一已定位的 `hands` 行（`pin { left, right, bottom }` + `justify: "between"`）作为 in-flow 子节点；不对任何带 `pin` 的节点或 `ui.image` 施加 `loop`。桌板/手位于头像画框底部范围内，不遮挡下方名字与右下角序号徽标；头像尺寸 <32px 时只换 working 姿态、不叠桌子；非 working 成员保持 `idle` 静帧。不引入 JS 定时器/帧循环。**0 成员空态**显示居中“✦”+ 标题/说明：`needs.awaitingPlan` 或 `planStatus=awaiting_approval` 时显示“计划待你批准”与 `计划 r<team.revision> · <任务总数> 个任务`；`status/planStatus=planning` 时显示“等待计划 / 团队已创建，成员尚未物化”；团队 `blocked` 时显示“等待成员 / 团队已阻塞，成员尚未物化”；其他情况显示“暂无成员 / 任务派发后显示成员头像”。成员名称在同角色多成员时去掉数字后缀显示纯角色名，右下角保留 1、2… 序号徽标；头像使用 `Avatar.frame` 的静帧 data URL，缺引擎/帧函数时降级为空白占位块。左侧栏不再挂载任何团队区块。
- **团队审批行与快捷按钮**：团队级提醒位于“需要你”分组顶部（`gui/sidebar.ts` 生成），文案与动作如下：
  - 待批准计划：“待你批准 · N”（N = 1 + 待确认高风险任务数），按钮「批准计划」「退回修改」；
  - 每个待确认高风险任务：“高风险任务 #id 待确认”，按钮「批准」；
  - 待最终验收：“待最终验收 · 1”，按钮「打开看板」；
  - 团队 `blocked` 且无上述提醒时：“团队已阻塞 · 等待处理”。
  审批行显示团队标题、主代表头像与状态文字，点击打开团队面板；快捷按钮分别调用 `approvePlan`（携带团队 revision）/`rejectPlan`/`approveTaskGate`，动作完成后强制刷新侧栏摘要；`awaitingPlan` 与 `pendingGates` 同时存在时两者都列出（计划行计数包含门禁数）。
- **12 种布局与切换位置**：在「设置 → 智能体团队 → 侧栏 → 侧栏布局」切换，顶部 232 宽预览卡使用 9 位布局示意成员与 2 个示例团队实时展示当前布局（静态、无交互）：含 1 位主成员、1 位置顶成员、1 位“需要你”、4 位休眠成员、3 条动态摘要（后端两位演示 1/2 序号徽标），让 12 种布局各自出现标志性结构，并让新消息、填满、名称、需要你位置/尺寸、头像尺寸的切换都能在预览中看出变化。布局 id 固定为 12 种（顺序即设置下拉顺序），旧值 `cards` 自动映射为 `grid`（`grid` 开启名称时按旧 cards 风格渲染）：

| 布局 id | 名称 | 说明 |
| --- | --- | --- |
| `chats` | 动态列表 | 真正的行布局：每行 = `words` 模式在行上方（头像上方）显示圆角摘要气泡 + 约 28px 小头像 + 名字（名称恒显，摘要来自成员派生新消息并回退角色/状态；窄列降级角标，`news=off` 隐藏摘要），人多纵向增长。 |
| `names` | 紧凑列表 | 每行 = 18px 小头像 + 名字，一行一人，纵向增长；名称恒显，摘要退化为角标。 |
| `status` | 按状态 | 分「进行中」（`working/thinking`）与「最近」两组（需要你成员另组），名称恒显，组标题 + name-aware 网格。 |
| `awake` | 醒着与睡着 | 活跃成员居左 name-aware 网格，休眠卡片顶部与活跃摘要气泡/活跃 cell 顶部对齐（无休眠时占满整宽）；`fill` 默认开启，活跃不足 3 时按顺序补睡眠成员进左区；休眠成员收进右侧独立弱化卡片 `sleep-rail-card`（`surface-2` + `border-weak` + `radius: 10` + 四周 `8px` 内边距，与左区留 ≥8px，无裸竖线；「休眠 · N」标题仅保留文字、右侧无横线，与网格在卡片内、间距 6–8px；`names` 开启、休眠 ≤6 且左区 ≥160px 时 2 列带完整名字，否则窄屏按可用宽度 4/3 列、宽屏 5/6 列头像-only，卡片宽约占 28–35% 随窗口增长）。 |
| `pile` | 堆叠 | 主/置顶成员大头像（`fill` 开启且不足 3 时提升睡眠成员）+ 其余重叠堆叠（最多 5 个，超出显示「+N」），高度可控不溢出。 |
| `starters` | 首发与替补 | 中间主成员大头像、左右各 1 名首发，其余在下方替补 name-aware 网格；窄宽度自动缩小头像。 |
| `recent` | 最近活跃 | 左侧主成员大头像 + 右侧最近成员（最多 4 人），其余收到下方 name-aware 网格。 |
| `grid` | 网格 | 所有成员等大（窄屏约 40–48，宽屏放大至 53–60），按名字宽度自适应网格（窄屏 4 列上限，宽屏按可用宽度放宽到 6–8 列并居中），人多自动加行；名称/摘要按设置显示；旧 `cards` 映射为 `grid`，非法设置值回退默认 `awake`。 |
| `teams` | 团队 | 团队标题行 + 成员 name-aware 网格（单团队场景，名称默认开启）。 |
| `spotlight` | 聚光灯 | 1 位焦点成员（`working` 优先，其次主成员）居中大头像，其余以 22px 头像-only 行展示并换行（tooltip 全名，words 摘要退化为角标）。 |
| `orbit` | 轨道 | 主成员居中（卡片含名称/头像上方摘要气泡带时按实际矩形避让），最多 6 人围成椭圆轨道（头像-only、tooltip 全名、不重叠），超出 6 人进入下方小网格。 |
| `dock` | 停靠栏 | 最小 28px，按列宽自动换行成多行，名称按设置显示或隐藏（不再压扁/重叠）。 |

- **设置页“通用/角色模型/侧栏”**：通过 `/team-settings` 或设置页打开「智能体团队」；顶部页签为「通用」（默认配置 + 沙箱）、「角色模型」（7 个角色模型下拉）、「侧栏」（预览、侧栏设置与 7 个角色头像选择器）。侧栏设置字段与清洗规则：

| 字段 | 默认 | 取值与清洗 |
| --- | --- | --- |
| `layout` | `awake` | 12 种布局 id；`trim()` 后 `cards` → `grid`；未知/非字符串回退 `awake`。 |
| `names` | `{}` | 仅接受普通对象，只保留 12 种合法布局键的布尔值；列表布局（`chats`/`names`/`status`）恒显名称，其余头像布局按布局记忆（默认 `teams/spotlight/orbit` 显示，其余隐藏）。 |
| `fill` | `{}` | 仅接受普通对象，只保留合法布局键的布尔值；只有 `awake`（默认开）与 `pile`（默认关）有“填满大尺寸位置”开关。 |
| `needsPlace` | `above` | `above`（布局上方）或 `below`（布局下方）；非法回退 `above`。 |
| `needsSize` | `small` | `small` 或 `large`；非法回退 `small`。 |
| `news` | `words` | 团队面板成员头像上的新消息摘要显示方式：`words`（头像上方圆角气泡 10px 单行省略摘要，名称仍在头像下方，窄列或小头像时自动降级为图标角标）、`icon`（仅头像左上角成员头像色 `face.color || "accent"`（缺失回退 accent）圆形 speech-bubble 角标 + tooltip，不同成员颜色不同）、`off`（隐藏）；需要你成员不显示、无摘要省略；非法回退 `words`。 |
| `size` | `medium` | `small`/`medium`/`large`（头像基准尺寸 32/48/60）；非法回退 `medium`。 |

- **侧栏外观设置页行（填充/新消息）**：设置页「侧栏」页签在预览与布局下拉后按当前布局依次渲染「成员名称」（`team.sidebar.names`，按布局记忆；列表布局恒显）、「填充」（`team.sidebar.fill`，仅 `awake` 默认开/`pile` 默认关显示，开关写回 `sidebar.fill[layout]` 并保留其他布局记忆）、「“需要你”的位置」（`team.sidebar.needsPlace`）、「“需要你”中的成员尺寸」（`team.sidebar.needsSize`）、「新消息」（`team.sidebar.news`，选项 `words`/`icon`/`off` 分别显示“文字摘要/仅图标/隐藏”，写回 `sidebar.news`）与「成员头像尺寸」（`team.sidebar.size`）；其中「成员名称」「填充」「“需要你”的位置/尺寸」「新消息」的描述统一写「团队面板成员头像」（左侧栏团队分区已移除，不再出现「仅左侧栏」文案）：这 5 项全部由团队面板成员头像卡片（`renderMemberAvatarWall`/`computeLayoutGeometry`）消费，同时反映在设置页预览中（成员名称按布局记忆并在列宽不足时隐藏且保留 tooltip）；新消息描述为“成员的最近活动/待办摘要在团队面板成员头像上的显示方式：文字摘要显示在头像上方，窄列或小头像时自动降级为图标角标”。这些行均通过 `onChangeSidebar` 交由 `gui/init.ts` 的 `updateSidebarSetting` 合并并持久化。`gui/sidebar.ts` 的 `SIDEBAR_SETTINGS_ENTRIES` 为上述每项提供搜索入口（含 `team.sidebar.fill` 与 `team.sidebar.news`）。

- **成员头像（`memberAvatars`）与选择器**：按 7 个角色席位统一配置，每项为 `{ avatarId, material, color }`；默认值如下（引擎 `DEFAULT_ROLE_AVATARS` 与 GUI 兜底一致）：

| 角色 | 默认 `avatarId` | `material` | `color` |
| --- | --- | --- | --- |
| `architect` | `brain` | `solid` | `#1f7cf2` |
| `backend` | `bloub:hexagon:neutral` | `flat` | `#14b3a5` |
| `frontend` | `bloub:squircle:happy` | `flat` | `#8b5cf6` |
| `test` | `magnifier` | `glass` | `#1fbf68` |
| `review` | `shield` | `metal` | `#ff6a1a` |
| `docs` | `book` | `solid` | `#f8a01c` |
| `builder` | `plush:nexo:own` | `plush` | `#14b3a5` |

  「侧栏」页签为每个角色提供单开手风琴选择器（同一时间只展开一个角色）：顶部切换 Open Bot Avatar 与 Bloub 家族；OBA 家族提供全部 rig 与材质（`flat/solid/glass/metal/plush/sticker/matrix`）；Bloub 家族提供全量形状/表情/毛绒角色与风格（`flat/plush/sticker/matrix`）以及 12 色 `Avatar.PALETTE` 色板。选择新形状/身体时取该头像默认色，切换表情或风格时保留当前色；选择器与侧栏缩略图共用 `normalizeAvatarConfig`：仅兜底缺失/类型错误（非空字符串 `avatarId` 原样保留，缺失/空串回退 `cat`；`material` 非字符串默认 `solid`，字符串经 `Avatar.material` 仅做 `fuzzy`→`plush` 映射，未知字符串原样保留；`color` 不匹配 `^#[0-9a-fA-F]{6}$` 时回退该头像默认色）。持久化设置的合法性由引擎 `sanitizeMemberAvatars` 白名单负责。`memberAvatars` 清洗：只保留 7 个角色键（未知角色丢弃，缺失角色补齐默认）；`avatarId` 需为去空白后非空、长度 ≤64 且不含控制字符的字符串；`material` 必须属于 7 种材质白名单；`color` 必须匹配 `^#[0-9a-fA-F]{6}$`；任一字段非法回退该角色默认值。设置经 `setSettings` 合并清洗并持久化，GUI 侧保存后立即重绘。
- **成员编号规则**：同一团队内、同一角色按 `members` 原始顺序（排除已退休成员）从 1 递增编号为 `1..N`，不同团队互不影响；仅当该角色成员数 N > 1 时名称显示为“角色名 1 / 角色名 2…”，并在头像右下角显示序号徽标（`roleBadge`）；N = 1 不显示徽标。同一角色的所有成员实例共享该角色配置的头像（材质/颜色/外形），仅靠序号区分。设置页预览通过轮换角色演示多成员徽标。
- **Toast 行为**：`gui/init.ts` 在 `refreshTeamsDirectory` 中按团队摘要签名做 diff；当某团队新进入 `awaitingPlan` 或出现 `pendingGates` 时，对每个团队的一次状态跃迁只弹 1 条合并 Toast（经 `Toast.Info(title, description)`，宿主无 `Info` 时降级 `Toast.Show({ title, description, variant: "default" })`）：标题为“需要你批准计划”或“需要你确认高风险任务”，正文包含团队名与门禁数量/首个 `#taskID`；计划与门禁同时出现只弹这一条。已提示键存在当前窗口内存 `Set` 中，团队离开待审批/门禁状态后清除，下次重新进入会再次提示；不发送系统通知。待最终验收不走该 Toast。
- **点击行为**：分区标题（“智能体团队”及运行成员数）、团队审批行点击后只打开右侧「团队」面板（不切换当前消息会话）；**侧栏布局中的**成员头像、列表行、气泡、`teams` 展开后的成员小队点击后，若成员有 `sessionID` 则打开该成员会话，否则打开团队根会话将任务看板固定到该团队（没有会话时回退当前根会话/活动团队）；侧栏头像与设置页预览固定为静帧，不响应指针，无悬停动画。**团队面板“成员头像”卡片为纯展示不可点击**，成员会话跳转通过下方「成员」分区提供。团队面板下方“成员”分区仍保留成员会话跳转。
- **头像引擎 vendor 与许可**：`gui/vendor/bots-avatar/` 从本地 `rune-bots` 仓库的 `bots/` 逐文件复制而来（Rune Bots 插件），包含 `avatar.js`、`bloub.js`、`bloub_core.js`、`bloub_plush.js`、`bloub_coat_assets.js`、`bloub_plush_assets.js`、`finish.js`、`frame.js`、`motion.js`、`oba_plush.js`、`oba_plush_assets.js`、`oba_rig_*.js`、`oba_rigs.js`、`plush_tint.js`、`ribbons.js`、`sprite.js`、`utf8.js`、`assets/avatars/`、`assets/bloub/` 以及 `package.json`（`{"type":"commonjs"}`，声明 vendored 模块为 CommonJS）；适配层 `gui/avatar-picker.ts`（选择器、缩略图、`normalizeAvatarConfig`、`setAvatarImages`）留在 vendor 外。许可：根 `LICENSE` 为 Bots 的 MIT（Copyright (c) 2026 Anak1n，TWELF Tech and Design）；`THIRD_PARTY_NOTICES.md` 随包携带，内含 Open Bot Avatar v0.5.2（MIT，Dominik Scholz，原文在 `assets/avatars/LICENSE`、归属说明在 `assets/avatars/NOTICE.md`）与 Bloub（MIT，Jérémy Perret 与 MeowSora，原文在 `assets/bloub/LICENSE`、归属说明在 `assets/bloub/NOTICE.md`，其中记录了上游历史与生成文件来源）；这些许可文件须原样保留，不得编辑。更新方式：从 `rune-bots/bots/` 同步上述同名文件与 `assets/avatars`、`assets/bloub`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 到本目录（保留 `package.json`，不修改 `rune-bots` 仓库），然后运行 11.2 的测试与两条构建命令；引擎通过 `Avatar.setImages` 绑定宿主 `Images` 服务（缺失时降级数据 URL）。

## 9. 持久化、事件日志、Checkpoint 与恢复

### 9.1 存储键

使用 `ctx.storage` 的 `get` / `set` / `remove` / `scan`。团队状态由 `src/journal.ts` 的 `TeamJournal` 管理（manifest/event/checkpoint 的 teamID 使用 `encodeURIComponent(teamID)` 编码）：

| key | 内容 |
| --- | --- |
| `team:<teamID>` | **投影缓存**（保持 v1 兼容 key，不编码）：完整团队快照 JSON，供热路径和旧版本读取；不包含 journal 前缀或 `_live*` 临时字段。团队文件还可能因隔离/损坏暂时缺失或不可信。 |
| `team-stream:<encodedTeamID>` | manifest：`manifestVersion: 1`、`teamID`、`incarnation`、`state`（`active`/`appending`/`migrating`/`degraded`/`deleting`/`deleted`）、`lastSeq`、`checkpointSeq`、`lastEventID`/`lastEventHash`、`revisionHighWater`、`projectionHash`（含遥测的精确投影 full hash）、`authoritativeHash`（忽略成员遥测字段的权威哈希，旧 manifest 缺失时匹配回退 `projectionHash`）、`bytesSinceCheckpoint`、`pending`、`diagnostic` 等。删除后保留 `deleted` tombstone。 |
| `team-event:<encodedTeamID>:<incarnation>:<seq10>` | 不可变完整团队快照事件；seq 以 10 位零填充编号。 |
| `team-ckpt:<encodedTeamID>:<incarnation>:<seq10>` | 不可变 checkpoint（完整团队快照 + 链哈希/版本等校验信息）。 |
| `settings` | 单个全局设置对象（不经过日志），保存 `defaultTemplate/maxConcurrency/maxRetries/autoDispatch/parallelWrites/sandbox*/roleModels/sidebar/memberAvatars/memberActions` 等设置；团队模式不写入此键。 |
| `team-mode:<rootSessionID>` | 根会话团队模式的显式记录：`{ version: 1, enabled: boolean, updatedAt }`。无记录视为默认开启；子会话不写自己的记录、继承根会话；仅根会话 `setTeamMode`（引擎 `exclusive` 内）或 session hook 认领草稿时写入。该键不进入团队事件日志/权威哈希，版本不符或字段不合法视为无效并降级默认开启。 |
| `team-mode-draft:<dirKey>` | 草稿态待生效关闭记录：`{ version: 1, enabled: false, at, token }`。`dirKey` 为规范化绝对目录（`resolve` 去尾斜杠）；`enabled:false` 写入/刷新，重新开启或离开草稿带 token 清除，首个符合条件的根会话在模型请求前认领后删除（仅当 token 未变）；TTL 10 分钟。由 `setDraftTeamMode`（`exclusive` 内）或 session hook 无锁认领读写，不进入团队事件日志。 |

- `incarnation` 每次新建团队（含删除后同根重建）生成新的安全标识；同团队历史流按 incarnation 隔离，旧事件/checkpoint 不会被新流复用。删除后的 tombstone 保留以防旧流/残留投影复活。
- 存储 scan 被日志模块完整分页（带游标环检测）；manifest/事件/checkpoint/投影写入后均立即读回校验。
- **两套哈希口径**：`projectionHash` 是完整投影快照（含成员遥测）的精确哈希；`authoritativeHash` 是 `hashTeamAuthoritative` 对去除成员遥测（`tokens/cost/lastSeenAt/promptedAt/promptAttempts/idleSince`）后的权威内容哈希。投影是否匹配 manifest 统一以权威哈希比较（旧 manifest 无 `authoritativeHash` 时兼容其 `projectionHash` 的权威/full 匹配）；非遥测字段被篡改仍严格检出 `projection_mismatch`，而仅遥测更新（投影 full hash 变化）不会被误判为不一致。

### 9.2 事件模型、保存流程与 Checkpoint 策略

- **事件模型**：日志是“完整团队快照事件”（snapshot journal），不是命令事件或增量补丁。事件包含 `eventSchemaVersion: 2`、`teamID`、`incarnation`、`seq`（事件序列，独立于团队 `revision`）、`revision`、`boardRevision`、`type`、`reason`、`recordedAt`、`prevHash`、事件 payload（`{ kind: "team.snapshot" | "team.migrated" | "team.adopted", team: <完整快照> }`）、`eventID` 与 `hash`；`hash` 基于规范化（canonical JSON）计算并链接 `prevHash`。`sanitizeTeamSnapshot` 深拷贝并剥离 `_liveLead*`、`_live*`、`journal*`/`_journal*` 等非持久临时字段。
- **保存流程（`persistTeam`）**：
  1. 读取并检查 manifest，处理 `appending`/`migrating` pending 恢复、`deleting` 清理、拒绝 `degraded`；进行规范化与唯一性/哈希校验；处理无 manifest 的新建/旧 v1 迁移/外部投影收养（见 9.3）。
  2. 校验 revision 不得低于当前投影，否则抛 `stale_revision`；存在 active manifest 但投影缺失直接报 `projection_missing` 需显式重建，不自动复活；投影损坏报 `projection_corrupt`；投影哈希不一致时若判定为外部旧版本更新则收养（写 `team.adopted` 事件），否则尝试校验/回退重建，失败抛错。
  3. **语义/权威快照变化**：先写 pending manifest（`state: appending`，首事件为 `migrating`，同时记录 `projectionHash` 与 `authoritativeHash`）→ 写事件并读回校验（完全一致；冲突 `event_conflict`）→ 按需写 checkpoint（成功并读回，失败只告警、不裁剪、不阻断本次写入）→ 写 `team:<id>` 投影并读回校验 → 写 active manifest；成功后才返回并将团队更新进内存 Map。事件/投影/manifest 写入或校验失败抛 `JournalError`，不把失败写入当作成功；引擎 `saveTeam` 失败时抛错，调用方可能已原地修改 team 对象，下一次 `exclusive` 的 `syncState` 会从存储恢复。
  4. **Telemetry-only 与权威哈希**：仅成员 `tokens/cost/lastSeenAt/promptedAt/promptAttempts/idleSince` 等遥测字段变化（权威哈希 `hashTeamAuthoritative` 相同且未显式 `recordTelemetry: true`）时，只更新投影并同步 manifest 的精确 `projectionHash` 与 `authoritativeHash`，不追加事件、不改变 seq/checkpoint/revision；`verifyTeam`/加载/重建的匹配口径用权威哈希，因此遥测-only 更新后仍校验通过。专用 `persistProjection` 用于 reconcile 遥测写入，强制校验 manifest `active`、当前投影与 manifest 权威匹配、且仅遥测变化，否则抛 `projection_mismatch`/`telemetry_only_violation` 防止绕过事件日志；非遥测字段变化在 `persistProjection` 中同样以 `telemetry_only_violation` 拒绝。`recordTelemetry: true` 可强制追加事件。
- **Checkpoint 策略**：默认每 16 个事件或累计事件字节 ≥ 2 MiB 触发 checkpoint（`forceCheckpoint` 也会触发）；新 checkpoint 先写并读回校验；裁剪（默认开启）要求至少存在 2 个有效 checkpoint，保留最近两个，清理 `seq <= 较旧有效 checkpoint.seq` 的事件与更旧 checkpoint；checkpoint 写失败只记录 warning，不裁剪旧事件/日志，不阻塞事件/投影/manifest 落盘。
- **一致性边界**：日志/投影/manifest 写入依赖引擎 `exclusive` 的进程内队列 + 文件锁串行化；`ctx.storage` 本身无 CAS/事务，`TeamJournal` 不做额外锁。日志记录团队快照语义状态，外部副作用（OpenCode 会话、Git 操作、worktree、发送消息的 prompt 等）不进入日志，重建只恢复团队状态，不重放/撤销外部副作用。

### 9.3 迁移、加载、恢复与删除

- **新团队/v1 迁移**：新团队写 baseline：`seq=1` 事件（`team.snapshot`/`team.created` 等）并强制 checkpoint，建立 manifest active。旧 v1 只有 `team:<id>` 投影无 manifest 时，`ensureLegacyTeam` 生成 baseline 事件 `seq=1`（`team.migrated` / `team.migrated.v1` 或 `team.snapshot`）+ checkpoint + active manifest，保留投影字段（幂等，已有 manifest 则按现状处理/校验）；引擎 `syncState` 对 `loadTeams` 标记的 legacy 团队执行迁移，迁移失败记录 `legacy_migration_failed` 告警并保留团队加载，下轮 `syncState` 再重试。迁移时无 `team-stream` manifest 但存在投影才走 legacy；已删除/deleting manifest 残留投影会被清理且不会复活为 legacy 团队。
- **加载（`syncState`）**：`journal.loadTeams()` 只扫描 `team:` 投影与 `team-stream:` manifest（不扫描全部事件/checkpoint，是正常热路径）；对 `deleting` 执行延迟清理，对 `appending/migrating` 自动 `recoverPending`（校验 pending 事件/checkpoint 并对齐 manifest/投影）；`deleted` 清理残留投影并跳过；`degraded`/损坏 manifest/损坏投影/quarantine/缺投影的 active 团队记录诊断信息并列入 `degradedTeamIDs`，不加载进内存（避免旧/坏状态被当可用）；投影与 manifest 匹配统一使用权威哈希，权威字段不一致时若为外部更新则提示并按旧投影加载/待收养，否则尝试 `rebuildTeam` 无数据丢失重建，失败则标记 degraded 不加载。加载/迁移/修复在 `load()` 的 `exclusive` 锁内执行。
- **Pending 恢复（含 QA L2 修复）**：`recoverPending` 对 `appending`/`migrating` 的 pending 事件做完整一致性校验并前滚；若目标事件缺失，只有**投影确实前进到与旧投影不同的 pending 权威目标**时才标记 `degraded` 并报 `pending_projection_without_event`；若 pending 目标与旧投影权威内容相同（例如强制记录相同快照或仅遥测变化），则清除 pending、恢复 `active`，不降级、不丢团队。`pending` 事件内容/hash/身份不一致仍标记 degraded 且不覆盖坏事件。
- **自动恢复与显式重建**：
  - 正常重启/多实例同步从投影+manifest 热加载，日志事件只在需要时（checkpoint/链校验、pending 恢复、重建、删除）读取。
  - **自动恢复**：pending（`appending`/`migrating`）在加载/下一次写入时自动前滚恢复；checkpoint 损坏或缺失时重建流程可回退到最近有效 checkpoint + 连续事件链递归验证；active manifest 投影缺失/损坏或权威内容不一致不会用事件静默覆盖或复活，而是隔离（`projection_missing`/`projection_corrupt`）等待显式 `rebuildTeamProjection`。
  - **显式重建（`rebuildTeamProjection` / `journal.rebuildTeam`）**：默认 `allowDataLoss=false` 时校验 checkpoint/事件链/额外尾部 key/投影一致性；若可无损重建（如仅投影缺失/损坏但日志完整）会自动写回投影并更新 manifest（`team.projection.rebuilt`）。**L1 遥测保留**：无数据丢失重建且当前投影存在、有效、权威哈希与重建快照一致时，保留当前投影的遥测缓存（`tokens/cost/lastSeenAt` 等），不回退为日志事件里的旧遥测值；当前投影缺失/损坏/权威不匹配则用重建快照。若存在链缺口、损坏、事件尾溢出等无法无损恢复，返回 `ok:false, degraded:true, dataLoss:false` 且不覆盖现有状态。`allowDataLoss:true` 时选取可用的当前投影或日志最后连续有效快照作为 salvage，删除 `throughSeq` 之后的事件/checkpoint，以 `revision = max(revisionHighWater, 当前投影 revision, salvage revision, 部分重建 revision) + 1` 写回，并以 `team.snapshot` / `team.recovered.data_loss` 强制 checkpoint 追加恢复事件，返回 `dataLoss:true`；若连 salvage 都没有则 `rebuild_unrecoverable`。重建成功后会 `syncState` 并在有团队时广播 `team.projection.rebuilt(.data_loss)`，返回 `{ ok, recovered, dataLoss, seq, revision, status, team, diagnostics }`；已 `deleted`/清理完成 `deleting` 返回 `deleted: true`。
  - **校验（`verifyTeam`，日志模块内部/RPC 诊断依据）**：除重建到 head 外，还对当前 incarnation **所有仍保留的** event/checkpoint 逐项校验：key/seq 格式、schema、事件 hash、eventID、teamID/incarnation 身份、payload 类型、连续 seq 与 `prevHash` 链、revision/boardRevision 不倒退、checkpoint 与同 seq 事件的快照/hash/id/revision 对应关系、创世锚点与额外/超出 head 的 key；已裁剪的旧 seq 不要求存在。因此即使最新 checkpoint 已覆盖 head，只要仍有损坏的旧保留事件/checkpoint（或保留 checkpoint 与事件不对应），`verifyTeam` 也返回 `ok:false`/`degraded:true` 并给出 `event_corrupt`/`checkpoint_event_mismatch` 等 issues；`rebuildTeam` 仍可按最新 checkpoint 无损恢复 head（不要求坏旧事件）。投影匹配同样按权威哈希比较，遥测-only 更新后 `verifyTeam` 正常通过，篡改非遥测字段则失败。
- **删除（`deleteTeam` → `journal.deleteTeam`）**：先写 `state: "deleting"` tombstone manifest（写失败抛 `manifest_write_failed` 等、无 `cleanupPending`、不删任何数据）→ 分页清理该 teamID 下全部 incarnation 的 `team-event:` 与 `team-ckpt:` 前缀 key，移除 `team:<id>` 投影 → 写 `deleted` manifest（保留 tombstone 防旧流/残留投影复活）。tombstone 之后任一清理步骤失败（删事件/投影/最终 manifest 写失败）抛 `JournalError("delete_cleanup_failed", { cleanupPending: true })`；引擎 `deleteTeam` 据此视为删除已提交：仍移除内存团队与诊断、best-effort 广播 `team.deleted`，返回 `ok:true, deleted:true, cleanupPending:true, ...` 与 warning；后续 `loadTeams`（发现 `deleting`/`deleted`）或再次 `deleteTeam` 幂等续清。只有 tombstone 等前置写失败才返回 `{ok:false,error}` 并保留团队/投影/内存。同根重建得到新 incarnation 和新日志流；删除后的 tombstone manifest 保留累积（当前无墓碑压缩）。
- **旧版本写入/外部变更**：active manifest 下投影被外部旧版本修改且判定为“更新”（revision 高于 highWater，或 updatedAt 更新且 revision ≥ highWater）时，加载会带 `external_projection_change` 告警临时采用该投影，下一次 `persistTeam`/`ensureLegacyTeam` 通过 `team.adopted` 事件收养进日志；若判定不是更新则尝试按日志重建，失败隔离不覆盖。`manifest`/事件/checkpoint 反序列化严格校验版本/TeamID/incarnation/哈希，不识别或不合法一律视为 corrupt/degraded，拒绝正常写入，等待显式处理；旧 `checkpointSchemaVersion` 不匹配的 checkpoint 会被忽略/计入 invalid 诊断，可回退到有效 checkpoint/事件重建。

### 9.4 跨插件实例并发控制

OpenCode 可能按 location 多次装载同一插件，各实例共享同一 `ctx.storage`，但不共享内存。`TeamEngine.exclusive` 串行化全部公开读写（包括日志/投影/迁移/删除/清理与 reconcile 写回）：

1. 进程内全局 Promise 队列（`Symbol.for("opencode.agent-team.global-queue")`），让同一进程的多个插件实例依次执行；
2. 跨进程/跨实例文件锁目录，默认位于系统临时目录下的 `opencode-agent-team-state.lock`（测试可通过 `ctx.__teamLockPath` 覆盖；默认等待 60 秒、陈旧阈值 120 秒、心跳 20 秒，测试可覆盖内部参数）；
3. 锁目录写入 `owner`（pid、时间、token）；持有期间心跳刷新 mtime；释放前校验 token 避免误删新锁；超时且 owner pid 不存在/不可用的陈旧锁通过 reclaim 互斥目录与原子 rename 验证后回收；等待超时抛出“等待团队状态存储锁超时”；
4. **拿到锁后先 `syncState()` 再从存储读取并修改**，避免陈旧实例用旧内存覆盖其他实例刚写入的结果。`saveTeam` 失败时内存索引不以失败结果更新，下一次 `syncState` 从持久化状态恢复；
5. `team_exec` 只在锁内完成权限/路径/计划解析，实际 `sandbox-exec` 进程运行期间不持有全局锁，避免长时间阻塞其他实例。
6. **Session hooks 刻意无锁**：`context`/`compaction`/`generate` hook（含根解析、模式读取与草稿认领）只用 `ctx.session.get`/`ctx.storage.get`/`set`/`remove` 无锁读取，不进入 `exclusive` 的进程内队列或文件锁，避免与持有全局锁发送 prompt 的引擎互锁；`team-mode.ts` 中不得引入 `engine.exclusive`。`setTeamMode`/`setDraftTeamMode` RPC 仍走 `exclusive`。`ctx.storage` 无 CAS，草稿多窗口并发仅靠 token/时间校验尽力收敛。

### 9.5 引擎生命周期、事件、消息与 reconcile

- `plugin.setup` 注册 permission hook 与 tool execute.before hook（含 `evaluateToolGuard` + `evaluateSandboxToolHook`；permission/沙箱 hook 任一失败只告警并令 `ctx.__teamSandboxHookReady=false`，沙箱团队将 fail-closed），另注册三个 session hook（`context`/`compaction`/`generate`，失败只告警并令 `ctx.__teamSessionHooksReady=false`，teardown 时逐个 `dispose`）；创建 `TeamEngine` 后以 `void engine.start()` 非阻塞启动（原因见第 11 节）。`start()` 加载状态、启动事件消费循环、注册 6 秒定时 reconcile，并立即执行一次 reconcile。
- 事件消费（`ctx.event.subscribe`）处理会话生命周期信号：`session.execution.started` / `session.execution.retry` / `session.retry.scheduled`、`session.status`（busy/retry/idle）、`session.idle`、`session.execution.succeeded`、`session.execution.failed`、`session.execution.interrupted`、`session.deleted`。
  - 仅当前执行者（`in_progress`/`rework` 的 owner 或 `review` 的 reviewer）的失败/中断/删除才会阻塞任务；已取消/完成团队、已取消/退休成员及过期事件不会改写终态/退休成员；
  - 根会话删除会取消整个团队；并行团队同时记录 `retainedWork = collectRetainedWork(team)`（工作树含任务/审查/集成，分支含任务/集成），并 best-effort 中断成员会话，不自动清理；成员会话删除根据其是否为当前执行者将任务阻塞或标记成员错误；已退休成员删除直接忽略；
  - 任务阻塞/失败后若团队仍 `active` 且自动派发开启（且未暂停），会继续派发其他独立任务。
- **reconcile 兜底（每 6 秒）**：顺序为：对非终态团队先刷新 `leadOutbox`、重试 `messages`；若全部任务已解决则按交付谓词触发 `afterAllDone`（有交付物需补回写/转 integration_ready，无交付物仅在 active 时转 blocked 通知）；然后读取活跃成员（跳过 retired/已终结状态）的宿主会话信息，更新 token/cost/lastSeenAt；再按 busy 状态更新成员 running/idle；最后处理静置：
  - 若 `team.dispatchPaused`：仍更新成员 running/idle 与时间，但**跳过静置提醒与静置自动阻塞**（不改变任务）；真实失败/中断/删除事件由事件循环处理；
  - 非暂停：非 busy 的 `running`/`waiting` 成员置 `idle`；静置超过约 9 秒仍未提交时，第一次发送 `reminderPrompt` 并记录 `member.reminder`、`stallReminders`；下一次仍无提交则将任务置 `blocked`（原因“实现者会话结束但未提交结果”或“审查者会话结束但未给出审查结论”）、成员置 `blocked` 并通知负责人。
  - 静置提醒的保存会走日志投影，但成员 token/cost 等纯遥测变化使用 `telemetryOnly` 投影更新，不追加日志事件、不递增 revision（见 9.2）。
  - 没有在途且无可派发任务但有阻塞任务，或有 pending/rework 依赖已取消/缺失任务时，团队进入 `blocked`；`sandbox_unavailable` 任务也按阻塞处理。
- **负责人通知队列（`leadOutbox`）**：阻塞、合并失败、回写失败、集成完成、计划退回、最终报告退回、全部取消无交付物、沙箱不可用等通知由 `notifyLeadOnce` 写入团队持久化的 `leadOutbox`（最多 30 条），随后立即尝试向根会话发送；发送成功的条目出队并写入 `notified` 去重键，发送失败的条目留在队列中，由后续 reconcile 重试，避免提示失败时丢失通知。团队进入 `cancelled`/`completed` 后，reconcile 会清空未发送的 `leadOutbox` 而不投递。
- **团队消息投递（`messages`）**：发送时立即尝试一次 `safePrompt` 并记录 `attempts`/`deliveredAt`；失败留在 `team.messages`。席位退休（取消任务/改派等）时 `retireMember` 调用 `stopPendingMessagesForSession` 把发给该会话的未投递消息立即写 `stoppedAt`/`stoppedReason`（如“收件人已退休”）。reconcile 的 `flushTeamMessages` 对非终态团队按从旧到新顺序、跳过已投递/已停止与 `attempts >= 3` 的消息，重试前再次用 `messageRecipientError` 校验收件人是否仍为当前有效席位：失效则写 `stoppedAt`、`stoppedReason="收件人已退休或不再负责该任务"` 并跳过（不调用 prompt、不增加 attempts）；有效则每次最多尝试 5 条，成功写 `deliveredAt`、递增 `attempts` 并保存；达到 3 次仍未成功保留为“投递失败”不再重试。终态团队不重试未投递消息、不清空 `messages`（这些未投递消息在状态标签上显示“已停止”，仅 `stoppedAt`/`stoppedReason` 区分“因退休/失效而立即停止”与“因团队终态停止重试”）。
- **实例重启**：从 `ctx.storage` 通过日志热加载团队投影与 manifest，依赖宿主持久化的成员会话 ID 重新读取会话状态并继续事件处理/reconcile；`pending` 事件流自动前滚（目标与旧投影权威一致时清除 pending 而不降级），损坏/隔离团队需显式 `rebuildTeamProjection`。日志是快照事件流，不是命令式事件溯源：外部副作用不重放，日志本身不记录会话消息/工具调用内容。
- **修订与事件**：状态变更通常通过 `touch`/`bumpTask` 递增 `team.revision`/`boardRevision` 与 `updatedAt`，经日志持久化后通过 `emitChanged` 发送 RPC `changed` 事件（发送失败只告警）；后台 reconcile 更新成员状态时也会写盘递增 `revision`，但纯遥测投影更新不递增 revision。

## 10. 已知限制与后续方向

按当前代码真实行为列出，供维护者和使用者评估：

- **团队模式与自动建团是引导而非模型硬约束**：根会话默认开启模式时，插件只通过 `context` hook 向 `event.system` 追加纯文本系统指引，提示模型对执行型任务自动 `team_create` 并紧接着 `team_propose_plan`；模型可能不遵循指引（未自动建团）或在简单问答中过度建团，插件不会自动替模型调用工具，也不禁止模型直接回答。子会话只继承根会话模式、无独立开关与显式记录；找不到父会话/出现环/超过 64 层或存储读取失败时按默认开启安全降级且不认领草稿。宿主不支持 `ctx.session.hook` 或注册失败时只记录告警与 `ctx.__teamSessionHooksReady=false`，模型请求中的工具过滤与系统指引缺失，但 `execute.before` 硬拦截、`createTeam` 二次模式校验和 GUI 开关仍可用。模式关闭只影响 `team_*`（模型工具可见性与 execute.before 拦截），不限制其他工具，不是安全边界。
- **草稿待生效的多窗口/同目录边界**：草稿键按规范化绝对目录全局共享，没有跨窗口实时同步与存储层 CAS/事务；同一目录多个窗口可同时看到/修改草稿，依靠随机 `token`（旧窗口清除不匹配的新草稿时返回 `token_mismatch`、认领时不误删并发替换的新草稿）与时间（`session.time.created > draft.at` 且距 `draft.at` 在 10 分钟 TTL 内）尽量收敛，仍可能出现旧窗口本地视觉与服务端短暂不一致、离开草稿清理失败需等待 TTL、或同目录另一窗口在草稿后创建的新根会话先认领等边界情况。显式 `team-mode` 记录优先于草稿；过期、时钟倒置/未来时间、非法草稿会被清除但不认领；若新根会话创建后没有触发任何模型请求（三个 session hook 均未运行），草稿不会被认领并最终过期；草稿只影响之后创建的根会话，不修改已有会话。非 GUI 创建路径不负责写入或清除草稿。
- **同会话重新激活（`team_add_task`）限制**：`completed` 不再是绝对终态（可被根会话通过 `team_add_task` 重新激活），但 `cancelled` 仍不可复活；重开后只归档当前 `finalReport` 到 `finalReports`（最多 10 份，超出截断最旧），清空当前报告、`approvals.final`、`completedAt`、`metrics.completedAt`、暂停状态，历史任务/证据/verdict/已完成任务的 `done` 状态全部保留，新任务独立派发，不能重开旧 `done` 任务；`rejectFinal` 不归档。没有 GUI/生命周期 RPC 的重开入口，仅模型工具触发；重开仍受当前团队模式约束（若 `completed` 后已显式关闭团队模式，`team_add_task` 会被隐藏/拦截，需先重新开启）。并行重开要求仓库完全干净且仓库根/相对目录未变，会 best-effort 清除本团队旧 worktree 与 `agent-team/<teamID>/` 下全部分支后基于当前 HEAD 重建集成分支/工作树；若清理仍有残留会返回可执行错误，但失败前可能已移除部分旧产物；重开后 `appliedHead` 重置为当前 HEAD，旧已验收改动需已在主工作区/提交中保留，否则不会重新应用。自动派发/依赖/门禁/并发限制照常生效，`autoDispatch=false` 时新任务保持 pending。
- **串行模式无隔离、退休成员收权边界**：默认 `parallelWrites=false`，成员直接在团队目录（主工作区）写入，无 worktree 隔离、无自动回滚；取消、改派、退回或失败不会撤销已写入文件。当前 permission hook 对串行团队生效（根目录 `team.directory`，`edit` 校验 `writeScopes`），但仍是 best-effort。**旧成员会话创建时获得的静态权限不能由插件动态撤回**；不过活跃（非终态）团队里退休/取消成员或取消任务会被：引擎 interrupt + 退休标记、permission hook 对所有动作直接 deny（`成员已退休或任务已取消，禁止继续操作`）、沙箱 execute.before 对所有工具抛错、引擎身份/阶段校验拒绝提交/审查/消息/`team_exec`。**终态团队**（completed/cancelled）仍按迁移语义跳过 permission hook 与工具 hook（旧会话不保证受限）；串行改派不会清理旧实现者留下的主工作区文件。
- **生命周期 Phase 1 限制**：不支持重开单个 `done` 任务（reopen；团队级重开由 `team_add_task` 支持，见 4.4）、硬删除单任务、成员自助 claim/release、任务级暂停；`editTask` 仅限尚未派发的 pristine pending 任务；`reassignTask` 不能改派 `done`/`cancelled` 任务，`owner` 改派会清零证据与运行时状态但保留 verdicts/reworkCount/retryCount；并行旧脏工作树必须显式 `discardWip:true` 才会被移除（分支仍保留到终态清理），串行不回滚旧文件；改派等待新会话派发，无单独“取消改派/恢复旧成员”操作；`assignmentHistory`/`editHistory` 各最多 50 条（截断最旧），团队消息 200 条、活动 100 条、leadOutbox 30 条会截断旧记录。
- **取消 / 重试 / 替代限制**：`cancelTask` 不能取消 `done` 任务且不物理删除任务记录，取消不可逆，无独立审批；`retryTask` 仅接受 `blocked` 任务、`retryCount` 无次数上限且不做自动回滚；`team_add_task` 的 `supersedes` 仅允许替代 `blocked`/`pending`/`rework`，存在已完成下游时拒绝，未完成下游必须由调用方显式全部列入（不静默级联），不物理删除旧任务（保留 `cancelled` 记录、`cancelReason`、`cancelAt`、`supersededBy`）；被替代的并行任务 worktree/分支保留到终态清理，取消/替代不会撤销已写入文件；新任务 `blockedBy` 不得引用被替代任务。
- **暂停不会中断在途工作**：`pauseTeam` 只阻止新阶段派发，不打断运行中的成员/`team_exec` 命令，也不冻结提交、审查、审批、验收或回写；`dispatchNow` 暂停期间拒绝；暂停中 reconcile 不发送静置提醒/不按静置自动阻塞，长时间无进展需人工恢复或取消。关闭自动派发时仍依赖 `dispatchNow`（且需未暂停），集成提示/负责人提醒不能代替派发。
- **并行回写早于人工验收**：全部任务解决且有交付物后、人类最终验收前就自动把集成分支回写到主工作区；`rejectFinal` 不回滚主工作区改动。回写不提交、不修改真实 index，主工作区是否提交由用户负责；全部任务被取消时不回写且团队 `blocked`（无交付物），`finalize` 拒绝全取消/引用 cancelled 的验收映射，`retryApply` 同样要求至少一个 `done`。
- **终态清理与删除的边界**：`cleanupRetained` 与 `deleteTeam` 及生命周期 RPC 仅允许团队根会话；其余既有带 `sessionID` 的 RPC 仍沿用 `findTeamBySession`，不要假定都做根会话校验。只有 `completed`/`cancelled` 团队可清理保留工作区或删除记录，运行中先取消；`cleanupRetained` 仅适用于并行团队。清理只处理团队记录的插件 worktree 路径（含任务/审查/集成、assignmentHistory 旧路径、旧 `retainedWork.worktrees`、成员旧路径）、插件托管团队目录及 `agent-team/<teamID>/` 命名空间分支，不扫描/统计仓库其它手工目录或其它命名空间分支。仅 `session_kept` 且 worktree 实际存在的成员保留对应 worktree 与占用分支；`session_missing`/`session_no_worktree` 不保留资源；按实际残留更新 `retainedWork`，返回 `retained:true` 需处理后重试。`deleteTeam` 以实际残留 worktree/团队分支判断，不再因历史 `session_kept` 字段或不存在旧路径阻塞；删除走日志 tombstone 清理：tombstone 写失败返回错误并保留团队/投影；tombstone 落盘后的清理失败返回 `cleanupPending:true`（视为删除已提交、移出内存、提示后续自动续清），不是失败。删除无归档/回收站、不可恢复，仅删除团队记录与本地 GUI 缓存，不删除 OpenCode 会话。
- **验收清理是尽力而为**：`acceptFinal` 后并行 `cleanupParallelTeam` 尽力清理并迁移成员，异常只告警，不阻止团队变为 `completed`；即使没有成员迁移失败，只要分支删除失败或其它 worktree 仍存在，也会以实际残留写入 `retainedWork`。任务记录上的 `worktreePath`/`worktreeBranch` 与团队集成分支等历史字段不会清空；清理逻辑只处理插件记录的路径与命名空间分支。
- **取消后与根会话删除的保留现场**：`cancelTeam` 与根会话删除都会为并行团队记录 `collectRetainedWork`（任务/审查/集成工作树、任务/集成分支等），根会话删除还会 best-effort 中断成员；两者都不会自动删除工作树或分支，终态可由根会话通过 `cleanupRetained`/`deleteTeam` 处理（根会话已不可访问时需人工处理）。
- **团队消息限制**：消息仅持久化在 `team.messages` 并最多保留 200 条（超出截断最旧）；`team_status` 只显示发给当前会话的最近 5 条，GUI 只展示团队尾部 5 条，无分页/搜索/导出。每条最多 3 次尝试、每次 reconcile 最多 5 条；状态优先级与文案在 `team_status`/GUI 统一：已投递 → 已停止（`stoppedAt` 或因团队终态未投递）→ 投递失败（未停止且 `attempts >= 3`）→ 未投递/待投递；GUI 对 `stoppedAt` 消息显示截断的 `stoppedReason`。发送时校验收件人当前有效（lead 始终；owner/reviewer 须在职成员、未取消/退休、任务未取消、绑定当前席位且阶段适用），退休/任务取消/改派会停止发给旧席位的未投递消息，reconcile 重试前再次校验并停止失效收件人；终态团队拒绝新消息且停止重试。投递为 at-least-once（宿主 prompt 已生效但调用报错时重试可能重复）；无已读回执/人工确认、附件、广播或私聊隔离，团队快照与 GUI 可见；只能通过 `team_message` 模型工具发送，无 RPC 发送方法、无 GUI 发送入口；寻址仅 `lead`/`owner:<任务ID>`/`reviewer:<任务ID>`，普通成员只能发给负责人或同任务成员，不能跨任务/给自己。消息不改变任务归属/状态或派发。
- **沙箱限制**：仅 macOS（实测环境 macOS 27）且依赖已废弃的 `/usr/bin/sandbox-exec`；Linux/Windows 无后端，启用沙箱会 fail-closed（不能创建团队/派发/执行）；hook 注册失败同样 fail-closed。沙箱只作用于 `team_exec` 命令，原生 edit/read 等不是 kernel 沙箱；**读策略为放开**（显式允许 `.env` 等可读文件；可读 `.env`/HOME/系统文件，沙箱不隐藏 `.env`/密钥）；`sandboxMode/Network/GitWrites` 创建时固化，修改只影响新团队；`sandboxGitWrites=narrow` 只允许同时启用沙箱与并行写入的团队（串行/非并行 + 启用沙箱 + narrow 在 `createTeam` 直接拒绝；旧存量串行+narrow 团队加载时归一化为 `off`），仅并行写任务 workspace-write 且共享 objects 有完整性风险；默认 `off` 时无沙箱行为（不因 narrow 拒绝），并行冲突需人工解决；沙箱设置/后端不可用时既有团队任务被标 `sandbox_unavailable` 阻塞，需修复环境后重试；输出每流 64 KiB、超时 1-600 秒、命令 ≤20000 字符，高并发/大输出未压测；活跃团队退休/取消成员和取消任务会被 permission/tool hook 全动作拒绝，但第三方插件绕过 tool hook/负责人/未登记子代理及终态团队旧会话不受约束。详见 7.4。
- **事件日志/日志重建限制**：事件是完整团队快照，单事件体积与存储增长随团队快照增大，未做容量/性能压测；依赖现有 `exclusive` 锁而非存储层 CAS/事务；日志不记录或重放外部副作用（OpenCode 会话、Git/worktree、消息发送、文件改动），重建只恢复团队快照，不撤销已发生的文件/会话/Git 操作。`allowDataLoss:true` 会丢弃尾部事件/checkpoint 并提升 revision（数据丢失）；`getTeamJournalStatus`/`rebuildTeamProjection` 仅 RPC，没有 GUI 日志按钮；删除只写 tombstone 不做 GC，长期多团队后 deleted manifest 累积；`telemetryOnly` 投影更新不写事件，由 `authoritativeHash` 与 `projectionHash` 分离保证校验正常；无数据丢失重建在当前投影权威匹配时保留当前遥测，只有当前投影缺失/损坏/权威不匹配时重建才回退到日志快照（遥测回到最近事件时点，需 reconcile 刷新）；`verifyTeam` 会扫描当前 incarnation 所有保留的事件/checkpoint，损坏的旧保留对象即使被最新 checkpoint 覆盖也会报告 degraded，`allowDataLoss`/重建不能静默掩盖；旧/未知 schema 或损坏数据按 degraded/corrupt 隔离，不自动猜测修复；无命令式事件溯源/事件回放执行（Phase 2 方向）。
- **任务数量与资源无硬上限**：`team_propose_plan` 最多 80 个任务，但 `team_add_task` 可不断追加，没有任务总数上限；没有任务超时、token/成本预算或自动熔断，token/cost 仅作指标展示。只有 6 秒 reconcile 的静置提醒/阻塞兜底、暂停门控、`team_exec` 单命令 timeout 与团队并发上限。
- **证据不独立复验**：证据字段由模型自报，引擎只验证结构、必需类型和退出码；审查者验证依赖模型执行与判断，不能保证命令真实运行或未被伪造。`requiredEvidence` 只是声明式类型覆盖，不是引擎独立测试；`team_exec` 虽返回结构化执行结果，但不强制与证据绑定。
- **不是完整安全沙箱/防绕过**：shell 检查是 best-effort 文本子串/`..` 约束，脚本、外部工具、其他工具与未登记子代理可能绕过；负责人自身及未登记后代会话不受成员 hook；原生 edit/read 不受 OS 沙箱；忽略的依赖不会出现在 worktree。
- **模板/风险字段的未用逻辑与审批不一致**：`high-risk` 模板的 `requireGatesForHighRisk` 与团队级 `risk` 不参与门禁判断，实际门禁依据任务级 `risk`/`requiresApproval`。创建/`proposePlan` 时 `risk: "high"` 显式 `requiresApproval: false` 可覆盖自动门禁（`requiresApproval = true || (risk === "high" && requiresApproval !== false)`），但 `editTask` 明确拒绝生效 `risk: "high"` 同时设置 `requiresApproval: false`；编辑把 risk 调高且未显式给 `requiresApproval` 时按“需要审批”处理而非继承旧豁免，两个入口存在行为差异，使用时需注意。
- **RPC/工具契约宽松**：RPC 输入输出 schema 大多 `additionalProperties: true`，仅少量必填字段声明，主要依赖 engine 内部校验；`team_*` 工具（12 个）通过全局 `ctx.tool.transform` 注册，开启模式时对整个会话（含子会话）可见，关闭模式时由 session hooks 从 `event.tools` 移除并在 `execute.before` 硬拦截，但没有按智能体粒度隐藏，且 hook 注册失败时模型请求中仍会看到工具（引擎仍校验身份/沙箱/模式）。`setDraftTeamMode` 无需 `sessionID`（按目录），其余模式/团队 RPC 按上述根会话语义区分。
- **不 fork 模型上下文**：成员是全新子会话，只接收系统子代理指令 + 任务提示词 + 当前任务/团队上下文，不继承负责人对话历史；负责人与成员需要把必要上下文写进 `brief`、任务 `description` 和验收标准。改派创建全新会话，同样不继承旧会话上下文，只通过任务/历史摘要与消息衔接。
- **团队侧栏与成员头像限制**：仅当前窗口内 Toast，不做系统通知；左侧栏只挂载轻量提醒区 `team-reminders`（无成员头像、无审批行，空时整块隐藏，版本仅随提醒签名变化，避免侧栏频闪；`sidebar.section` 的 `order: 0` 只能保证在插件分区中靠前，能否位于宿主「置顶」区之上取决于宿主排序；提醒区只读，不提供编辑/改派/取消等任务级操作）；团队面板“成员头像”卡片展示当前有效成员（纯展示不可点击，任务条流光与 working 头像动作场景均使用宿主原生 `ui.shimmer`/`loop` 动画（头像本身不做起伏，`loop` 仅施加在 in-flow 道具子节点上，`ui.image` 与带 `pin` 的定位节点绝不带 `loop`）且无 JS 定时器，会话跳转在下方「成员」分区；已完成但仍是当前实现者/审查者的成员按静态状态显示，其他非任务成员按运行状态保留）；成员头像只能按角色席位统一配置，同角色成员实例共享同一头像与材质/颜色，不能按单个成员自定义；`cancelled` 团队不显示，已退休/已取消成员不显示、不计入同角色编号；`news` 新消息摘要由团队面板头像墙从 `team.messages`、`team.activity` 与任务状态/阶段派生（并非真实未读消息数；需要你成员不显示，无摘要省略；`words` 文字摘要气泡在头像上方（名称下方），在列宽 <72px 或头像 <28px 时自动降级为图标角标）；设置页预览仍用示例文本演示摘要；团队侧栏不提供编辑/改派/取消等任务级操作，完整操作仍在团队面板、任务看板与胶囊中。
- **并行仓库限制**：要求 Git >= 2.38、干净工作区、非 bare/shallow、团队目录受版本控制、主工作区在分支上、无 submodule/gitlink、无 `.gitmodules`、无自定义 merge/filter 属性、同一仓库同时只有一个活跃并行团队；运行期间主工作区分支/HEAD 变化、未跟踪文件冲突等会导致回写失败并需人工修复后重试。工作树不携带 ignored 文件（依赖需另行准备），沙箱或不沙箱均如此。

## 11. 开发与测试

### 11.1 目录与模块职责

```text
agent-team/
├── plugin.toml          # 插件清单：id、entry=gui/init.ts、capabilities
├── package.json         # 包元数据与 @opencode/plugin 依赖（ESM）
├── server.ts            # 服务端入口：重导出 src/index.ts
├── rpc.ts               # RPC 入口：重导出 src/rpc.ts
├── gui/
│   ├── init.ts          # GUI：面板（含成员头像卡片接入）、看板、设置页（通用/角色模型/侧栏页签）、审批 Toast、composer 工具栏团队开关与草稿机制、胶囊、命令、提及、消息区、暂停/编辑/改派/取消、清理/删除与删除竞态墓碑
│   ├── sidebar.ts       # 团队侧栏静态分区（renderTeamSidebar/renderSidebarPreview/设置搜索条目）、团队审批行与团队面板成员头像卡片/头像墙（renderMemberFlowCard/renderMemberAvatarWall，含 name-aware 网格引擎与 12 布局、names/fill/needsPlace/needsSize/news 五项设置、memberNewsText 摘要派生、流光任务条、成员动作场景接入与 awake 左右分栏）
│   ├── sidebar-reminders.ts # 左侧栏轻量提醒区（方案 I 需要你操作卡 + 进行中胶囊）：buildTeamReminders 分类排序与责任成员/头像选择（pickResponsibleMember）、buildReminderChips 胶囊聚合、renderTeamReminders（标题行 + 成员头像卡片 + 进行中胶囊行，空时返回 null）、reminderSignature
│   ├── member-scenes.ts # 成员动作场景库：MEMBER_ACTION_IDS/LABELS/DEFAULT_ROLE_ACTIONS、normalizeMemberActions、resolveMemberAction(role, memberActions)、renderMemberScene(face, size, actionId)（typing/review-paper/terminal/blueprint/writing/testing/design/inspect/off）
│   ├── sidebar-layouts.ts # Bots 风格 12 种布局、需要你分组、头像 tile/徽标与设置页 232 宽预览（LAYOUT_ABOUT/NAMES_DEFAULT/FILLS_DEFAULT 与团队面板同步）
│   ├── sidebar-settings.ts # 设置页“侧栏”页签：预览、布局/名称/填充/需要你位置尺寸/新消息/尺寸（后五项文案指向团队面板成员头像）、7 个角色头像选择器、「成员动作」分组（7 个角色动作下拉，onChangeMemberAction 写回）
│   ├── team-sidebar-model.ts # listTeams 摘要 → TeamFace 纯函数模型、状态/需要你/编号与默认值
│   ├── avatar-picker.ts # vendored OBA/Bloub 引擎适配：选择器、缩略图、normalizeAvatarConfig、setAvatarImages
│   ├── vendor/bots-avatar/ # 从 rune-bots/bots 复制的头像引擎（MIT；LICENSE、THIRD_PARTY_NOTICES.md、assets 许可随包）
│   ├── tsconfig.json    # 继承宿主 gui-experimental 的 TS 配置
│   └── icons/team.svg   # GUI 图标资源
├── icons/team.svg       # 包级图标资源
├── src/
│   ├── index.ts         # Plugin.define setup：permission hook、tool execute.before hook（模式硬拦截 + 沙箱）、3 个 session hook、子代理、10 工具、25 RPC、启动引擎
│   ├── team-mode.ts     # 按根会话团队模式：根解析、team-mode/team-mode-draft 存储与草稿认领、session hook 工具过滤与系统指引、execute.before 模式硬拦截（无锁读取）
│   ├── engine.ts        # TeamEngine：状态机、校验、派发暂停、生命周期（取消/编辑/改派/重试/退休收权）、team_add_task 同团队重开、supersedes 原子替代与 finalReports 归档、消息停止/通知、并行/沙箱调用、日志门面、锁/事件/reconcile、settings sanitize（含 sidebar/memberAvatars/memberActions）与 listTeams members/needs 摘要
│   ├── journal.ts       # TeamJournal：完整快照事件流、manifests（投影精确哈希/权威哈希）、checkpoint、索引检索、pending 恢复、v1 迁移、全保留校验/重建、删除 tombstone/cleanupPending
│   ├── sandbox.ts       # 沙箱策略与执行：模式解析、读放开权限 allowlist（含 .env allow）、Seatbelt profile 构建、后端探测、runSandboxedCommand、工具 allowlist 与 execute.before hook（退休/取消全工具拒绝）
│   ├── worktree.ts      # Git 预检、worktree/分支生命周期、路径安全、提交/合并/回写
│   ├── templates.ts     # ROLES、TEMPLATES、EVIDENCE_KINDS、SIDEBAR_LAYOUTS、AVATAR_MATERIALS、DEFAULT_ROLE_AVATARS、DEFAULT_SETTINGS（含沙箱/侧栏/头像默认值）
│   ├── tools.ts         # TEAM_TOOL_NAMES、12 个模型工具的定义、schema、调用与结果格式化（含 team_exec、team_cancel_task、team_retry_task）
│   ├── prompts.ts       # 实现者/审查者/负责人提示词、提醒模板、条件沙箱说明
│   ├── permission.ts    # 团队成员 permission hook（串行/并行、edit/shell/external_directory、沙箱禁用动作、活跃团队退休/取消成员全动作 deny）
│   └── rpc.ts           # AgentTeamRpc 定义（25 个方法 + changed 事件）
└── test/
    ├── engine.test.ts            # 计划校验、生命周期基础、串行隔离/并发、门禁、恢复、设置、持久化、终态守卫、通知/消息/清理/删除、工具
    ├── lifecycle.test.ts         # Phase 1：暂停/恢复 dispatch drain、cancelTask 级联/依赖/交付谓词、editTask、reassignTask owner/reviewer/历史/脏 WIP、supersedes 原子替代与 cancel/retry 工具
    ├── parallel.test.ts          # 并行 worktree 全流程、冲突/回写失败/重试、只读快照、取消保留、cleanupRetained 残留收敛、deleteTeam、改派旧工作树
    ├── security-fixes.test.ts    # QA 安全修复：H1 退休/取消成员权限与消息停止/收件人失效、L4 规划期全取消后 approvePlan 收敛（auto 开/关）、当前实现者消息仍可投递
    ├── permission.test.ts        # 成员权限 hook：并行/串行 edit（含 ask 拒绝）、external_directory、shell、终态跳过、沙箱动作拒绝、活跃团队退休/取消成员全动作拒绝（H1）
    ├── regressions.test.ts       # GUI 审批 revision、阻塞不阻塞独立任务、验收门、设置事件、路径校验、同团队重开等
    ├── regressions2.test.ts      # 晚到事件、失败事件执行者过滤、锁回收/心跳/所有权、路径加固
    ├── regressions3.test.ts      # 终态成员保护、session.deleted 过滤、控制字符、stale 锁回收
    ├── sandbox.test.ts           # 沙箱设置/模式解析/有效模式、读开放（.env allow）权限 allowlist、工具策略、Seatbelt profile 构建与 fail-closed 校验、真实 Seatbelt 集成（按平台跳过）
    ├── sandbox-integration.test.ts # 沙箱设置持久化/默认值/创建团队 fail-closed、串行+narrow 创建拒绝、dispatch 阻塞、team_exec 拒绝条件、读放行/权限/工具 hook（H1 退休成员抛错）/提示词、真实 Seatbelt 读写/拒网/narrow Git 集成（按平台跳过）
    ├── journal.test.ts           # 49 个用例：规范化/权威哈希与遥测分离、persist/load/restart、checkpoint/裁剪、校验重建/损坏/allowDataLoss、pending 恢复（含 L2 同权威清除 pending）、v1 迁移/外部写入、删除 tombstone/分页/隔离、QA 修复 L1/L2/L3/M2
    ├── journal-integration.test.ts # 12 个用例：引擎接入日志生命周期/沙箱字段重启保留、v1 迁移重试、投影隔离/重建 RPC、删除/重建、M2 cleanupPending 删除与 tombstone 失败保留、纯遥测扫描与投影更新、RPC 25 方法
    ├── team-mode.test.ts         # 14 个用例：根解析/模式记录/草稿 TTL/token 纯函数、存储生命周期、session hook 无锁过滤与 context 系统指引、子会话继承、execute.before/createTeam 硬拦截、setTeamMode 守卫、RPC 25 方法
    ├── reopen.test.ts            # 4 个用例：serial awaiting_acceptance/completed 重开归档 finalReports/保留历史、cancelled 终态、parallel 脏工作区拒绝与干净后按当前 HEAD 重建、完整第二轮交付
    ├── qa-team-mode.test.ts      # 20 个 QA 用例：默认开启与显式持久化、子会话继承、异常降级、草稿多窗口 token/时间边界、三 hook 无锁认领、工具过滤/指引分支/硬拦截、setTeamMode 状态守卫与并发、RPC 25 方法
    ├── qa-reopen.test.ts         # 9 个 QA 用例：重开保留 verdict/证据、finalReports 上限 10、rejectFinal 不归档、并发只归档一次、autoDispatch/门禁/依赖/并发、并行脏仓库拒绝与旧 worktree/分支清理及失败报错
    ├── qa-gui-behavior.test.ts   # 18 个 GUI 行为用例：工具栏开关默认开启/compact/子会话隐藏/草稿默认、根切换成功与失败回滚、草稿切换回滚、离开草稿带 token 清除与在途排队、changed reason=team.mode 刷新
    ├── sidebar-settings.test.ts  # sidebar/memberAvatars/memberActions 默认值、sanitize 白名单与非法回退、旧设置合并与持久化回读、旧动效与已移除字段残留键静默忽略、listTeams 的 members/needs 摘要（计划/门禁/验收/阻塞/退休/取消门禁）
    ├── qa-member-scenes.test.ts  # 成员动作库：每个动作节点结构断言（loop 仅 in-flow 且只用 blink/slide、无 pin/image 带 loop）、auto 映射与未知角色回退、off/非 working/<32px 不画道具、设置页 7 行下拉与回调保存、init.ts 接线
    ├── qa-sidebar.test.ts        # 7 角色头像映射与编号、12 种布局 id、需要你/审批文案与按钮、12 布局渲染、运行中成员侧栏、面板成员头像墙与卡片（空态/自适应高度/任务条/最近动态/步骤轨按状态只显示已到达步骤/需要你状态行/当前有效成员/无 shimmer 降级）、许可文件静态契约、listTeams 摘要集成
    ├── settings-scroll.test.ts    # 设置页根节点不自带 scrollY/h full、由宿主统一滚动，保留页头/页签/当前页签内容且子树无嵌套滚动
    ├── sidebar-visual.test.ts    # 预览排版与中文气泡宽度、2 秒时钟不重建头像（防频闪）、静态渲染不含悬停指针覆盖层、填充开关（awake/pile 按布局回写）与新消息选择/搜索入口 GUI 渲染回调、卡片布局排布、流光任务条（活动/非活动/无 shimmer 降级）、working 桌前打字（直接嵌套 `ui.image`、无 `art-bob`、in-flow 键帽/小手 `blink`、不对带 `pin` 节点或 `ui.image` 施加 `loop`）、派发动效徽标（`pin` 容器无 `loop`，`slide` 下移到 in-flow 图标/文字）、小尺寸与徽标避让、awake 左右分栏与休眠弱化卡片（无裸竖线、surface-2/border-weak/radius 10、pad ≥8、休眠卡片 top 与活跃摘要气泡/活跃 cell 顶部对齐、标题无右侧横线、标题与网格在卡片内、间距 6–8px、左区与卡片间距 ≥8、2 列带名字与 3/4 列头像-only 自适应宽度公式、水平居中、活跃 1–4 × 休眠 1–20 矩阵、仅休眠同样使用卡片）、flowStageWidth 无 520 上限与 800/1200 宽屏矩阵（face-wall 宽度 = panelWidth-44、>520，活跃头像放大、卡片占 28–35% 且列数至 5/6、grid 宽屏列数 >4、无重叠溢出）、窄屏 280/320/360/520 保持紧凑、12 布局 × 成员数 1/7/12/20 × 宽度 280/320/360/520 的 name-aware 网格矩阵（单元格/名字不越界不重叠、名字完整或隐藏）、各布局语义断言、团队面板五项设置测试（names 开/关 × 12 布局显隐与尺寸重算、fill awake/pile 提升睡眠成员、needsPlace above/below × needsSize small/large × 多成员换行、news 消息/动态/任务兜底派生与 words/icon/off/窄列降级/需要你隐藏、实际墙需要你成员 waiting 黄色「需要你」/blocked 红色「已阻塞」状态行且位于名称/头像下方不重叠不越界、消息角标与预览角标取成员 face.color 且缺失回退 accent）
    ├── sidebar-reminders.test.ts # 左侧栏提醒区（方案 I）：待验收/待处理/进行中分类与排序、短状态文案与非法输入、责任成员/头像选择（负责人、门禁 taskID/role、阻塞成员、退休排除、无成员回退）、空时整块隐藏、buildReminderChips 聚合、需要你卡片渲染（成员头像 Sprite + 标题 + 短文案 + 圆形 ✓、无成员回退团队图标）与进行中胶囊行、版本签名（含头像配置）稳定、GUI 接入（sidebar.section order 0 插槽、卡片/胶囊点击跳转、待验收 Toast 去重与重新提醒）
    ├── activity-timeline-redesign.test.ts # 动态时间线排版、点击展开/收起与真实引擎文案回归
    ├── literal-evidence-command.test.ts # evidence.command 字面可执行校验与 298 条历史证据离线回放
    ├── qa-board-no-messages.test.ts # 看板移除团队消息且侧边面板保留
    ├── qa-board-status-filter.test.ts # 看板状态筛选下拉框与按团队记忆
    ├── qa-board-window.test.ts   # 任务看板迁移到右侧边栏面板与轮询/打开行为
    ├── qa-members-stats.test.ts  # 成员分区折叠、分组进度条与打开子会话
    ├── qa-messages-activity-redesign.test.ts # 团队消息紧凑卡片与最近动态时间线（按任务分组 + 可折叠组头、组头字段与折叠状态、24 条上限、去掉行尾任务徽标、活动行 px:5 与组头 12px 箭头中心 11px 对齐、最近动态间距（组头 py:4、组内容 pt:4、行容器无纵向 padding、内容列 activity-content pt/pb:4、内容 gap:4、分割线 my:8，折叠/展开正确）、静态竖线连续（gutter 满高连接圆点）、运行中分组门控（任务 in_progress/review/rework，团队组待审批计划或待确认门禁）、每运行中展开且 ≥2 条动态的分组仅一条组级 pin 轨道与向下连续 slide 流光（轨道顶/底对齐首/末圆点中心 top:10、bottom:末行估算高-6，in-flow ui.col 流光容器不带 loop、三层柔光 ui.box 各带相同正 dy slide loop、三层同色 #86efac 柔光——拖尾 opacity 0.18、中层 0.42、底部亮核 opacity 1 + radius 1，总高 40px，时长 clamp(dy/30,3,12) 秒变慢、按含内容列 padding 的 activityFlowDistance 估算并随展开/收起自适应，clip 不溢出、无行级 flow、不跨组，折叠/单条/非运行分组无流光）、最靠上可见运行中组首行 blink 与折叠后顺延、全树无 pin/image loop 与非运行 loop）
    ├── qa-ui-fixes.test.ts       # 任务卡片操作、折叠分区、草稿/根开关即时刷新等 UI 修复
    ├── qa-ui-tasks-fold.test.ts  # 任务分区折叠、打开看板与改派角色自定义对话框
    └── reassign-dialog.test.ts   # 改派角色对话框行为
```

### 11.2 测试与构建

在插件目录执行（测试与构建均使用相对路径；构建产物输出到系统临时目录，不写入仓库）：

```sh
bun test
bun build server.ts --target=bun --outfile=/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode/agent-team-server.js
bun build gui/init.ts --target=browser --outfile=/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode/agent-team-gui.js --external @opencode/plugin --external @opencode/ui
```

- `bun test` 使用 Bun 内置测试运行器。当前基线为 **469 项测试（33 个测试文件）**：在可运行 `sandbox-exec` 的环境全部通过；若环境禁止 `sandbox-exec`（如受限沙箱），7 项 Seatbelt 真实集成用例会以 `Operation not permitted` 失败，其余 462 项通过（侧栏与成员头像相关测试集中在 `sidebar-reminders.test.ts`、`sidebar-settings.test.ts`、`qa-sidebar.test.ts`、`sidebar-visual.test.ts`、`qa-member-scenes.test.ts`、`settings-scroll.test.ts`，其余既有测试文件包含 `team-mode.test.ts` 14、`reopen.test.ts` 4、`qa-team-mode.test.ts` 20、`qa-reopen.test.ts` 9、`qa-gui-behavior.test.ts` 18、`journal.test.ts` 49、`journal-integration.test.ts` 12 等）；数量会随开发变化，以实际输出为准。首次运行前需在插件目录安装依赖（`bun install`，仅生成被忽略的 `node_modules/`）。
- 并行写入与重开测试会创建临时 Git 仓库/工作树并调用本机 `git`，需要本机 `git >= 2.38`。真实沙箱测试（`sandbox.test.ts`、`sandbox-integration.test.ts` 中依赖 `/usr/bin/sandbox-exec` 的集成用例）在非 macOS 或无可用 `sandbox-exec` 的平台上通过 `test.skip` 跳过（真实集成测试门槛为 darwin + 可执行 sandbox-exec），其余策略/单元测试仍运行。
- `bun build server.ts --target=bun ...` 用于验证服务端入口可打包；`bun build gui/init.ts --target=browser ... --external @opencode/plugin --external @opencode/ui` 用于验证 GUI 入口可打包（两者均输出到系统临时目录，不产出仓库内的构建文件）。本次实测打包结果：服务端入口 `1.50 MB`（322 modules），GUI 入口 `2.60 MB`（46 modules）。
- 仓库没有配置额外的 lint、格式化或类型检查脚本。

### 11.3 代码风格与修改约定

- TypeScript ESM，导入显式带 `.ts` 扩展；2 空格缩进、双引号、无分号，常见无分号写法与 `for`/`if` 单行体。
- `gui/vendor/bots-avatar/` 是从 `rune-bots` 复制的第三方 MIT 头像引擎（CommonJS），保持原样同步，不按本项目风格重写；其中的 `LICENSE`、`THIRD_PARTY_NOTICES.md`、`assets/avatars/LICENSE`、`assets/bloub/LICENSE` 及 NOTICE 文件不得修改。
- 运行时校验以 `src/engine.ts`、`src/sandbox.ts` 与 `src/journal.ts` 为准；工具 JSON Schema 只是模型侧契约，修改字段/状态时需同步 engine 校验、工具描述、提示词、GUI 显示与测试。
- 日志模块 `TeamJournal` 不自带锁，所有写/迁移/重建/删除调用必须在引擎 `exclusive` 锁内；新持久化字段须纳入 `sanitizeTeamSnapshot` 与相关 schema/校验，保持 `authoritativeHash`（忽略成员遥测）与 `projectionHash`（精确）口径正确；改变字段是否属于遥测需同步 `stripTelemetryForHash`/`hashTeamAuthoritative`、verify/rebuild/load 与测试，避免写入只在内存或误判投影不匹配。
- 消息/权限/沙箱相关修改需保持：退休/取消状态（退休/取消成员或取消任务）在活跃团队被 permission hook 全动作拒绝且 execute.before 对所有工具抛错、收件人有效性在发送/重试前校验并写 `stoppedAt/stoppedReason`；沙箱读策略为放开（显式允许 `.env`，不请求审批/不假装保密），仅限制写入与网络；`narrow` 仅并行团队允许（`createTeam` 拒绝串行/非并行 + 启用沙箱 + narrow）；默认值保持 `off`/`deny`/`off`，fail-closed；权限/工具 hook 不可用时绝不裸跑。
- 插件文案、活动记录、错误信息均为中文；修改状态机时同时更新 `prompts.ts` 中的角色指示与 `gui/init.ts` 的状态/图标/控制入口。`gui/sidebar.ts` 的成员头像卡片与头像墙保持纯展示不可点击（`renderMemberFlowCard`/`renderMemberAvatarWall` 导出名保持不变）：任务条流光用宿主原生 `ui.shimmer`（缺失时降级 `ui.text`），working 头像动作场景（`gui/member-scenes.ts`）用宿主原生 `loop` 动画（仅 in-flow 道具子节点使用 `blink`/`slide`，不对带 `pin` 的定位节点或 `ui.image` 施加 `loop`；派发送达徽标的 `slide` 同样只施加在 in-flow 信封图标/文字上，带 `pin` 的容器保持静态），不引入 JS 定时器、轮询重绘或后台帧循环。团队面板成员头像墙必须继续消费 `sidebar.names`（非列表布局，列表恒显）、`sidebar.fill`（awake/pile）、`sidebar.needsPlace`、`sidebar.needsSize` 与 `sidebar.news` 五项设置，并透传 `memberActions`（`renderMemberFlowCard`/`renderMemberAvatarWall` 与设置页预览/接入层 `renderMemberAvatarsSection` 均已接线，缺失时全部走 `auto` 默认映射）；修改布局、动作库或设置文案时同步 `LAYOUT_ABOUT`/`NAMES_DEFAULT`/`MEMBER_ACTION_LABELS` 注释、设置页描述与测试。
- 维护 `src/team-mode.ts` 时保持 **session hook 路径无锁**：只读 `ctx.session.get`/`ctx.storage.get`，不得调用 `engine.exclusive`/`snapshot`/`getStatus`；`TEAM_TOOL_NAMES` 与 `src/tools.ts` 的 12 个工具保持同步，新增/改名团队工具需同时更新模式过滤、execute.before 硬拦截、`createTeam` 二次校验、RPC/文档与测试。团队模式记录与草稿键不属于团队事件日志或 `settings`，也不改动 `settings` 中已有的 `sidebar`/`memberAvatars` 等设置字段；调整草稿 token/TTL 或 `team_add_task` 重开流程（含并行工作树/分支清理）时同步补充 `team-mode`/`reopen`/`qa-*`/GUI 行为测试。

### 11.4 重载与多 location 加载注意事项

- `src/index.ts` 故意不 `await engine.start()`：当插件因 `session.move` 在另一个 location 被再次装载时，如果 setup 持有或等待全局状态锁，可能与首次装载的 setup 互锁。所有读写入口都会在 `exclusive` 内重新 `syncState()`，因此后台启动不影响正确性。**不要在 `setup` 中改为阻塞等待 `engine.start()` 或长耗时持锁操作。**
- 同一插件可能按多个 location 同时存在多个实例；状态一致性依赖进程内全局队列 + 跨进程文件锁；日志写入/迁移/恢复也在 `exclusive` 内。修改锁、setup 注册顺序、日志读取/写入路径或 storage 访问时，务必运行涉及多实例的测试（陈旧实例不覆盖新提交、多实例并发派发只创建一个成员会话、锁回收/心跳/所有权、日志加载/隔离/重建）。
- `team_exec` 故意在释放引擎全局锁后启动沙箱命令（计划在锁内、执行在锁外），不要在 `team_exec` 中改成持锁运行进程，否则会阻塞所有实例的状态读写。
- session hooks（`context`/`compaction`/`generate`）和模式读取/草稿认领同样必须在锁外运行，避免与持有引擎锁发送 prompt 的流程互锁；`setTeamMode`/`setDraftTeamMode` RPC 则在 `exclusive` 内串行执行。host 不支持 `ctx.session.hook` 或注册失败时相关状态标记为 `false` 并告警，GUI 工具栏开关与工具硬拦截仍独立工作。
- 仓库不提供插件重载命令或脚本；请按宿主插件机制重载，避免在并行任务执行或回写期间删除/替换插件目录或同时触发多次重载造成锁等待与状态竞争。调试锁问题时先确认没有遗留的活进程持锁，再检查陈旧锁回收逻辑。
