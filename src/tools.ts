import { EVIDENCE_KINDS, ROLES, TEMPLATES } from "./templates.ts"

export const TEAM_TOOL_NAMES = [
  "team_create",
  "team_propose_plan",
  "team_add_task",
  "team_cancel_task",
  "team_retry_task",
  "team_finalize",
  "team_status",
  "team_message",
  "team_submit_result",
  "team_record_verdict",
  "team_report_blocker",
  "team_exec",
] as const

const str = (description, extra = {}) => ({ type: "string", description, ...extra })
const strArray = (description, extra = {}) => ({ type: "array", items: { type: "string" }, description, ...extra })
const int = (description, extra = {}) => ({ type: "integer", description, ...extra })

const evidenceItem = {
  type: "object",
  additionalProperties: true,
  properties: {
    kind: { type: "string", enum: EVIDENCE_KINDS, description: "证据类型：test/typecheck/lint/build/diff/doc/design/review/note（实现者不能用 review）" },
    status: { type: "string", enum: ["passed", "failed"], description: "命令或检查是否通过；只提交 passed，失败时先修复" },
    summary: str("证据摘要：运行了什么、结果如何"),
    command: str("实际执行的命令（test/typecheck/lint/build 必填）"),
    exitCode: int("命令退出码（test/typecheck/lint/build 必填：通过=0，失败非 0）"),
    paths: strArray("涉及的文件路径（相对工作区）"),
    commit: str("相关提交 SHA（可选）"),
    url: str("证据链接（可选）"),
    by: str("证据来源（可选）"),
  },
  required: ["kind", "status", "summary"],
}

const evidenceArray = {
  type: "array",
  description: "结构化证据数组，至少一条；不得包含 failed",
  items: evidenceItem,
}

const taskProps = {
  id: str("任务 ID：1-32 位小写字母/数字/下划线/连字符，团队内唯一"),
  title: str("任务标题"),
  description: str("具体工作说明、边界和实现要点"),
  acceptanceCriteria: strArray("验收标准（DoR/DoD），至少一条且可验证", { minItems: 1 }),
  role: { type: "string", enum: Object.keys(ROLES), description: "实现者角色 ID" },
  reviewerRole: { type: "string", enum: ["review"], description: "独立审查者角色，默认 review" },
  mode: { type: "string", enum: ["write", "read"], description: "write=需要改文件；read=只读/设计任务" },
  writeScopes: strArray("允许修改的路径或目录前缀；write 模式必填，尽量最小化"),
  requiredEvidence: strArray("必需证据类型（不含 review）", { items: { type: "string", enum: EVIDENCE_KINDS.filter((k) => k !== "review") } }),
  risk: { type: "string", enum: ["normal", "high"], description: "high 风险任务需要人类确认后才派发（或 requiresApproval=true）" },
  requiresApproval: { type: "boolean", description: "是否必须先经人类确认才能派发" },
  blockedBy: strArray("依赖的任务 ID 列表；这些任务 done 前不会派发"),
  maxRetries: int("该任务最大返工次数（0-5）；默认取团队设置", { minimum: 0, maximum: 5 }),
}

const taskObject = {
  type: "object",
  additionalProperties: true,
  properties: taskProps,
  required: ["id", "title", "description", "acceptanceCriteria", "role"],
}

function objectSchema(properties, required = []) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  }
}

function roleDirectory() {
  return Object.values(ROLES)
    .map((role) => `${role.id}（${role.label}，${role.canReview ? "只能审查" : "可做实现任务"}）`)
    .join("；")
}

function templateDirectory() {
  return Object.values(TEMPLATES)
    .map((template) => `${template.id}（${template.label}）：${template.roles.join(", ")}`)
    .join("；")
}

function messageDeliveryLabel(team, message) {
  if (message.deliveredAt) return "已投递"
  if (message.stoppedAt) return "已停止"
  if (team?.status === "cancelled" || team?.status === "completed") return "已停止"
  if ((message.attempts || 0) >= 3) return "投递失败"
  return "未投递"
}

