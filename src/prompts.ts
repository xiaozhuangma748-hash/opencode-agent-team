import { roleOf } from "./templates.ts"
import {
  isSandboxEnabled,
  resolveEffectiveSandboxMode,
  sanitizeSandboxSettings,
} from "./sandbox.ts"

function resolvePromptSandbox(team, task, phase, override) {
  const teamMode = override?.teamMode ?? override?.mode ?? team?.sandboxMode
  const enabled = override?.enabled === true || isSandboxEnabled(teamMode)
  if (!enabled) return null
  const settings = sanitizeSandboxSettings({
    sandboxMode: teamMode,
    sandboxNetwork: override?.network ?? team?.sandboxNetwork,
    sandboxGitWrites: override?.gitWrites ?? team?.sandboxGitWrites,
  })
  if (!isSandboxEnabled(settings.sandboxMode)) return null
  const effectiveMode = override?.effectiveMode || resolveEffectiveSandboxMode(settings.sandboxMode, { mode: task?.mode, phase })
  const effectiveGitWrites = effectiveMode === "workspace-write" ? settings.sandboxGitWrites : "off"
  return { ...settings, sandboxGitWrites: effectiveGitWrites, effectiveMode }
}

function pushSandboxPrompt(lines, sandbox, options = {}) {
  if (!sandbox) return
  const readOnlyOnly = options.readOnlyOnly === true || sandbox.effectiveMode === "read-only"
  lines.push("")
  lines.push(`成员命令沙箱已启用（有效模式：${readOnlyOnly && options.readOnlyOnly ? "read-only" : sandbox.effectiveMode}，网络：${sandbox.sandboxNetwork}，git 写：${sandbox.sandboxGitWrites}）：`)
  lines.push("- 原生 shell、Code Mode、子代理、MCP 等工具不可用；所有命令必须通过 team_exec 执行（参数 command，可选 timeoutMs）。")
  lines.push("- 每次 team_exec 独立、非交互，无持久 shell/后台进程；cd/export 等状态不跨调用保留；超时会终止进程组。")
  if (readOnlyOnly) {
    lines.push("- 当前为只读沙箱：工作树/团队目录禁止写入（仅沙箱临时目录可写）；不要尝试修改文件、提交或切换分支；需要写入时调用 team_report_blocker。")
  } else {
    lines.push("- 当前为工作区可写沙箱：只允许在任务工作树/writeScopes 范围内写文件，禁止修改工作树外路径、.git 或主工作区。")
  }
  lines.push(
    sandbox.sandboxNetwork === "deny"
      ? "- 默认禁止网络；需要联网/安装依赖时调用 team_report_blocker，不要尝试绕过沙箱。"
      : "- 当前允许网络访问；仍须遵守 writeScopes 与工作树边界。",
  )
  lines.push("- 沙箱读策略为放开（可读 .env 等可读文件），仅限制写入与网络；不要把 .env 当作保密边界。")
  lines.push("- team_exec 返回 exitCode/signal/timedOut/cancelled/stdout/stderr 与截断标记；非零 exitCode 会正常返回，提交证据时填写真实命令与退出码。")
}

