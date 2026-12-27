import { realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathInScopes } from "./worktree.ts"
import { isSandboxEnabled } from "./sandbox.ts"

// best-effort：识别 shell 命令中的 .. 路径段（如 ../、..\\、cd ..），
// 排除 a..b、git 范围 HEAD..main、... 等普通文本。
const PARENT_TRAVERSAL_RE = /(?:^|[\s"'`=;:|&()<>/\\])\.\.(?=$|[\s"'`;:|&()<>/\\])/

function unwrap(value) {
  if (value && typeof value === "object" && "data" in value) return value.data
  return value
}

async function closestRealPath(target) {
  let current = resolve(target)
  const suffix = []
  for (;;) {
    try {
      const real = await realpath(current)
      return suffix.length ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      suffix.push(current.slice(parent.length).replace(/^[\\/]+/, ""))
      current = parent
    }
  }
}

function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`))
}

function hasGitSegment(relativePath) {
  return String(relativePath || "")
    .split(/[\\/]+/)
    .some((seg) => seg.toLowerCase() === ".git")
}

function hasParentTraversal(text) {
  return PARENT_TRAVERSAL_RE.test(String(text || ""))
}

function cleanResourcePattern(resource) {
  let text = String(resource || "").trim()
  if (!text) return ""
  text = text.replace(/\/\*+$/, "").replace(/\\\*+$/, "")
  return text
}

async function readTeamAndMember(ctx, sessionID) {
  let info
  try {
    info = unwrap(await ctx.session.get({ sessionID }))
  } catch {
    return null
  }
  const meta = info?.metadata?.agentTeam
  if (!meta?.teamID) return null
  let team
  try {
    team = await ctx.storage.get(`team:${meta.teamID}`)
  } catch {
    return null
  }
  if (!team || typeof team !== "object") return null
  // 终态团队不再受权限 hook 管理：已完成团队会被移回主目录，已取消团队保留的旧 worktree 路径可能已失效。
  if (team.status === "completed" || team.status === "cancelled") return null
  const member = (team.members || []).find((item) => item.sessionID === sessionID)
  const task = (team.tasks || []).find((item) => item.id === (member?.taskID || meta.taskID))
  if (!member) return { team, member: null, task: task || null, info }
  if (!task) return { team, member, task: null, info }
  return { team, member, task, info }
}

async function allowedRootFor(team, member, task) {
  let directory = ""
  if (team.parallelWrites === true) {
    // 并行团队：审查者限制在自己的审查工作树，实现者限制在任务工作树；缺少路径时直接失败，不回退到更宽的会话目录。
    directory = member?.phase === "review" ? task.reviewWorktreePath : task.worktreePath
  } else {
    // 串行团队直接在团队主目录工作。
    directory = team.directory
  }
  if (!directory) return ""
  try {
    return await realpath(directory)
  } catch {
    return ""
  }
}

export async function evaluateTeamPermission(ctx, event) {
  if (!event || !event.sessionID) return
  const loaded = await readTeamAndMember(ctx, event.sessionID)
  if (!loaded) return
  const { team, member, task, info } = loaded
  const action = String(event.action || "")
  const resources = Array.isArray(event.resources) ? event.resources.map((item) => String(item)) : []
  const deny = (message) => {
    event.effect = "deny"
    if (message) event.message = message
  }
  if ((member && (member.status === "cancelled" || member.retiredAt)) || task?.status === "cancelled") {
    deny("成员已退休或任务已取消，禁止继续操作")
    return
  }
  if (!member || !task) {
    if (action === "edit" || action === "shell" || action === "external_directory") {
      deny("智能体团队成员会话已失效或未绑定任务")
    }
    return
  }
  if (isSandboxEnabled(team.sandboxMode) && ["shell", "execute", "webfetch", "websearch", "subagent", "browser"].includes(action)) {
    deny("沙箱模式禁止使用该工具；请通过 team_exec 在 OS 沙箱内执行命令")
    return
  }
  const root = await allowedRootFor(team, member, task)
  if (!root) {
    if (action === "edit" || action === "shell" || action === "external_directory") {
      deny("无法确认任务工作树目录，拒绝写入/执行")
    }
    return
  }
  if (action === "edit") {
    if (member.phase === "review") {
      deny("独立审查者不能修改文件")
      return
    }
    if (task.mode !== "write") {
      deny("只读任务不能修改文件")
      return
    }
    const cwd = (await (async () => {
      try {
        return await realpath(info?.location?.directory || root)
      } catch {
        return root
      }
    })()) || root
    for (const resource of resources) {
      const raw = isAbsolute(resource) ? resource : resolve(cwd, resource)
      const target = await closestRealPath(raw)
      const rel = relative(root, target)
      if (!isInside(root, target) || hasGitSegment(rel)) {
        deny("写入路径超出当前任务工作树范围")
        return
      }
      const scopes = Array.isArray(task.writeScopes) ? task.writeScopes : []
      if (scopes.length > 0) {
        const repoPath = rel.split(sep).join("/")
        if (!pathInScopes(repoPath, scopes)) {
          deny("写入路径不在任务 writeScopes 允许范围内")
          return
        }
      }
    }
    if (event.effect === "ask") {
      deny("团队成员会话禁止交互式权限审批")
      return
    }
    return
  }
  if (action === "external_directory") {
    let allInside = true
    for (const resource of resources) {
      const cleaned = cleanResourcePattern(resource)
      if (!cleaned) continue
      const target = await closestRealPath(isAbsolute(cleaned) ? cleaned : resolve(root, cleaned))
      if (!isInside(root, target)) {
        allInside = false
        break
      }
    }
    if (!allInside) {
      deny("禁止访问当前任务工作树之外的目录")
      return
    }
    if (event.effect !== "deny") event.effect = "allow"
    return
  }
  if (action === "shell") {
    if (event.effect === "ask") {
      deny("团队成员的 shell 审批需要人工，改为拒绝；请在任务工作树内使用非交互命令或调用 team_report_blocker")
      return
    }
    const ownRoot = root
    const mainDir = team.directory ? await closestRealPath(team.directory) : ""
    const otherRoots = []
    for (const item of team.tasks || []) {
      if (item.id === task.id) continue
      for (const candidate of [item.worktreePath, item.reviewWorktreePath]) {
        if (candidate) {
          try {
            otherRoots.push(await realpath(candidate))
          } catch {
            otherRoots.push(candidate)
          }
        }
      }
    }
    // 注意：这里的 shell 检查只是 best-effort（绝对路径 + .. 路径段），并不是完整沙箱。
    // 只读任务/审查者的只读命令（测试、类型检查、lint、git diff 等）保持放行；
    // 隔离仍依赖命令沙箱、edit 权限拒绝与提交/验收时的校验。
    for (const resource of resources) {
      const text = String(resource || "")
      if (mainDir && mainDir !== ownRoot && text.includes(mainDir)) {
        deny("shell 命令不能访问主工作区路径")
        return
      }
      for (const other of otherRoots) {
        if (other && other !== ownRoot && text.includes(other)) {
          deny("shell 命令不能访问其他任务的工作树")
          return
        }
      }
      if (hasParentTraversal(text)) {
        deny("shell 命令不能使用 .. 访问工作树之外的路径")
        return
      }
    }
    return
  }
  if (event.effect === "ask") {
    deny("团队成员会话禁止交互式权限审批")
  }
}