function summarizeTeam(team, sessionID) {
  if (!team) return "当前会话没有团队。"
  const lines = []
  lines.push(`团队「${team.title}」status=${team.status} planStatus=${team.planStatus} revision=${team.revision}`)
  if (team.dispatchPaused) lines.push(`派发已暂停 paused=是：${team.pauseReason || "等待恢复"}（在途成员可继续提交，不会派发新阶段）`)
  lines.push(
    `模板=${team.template} 并发上限=${team.concurrency} ${
      team.parallelWrites ? `并行写入=是（Git worktree，integrationState=${team.integrationState || "pending"}` : "串行写入=是"
    }${team.parallelWrites ? `，appliedHead=${String(team.appliedHead || "").slice(0, 12)}，integrationHead=${String(team.integrationHead || "").slice(0, 12)}）` : ""}`,
  )
  if (team.parallelWrites && team.applyError) lines.push(`回写错误：${team.applyError}`)
  if (team.planSummary) lines.push(`计划：${team.planSummary.slice(0, 600)}`)
  if (team.planRejectedReason) lines.push(`计划退回原因：${team.planRejectedReason}`)
  if (team.status === "awaiting_acceptance") lines.push("最终报告已提交，等待人类在面板点击「接受交付」或「退回」。")
  lines.push("任务：")
  for (const task of team.tasks) {
    const deps = task.blockedBy?.length ? ` blockedBy=${task.blockedBy.join(",")}` : ""
    const gate = task.gateApproved === false ? " [待人类确认]" : ""
    const reason = task.blockedReason ? ` 阻塞原因=${task.blockedReason}` : ""
    const ev = task.evidence?.length ? ` 证据=${task.evidence.map((item) => `${item.kind}:${item.status}`).join(",")}` : ""
    const kind = task.blockedKind ? ` blockedKind=${task.blockedKind}` : ""
    const conflicts = task.conflictFiles?.length ? ` 冲突文件=${task.conflictFiles.slice(0, 6).join(",")}` : ""
    const gitInfo = team.parallelWrites && task.headCommit ? ` head=${String(task.headCommit).slice(0, 12)}` : ""
    const assignment = task.assignmentRound ? ` assignmentRound=${task.assignmentRound}` : ""
    const cancelInfo = task.status === "cancelled" && task.cancelReason ? ` 取消原因=${task.cancelReason}` : ""
    lines.push(`- ${task.id} [${task.status}] ${task.title} · 实现=${task.role} 审查=${task.reviewerRole} mode=${task.mode}${deps}${gate}${ev}${reason}${kind}${conflicts}${gitInfo}${assignment}${cancelInfo}`)
    if (task.lastReviewFeedback?.length) lines.push(`  最近审查意见：${task.lastReviewFeedback.join("；")}`)
  }
  if (team.finalReport) lines.push(`最终报告：${team.finalReport.summary.slice(0, 800)}`)
  const inbox = (team.messages || []).filter((message) => message.toSessionID === sessionID).slice(-5)
  if (inbox.length) {
    lines.push("最近消息：")
    for (const message of inbox) {
      const status = messageDeliveryLabel(team, message)
      const from = `${message.fromRole}${message.fromTaskID ? `（任务 ${message.fromTaskID}）` : ""}`
      let time = ""
      try {
        time = new Date(message.createdAt).toISOString().slice(11, 19)
      } catch {
        time = String(message.createdAt || "")
      }
      lines.push(`- [${status}] ${time} 来自 ${from}：${String(message.text || "").slice(0, 200)}`)
    }
  }
  return lines.join("\n")
}

function errorText(error) {
  const message = error?.message || String(error)
  return `错误：${message}\n请根据错误修正参数或状态后重试；若无法继续请调用 team_report_blocker。`
}