export function workerPrompt(team, task, opts = {}) {
  const sandbox = resolvePromptSandbox(team, task, "work", opts.sandbox)
  const role = roleOf(task.role)
  const lines = []
  lines.push(`你是智能体团队「${team.title}」的${role?.label || task.role}（责任帽：${role?.hat || "实现"}）。`)
  lines.push(`团队目标：${team.brief}`)
  lines.push(`当前任务 ${task.id}：${task.title}`)
  lines.push("")
  lines.push("任务说明：")
  lines.push(task.description)
  lines.push("")
  lines.push("验收标准（DoR/DoD）：")
  for (const item of task.acceptanceCriteria) lines.push(`- ${item}`)
  if (task.writeScopes?.length) {
    lines.push("")
    lines.push("写入范围（writeScopes，只允许改这些路径；shell 等工具也不能越界；如需越界请调用 team_report_blocker）：")
    for (const scope of task.writeScopes) lines.push(`- ${scope}`)
  } else {
    lines.push("")
    lines.push("本任务为只读/设计任务，不允许修改仓库文件。")
  }
  lines.push("")
  lines.push("必须提交的证据类型（requiredEvidence）：")
  for (const kind of task.requiredEvidence) lines.push(`- ${kind}`)
  lines.push("")
  lines.push("工作方式：")
  lines.push("1. 先检查当前工作区和相关代码，再动手；只改任务范围内文件。")
  lines.push("2. 自己运行可执行的验证命令（测试、类型检查、lint 等），保留真实命令与退出码；优先使用固化在项目内的校验脚本，并附上真实输出。")
  lines.push("3. 完成后必须调用工具 team_submit_result，提交 summary 和 evidence 数组：")
  lines.push('   evidence 元素格式：{"kind":"test|typecheck|lint|build|diff|doc|design|note","status":"passed|failed","summary":"...","command":"...","exitCode":0,"paths":["..."],"commit":"..."}')
  lines.push("   evidence.command 必须是可直接复制原样执行的字面命令：优先使用固化在项目内的校验脚本并附真实输出；不得引用 /private/var/folders/.../T/opencode/ 下的临时脚本；不得用中文标点（如 ；、，、。）拼接命令；不得用描述文字、占位符（如 <只读校验脚本>、.../check.py、…）或纯注释/截断 heredoc 代替命令。")
  lines.push("   提交时会当场校验 evidence.command，不合规直接退回重做。")
  lines.push("   任何 status 为 failed 的证据都不会通过；缺少必需证据会被拒绝，需补齐后重新提交。")
  lines.push("4. 如果无法继续（缺依赖、权限、需求不清、环境不可用），调用 team_report_blocker 说明原因，不要静默结束。")
  lines.push("5. 不要调用 team_record_verdict；审查由独立审查者完成。")
  lines.push("6. 需求不清或需要与负责人/同任务成员确认时，可调用 team_message 发送消息；不要因此直接阻塞，只有确实无法继续时才调用 team_report_blocker。")
  if (opts.worktree) {
    const wt = opts.worktree
    lines.push("")
    lines.push("并行写入工作树：")
    lines.push(`- 当前任务工作树根目录：${wt.path || task.worktreePath || "(未知)"}`)
    if (wt.branch || task.worktreeBranch) lines.push(`- 任务分支：${wt.branch || task.worktreeBranch}`)
    if (wt.baseHead || task.worktreeBaseHead) lines.push(`- 任务基线提交：${wt.baseHead || task.worktreeBaseHead}`)
    lines.push("- 你只在这个独立工作树内工作；不要切分支、reset、rebase 或改动主工作区；不要删除/创建 worktree。")
    if (sandbox?.effectiveMode === "read-only") {
      lines.push("- 当前沙箱生效模式为 read-only：不能修改任何文件；如任务需要写入，请调用 team_report_blocker。")
    } else if (sandbox) {
      lines.push("- 可通过 edit 等允许的编辑工具或 team_exec（在任务工作树/writeScopes 内）修改文件并运行验证命令；调用 team_submit_result 时引擎会自动把未提交改动提交到任务分支。")
    } else {
      lines.push("- 可以直接修改文件并运行验证命令；调用 team_submit_result 时引擎会自动把未提交改动提交到任务分支。")
    }
    if (wt.integrationBranch || wt.integrationHead) {
      if (sandbox) {
        if (sandbox.sandboxGitWrites === "narrow" && sandbox.effectiveMode === "workspace-write") {
          lines.push(`- 若提交时提示与集成分支冲突，请通过 team_exec 在当前工作树执行 git merge ${wt.integrationHead || wt.integrationBranch} 解决冲突并提交（sandboxGitWrites=narrow），然后重新提交。`)
        } else {
          lines.push("- 若提交时提示与集成分支冲突，当前 sandboxGitWrites=off，不能在沙箱内执行 git merge/commit；请停止重试并调用 team_report_blocker 说明合并冲突，由负责人/人工处理（不要尝试裸 shell）。")
        }
      } else {
        lines.push(`- 若提交时提示与集成分支冲突，请在当前工作树执行 git merge ${wt.integrationHead || wt.integrationBranch} 解决冲突并提交后重新提交。`)
      }
    }
  }
  if (opts.mergeConflict) {
    lines.push("")
    lines.push("合并冲突返工：")
    lines.push(`- 集成分支当前提交：${opts.mergeConflict.integrationHead || "(未知)"}`)
    lines.push(`- 冲突文件：${(opts.mergeConflict.files || []).join("、") || "(无)"}`)
    if (sandbox) {
      if (sandbox.sandboxGitWrites === "narrow" && sandbox.effectiveMode === "workspace-write") {
        lines.push("- 请通过 team_exec 在当前任务工作树执行 git merge 上述集成分支提交，解决冲突（只改任务 writeScopes 内文件）、完成提交，然后重新调用 team_submit_result；这次会进入新一轮独立审查。")
      } else {
        lines.push("- 当前沙箱不允许在沙箱内执行 git merge/commit（或当前沙箱为只读）；请调用 team_report_blocker 说明合并冲突与冲突文件，由负责人/人工处理，不要尝试绕过沙箱。")
      }
    } else {
      lines.push("- 请在你当前的任务工作树中执行 git merge 上述集成分支提交，解决冲突（只改任务 writeScopes 内文件）、完成提交，然后重新调用 team_submit_result；这次会进入新一轮独立审查。")
    }
  }
  pushSandboxPrompt(lines, sandbox)
  if (opts.reviewFeedback?.length) {
    lines.push("")
    lines.push("上一轮审查未通过，必须逐条修复以下问题后重新提交（仍调用 team_submit_result）：")
    for (const finding of opts.reviewFeedback) lines.push(`- ${finding}`)
    if (opts.reviewSummary) lines.push(`审查总结：${opts.reviewSummary}`)
  }
  lines.push("")
  lines.push(`teamID=${team.id} taskID=${task.id}`)
  return lines.join("\n")
}

export function reviewerPrompt(team, task, opts = {}) {
  const sandbox = resolvePromptSandbox(team, task, "review", opts.sandbox)
  const role = roleOf(task.reviewerRole)
  const lines = []
  lines.push(`你是智能体团队「${team.title}」的独立审查者（${role?.label || task.reviewerRole}）。`)
  lines.push(`团队目标：${team.brief}`)
  lines.push(`审查任务 ${task.id}：${task.title}`)
  lines.push(`实现者是角色「${roleOf(task.role)?.label || task.role}」，你不能修改代码，也不得代替实现者返工。`)
  lines.push("")
  lines.push("任务验收标准：")
  for (const item of task.acceptanceCriteria) lines.push(`- ${item}`)
  if (task.writeScopes?.length) {
    lines.push("")
    lines.push("约定写入范围（writeScopes，检查实现是否越界）：")
    for (const scope of task.writeScopes) lines.push(`- ${scope}`)
  }
  if (team.parallelWrites) {
    lines.push("")
    lines.push("并行写入审查快照：")
    lines.push(`- 被审查提交（冻结）：${task.headCommit || "(未知)"}`)
    if (task.reviewWorktreePath) lines.push(`- 当前只读审查工作树：${task.reviewWorktreePath}`)
    if (task.worktreeBaseHead) lines.push(`- 任务基线提交：${task.worktreeBaseHead}`)
    lines.push("- 实现者改动已提交，裸 `git diff` 会是空的。请用 `git diff --binary --no-ext-diff --no-textconv <基线提交> <被审查提交>` 查看真实改动。")
    lines.push("- 当前目录是只读审查快照；不要切换/重置分支，不要修改文件或提交。")
  }
  lines.push("")
  lines.push("实现者提交的说明：")
  lines.push(task.submissionSummary || "(无)")
  lines.push("")
  lines.push("实现者提交的证据：")
  if (!task.evidence?.length) lines.push("(无)")
  for (const ev of task.evidence || []) {
    lines.push(`- [${ev.kind}] ${ev.status}${ev.command ? ` · ${ev.command}` : ""}${ev.exitCode !== undefined ? ` · exit=${ev.exitCode}` : ""} · ${ev.summary}`)
  }
  pushSandboxPrompt(lines, sandbox, { readOnlyOnly: true })
  lines.push("")
  lines.push("审查要求：")
  lines.push("1. 独立检查真实改动和相关文件，不要只相信实现者摘要。")
  lines.push("2. 可以运行只读验证命令（测试、类型检查、lint、git diff 等）；你不能改文件。优先使用固化在项目内的校验脚本，并核验真实输出。")
  lines.push("3. 检查验收标准、写入范围、遗漏和回归风险。发现问题必须判 fail 并给出可执行 findings。同时核验 evidence.command 是否为可直接复制原样执行的字面命令：不得引用 /private/var/folders/.../T/opencode/ 下的临时脚本；不得用中文标点（如 ；、，、。）拼接命令；不得用描述文字、占位符（如 <只读校验脚本>、.../check.py、…）或纯注释/截断 heredoc 代替命令。")
  lines.push("4. 必须调用工具 team_record_verdict：")
  lines.push('   {"teamID":"' + team.id + '","taskID":"' + task.id + '","decision":"pass|fail","summary":"...","findings":["..."],"evidence":[{"kind":"review","status":"passed","summary":"...","command":"...","exitCode":0}]}')
  lines.push("   evidence.command 必须是可直接复制原样执行的字面命令，并附真实输出与退出码；优先使用固化在项目内的校验脚本。提交时会当场校验，不合规直接退回重做。")
  lines.push("   pass 时也必须至少附一条真实审查证据；fail 时 findings 至少一条。")
  lines.push("5. 若无法审查（缺文件/环境不可用），调用 team_record_verdict 判 fail 或 team_report_blocker 说明。")
  lines.push("6. 需求不清或需要与负责人/同任务成员确认时，可调用 team_message 发送消息；不要因此直接阻塞，只有确实无法继续时才调用 team_report_blocker。")
  return lines.join("\n")
}