function formatTeamExecResult(result) {
  const lines = [
    `exitCode=${result.exitCode === null || result.exitCode === undefined ? "null" : result.exitCode}`,
    `signal=${result.signal === null || result.signal === undefined ? "null" : result.signal}`,
    `timedOut=${result.timedOut === true}`,
    `cancelled=${result.cancelled === true}`,
    `mode=${result.mode}`,
    `backend=${result.backend}`,
    `stdoutTruncated=${result.stdoutTruncated === true}`,
    `stderrTruncated=${result.stderrTruncated === true}`,
    "stdout:",
    result.stdout || "(空)",
    "stderr:",
    result.stderr || "(空)",
  ]
  if (result.timedOut) lines.push("提示：命令超时，已终止进程组；可缩小命令范围或增大 timeoutMs 后重试。")
  if (result.cancelled) lines.push("提示：命令已取消，已终止进程组。")
  if (result.exitCode !== 0 && result.exitCode !== null && result.exitCode !== undefined && !result.timedOut && !result.cancelled) {
    lines.push("提示：命令以非零退出码结束；提交证据时请引用真实退出码。")
  }
  return lines.join("\n")
}

export function buildTools(engine) {
  const leadWorkflow = [
    "标准流程（根会话团队模式开启时由系统指引触发自动建团，无需用户手动要求）：",
    "1) 对需要实际执行/交付的任务，先自动调用 team_create 创建团队（每个顶层根会话仅一个团队，子智能体会话不能创建）；简单问答可直接回答。",
    "2) 紧接着用 team_propose_plan 提交任务计划（任务必须声明角色、验收标准、依赖、写入范围与必需证据）。",
    "3) 等待人类在团队面板/看板批准计划；批准后引擎自动派发，你无需手动催促。",
    "4) 执行期间你只处理阻塞/裁决；需要撤回/替代旧任务时用 team_cancel_task 或 team_add_task 的 supersedes，需恢复 blocked 任务时用 team_retry_task；全部任务审查通过后你会收到集成提醒，检查交付并调用 team_finalize。",
    "5) 人类接受交付后团队完成；被退回或被要求继续交付时，在同一团队用 team_add_task 追加任务重启，不要重复 team_create。",
  ].join("\n")

  return [
    {
      name: "team_create",
      description: [
        "为一个顶层根会话自动创建智能体团队并绑定当前会话（根会话团队模式开启且尚无团队时由系统指引主动调用，无需用户手动要求）。子智能体会话或已有团队的会话会被拒绝，同一会话始终复用同一团队。",
        `可用模板：${templateDirectory()}。`,
        `可用角色：${roleDirectory()}。`,
        leadWorkflow,
      ].join("\n"),
      input: objectSchema(
        {
          title: str("团队名称，简短可读"),
          brief: str("团队目标、背景、约束与交付物，尽量完整"),
          acceptanceCriteria: strArray("团队级验收标准，至少一条", { minItems: 1 }),
          template: { type: "string", enum: Object.keys(TEMPLATES), description: "团队模板，默认 standard" },
          risk: { type: "string", enum: ["normal", "high"], description: "整体风险等级；high 会对高风险任务要求人工确认" },
          concurrency: int("并发任务上限 1-8；默认取模板值与全局设置较小者", { minimum: 1, maximum: 8 }),
          maxRetries: int("任务默认最大返工次数 0-5", { minimum: 0, maximum: 5 }),
        },
        ["title", "brief", "acceptanceCriteria"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.createTeam(context.sessionID, args)
          const team = result.team
          const members = TEMPLATES[team.template]?.roles || []
          return {
            content: [
              result.message,
              `teamID=${team.id}`,
              `模板=${team.template}（${TEMPLATES[team.template]?.label}） 可用角色=${members.join(", ")}`,
              "下一步：立即调用 team_propose_plan 提交计划。每个写入任务要给出最小 writeScopes 和可验证的 acceptanceCriteria；需要独立审查（由 review 角色自动完成）无需写入 requiredEvidence。",
              "提醒：计划必须等待人类批准；不要自己开始改文件。",
            ].join("\n"),
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_propose_plan",
      description: [
        "向人类提交或重新提交团队执行计划。仅团队绑定的顶层负责人会话可调用；计划待批准期间会整体替换任务列表。",
        `角色：${roleDirectory()}。`,
        "任务字段：id,title,description,acceptanceCriteria,role,reviewerRole(默认review),mode(write|read),writeScopes,requiredEvidence,risk,requiresApproval,blockedBy,maxRetries。",
        "约束：write 任务必须声明 writeScopes；实现者与审查者不能是同一角色（review 角色只能审查，不能做实现任务）；blockedBy 必须引用计划内任务且无环。",
        "自动补全证据要求：write 任务按角色至少需要 diff/doc/design 等之一；docs 写入任务自动要求 doc 证据。审查结论由独立审查者用 team_record_verdict 提交。",
      ].join("\n"),
      input: objectSchema(
        {
          summary: str("计划摘要：拆分思路、依赖关系、风险与验证策略"),
          tasks: { type: "array", items: taskObject, minItems: 1, maxItems: 80, description: "任务列表" },
        },
        ["summary", "tasks"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.proposePlan(context.sessionID, args)
          return {
            content: `${result.message}\nteamID=${result.team.id} 计划版本=r${result.team.planRevision} 任务数=${result.team.tasks.length}\n等待人类批准。批准前不要派发或自己改文件；如果人类退回计划，你会收到反馈并可再次调用 team_propose_plan。`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_add_task",
      description: [
        "在同一根会话已有团队中追加一个任务（用于处理最终验收退回、补充遗漏、交付完成后继续新需求，或替代旧的阻塞/待派发任务）。仅顶层负责人会话可调用。",
        "团队处于 awaiting_acceptance 或 completed 时，本工具会归档上一份最终报告并重新激活同一团队，无需也不能重复 team_create；cancelled 为终态不可复活。",
        "追加的任务默认进入 pending 并由引擎按计划派发；blockedBy 可引用已有任务或新任务。",
        "supersedes：可选旧任务 ID 列表，在同一事务内原子取消这些旧任务并标记 supersededBy=新任务 ID（仅允许 blocked/pending/rework；done/in_progress/review/cancelled 拒绝）。存在已完成下游时拒绝；存在未完成下游时必须把这些下游也一并列入 supersedes；新任务 blockedBy 不能引用被替代任务。旧任务保留审计记录（status=cancelled、cancelReason、cancelAt、supersededBy）。",
      ].join("\n"),
      input: objectSchema(
        {
          task: taskObject,
          supersedes: strArray("可选：要替代并原子取消的旧任务 ID 列表（仅 blocked/pending/rework，需显式包含全部未完成下游）"),
        },
        ["task"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.addTask(context.sessionID, { task: args.task, supersedes: args.supersedes })
          const superseded = result.supersededTaskIDs?.length ? `\nsuperseded=${result.supersededTaskIDs.join(",")}` : ""
          return {
            content: `${result.message}${superseded}\nteamID=${result.team.id} tasks=${result.team.tasks.map((t) => `${t.id}:${t.status}`).join(", ")}`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_cancel_task",
      description: [
        "取消任务（仅顶层根会话负责人可调用；用于人类要求取消/调整计划）。旧任务保留审计记录（status=cancelled、cancelReason、cancelAt），不会物理删除。",
        "done 任务拒绝；cancelled 幂等返回成功。存在下游依赖任务时必须传 cascade=true 一并取消；若下游已完成则拒绝。会中断并退休对应成员会话。",
        "若下游任务被取消后团队没有任何已完成任务，团队会进入 blocked 且不能提交最终报告。",
      ].join("\n"),
      input: objectSchema(
        {
          taskID: str("要取消的任务 ID"),
          reason: str("取消原因（可选，最多 1000 字；默认「人类取消任务」）"),
          cascade: { type: "boolean", description: "是否级联取消下游依赖任务（默认 false）" },
          expectedRevision: int("可选乐观锁：仅当团队当前 revision 等于该值时执行"),
        },
        ["taskID"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.cancelTask(context.sessionID, args)
          if (!result.ok) {
            const lines = [`错误：${result.error}`]
            if (Array.isArray(result.affectedTaskIDs) && result.affectedTaskIDs.length) {
              lines.push(`受影响任务：${result.affectedTaskIDs.join("、")}`)
              if (!args.cascade) lines.push("如确认一并取消下游依赖任务，请传 cascade=true 后重试。")
            }
            return { content: lines.join("\n") }
          }
          return {
            content: `${result.message}\nteamID=${result.team.id} status=${result.team.status} tasks=${result.team.tasks.map((t) => `${t.id}:${t.status}`).join(", ")}`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_retry_task",
      description: [
        "重试 blocked 任务（仅顶层根会话负责人可调用；用于人类要求继续或恢复阻塞任务）。",
        "仅允许 blocked 任务；合并冲突任务会校验冲突文件是否在 writeScopes 内，并行审查阶段阻塞会清理旧审查快照并重新派发独立审查；其他任务恢复为 pending/rework 并重新派发。",
        "子会话/团队成员不能调用；retryCount 会递增且没有次数上限。",
      ].join("\n"),
      input: objectSchema(
        {
          taskID: str("要重试的 blocked 任务 ID"),
        },
        ["taskID"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.retryTask(context.sessionID, args.taskID)
          if (!result.ok) return { content: `错误：${result.error}` }
          const task = result.team?.tasks?.find((item) => item.id === args.taskID)
          return {
            content: `${result.message || `已重试任务 ${args.taskID}`}\nteamID=${result.team.id} status=${result.team.status} task=${args.taskID}:${task?.status || "unknown"}`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_finalize",
      description: [
        "全部任务通过独立审查后，顶层负责人提交最终交付报告，团队进入 awaiting_acceptance（等待人类最终验收）。",
        "acceptance 必须逐条映射团队验收标准并给出证据说明；有任何未满足项（met=false）时会被拒绝。最终由人类在团队面板/看板点击「接受交付」。",
      ].join("\n"),
      input: objectSchema(
        {
          summary: str("最终交付总结：完成内容、验证方式、已知限制"),
          acceptance: {
            type: "array",
            minItems: 1,
            description: "验收标准映射列表",
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                criterion: str("验收标准原文或摘要"),
                met: { type: "boolean", description: "是否已满足；必须为 true" },
                evidence: str("满足该标准的证据说明（任务/命令/文件）"),
                taskIDs: strArray("支撑该标准的任务 ID"),
              },
              required: ["criterion", "evidence"],
            },
          },
          residualRisks: strArray("剩余风险与未覆盖项（没有则留空数组）"),
          changedFiles: strArray("主要变更文件列表（可选）"),
        },
        ["summary", "acceptance"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.finalize(context.sessionID, args)
          return {
            content: `${result.message}\nstate=${result.team.status} revision=${result.team.revision}\n请结束本轮并告知人类：交付已提交，等待在团队面板/看板进行最终验收。`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_status",
      description: "查看当前会话所属智能体团队的状态摘要（计划、任务、阻塞与审查反馈）。负责人和团队成员均可调用。",
      input: objectSchema({}),
      options: { codemode: false },
      execute: async (_args, context) => {
        try {
          const result = await engine.getStatus(context.sessionID)
          if (!result.ok) return { content: result.error }
          return { content: summarizeTeam(result.team, context.sessionID) }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_message",
      description: [
        "给团队负责人或同一任务的成员发送消息（负责人可发给任意可解析的目标）。",
        'to：\"lead\"（默认，发给负责人）；\"owner:<任务ID>\"（发给该任务实现者）；\"reviewer:<任务ID>\"（发给该任务当前独立审查者）。',
        "消息会入队并尝试即时投递；投递失败会自动重试。",
      ].join("\n"),
      input: objectSchema(
        {
          teamID: str("团队 ID（可选，用于防串）"),
          to: str('接收方：\"lead\"（默认）、\"owner:<任务ID>\"、\"reviewer:<任务ID>\"'),
          text: str("消息内容，最多 2000 字"),
        },
        ["text"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.sendMessage(context.sessionID, args)
          return {
            content: `${result.message}\nmessageID=${result.messageID} delivered=${result.delivered} to=${result.to}`,
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_submit_result",
      description: [
        "任务实现者完成后提交结果与结构化证据（仅该任务的实现者会话可调用）。服务端会校验：任务处于 in_progress/rework、至少一条证据、无 failed、包含任务 requiredEvidence 全部类型。",
        "test/typecheck/lint/build 证据为 passed 必须带真实 command 与 exitCode=0；为 failed 必须带非 0 exitCode。",
        "提交成功后任务进入 review，由引擎派发独立审查者；请结束本轮，不要重复提交。",
      ].join("\n"),
      input: objectSchema(
        {
          teamID: str("团队 ID（可选，用于防串）"),
          taskID: str("任务 ID"),
          summary: str("实现说明：做了什么、关键决策、如何验证"),
          evidence: evidenceArray,
        },
        ["taskID", "summary", "evidence"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.submitResult(context.sessionID, args)
          return { content: `${result.message}\ntaskID=${result.taskID} status=${result.next}` }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_record_verdict",
      description: [
        "独立审查者提交审查结论（仅任务派发的审查者会话可调用，且角色必须与任务 reviewerRole 一致）。",
        "pass：必须至少一条 kind=review 的通过证据；任务变为 done。fail：必须至少给出 1 条可执行 findings；任务退回原实现者返工，超过 maxRetries 后阻塞。",
        "审查证据只能是 review/test/diff/note 且不能含 failed；发现问题写入 findings 并判 fail。判 pass 时会再次校验实现者证据覆盖 requiredEvidence。",
      ].join("\n"),
      input: objectSchema(
        {
          teamID: str("团队 ID（可选，用于防串）"),
          taskID: str("任务 ID"),
          decision: { type: "string", enum: ["pass", "fail"], description: "审查结论" },
          summary: str("审查总结"),
          findings: strArray("发现的问题列表；fail 时至少一条，需可执行"),
          evidence: evidenceArray,
        },
        ["taskID", "decision", "summary", "evidence"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.recordVerdict(context.sessionID, args)
          return { content: `${result.message}\ntaskID=${result.taskID} decision=${result.decision} next=${result.next}` }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_report_blocker",
      description:
        "任务实现者或审查者遇到无法继续的阻塞（缺依赖/权限/需求不清/环境不可用）时调用，记录阻塞原因并通知负责人与人类。不要静默结束。",
      input: objectSchema(
        {
          teamID: str("团队 ID（可选，用于防串）"),
          taskID: str("任务 ID"),
          reason: str("具体阻塞原因与已尝试的处理"),
        },
        ["taskID", "reason"],
      ),
      options: { codemode: false },
      execute: async (args, context) => {
        try {
          const result = await engine.reportBlocker(context.sessionID, args)
          return { content: `${result.message}\ntaskID=${result.taskID} status=blocked` }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
    {
      name: "team_exec",
      description: [
        "在 OS 沙箱内执行命令（替代成员原生 shell）；仅沙箱启用的团队成员可调用。",
        "每次调用独立、非交互，不提供持久 shell 或后台进程；默认拒绝网络（除非团队 sandboxNetwork=allow）。",
        "读任务/审查者只读（仅沙箱临时目录可写）；写任务只允许在任务工作树或 writeScopes 内写入。",
        "返回 exitCode/signal/timedOut/cancelled/stdout/stderr 及截断标记；非零 exitCode 会作为正常结果返回，请据实填写证据。",
        "无法继续（如需要联网、写只读路径或合并冲突）请调用 team_report_blocker，不要尝试绕过沙箱。",
      ].join("\n"),
      input: objectSchema(
        {
          command: str("在 OS 沙箱内执行的命令（/bin/sh -c，非交互；替代原生 shell）"),
          timeoutMs: int("可选超时毫秒；默认 120000，范围 1000-600000", { minimum: 1000, maximum: 600000 }),
        },
        ["command"],
      ),
      options: { codemode: false, permission: "team_exec" },
      execute: async (args, context) => {
        try {
          if (engine.ctx?.permission?.assert && context?.sessionID) {
            await engine.ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "team_exec",
              resources: [String(args.command || "")],
              metadata: { timeoutMs: args.timeoutMs },
            })
          }
          const result = await engine.execTeamCommand(context?.sessionID, args, context?.signal)
          return {
            content: formatTeamExecResult(result),
            metadata: {
              exitCode: result.exitCode,
              signal: result.signal,
              timedOut: result.timedOut,
              cancelled: result.cancelled,
              stdoutTruncated: result.stdoutTruncated,
              stderrTruncated: result.stderrTruncated,
              mode: result.mode,
              backend: result.backend,
            },
          }
        } catch (error) {
          return { content: errorText(error) }
        }
      },
    },
  ]
}