export function leadIntegrationPrompt(team) {
  const lines = []
  lines.push(`智能体团队「${team.title}」的全部任务已通过独立审查，可以进入集成与最终汇总。`)
  lines.push(`团队目标：${team.brief}`)
  lines.push("已完成任务：")
  for (const task of team.tasks) {
    lines.push(`- ${task.id} ${task.title}（${task.role}，证据 ${task.evidence?.length || 0} 条，审查通过）`)
  }
  lines.push("")
  if (team.parallelWrites) {
    lines.push("")
    lines.push(`并行写入已完成：任务改动已合并到集成分支并回写到主工作区（未提交，integrationHead=${String(team.integrationHead || "").slice(0, 12)}）。`)
    lines.push("请直接检查主工作区文件与 diff，不要在主工作区执行 git commit/reset/checkout，也不要修改主工作区；如发现需要补充工作，调用 team_add_task 追加任务。")
  }
  lines.push("请作为 Tech Lead 检查整体交付是否满足验收标准、是否有跨任务遗漏/冲突，然后调用 team_finalize 提交最终报告（summary、acceptance 映射、residualRisks、changedFiles 可选）。最终验收由人类在产品界面点击「接受交付」完成。")
  lines.push(`teamID=${team.id}`)
  return lines.join("\n")
}

export function leadRejectPrompt(team, reason) {
  const lines = []
  lines.push(`人类最终验收退回了智能体团队「${team.title}」的交付。`)
  lines.push(`退回原因：${reason}`)
  if (team.parallelWrites) {
    lines.push("并行写入团队主工作区已有团队回写的未提交改动；请勿在主工作区手工 commit/reset/checkout。追加任务会基于集成分支工作并增量回写。")
  }
  lines.push("请处理该问题：如需补充工作，调用 team_add_task 追加任务并等待完成（计划已批准，不能整体重提计划）；修复完成后重新调用 team_finalize 提交最终报告。")
  lines.push(`teamID=${team.id}`)
  return lines.join("\n")
}

export function reminderPrompt(team, task, phase) {
  const extras = []
  if (team.parallelWrites) {
    if (phase === "review" && task.headCommit) {
      extras.push(`被审查提交=${task.headCommit}${task.reviewWorktreePath ? `，审查工作树=${task.reviewWorktreePath}` : ""}。`)
    } else if (task.worktreePath) {
      extras.push(`任务工作树=${task.worktreePath}${task.worktreeBranch ? `（分支 ${task.worktreeBranch}）` : ""}。`)
    }
  }
  if (phase === "review") {
    return [
      `你正在审查团队「${team.title}」的任务 ${task.id}（${task.title}），但上一轮会话已结束且尚未提交审查结论。`,
      ...extras,
      "请立即调用 team_record_verdict 给出 pass/fail 结论与 findings/evidence；若无法审查则调用 team_report_blocker。",
      `teamID=${team.id} taskID=${task.id}`,
    ].join("\n")
  }
  return [
    `你正在执行团队「${team.title}」的任务 ${task.id}（${task.title}），但上一轮会话已结束且尚未提交结果。`,
    ...extras,
    "请立即检查任务是否完成：完成后调用 team_submit_result 提交 summary 与 evidence；无法继续则调用 team_report_blocker 说明原因。",
    `teamID=${team.id} taskID=${task.id}`,
  ].join("\n")
}
