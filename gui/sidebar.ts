// 智能体团队侧栏分区（Bots 风格）：挂载在 sidebar.section（order 20，紧跟 Bots）。
// 分区结构：16px 边距的小组标题“智能体团队” + “需要你”分组（团队审批行 + 成员） + 12 种布局之一。
// 组件不读全局状态、不发 RPC：teams / sidebar 设置 / memberAvatars / 当前会话与回调全部来自 props，
// 审批等动作通过回调交给接入层（gui/init.ts，见 t4）。

import ui from "@opencode/ui"
import { Avatar, avatarThumbnail } from "./avatar-picker"
import {
  STATE_LABELS,
  TEAM_STATUS_LABELS,
  buildTeamFaces,
  findCurrentTeam,
  isBusy,
  needsYou,
  normalizeSidebarSettings,
  roleLabel,
  teamAlerts,
  teamNeedsUser,
  visibleMemberCount,
  type MemberAvatarMap,
  type SidebarSettings,
  type TeamFace,
  type TeamMemberSummary,
  type TeamSummary,
} from "./team-sidebar-model"
import {
  MEMBER_ACTION_ROLE_IDS,
  resolveMemberAction,
  renderMemberScene,
  type MemberActionMap,
} from "./member-scenes"
import {
  FILLS_DEFAULT,
  LIST_LAYOUTS,
  NAMES_DEFAULT,
  SIZES,
  createSidebarEnv,
  layoutOf,
  needsMark,
  previewFaces,
  renderLayoutBody,
  renderLayoutPreview,
  roleBadge,
  type SidebarCallbacks,
} from "./sidebar-layouts"

// 便于接入层/测试从单一入口引用的转发。
export { buildTeamFaces, normalizeSidebarSettings, previewFaces, renderLayoutPreview }
export { FILLS_DEFAULT, LAYOUT_ABOUT, NAMES_DEFAULT } from "./sidebar-layouts"
export {
  DEFAULT_MEMBER_ACTIONS,
  DEFAULT_ROLE_ACTIONS,
  MEMBER_ACTION_CHOICES,
  MEMBER_ACTION_IDS,
  MEMBER_ACTION_LABELS,
  MEMBER_ACTION_ROLE_IDS,
  normalizeMemberActions,
  renderMemberScene,
  resolveMemberAction,
} from "./member-scenes"

export type TeamSidebarProps = {
  teams?: TeamSummary[] | null
  sidebar?: SidebarSettings | Record<string, unknown> | null
  memberAvatars?: MemberAvatarMap | null
  memberActions?: MemberActionMap | null
  routedSessionID?: string | null
  activeRootKey?: string | null
  fxOf?: (sessionID: string | null | undefined, teamId?: string | null) => { elapsed: number; label: string; kind?: string } | null
  callbacks?: SidebarCallbacks
  // 团队审批快捷动作。
  onApprovePlan?(teamId: string): void
  onRejectPlan?(teamId: string): void
  onApproveGate?(teamId: string, taskID: string): void
  onOpenBoard?(teamId: string): void
}

function handler(view: any, fn: (event?: unknown) => void): unknown {
  return typeof view?.Handler === "function" ? view.Handler(fn) : fn
}

export type TeamSidebarActions = {
  onOpenTeam(teamId: string): void
  onOpenBoard(teamId: string): void
  onApprovePlan(teamId: string): void
  onRejectPlan(teamId: string): void
  onApproveGate(teamId: string, taskID: string): void
}

/** 团队级“需要你”审批行：待你批准 · N / 高风险任务 #id 待确认 / 待最终验收。 */
function alertRow(
  view: any,
  actions: TeamSidebarActions,
  team: TeamSummary,
  face: TeamFace | undefined,
  alert: { kind: string; taskID?: string; text: string },
): unknown {
  const teamId = team.id
  const title = team.title || "智能体团队"
  const danger = alert.kind === "gate" || alert.kind === "blocked"
  const buttons: unknown[] = []
  if (alert.kind === "plan") {
    buttons.push(
      ui.button({
        key: "approve", text: "批准计划", variant: "primary", size: "small",
        onPress: handler(view, () => actions.onApprovePlan(teamId)),
      }),
      ui.button({
        key: "reject", text: "退回修改", variant: "neutral", size: "small",
        onPress: handler(view, () => actions.onRejectPlan(teamId)),
      }),
    )
  } else if (alert.kind === "gate" && alert.taskID) {
    buttons.push(
      ui.button({
        key: "approve-gate", text: "批准", variant: "primary", size: "small",
        onPress: handler(view, () => actions.onApproveGate(teamId, alert.taskID!)),
      }),
    )
  } else if (alert.kind === "acceptance") {
    buttons.push(
      ui.button({
        key: "open-board", text: "打开看板", variant: "neutral", size: "small",
        onPress: handler(view, () => actions.onOpenBoard(teamId)),
      }),
    )
  }
  const faceNode = face
    ? avatarThumbnail(
      { avatarId: face.avatarId, material: face.material, color: face.color },
      { key: "avatar", size: 26, label: face.name, help: face.name },
    )
    : ui.box({ key: "avatar-gap", w: 30, h: 30 })
  return ui.row({
    key: "alert:" + teamId + ":" + alert.kind + ":" + (alert.taskID ?? ""),
    w: "full", px: 6, py: 3, gap: 10, align: "center", radius: 10,
    hover: "surface-hover",
    role: "button", focusable: true,
    label: `${title}，${alert.text}`,
    help: `${title}：${alert.text}`,
    onPress: handler(view, () => actions.onOpenTeam(teamId)),
  }, [
    faceNode,
    ui.col({ key: "text", grow: 1, minW: 0, gap: 1 }, [
      ui.text(title, { key: "name", size: 13, weight: "medium", color: "text-strong", noWrap: true, truncate: true }),
      ui.text(alert.text, { key: "state", size: 11, color: danger ? "status-danger" : "status-warning", noWrap: true, truncate: true }),
    ]),
    ...buttons,
  ])
}

/** 团队级“需要你”行（放进布局的“需要你”分组顶部）。 */
function teamAlertNodes(view: any, actions: TeamSidebarActions, teams: TeamSummary[], faces: TeamFace[]): unknown[] {
  const nodes: unknown[] = []
  for (const team of teams) {
    if (!team || !team.id || !teamNeedsUser(team)) continue
    const leader = faces.find((f) => f.teamId === team.id && f.leader === true)
      ?? faces.find((f) => f.teamId === team.id)
    for (const alert of teamAlerts(team)) {
      nodes.push(alertRow(view, actions, team, leader, alert))
    }
  }
  return nodes
}

function teamsSignature(teams: TeamSummary[]): string {
  return teams
    .map((team) => {
      if (!team || !team.id) return ""
      const needs = team.needs ?? null
      return [
        team.id,
        team.status ?? "",
        team.planStatus ?? "",
        String(team.revision ?? ""),
        String(Array.isArray(team.members) ? team.members.length : 0),
        needs ? JSON.stringify(needs) : "",
      ].join("~")
    })
    .join("|")
}

/**
 * 渲染团队侧栏分区：只显示当前会话团队中“在运行/待处理/阻塞”的成员头像，
 * 任务结束（done/idle）后头像即从侧栏消失；不再显示休眠行、全部团队入口或历史成员。
 * 需要你的团队审批行仍保留（批准计划 / 退回修改 / 批准）。
 */
export function renderTeamSidebar(view: any, props: TeamSidebarProps): unknown {
  const sidebar = normalizeSidebarSettings(props.sidebar)
  const teams = Array.isArray(props.teams) ? props.teams.filter((team) => team && team.id) : []
  const routedSessionID = props.routedSessionID ?? null
  const activeRootKey = props.activeRootKey ?? null
  const activeTeams = teams.filter((team) => team.status !== "cancelled")

  const currentTeam = findCurrentTeam(activeTeams, { routedSessionID, activeRootKey })
  const allFaces = buildTeamFaces(activeTeams, sidebar, props.memberAvatars, { routedSessionID, activeRootKey })
  // 只保留在运行的成员：working（运行/等待）、waiting（待审批的负责人）、blocked（门禁/阻塞）；
  // 已完成 done 与空闲 idle 不再显示在侧栏。
  const faces = (currentTeam ? allFaces.filter((face) => face.teamId === currentTeam.id) : [])
    .filter((face) => face.state === "working" || face.state === "waiting" || face.state === "blocked")
    // 全部视为置顶大尺寸，避免 awake/pile 布局把剩余运行成员塞进“休眠”行。
    .map((face) => ({ ...face, pinned: true }))
  const memberCount = faces.length

  const [layout, names] = layoutOf(sidebar)
  const size = SIZES[sidebar.size] ?? SIZES.medium
  const order = faces.map((face) => face.id)
  const activeTeamId = currentTeam?.id ?? ""

  const callbacks = props.callbacks ?? {}
  const actions: TeamSidebarActions = {
    onOpenTeam: (teamId) => callbacks.onOpenTeam?.(teamId || activeTeamId),
    onOpenBoard: (teamId) => {
      if (props.onOpenBoard) props.onOpenBoard(teamId || activeTeamId)
      else callbacks.onOpenTeam?.(teamId || activeTeamId)
    },
    onApprovePlan: (teamId) => props.onApprovePlan?.(teamId),
    onRejectPlan: (teamId) => props.onRejectPlan?.(teamId),
    onApproveGate: (teamId, taskID) => props.onApproveGate?.(teamId, taskID),
  }

  const env = createSidebarEnv({
    sidebar,
    routedSessionID,
    callbacks,
    activeTeamId,
    memberCount,
    fxOf: props.fxOf,
    // 真实侧栏全部使用静帧头像；动画只由独立的 fx 舞台按事件播放。
    staticFaces: true,
  })

  // 全局“需要你”审批行：其他团队待批准的计划/高风险门禁仍然可见。
  const alertNodes = teamAlertNodes(view, actions, activeTeams, allFaces)
  if (faces.length === 0 && alertNodes.length === 0) return null

  // 头像由各自的静帧节点稳定呈现，版本仅随布局/settings/团队摘要变化。
  const version = [
    layout,
    names ? "n" : "-",
    String(size),
    sidebar.needsPlace, sidebar.needsSize, sidebar.news,
    routedSessionID ?? "",
    teamsSignature(activeTeams),
  ].join("|")

  const build = () => {
    return ui.col({ key: "team-sidebar", w: "full", px: 16, gap: 0 }, [
      ...renderLayoutBody(view, env, faces, { layout, names, size, order, extraNeedsNodes: alertNodes }),
    ])
  }
  if (typeof view?.Memo === "function") {
    return view.Memo("team-sidebar", version, build)
  }
  return build()
}

/**
 * 当前有效成员：每个任务只保留当前实现者（authorMemberID / ownerSessionID）与当前审查者
 * （reviewerMemberID / reviewerSessionID），隐藏被返工/改派替代的旧成员会话；另保留仍在运行/等待/阻塞、
 * 且未绑定任务的成员。旧数据缺少任务引用时按「任务+席位」取最新一条作为兜底。
 */
export function selectCurrentTeamMembers(team: TeamSummary | null | undefined): TeamMemberSummary[] {
  const members = Array.isArray(team?.members) ? team!.members! : []
  const tasks = Array.isArray((team as any)?.tasks) ? ((team as any).tasks as any[]) : []
  const current = new Set<string>()
  const findById = (id: unknown) => (typeof id === "string" && id ? members.find((m) => m && m.id === id) : undefined)
  const findBySession = (sessionID: unknown, taskID: unknown) => {
    if (typeof sessionID !== "string" || !sessionID) return undefined
    return members.find((m) => m && m.sessionID === sessionID && (!taskID || !m.taskID || m.taskID === taskID))
  }
  for (const task of tasks) {
    if (!task || task.status === "cancelled") continue
    const owner = findById(task.authorMemberID)
      ?? findBySession(task.ownerSessionID, task.id)
    if (owner && !owner.retiredAt && owner.status !== "cancelled") current.add(owner.id)
    const reviewer = findById(task.reviewerMemberID)
      ?? findBySession(task.reviewerSessionID, task.id)
    if (reviewer && !reviewer.retiredAt && reviewer.status !== "cancelled") current.add(reviewer.id)
  }
  if (current.size === 0) {
    const latest = new Map<string, TeamMemberSummary>()
    for (const member of members) {
      if (!member || !member.id || member.retiredAt || member.status === "cancelled") continue
      const key = `${member.taskID || ""}|${member.phase || member.role || ""}`
      const prev = latest.get(key)
      if (!prev || (Number(member.createdAt) || 0) >= (Number(prev.createdAt) || 0)) latest.set(key, member)
    }
    for (const member of latest.values()) current.add(member.id)
  }
  // 仍在运行/等待/阻塞且未绑定任务的成员也保留。
  for (const member of members) {
    if (!member || !member.id || member.retiredAt || member.status === "cancelled") continue
    if (!member.taskID || member.status === "running" || member.status === "waiting" || member.status === "blocked") {
      current.add(member.id)
    }
  }
  return members.filter((member) => member && member.id && current.has(member.id))
}

// ---------- 团队面板成员头像卡片（可点击自适应网格） ----------

export type MemberAvatarWallProps = TeamSidebarProps & {
  team?: TeamSummary | null
  /** 面板实际可用宽度（来自 panel render env width / narrow）。 */
  width?: number
  narrow?: boolean
  /** 按设置里的「侧栏布局/成员头像尺寸/成员名称」排布成员。 */
  layoutAware?: boolean
  /** 点击成员头像打开其会话；未提供时头像墙保持纯展示（设置页预览）。 */
  onOpenFace?: (face: TeamFace) => void
  /** 点击「休眠 · N」标题行折叠/展开后请求宿主重绘；未提供时标题行不可点击（设置页预览）。 */
  onRepaint?: () => void
}

export type MemberFlowCardProps = MemberAvatarWallProps

const CARD_STEPS = ["派发", "提交审查", "返工", "修订", "重新提交", "通过"]
const CARD_ACTIVITY_TYPES = new Set([
  "task.dispatched", "review.dispatched", "task.submitted", "review.submitted",
  "task.failed_review", "task.rework", "team.message", "task.passed", "review.passed",
])
const CARD_TASK_STATUS_LABELS: Record<string, string> = {
  pending: "待办", in_progress: "进行中", review: "审查中", rework: "返工中",
  blocked: "已阻塞", done: "已完成", cancelled: "已取消",
}
const CARD_ACTIVE_TASK_STATUSES = new Set(["in_progress", "review", "rework"])

/** 任务条文字：活动状态优先用宿主原生 ui.shimmer 流光，缺失时安全降级为普通 ui.text。 */
function cardTaskText(content: string, props: Record<string, unknown>, shimmer: boolean): unknown {
  const shimmerFn = (ui as any)?.shimmer
  if (shimmer && typeof shimmerFn === "function") return shimmerFn.call(ui, content, props)
  return ui.text(content, props)
}

type CardStepState = "done" | "current" | "todo"

/**
 * 六步进度轨只按卡片当前展示任务的真实状态推导（与全队 activity / team.messages 条数无关）。
 * 已走过步骤保留 done 标记，当前步骤为 current，后续步骤为 todo。
 */
function cardStepStates(task: any | null): CardStepState[] {
  const states: CardStepState[] = CARD_STEPS.map(() => "todo")
  if (!task) return states
  const status = String(task.status || "")
  const reworked = Number(task.reworkCount) > 0 ||
    (Array.isArray(task.verdicts) && task.verdicts.some((item: any) => item && item.decision === "fail"))
  const blockedStage = String(task.blockedStage || "")
  const mark = (done: number[], current = -1) => {
    for (const i of done) states[i] = "done"
    if (current >= 0) states[current] = "current"
  }
  switch (status) {
    case "pending":
    case "cancelled":
      return states
    case "done":
      if (reworked) mark([0, 1, 2, 3, 4, 5])
      else mark([0, 1, 5]) // 首次通过：返工/修订/重新提交保持灰色
      return states
    case "rework":
      mark([0, 1, 2], 3)
      return states
    case "in_progress":
      if (reworked) mark([0, 1, 2], 3)
      else mark([], 0)
      return states
    case "review":
      if (reworked) mark([0, 1, 2, 3], 4)
      else mark([0], 1)
      return states
    case "blocked":
      // 明确处于执行/返工阶段阻塞（如返工次数耗尽）时停在派发或修订；
      // 其余阻塞（审查阶段、审查通过后合并冲突等）按审查阶段规则处理，通过始终 todo。
      if (blockedStage === "work") {
        if (reworked) mark([0, 1, 2], 3)
        else mark([], 0)
      } else if (reworked) {
        mark([0, 1, 2, 3], 4)
      } else {
        mark([0], 1)
      }
      return states
    default:
      return states
  }
}

function cardClock(ts: unknown): string {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ""
  const d = new Date(n)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

const MEMBER_CARD_PAD_X = 20

// 「休眠 · N」弱化卡片的折叠状态（面板内存态，默认展开；点击标题行切换，折叠只留标题行）。
let sleepRailOpen = true

/**
 * 团队面板「成员头像」卡片：纯展示（成员头像 + 标识 + 任务条 + 头像墙 + 真实动态 + 步骤轨）。
 */
export function renderMemberFlowCard(view: any, props: MemberFlowCardProps): unknown {
  const team = props.team
  if (!team || !team.id) return null
  const tasks = Array.isArray((team as any).tasks) ? (team as any).tasks : []
  const activity = Array.isArray((team as any).activity) ? (team as any).activity : []
  const members = selectCurrentTeamMembers(team)
  const lastFlow = [...activity].reverse().find((item) => item && CARD_ACTIVITY_TYPES.has(String(item.type))) || null
  const taskID = String(lastFlow?.taskID || tasks.at(-1)?.id || "")
  const task = tasks.find((item) => item && item.id === taskID) || null
  // 卡片背景与边框在左右各占 10px（pad: 10）；传给头像墙的面板宽度先扣除卡片水平 padding，
  // 再交给 flowStageWidth 扣除外层团队面板根 padding，确保 face-wall 落在卡片内容区内。
  const rawWidth = Number(props.width)
  const cardWallWidth = (Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 340) - MEMBER_CARD_PAD_X
  const wall = renderMemberAvatarWall(view, {
    ...props,
    width: cardWallWidth,
    layoutAware: true,
    onOpenFace: undefined,
  })

  const nodes: unknown[] = [
    ui.row({ key: "head", w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text("成员头像", { key: "title", size: 12, weight: "medium", color: "text-weak" }),
      ui.box({ key: "grow", grow: 1 }),
      ui.text(`${tasks.length} 任务 · ${members.length} 成员 · ${activity.length} 条动态`, {
        key: "stats", size: 10, color: "text-faint", tabular: true, noWrap: true,
      }),
    ]),
    ui.text(team.title || "智能体团队", { key: "team-title", size: 12, weight: "medium", color: "text-base", truncate: true }),
  ]
  if (task) {
    const active = CARD_ACTIVE_TASK_STATUSES.has(String(task.status))
    nodes.push(ui.row({
      key: "task-chip", w: "full", gap: 6, px: 8, py: 4, radius: 8,
      fill: "surface-2", align: "center",
    }, [
      cardTaskText(String(task.id), { key: "id", size: 10, weight: "medium", color: "text-weak", noWrap: true }, active),
      cardTaskText(String(task.title || ""), { key: "name", size: 10, color: "text-base", truncate: true, grow: 1, minW: 0 }, active),
      cardTaskText(CARD_TASK_STATUS_LABELS[String(task.status)] || String(task.status || ""), {
        key: "status", size: 10, color: task.status === "done" ? "status-success" : "text-weak", noWrap: true,
      }, active),
    ]))
  }
  nodes.push(wall)
  if (lastFlow) {
    nodes.push(ui.row({ key: "activity", w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text("真实动态", { key: "tag", size: 10, color: "text-faint", noWrap: true }),
      ui.text(String(lastFlow.text || lastFlow.type || ""), { key: "text", size: 10, color: "text-weak", truncate: true, grow: 1, minW: 0 }),
      ...(cardClock(lastFlow.at) ? [ui.text(cardClock(lastFlow.at), { key: "at", size: 10, color: "text-faint", tabular: true, noWrap: true })] : []),
    ]))
  }
  const stepStates = cardStepStates(task)
  // 只渲染已经到达的步骤（done/current），未到达的 todo 不出现；分隔符仅插在可见步骤之间。
  const visibleSteps = stepStates
    .map((state, i) => ({ state, i }))
    .filter((entry) => entry.state !== "todo")
  const stepNodes: unknown[] = []
  visibleSteps.forEach(({ state, i }, pos) => {
    if (pos > 0) stepNodes.push(ui.text("—", { key: "sep" + i, size: 10, color: "text-faint", noWrap: true }))
    const activeDotFill = i === 5 ? "status-success" : "accent"
    const labelProps: Record<string, unknown> = {
      key: "label", size: 10,
      color: state === "done" ? "text-weak" : "text-base",
      noWrap: true,
    }
    if (state === "current") labelProps.weight = "medium"
    stepNodes.push(ui.row({ key: "step" + i, gap: 3, align: "center" }, [
      ui.box({ key: "dot", w: 5, h: 5, radius: 3, fill: activeDotFill }),
      ui.text(CARD_STEPS[i], labelProps),
    ]))
  })
  if (stepNodes.length > 0) {
    nodes.push(ui.row({ key: "steps", w: "full", gap: 4, align: "center", wrap: true }, stepNodes))
  }
  return ui.col({ key: "member-avatar-card", w: "full", gap: 6, pad: 10, radius: 10, fill: "surface-1", border: "border-weak" }, nodes)
}

/** 成员尚未物化时的紧凑空态文案（对齐 team-initial-preview.html）。 */
export function memberFlowEmptyHint(team: TeamSummary | null | undefined): { title: string; detail: string } {
  const needs = team?.needs ?? null
  if (needs?.awaitingPlan || team?.planStatus === "awaiting_approval") {
    const revision = Number(team?.revision) || 1
    const rawTasks = (team as any)?.tasks
    const total = Number((team as any)?.tasksTotal) || (Array.isArray(rawTasks) ? rawTasks.length : 0)
    return { title: "计划待你批准", detail: `计划 r${revision} · ${total} 个任务` }
  }
  if (team?.status === "planning" || team?.planStatus === "planning") {
    return { title: "等待计划", detail: "团队已创建，成员尚未物化" }
  }
  if (team?.status === "blocked" || needs?.blocked) {
    return { title: "等待成员", detail: "团队已阻塞，成员尚未物化" }
  }
  return { title: "暂无成员", detail: "任务派发后显示成员头像" }
}

/** 舞台宽度随面板实际宽度自适应（无 520 上限）；0 成员同样紧凑，不铺固定空位。 */
export function flowStageWidth(width?: number, narrow?: boolean): number {
  const raw = Number(width)
  const panelWidth = Number.isFinite(raw) && raw > 0 ? raw : 340
  const inset = narrow ? 20 : 24
  return Math.max(200, Math.round(panelWidth - inset))
}

/** 头像引擎 still 帧（data URL）；age=0/time=0 避免引擎彩带或转身，不启动流或 JS 循环。 */
function stillAvatarSrc(face: TeamFace, size: number, state: "idle" | "working" = "idle"): string | null {
  const frame = (Avatar as any)?.frame
  if (typeof frame !== "function") return null
  const px = Math.ceil(size * 2)
  const input = { seed: 0, time: 0, state, age: 0 }
  try {
    return frame(face.avatarId, face.material, face.color, input, px)
  } catch (_) {
    try {
      return frame("cat", "solid", "#1f7cf2", input, px)
    } catch (__) {
      return null
    }
  }
}

const NAME_FONT = 10
const NAME_PAD = 12
const MIN_NAME_CELL = 56
const GRID_GAP = 8
const ROW_NAME_EXTRA = 28
/** words 摘要气泡带（17px 气泡 + 2px 间距），位于头像上方。 */
const SUMMARY_BAND = 19

/** 名字去掉同角色数字后缀（徽标单独展示序号）。 */
function plainRoleName(face: TeamFace): string {
  return face.roleCount > 1 ? face.name.replace(/\s+\d+$/, "") : face.name
}

/** 估算文本像素宽度（CJK/全角按字号计，西文约 0.58 字号）。 */
function textPx(text: string, fontSize = NAME_FONT): number {
  let total = 0
  for (const ch of Array.from(String(text ?? ""))) {
    const code = ch.codePointAt(0) ?? 0
    const wide = (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
      || code > 0xffff
    total += wide ? fontSize : fontSize * 0.58
  }
  return Math.ceil(total)
}

function namePx(face: TeamFace): number {
  return textPx(plainRoleName(face), NAME_FONT)
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function awakeOf(face: TeamFace): boolean {
  return isBusy(face.state) || needsYou(face.state)
}

type LayoutCellVariant = "card" | "chat" | "compact"
type NewsMode = SidebarSettings["news"]
/** “需要你”成员名称/头像下方状态行（waiting 黄色「需要你」/ blocked 红色「已阻塞」）预留高度与最小宽度。 */
const NEEDS_STATUS_BAND = 14
const NEEDS_STATUS_MIN_W = 34

type LayoutCell = {
  faceId: string
  left: number
  top: number
  w: number
  h: number
  size: number
  asleep: boolean
  showName: boolean
  variant: LayoutCellVariant
  artLeft: number
  artTop: number
  nameLeft?: number
  nameTop?: number
  nameRight?: number
  nameAlign?: "center" | "start"
  nameSize?: number
  summary?: string
  summaryTop?: number
  summaryLeft?: number
  summaryRight?: number
  summaryAlign?: "center" | "start"
  summarySize?: number
  statusText?: string
  statusTop?: number
  statusLeft?: number
  statusRight?: number
  statusAlign?: "center" | "start"
  statusSize?: number
  statusColor?: string
  newsIcon?: string
  stack?: boolean
}

/** 非列表布局的名称由 sidebar.names[layout] ?? NAMES_DEFAULT[layout] 控制；列表布局恒显。 */
function layoutNames(sidebar: SidebarSettings, layout: string): boolean {
  if (LIST_LAYOUTS.includes(layout)) return true
  const saved = sidebar.names?.[layout]
  if (typeof saved === "boolean") return saved
  return NAMES_DEFAULT[layout] !== false
}

/** “填满大尺寸位置”只对 awake/pile 生效：sidebar.fill[layout] ?? FILLS_DEFAULT[layout]。 */
function layoutFills(sidebar: SidebarSettings, layout: string): boolean {
  if (layout !== "awake" && layout !== "pile") return false
  const saved = sidebar.fill?.[layout]
  if (typeof saved === "boolean") return saved
  return FILLS_DEFAULT[layout] === true
}

type LayoutLabel = {
  key: string
  text: string
  left: number
  top: number
  w: number
  h: number
  size: number
  color: string
  weight?: string
  style: "header" | "team" | "plus"
  justify?: "start" | "center" | "end"
}

type NameGridOptions = {
  x: number
  top: number
  width: number
  size: number
  maxCols: number
  showNames?: boolean
  minSize?: number
  gapX?: number
  gapY?: number
  avatarCellPad?: number
  minNameCell?: number
  fillWidth?: boolean
  maxCellW?: number
  align?: "center" | "start"
  newsMode?: NewsMode
  /** 需要你状态行预留高度（0 表示不渲染状态行）。 */
  statusBand?: number
  /** 需要你状态行最小宽度，避免「需要你/已阻塞」被截断。 */
  statusMinW?: number
}

type NameGridResult = {
  cells: LayoutCell[]
  height: number
  cols: number
  size: number
  cellW: number
  showNames: boolean
  rows: number
}

/** 姓名/摘要文本在头像布局中的显示判定：列宽不足（<72px）或头像过小（<28px）时 words 降级为 icon。 */
function newsDisplayFor(
  face: TeamFace,
  mode: NewsMode,
  size: number,
  cellW: number,
): { kind: "words" | "icon"; text: string } | null {
  if (mode === "off" || needsYou(face.state)) return null
  const text = face.news == null ? "" : String(face.news)
  if (!text) return null
  if (mode === "icon") return { kind: "icon", text }
  if (size >= 28 && cellW >= 72) return { kind: "words", text }
  return { kind: "icon", text }
}

function hasNewsText(face: TeamFace): boolean {
  return !needsYou(face.state) && face.news != null && String(face.news) !== ""
}

function cardWidthFor(
  face: TeamFace,
  size: number,
  showName: boolean,
  nameW: number,
  newsMode: NewsMode,
  avail: number,
): number {
  if (showName) {
    const wordMin = newsMode === "words" && size >= 28 && hasNewsText(face) ? 72 : 0
    return Math.max(size + 16, nameW + NAME_PAD, MIN_NAME_CELL, wordMin)
  }
  const base = size + 8
  const wantWords = newsMode === "words" && size >= 28 && hasNewsText(face)
  if (!wantWords) return base
  return Math.max(base, Math.min(72, Math.max(base, avail)))
}

type CardCellOptions = {
  variant?: LayoutCellVariant
  nameAlign?: "center" | "start"
  nameSize?: number
  stack?: boolean
  asleep?: boolean
}

/** 单张成员卡片几何：words 摘要气泡位于头像上方，名称仍在头像下方；icon 不占布局空间。 */
function makeCardCell(
  face: TeamFace,
  left: number,
  top: number,
  size: number,
  cellW: number,
  showName: boolean,
  newsMode: NewsMode,
  opts: CardCellOptions = {},
): LayoutCell {
  const asleep = opts.asleep ?? !awakeOf(face)
  if (opts.stack === true) {
    const stackedNews = newsDisplayFor(face, newsMode, size, cellW)
    return {
      faceId: face.id,
      left,
      top,
      w: cellW,
      h: size + 8,
      size,
      asleep,
      showName: false,
      variant: "card",
      artLeft: 1,
      artTop: 1,
      ...(stackedNews != null ? { newsIcon: stackedNews.text } : {}),
      stack: true,
    }
  }
  const news = newsDisplayFor(face, newsMode, size, cellW)
  const showWords = news?.kind === "words"
  const wordBand = showWords ? SUMMARY_BAND : 0
  const baseH = showName ? size + 24 : size + 8
  const h = baseH + wordBand
  const cell: LayoutCell = {
    faceId: face.id,
    left,
    top,
    w: cellW,
    h,
    size,
    asleep,
    showName,
    variant: opts.variant ?? "card",
    artLeft: Math.max(0, Math.round((cellW - (size + 6)) / 2)),
    artTop: showWords
      ? wordBand
      : showName
        ? 0
        : Math.max(0, Math.round((h - (size + 6)) / 2)),
  }
  if (showName) {
    cell.nameLeft = 0
    cell.nameRight = 0
    cell.nameTop = wordBand + size + 8
    cell.nameAlign = opts.nameAlign ?? "center"
    if (opts.nameSize != null) cell.nameSize = opts.nameSize
  }
  if (news != null) {
    if (news.kind === "words") {
      cell.summary = news.text
      cell.summaryTop = 0
      cell.summaryLeft = 0
      cell.summaryRight = 0
      cell.summaryAlign = opts.nameAlign ?? "center"
      cell.summarySize = 10
    } else {
      cell.newsIcon = news.text
    }
  }
  return cell
}

/**
 * name-aware 网格引擎：列宽取「名字宽度 + 间距」（至少 MIN_NAME_CELL）与头像框的较大值，
 * 单格不足约 56px 或名字放不下时隐藏名字（保留头像 + tooltip）。所有成员都排入，随行数纵向增长。
 * words 摘要需要约 72px 列宽并在头像上方预留 SUMMARY_BAND 气泡带；列宽不足时降级为 icon 角标（不占尺寸）。
 */
function layoutNameGrid(faces: TeamFace[], opts: NameGridOptions): NameGridResult {
  const gapX = opts.gapX ?? GRID_GAP
  const gapY = opts.gapY ?? 4
  const minSize = opts.minSize ?? 22
  const avatarPad = opts.avatarCellPad ?? 8
  const minNameCell = opts.minNameCell ?? MIN_NAME_CELL
  const newsMode = opts.newsMode ?? "off"
  const statusBand = opts.statusBand ?? 0
  const statusMinW = opts.statusBand ? (opts.statusMinW ?? 34) : 0
  const count = faces.length
  if (count === 0) return { cells: [], height: 0, cols: 0, size: 0, cellW: 0, showNames: false, rows: 0 }
  const width = Math.max(1, opts.width)
  const wantNames = opts.showNames !== false
  const maxNameW = Math.max(...faces.map(namePx))
  const anyNews = newsMode === "words" && faces.some((face) => hasNewsText(face))
  // 上限跟随请求尺寸（常规 ≤60，宽屏 awake 可达 96），不再把大头像硬压回 60。
  const sizeCap = Math.max(60, Math.round(opts.size))
  let size = clampNumber(Math.round(opts.size), minSize, sizeCap)
  let showNames = false
  let cols = 0
  let cellW = 0
  if (wantNames) {
    const wordMin = anyNews && size >= 28 ? 72 : 0
    let nameCell = Math.max(size + 16, maxNameW + NAME_PAD, minNameCell, wordMin, statusMinW)
    if (nameCell > width) {
      const shrunk = Math.max(minSize, Math.min(size, width - 16))
      if (shrunk >= minSize) {
        size = shrunk
        nameCell = Math.max(size + 16, maxNameW + NAME_PAD, minNameCell, anyNews && size >= 28 ? 72 : 0, statusMinW)
      }
    }
    if (nameCell <= width && width >= minNameCell && width >= Math.max(maxNameW + NAME_PAD, statusMinW)) {
      showNames = true
      cellW = nameCell
      cols = Math.max(1, Math.min(opts.maxCols, count, Math.floor((width + gapX) / (cellW + gapX))))
      if (opts.fillWidth === true && cols > 1) {
        const slot = Math.floor((width - gapX * (cols - 1)) / cols)
        if (slot >= cellW) cellW = slot
      }
    }
  }
  if (!showNames) {
    size = clampNumber(size, minSize, sizeCap)
    let avatarCell = Math.max(size + avatarPad, statusMinW)
    if (avatarCell > width) {
      size = Math.max(10, Math.min(size, width - avatarPad))
      avatarCell = Math.max(size + avatarPad, statusMinW)
    }
    cols = Math.max(1, Math.min(opts.maxCols, count, Math.floor((width + gapX) / (avatarCell + gapX))))
    if (anyNews && size >= 28) {
      const slot = Math.floor((width - gapX * (cols - 1)) / cols)
      cellW = Math.max(avatarCell, Math.min(72, slot))
    } else {
      cellW = avatarCell
    }
  }
  if (opts.maxCellW != null) cellW = Math.min(cellW, opts.maxCellW)
  const rows = Math.ceil(count / cols)
  const totalW = cols * cellW + (cols - 1) * gapX
  const offsetX = opts.align === "start" ? 0 : Math.max(0, Math.floor((width - totalW) / 2))
  const infos = faces.map((face) => newsDisplayFor(face, newsMode, size, cellW))
  const hasWords = infos.some((info) => info?.kind === "words")
  // 同行混合 words/icon/todo 时整行统一预留气泡带，头像与名称同步下移，避免跨行错位或溢出。
  const wordBand = hasWords ? SUMMARY_BAND : 0
  const baseCellH = (showNames ? size + 24 : size + 8) + wordBand
  const cellH = baseCellH + statusBand
  const rowStride = showNames ? size + ROW_NAME_EXTRA + wordBand + statusBand : cellH + gapY
  const cells: LayoutCell[] = faces.map((face, index) => {
    const row = Math.floor(index / cols)
    const col = index % cols
    const left = Math.round(opts.x + offsetX + col * (cellW + gapX))
    const top = Math.round(opts.top + row * rowStride)
    const info = infos[index]
    const baseCell: LayoutCell = {
      faceId: face.id,
      left,
      top,
      w: cellW,
      h: cellH,
      size,
      asleep: !awakeOf(face),
      showName: showNames,
      variant: "card",
      artLeft: Math.max(0, Math.round((cellW - (size + 6)) / 2)),
      artTop: hasWords
        ? wordBand
        : showNames
          ? 0
          : Math.max(0, Math.round((baseCellH - (size + 6)) / 2)),
    }
    if (showNames) {
      baseCell.nameLeft = 0
      baseCell.nameRight = 0
      baseCell.nameTop = wordBand + size + 8
      baseCell.nameAlign = "center"
    }
    if (info != null) {
      if (info.kind === "words") {
        baseCell.summary = info.text
        baseCell.summaryTop = 0
        baseCell.summaryLeft = 0
        baseCell.summaryRight = 0
        baseCell.summaryAlign = "center"
        baseCell.summarySize = 10
      } else {
        baseCell.newsIcon = info.text
      }
    }
    if (statusBand > 0 && needsYou(face.state)) {
      baseCell.statusText = face.state === "blocked" ? "已阻塞" : "需要你"
      baseCell.statusColor = face.state === "blocked" ? "status-danger" : "status-warning"
      baseCell.statusLeft = 0
      baseCell.statusRight = 0
      baseCell.statusAlign = "center"
      baseCell.statusSize = 10
      baseCell.statusTop = showNames
        ? wordBand + size + 8 + 14
        : baseCellH - 1
    }
    return baseCell
  })
  const height = rows === 0 ? 0 : (rows - 1) * rowStride + cellH
  return { cells, height, cols, size, cellW, showNames, rows }
}

function shiftCells(cells: LayoutCell[], dx: number, dy: number): LayoutCell[] {
  return cells.map((cell) => ({ ...cell, left: cell.left + dx, top: cell.top + dy }))
}

function matchesFaceActivity(item: any, face: TeamFace): boolean {
  if (!item) return false
  if (item.sessionID && face.sessionID && item.sessionID === face.sessionID) return true
  if (item.toSessionID && face.sessionID && item.toSessionID === face.sessionID) return true
  if (item.memberID && (item.memberID === face.id || face.id.endsWith(":" + String(item.memberID)))) return true
  if (item.role && face.role && item.role === face.role) return true
  if (item.toRole && face.role && item.toRole === face.role) return true
  if (item.fromRole && face.role && item.fromRole === face.role) return true
  if (item.taskID && face.taskID && item.taskID === face.taskID) return true
  if (item.toTaskID && face.taskID && item.toTaskID === face.taskID) return true
  return false
}

function recentActivityFor(face: TeamFace, activity: any[]): { text: string; at: number } | null {
  let best: { text: string; at: number } | null = null
  for (const item of Array.isArray(activity) ? activity : []) {
    if (!matchesFaceActivity(item, face)) continue
    const text = String(item?.text ?? "").trim()
    if (!text) continue
    const at = Number(item?.at) || 0
    if (best === null || at >= best.at) best = { text, at }
  }
  return best
}

function memberSummary(face: TeamFace, activity: any[]): string {
  const recent = recentActivityFor(face, activity)
  if (recent) return recent.text
  return `${roleLabel(face.role)} · ${STATE_LABELS[face.state] ?? face.state}`
}

function pickMainFace(faces: TeamFace[]): TeamFace {
  return faces.find((face) => face.master === true)
    ?? faces.find((face) => face.leader === true)
    ?? faces.find((face) => face.pinned === true)
    ?? faces[0]
}

const NEWS_MAX_CHARS = 40

/** 摘要文本清理：去任务前缀，压缩空白，截到约 40 字。 */
export function cleanMemberNewsText(raw: unknown): string {
  let text = String(raw ?? "").replace(/\s+/g, " ").trim()
  if (!text) return ""
  text = text.replace(/^任务\s*#?[^\s，,。；;：:]+[\s：:·-]+/u, "").trim()
  if (!text) return ""
  const chars = Array.from(text)
  if (chars.length <= NEWS_MAX_CHARS) return text
  return chars.slice(0, NEWS_MAX_CHARS).join("").replace(/[，,。.;；:：\s]+$/u, "") + "…"
}

function messageMatchesFace(message: any, face: TeamFace): boolean {
  if (!message) return false
  // 有任务引用的成员只匹配该任务的 from/to taskID，避免同角色多成员串消息；无任务时才按角色匹配。
  if (face.taskID) {
    if (message.fromTaskID && message.fromTaskID === face.taskID) return true
    if (message.toTaskID && message.toTaskID === face.taskID) return true
    return false
  }
  if (message.fromRole && message.fromRole === face.role) return true
  if (message.toRole && message.toRole === face.role) return true
  return false
}

function activityMatchesFace(item: any, face: TeamFace): boolean {
  if (!item) return false
  if (face.taskID) return item.taskID === face.taskID
  if (item.role && item.role === face.role) return true
  if (item.fromRole && item.fromRole === face.role) return true
  if (item.toRole && item.toRole === face.role) return true
  return false
}

function taskFallbackNews(face: TeamFace, team?: TeamSummary | null): string | null {
  if (!face.taskID) return null
  const tasks = Array.isArray((team as any)?.tasks) ? ((team as any).tasks as any[]) : []
  const task = tasks.find((item: any) => item && item.id === face.taskID)
  if (!task) return null
  const status = String(task.status || "")
  if (status === "review") return "审查中 · 等待审查"
  if (status === "rework") return `返工第 ${Math.max(1, Math.floor(Number(task.reworkCount) || 1))} 次`
  if (status === "done") return "已完成"
  if (status === "blocked") return "已阻塞"
  if (status === "cancelled") return "已取消"
  if (status === "pending") return "待办"
  if (status === "in_progress") {
    const phase = String((face as any).phase || task.phase || "")
    return phase === "review" ? "审查中 · 等待审查" : "进行中"
  }
  return null
}

/**
 * 为成员派生新消息摘要：
 * 1. team.messages 中与该成员相关（from/to 角色或 taskID 匹配）的最新一条；
 * 2. 否则 team.activity 按 taskID 匹配（无 taskID 时按 role 匹配）从新到旧第一条可读文本；
 * 3. 否则用任务状态/阶段摘要兜底。
 * 需要你（waiting/blocked）成员不显示；无摘要返回 null。
 */
export function memberNewsText(face: TeamFace, team?: TeamSummary | null): string | null {
  if (needsYou(face.state)) return null
  const messages = Array.isArray((team as any)?.messages) ? ((team as any).messages as any[]) : []
  const rankedMessages = messages
    .map((message, index) => ({ message, index, at: Number(message?.createdAt) || 0 }))
    .sort((a, b) => b.at - a.at || b.index - a.index)
  for (const entry of rankedMessages) {
    if (!messageMatchesFace(entry.message, face)) continue
    const text = cleanMemberNewsText(entry.message.text)
    if (text) return text
  }
  const activity = Array.isArray((team as any)?.activity) ? ((team as any).activity as any[]) : []
  const rankedActivity = activity
    .map((item, index) => ({ item, index, at: Number(item?.at) || 0 }))
    .sort((a, b) => b.at - a.at || b.index - a.index)
  for (const entry of rankedActivity) {
    if (!activityMatchesFace(entry.item, face)) continue
    const text = cleanMemberNewsText(entry.item.text)
    if (text) return text
  }
  return taskFallbackNews(face, team)
}

type SleepCardInfo = { left: number; top: number; width: number; height: number; pad: number }

type MainGeometry = {
  cells: LayoutCell[]
  labels: LayoutLabel[]
  bunk: { label: string; y: number; rail?: SleepCardInfo; collapsed?: boolean } | null
  rail: SleepCardInfo | null
  height: number
}

type MainGeometryContext = {
  team?: TeamSummary | null
  activity: any[]
  layout: string
  namesEnabled: boolean
  newsMode: NewsMode
  base: number
}

/** 宽屏网格列数上限：窄屏保持 4 列，宽屏随舞台宽度放宽到 6–8 列。 */
function wideGridMaxCols(width: number): number {
  return width <= 520 ? 4 : Math.min(8, Math.max(4, Math.floor((width + GRID_GAP) / 96)))
}

/** 主布局几何（不含“需要你”分组），按布局语义排布并读取 names/fill/news 设置。 */
function computeMainGeometry(
  faces: TeamFace[],
  sidebar: SidebarSettings,
  width: number,
  ctx: MainGeometryContext,
): MainGeometry {
  const cells: LayoutCell[] = []
  const labels: LayoutLabel[] = []
  let bunk: MainGeometry["bunk"] = null
  let rail: MainGeometry["rail"] = null
  let height = 76
  const { layout, namesEnabled, newsMode, base, activity } = ctx
  if (faces.length === 0) return { cells: [], labels: [], bunk: null, rail: null, height: 0 }

  if (layout === "awake") {
    // 「醒着与睡着」：活跃成员左区放大，休眠成员压暗收进右栏「休眠 · N」。
    // fill=true 且主位不足 3 时按 faces 顺序提升休眠成员进主位大头像区（仍按原状态压暗显示）。
    const fillOn = layoutFills(sidebar, "awake")
    const activeBase = faces.filter(awakeOf)
    let active = activeBase.slice()
    let asleep = faces.filter((face) => !awakeOf(face))
    if (fillOn && active.length < 3) {
      const promote = asleep.slice(0, Math.max(0, 3 - active.length))
      const promoted = new Set(promote.map((face) => face.id))
      active = [...active, ...promote]
      asleep = asleep.filter((face) => !promoted.has(face.id))
    }
    // 活跃大头像随舞台宽度分档放大；常规宽度维持 40–60，宽屏上限提高到 72 / 96。
    const wideScale = width >= 1000 ? 1.6 : width >= 700 ? 1.3 : 1
    const bigCap = width >= 1000 ? 96 : width >= 700 ? 72 : 60
    const bigWanted = clampNumber(Math.round(Math.max(base, Math.round(base * 1.25)) * wideScale), 40, bigCap)
    const padTop = 8
    const padBottom = 8
    const cardPad = 8
    const titleH = 18
    const railGap = 7
    const cardEdge = 4
    const cardGap = 8
    const leftEdge = 2
    const avatarCellPad = 6
    const wide = width > 520
    const railMini = width <= 520
      ? (base >= 60 ? 24 : 22)
      : width < 1000
        ? (base >= 60 ? 32 : base >= 48 ? 28 : 26)
        : (base >= 60 ? 32 : base >= 48 ? 30 : 28)
    const gridMaxCols = wideGridMaxCols(width)
    if (active.length > 0 && asleep.length > 0) {
      // 休眠区做成独立弱化卡片：四周 pad 8、与左区留 8px 间距，去掉裸竖线。
      const railCell = railMini + avatarCellPad
      const railMaxName = Math.max(...asleep.map(namePx))
      const namedCellW = Math.max(railMini + 16, railMaxName + NAME_PAD, MIN_NAME_CELL)
      const namedRailMin = 2 * namedCellW + railGap + cardPad * 2
      const threeRailW = 3 * railCell + 2 * railGap + cardPad * 2
      const fourRailW = 4 * railCell + 3 * railGap + cardPad * 2
      const leftMin = wide ? 240 : 160
      const maxRailW = Math.max(threeRailW, width - cardEdge - cardGap - leftEdge - leftMin)
      const canTwoNamed = namesEnabled && asleep.length <= 6 && namedRailMin <= maxRailW
      const railCols = canTwoNamed
        ? 2
        : wide
          ? width >= 1000 ? 6 : 5
          : fourRailW <= maxRailW ? 4 : 3
      const minRailW = canTwoNamed
        ? namedRailMin
        : (wide ? Math.min(railCols, Math.max(3, Math.floor((width * 0.32 - cardPad * 2 + railGap) / (railCell + railGap)))) : railCols)
          * railCell + (Math.min(railCols, asleep.length) - 1) * railGap + cardPad * 2
      let useRailW: number
      if (wide) {
        // 宽屏卡片约占舞台 28–35%，列数与 mini 头像随可用宽度增长，左区保留 ≥240。
        useRailW = Math.max(minRailW, Math.min(Math.round(width * 0.35), Math.round(width * 0.32)))
      } else {
        const wantW = canTwoNamed ? namedRailMin : railCols === 4 ? fourRailW : threeRailW
        useRailW = Math.max(minRailW, Math.min(maxRailW, wantW))
      }
      const cardLeft = width - cardEdge - useRailW
      // 休眠卡片顶部与左区活跃摘要气泡/活跃 cell 顶部对齐（活跃 cells 从 cardTop 开始）。
      const cardTop = padTop + cardPad
      const leftW = Math.max(24, cardLeft - cardGap - leftEdge)
      const leftGrid = layoutNameGrid(active, {
        x: leftEdge, top: 0, width: leftW, size: bigWanted, maxCols: 4,
        showNames: namesEnabled, gapX: 8, gapY: railGap, fillWidth: true,
        maxCellW: wide ? 280 : 240, newsMode,
      })
      const railGridW = Math.max(20, useRailW - cardPad * 2)
      const railOpen = sleepRailOpen
      const railGrid = railOpen
        ? layoutNameGrid(asleep, {
          x: cardLeft + cardPad, top: 0, width: railGridW, size: railMini,
          maxCols: railCols, showNames: canTwoNamed,
          gapX: railGap, gapY: railGap, avatarCellPad, newsMode,
        })
        : null
      const railCardH = cardPad + titleH + (railGrid ? railGrid.height : 0) + cardPad
      height = Math.max(76, cardTop + Math.max(leftGrid.height, railCardH) + padBottom)
      const card: SleepCardInfo = { left: cardLeft, top: cardTop, width: useRailW, height: railCardH, pad: cardPad }
      // 左区与休眠卡片顶部对齐；休眠网格在标题下方且完全落在卡片内（折叠时省略网格，只留标题行）。
      cells.push(...shiftCells(leftGrid.cells, 0, cardTop))
      if (railGrid) cells.push(...shiftCells(railGrid.cells, 0, cardTop + cardPad + titleH))
      bunk = { label: `休眠 · ${asleep.length}`, y: cardTop, rail: card, collapsed: !railOpen }
      rail = card
    } else if (active.length > 0) {
      const gridW = Math.max(24, width - 4)
      const grid = layoutNameGrid(active, {
        x: 2, top: padTop, width: gridW, size: bigWanted, maxCols: wide ? Math.max(4, gridMaxCols - 2) : 4,
        showNames: namesEnabled, gapX: 8, fillWidth: true,
        maxCellW: wide ? 280 : undefined, newsMode,
      })
      cells.push(...grid.cells)
      height = Math.max(76, padTop + grid.height + padBottom)
    } else if (asleep.length > 0) {
      // 只有休眠成员时同样使用弱化卡片样式（标题在卡片内顶部，网格在卡片内）。
      const cardLeft = 4
      const cardTop = 6
      const cardW = Math.max(24, width - cardLeft * 2)
      const grid = layoutNameGrid(asleep, {
        x: cardLeft + cardPad, top: 0, width: Math.max(20, cardW - cardPad * 2), size: railMini,
        maxCols: gridMaxCols, showNames: namesEnabled, gapX: railGap, gapY: railGap,
        avatarCellPad, newsMode,
      })
      const railCardH = cardPad + titleH + grid.height + cardPad
      height = Math.max(76, cardTop + railCardH + padBottom)
      const card: SleepCardInfo = { left: cardLeft, top: cardTop, width: cardW, height: railCardH, pad: cardPad }
      cells.push(...shiftCells(grid.cells, 0, cardTop + cardPad + titleH))
      bunk = { label: `休眠 · ${asleep.length}`, y: cardTop, rail: card }
      rail = card
    }
  } else if (layout === "chats") {
    // 列表布局：小头像 + 名字 + 最近动态摘要（单行省略），人多纵向增长；名称恒显。
    const size = clampNumber(Math.round(base * 0.62), 24, 28)
    const rowH = 38
    const gapY = 4
    const padX = 4
    const padTop = 4
    const rowW = Math.max(40, width - padX * 2)
    const nameLeft = 2 + (size + 6) + 2
    let y = padTop
    faces.forEach((face) => {
      const rawText = face.news ?? memberSummary(face, activity)
      const info = newsDisplayFor({ ...face, news: rawText }, newsMode, size, rowW)
      const showWords = info?.kind === "words"
      const wordBand = showWords ? SUMMARY_BAND : 0
      const h = rowH + wordBand
      const cell: LayoutCell = {
        faceId: face.id,
        left: padX,
        top: y,
        w: rowW,
        h,
        size,
        asleep: !awakeOf(face),
        showName: true,
        variant: "chat",
        artLeft: 2,
        artTop: wordBand + Math.round((rowH - (size + 6)) / 2),
        nameLeft,
        nameRight: 6,
        nameTop: wordBand + 4,
        nameAlign: "start",
        nameSize: 11,
      }
      if (info != null) {
        if (info.kind === "words") {
          cell.summary = info.text
          cell.summaryTop = 0
          cell.summaryLeft = 0
          cell.summaryRight = 0
          cell.summaryAlign = "start"
          cell.summarySize = 10
        } else {
          cell.newsIcon = info.text
        }
      }
      cells.push(cell)
      y += h + gapY
    })
    height = faces.length === 0 ? 76 : y - gapY + 4
  } else if (layout === "names") {
    // 列表布局：18px 小头像 + 名字，一行一人，纵向增长；名称恒显，摘要退化为小图标。
    const size = 18
    const rowH = 24
    const gapY = 2
    const padX = 4
    const padTop = 4
    const rowW = Math.max(40, width - padX * 2)
    faces.forEach((face, index) => {
      const cell: LayoutCell = {
        faceId: face.id,
        left: padX,
        top: padTop + index * (rowH + gapY),
        w: rowW,
        h: rowH,
        size,
        asleep: !awakeOf(face),
        showName: true,
        variant: "compact",
        artLeft: 2,
        artTop: 0,
        nameLeft: 2 + (size + 6) + 4,
        nameRight: 6,
        nameTop: 5,
        nameAlign: "start",
        nameSize: 11,
      }
      const info = newsDisplayFor(face, newsMode, size, rowW)
      if (info != null) cell.newsIcon = info.text
      cells.push(cell)
    })
    height = faces.length === 0 ? 76 : padTop + faces.length * (rowH + gapY) - gapY + 4
  } else if (layout === "status") {
    // 列表布局：两组「进行中」（working/thinking，需要你成员已单独成组）与「最近」；名称恒显。
    const size = clampNumber(base, 36, 44)
    const padX = 4
    const gridW = Math.max(24, width - padX * 2)
    const active = faces.filter((face) => isBusy(face.state) || needsYou(face.state))
    const recent = faces.filter((face) => !(isBusy(face.state) || needsYou(face.state)))
    const groups = [
      { id: "active", title: "进行中", members: active },
      { id: "recent", title: "最近", members: recent },
    ]
    let y = 6
    let first = true
    for (const group of groups) {
      if (group.members.length === 0) continue
      if (!first) y += 6
      labels.push({
        key: `group:${group.id}`,
        text: `${group.title} · ${group.members.length}`,
        left: padX,
        top: y,
        w: width - padX * 2,
        h: 16,
        size: 10,
        color: "text-weaker",
        weight: "medium",
        style: "header",
      })
      y += 20
      const grid = layoutNameGrid(group.members, {
        x: padX, top: y, width: gridW, size, maxCols: 4,
        showNames: true, gapX: 8, newsMode,
      })
      cells.push(...grid.cells)
      y += grid.height
      first = false
    }
    height = Math.max(76, y + 6)
  } else if (layout === "pile") {
    // 主成员 + 置顶成员大头像（fill=true 且不足 3 时提升睡眠成员），其余重叠堆叠（最多 5 个，超出「+N」）。
    const fillOn = layoutFills(sidebar, "pile")
    const main = pickMainFace(faces)
    const pinned = faces.filter((face) => face !== main && face.pinned === true)
    let primary = [main, ...pinned]
    if (fillOn && primary.length < 3) {
      const promote = faces
        .filter((face) => !primary.includes(face) && !awakeOf(face))
        .slice(0, 3 - primary.length)
      primary = [...primary, ...promote]
    }
    const rest = faces.filter((face) => !primary.includes(face))
    const mainSize = clampNumber(Math.round(base * 1.25), 40, 60)
    const stackSize = clampNumber(Math.round(base * 0.75), 28, 40)
    const padX = 4
    const padTop = 6
    const bigGrid = layoutNameGrid(primary, {
      x: padX, top: padTop, width: Math.max(24, width - padX * 2), size: mainSize,
      maxCols: Math.max(1, Math.min(3, primary.length)), showNames: namesEnabled,
      gapX: 8, newsMode, align: "start",
    })
    cells.push(...bigGrid.cells)
    let bottom = padTop + bigGrid.height
    if (rest.length > 0) {
      const shownStack = rest.slice(0, 5)
      const hidden = rest.length - shownStack.length
      const plusW = hidden > 0 ? 30 : 0
      const avail = Math.max(20, width - padX * 2 - plusW)
      let step = Math.max(10, Math.round(stackSize * 0.42))
      while (step > 6 && stackSize + 8 + (shownStack.length - 1) * step > avail) step -= 1
      const stackTop = bottom + 8
      shownStack.forEach((face, index) => {
        cells.push(makeCardCell(face, padX + index * step, stackTop, stackSize, stackSize + 8, false, newsMode, { stack: true }))
      })
      if (hidden > 0) {
        const lastLeft = padX + (shownStack.length - 1) * step + (stackSize + 8)
        labels.push({
          key: "pile-more",
          text: `+${hidden}`,
          left: Math.min(width - padX - 30, lastLeft + 2),
          top: stackTop,
          w: 30,
          h: stackSize + 8,
          size: 11,
          color: "text-weak",
          weight: "medium",
          style: "plus",
          justify: "center",
        })
      }
      bottom = stackTop + stackSize + 8
    }
    height = Math.max(76, bottom + 8)
  } else if (layout === "starters") {
    // 中间主成员大头像 + 左右各 1 名首发 + 其余替补 name-aware 网格。
    const main = pickMainFace(faces)
    const rest = faces.filter((face) => face !== main)
    const leftStarter = rest[0] ?? null
    const rightStarter = rest[1] ?? null
    const subs = rest.slice(2)
    const padX = 2
    const topPad = 6
    const gap = 4
    const avail = Math.max(60, width - padX * 2)
    const mainNameW = namePx(main)
    const sideNames = [leftStarter, rightStarter].filter(Boolean) as TeamFace[]
    let mainSize = clampNumber(Math.round(base * 1.25), 40, 60)
    let sideSize = clampNumber(Math.round(base * 0.75), 28, 40)
    let mainShow = namesEnabled
    let sideShow = namesEnabled && sideNames.length > 0
    const widthFor = (face: TeamFace, size: number, nameW: number, show: boolean) => {
      if (show) {
        const wordMin = newsMode === "words" && size >= 28 && hasNewsText(face) ? 72 : 0
        return Math.max(size + 16, nameW + NAME_PAD, MIN_NAME_CELL, wordMin)
      }
      return cardWidthFor(face, size, false, 0, newsMode, avail)
    }
    let mainCellW = 0
    let sideCellW = 0
    const measure = () => {
      mainCellW = widthFor(main, mainSize, mainNameW, mainShow)
      sideCellW = sideNames.length > 0
        ? Math.max(...sideNames.map((face) => widthFor(face, sideSize, namePx(face), sideShow)))
        : 0
    }
    measure()
    const sideTotal = () => (leftStarter ? sideCellW : 0) + (rightStarter ? sideCellW : 0)
      + (leftStarter || rightStarter ? gap * 2 : 0)
    let guard = 0
    while (mainCellW + sideTotal() > avail && guard < 120) {
      guard += 1
      if (mainSize > sideSize && mainSize > 22) mainSize -= 2
      else if (sideSize > 22) sideSize -= 2
      else break
      measure()
    }
    if (mainCellW + sideTotal() > avail) {
      sideShow = false
      measure()
    }
    if (mainCellW + sideTotal() > avail) {
      mainShow = false
      measure()
    }
    const mainCell = makeCardCell(main, 0, topPad, mainSize, mainCellW, mainShow, newsMode)
    const leftCell = leftStarter ? makeCardCell(leftStarter, padX, 0, sideSize, sideCellW, sideShow, newsMode) : null
    const rightCell = rightStarter ? makeCardCell(rightStarter, 0, 0, sideSize, sideCellW, sideShow, newsMode) : null
    let mainLeft = Math.round(width / 2 - mainCellW / 2)
    if (leftStarter && !rightStarter) {
      mainLeft = Math.max(mainLeft, padX + sideCellW + gap)
    }
    if (rightStarter && !leftStarter) {
      mainLeft = Math.min(mainLeft, width - padX - sideCellW - gap - mainCellW)
    }
    mainLeft = Math.max(padX, Math.min(width - padX - mainCellW, mainLeft))
    mainCell.left = mainLeft
    cells.push(mainCell)
    const topH = Math.max(mainCell.h, leftCell?.h ?? 0, rightCell?.h ?? 0)
    if (leftCell) {
      leftCell.top = topPad + Math.max(0, Math.round((mainCell.h - leftCell.h) / 2))
      cells.push(leftCell)
    }
    if (rightCell) {
      rightCell.left = width - padX - sideCellW
      rightCell.top = topPad + Math.max(0, Math.round((mainCell.h - rightCell.h) / 2))
      cells.push(rightCell)
    }
    const subTop = topPad + topH + 8
    let bottom = subTop
    if (subs.length > 0) {
      const subGrid = layoutNameGrid(subs, {
        x: padX, top: subTop, width: width - padX * 2, size: clampNumber(base, 28, 40),
        maxCols: wideGridMaxCols(width), showNames: namesEnabled, gapX: 8, newsMode,
      })
      cells.push(...subGrid.cells)
      bottom = subTop + subGrid.height
    }
    height = Math.max(76, bottom + 8)
  } else if (layout === "recent") {
    // 左侧主成员大头像 + 右侧最近成员（最多 4 人）+ 其余下方 name-aware 网格。
    const main = pickMainFace(faces)
    const rest = faces.filter((face) => face !== main)
    const ranked = rest
      .map((face, index) => ({ face, index, at: (recentActivityFor(face, activity)?.at ?? Number(face.createdAt)) || 0 }))
      .sort((a, b) => b.at - a.at || a.index - b.index)
      .map((entry) => entry.face)
    const recent = ranked.slice(0, 4)
    const others = ranked.slice(4)
    const padX = 4
    const topPad = 6
    const mainSize = clampNumber(Math.round(base * 1.25), 40, 60)
    const mainNameW = namePx(main)
    const availW = Math.max(24, width - padX * 2)
    let mainShow = namesEnabled
    let mainCellW = cardWidthFor(main, mainSize, mainShow, mainNameW, newsMode, availW)
    if (mainCellW > availW) {
      mainShow = false
      mainCellW = cardWidthFor(main, mainSize, false, mainNameW, newsMode, availW)
    }
    const mainCell = makeCardCell(main, padX, topPad, mainSize, mainCellW, mainShow, newsMode)
    const rightX = padX + mainCellW + 8
    const rightW = Math.max(30, width - padX - rightX)
    let rightGrid: NameGridResult | null = null
    if (recent.length > 0) {
      rightGrid = layoutNameGrid(recent, {
        x: rightX, top: topPad, width: rightW,
        size: clampNumber(Math.round(base * 0.68), 28, 36), maxCols: 2,
        showNames: namesEnabled, gapX: 6, newsMode,
      })
    }
    const topH = Math.max(mainCell.h, rightGrid?.height ?? 0)
    mainCell.top = topPad + Math.floor((topH - mainCell.h) / 2)
    cells.push(mainCell)
    if (rightGrid) cells.push(...rightGrid.cells)
    let bottom = topPad + topH
    if (others.length > 0) {
      const otherTop = bottom + 8
      const otherGrid = layoutNameGrid(others, {
        x: padX, top: otherTop, width: width - padX * 2,
        size: clampNumber(base, 28, 40), maxCols: wideGridMaxCols(width), showNames: namesEnabled, gapX: 8, newsMode,
      })
      cells.push(...otherGrid.cells)
      bottom = otherTop + otherGrid.height
    }
    height = Math.max(76, bottom + 8)
  } else if (layout === "spotlight") {
    // 1 位焦点成员（working 优先，其次主成员）居中大头像；其余 22px 头像-only 行，人多换行。
    const focus = faces.find((face) => face.state === "working") ?? pickMainFace(faces)
    const others = faces.filter((face) => face !== focus)
    const padX = 4
    const topPad = 6
    const focusSize = clampNumber(Math.round(base * 1.25), 44, 60)
    const focusNameW = namePx(focus)
    const availW = Math.max(24, width - padX * 2)
    let focusShow = namesEnabled
    let focusCellW = cardWidthFor(focus, focusSize, focusShow, focusNameW, newsMode, availW)
    if (focusCellW > availW) {
      focusShow = false
      focusCellW = cardWidthFor(focus, focusSize, false, focusNameW, newsMode, availW)
    }
    const focusCell = makeCardCell(
      focus,
      Math.round(width / 2 - focusCellW / 2),
      topPad,
      focusSize,
      focusCellW,
      focusShow,
      newsMode,
    )
    cells.push(focusCell)
    let y = topPad + focusCell.h
    if (others.length > 0) {
      const size = 22
      const gap = 6
      const cellW = size + 8
      const avail = Math.max(20, width - padX * 2)
      const cols = Math.max(1, Math.min(others.length, Math.floor((avail + gap) / (cellW + gap))))
      const gridW = cols * cellW + (cols - 1) * gap
      const offset = Math.max(padX, Math.floor((width - gridW) / 2))
      y += 8
      others.forEach((face, index) => {
        const row = Math.floor(index / cols)
        const col = index % cols
        cells.push(makeCardCell(face, offset + col * (cellW + gap), y + row * (cellW + gap), size, cellW, false, newsMode))
      })
      const rows = Math.ceil(others.length / cols)
      y += (rows - 1) * (cellW + gap) + cellW
    }
    height = Math.max(76, y + 8)
  } else if (layout === "orbit") {
    // 主成员居中，最多 6 人围成椭圆轨道（头像-only，tooltip 全名，不重叠）；超出进入下方小网格。
    const main = pickMainFace(faces)
    const rest = faces.filter((face) => face !== main)
    const ring = rest.slice(0, 6)
    const overflow = rest.slice(6)
    const padX = 4
    const topPad = 6
    const orbitSize = 22
    const frame = orbitSize + 8
    const frameHalf = frame / 2
    const mainSize = clampNumber(Math.round(base * 0.85), 36, 48)
    const mainNameW = namePx(main)
    const availW = Math.max(24, width - padX * 2)
    let mainShow = namesEnabled
    let mainCellW = cardWidthFor(main, mainSize, mainShow, mainNameW, newsMode, availW)
    if (mainCellW > availW) {
      mainShow = false
      mainCellW = cardWidthFor(main, mainSize, false, mainNameW, newsMode, availW)
    }
    const cx = Math.round(width / 2)
    const rxMax = Math.max(20, Math.floor(width / 2 - frameHalf - 4))
    const Rx = Math.min(132, rxMax)
    const clearance = 4
    if (mainShow && mainCellW / 2 + frameHalf + clearance >= Rx) {
      mainShow = false
      mainCellW = cardWidthFor(main, mainSize, false, mainNameW, newsMode, availW)
    }
    const mainCell = makeCardCell(main, 0, 0, mainSize, mainCellW, mainShow, newsMode)
    // 主卡片实际高度包含名称行（+24）与 words 摘要行（+14）；按矩形不相交条件推导轨道半径。
    const horizontalSpan = mainCellW / 2 + frameHalf + clearance
    const cosBoundary = Math.min(0.98, horizontalSpan / Math.max(1, Rx))
    const sinBoundary = Math.sqrt(Math.max(0.01, 1 - cosBoundary * cosBoundary))
    const requiredY = frameHalf + mainCell.h / 2 + clearance
    const Ry = Math.max(68, frameHalf + 30, Math.ceil(requiredY / sinBoundary))
    const cy = topPad + frameHalf + Ry
    mainCell.left = Math.round(cx - mainCellW / 2)
    mainCell.top = Math.round(cy - mainCell.h / 2)
    cells.push(mainCell)
    ring.forEach((face, index) => {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / ring.length
      const px = cx + Rx * Math.cos(angle)
      const py = cy + Ry * Math.sin(angle)
      cells.push(makeCardCell(face, Math.round(px - frameHalf), Math.round(py - frameHalf), orbitSize, frame, false, newsMode))
    })
    let bottom = cy + Ry + frameHalf
    if (overflow.length > 0) {
      const overflowTop = bottom + 10
      const overflowGrid = layoutNameGrid(overflow, {
        x: padX, top: overflowTop, width: width - padX * 2, size: 28,
        maxCols: wideGridMaxCols(width), showNames: namesEnabled, gapX: 8, newsMode,
      })
      cells.push(...overflowGrid.cells)
      bottom = overflowTop + overflowGrid.height
    }
    height = Math.max(76, bottom + 8)
  } else if (layout === "teams") {
    // 团队标题行 + 成员 name-aware 网格（单团队场景）。
    const padX = 4
    const topPad = 4
    labels.push({
      key: "team-title-row",
      text: ctx.team?.title || faces[0]?.teamName || "智能体团队",
      left: padX,
      top: topPad,
      w: width - padX * 2,
      h: 18,
      size: 11,
      color: "text-weak",
      weight: "medium",
      style: "team",
    })
    const gridTop = topPad + 22
    const gridSize = width >= 700 ? clampNumber(Math.round(base * 1.15), 36, 56) : clampNumber(base, 36, 46)
    const grid = layoutNameGrid(faces, {
      x: padX, top: gridTop, width: width - padX * 2, size: gridSize,
      maxCols: wideGridMaxCols(width), showNames: namesEnabled, gapX: 8, newsMode,
    })
    cells.push(...grid.cells)
    height = Math.max(76, gridTop + grid.height + 8)
  } else if (layout === "dock") {
    // 停靠栏：最小 28px，按名字宽度自动换行成多行；宽屏适度放大头像。
    const dockCap = width >= 700 ? 56 : width > 520 ? 48 : 44
    const grid = layoutNameGrid(faces, {
      x: 4, top: 6, width: width - 8, size: clampNumber(base, 28, dockCap),
      maxCols: Math.max(1, faces.length), showNames: namesEnabled, gapX: 8, newsMode,
    })
    cells.push(...grid.cells)
    height = Math.max(76, 6 + grid.height + 8)
  } else {
    // grid：所有成员等大，name-aware 网格；窄屏 4 列上限，宽屏按宽度放宽到 6–8 列且头像放大；
    // 旧 cards 在清洗阶段映射为 grid，非法设置值回退默认 awake。
    const gridCap = width >= 1000 ? 60 : width >= 700 ? 56 : 48
    const gridSize = clampNumber(width >= 1000 ? Math.round(base * 1.25) : width >= 700 ? Math.round(base * 1.1) : base, 40, gridCap)
    const grid = layoutNameGrid(faces, {
      x: 4, top: 6, width: width - 8, size: gridSize,
      maxCols: wideGridMaxCols(width), showNames: namesEnabled, gapX: 8, newsMode,
    })
    cells.push(...grid.cells)
    height = Math.max(76, 6 + grid.height + 8)
  }
  return { cells, labels, bunk, rail, height: Math.max(76, height) }
}

/** 设置布局在团队面板头像区域的几何映射：主布局 + “需要你”分组（needsPlace 上方/下方，needsSize 小/大）。 */
function computeLayoutGeometry(
  faces: TeamFace[],
  sidebar: SidebarSettings,
  width: number,
  context: { team?: TeamSummary | null; activity?: any[] } = {},
) {
  const [layout] = layoutOf(sidebar)
  const base = SIZES[sidebar.size] ?? SIZES.medium
  const activity = Array.isArray(context.activity)
    ? context.activity
    : Array.isArray((context.team as any)?.activity)
      ? ((context.team as any).activity as any[])
      : []
  const namesEnabled = layoutNames(sidebar, layout)
  const newsMode: NewsMode = sidebar.news === "icon" || sidebar.news === "off" ? sidebar.news : "words"
  const needsFaces = faces.filter((face) => needsYou(face.state))
  const mainFaces = faces.filter((face) => !needsYou(face.state))
  const mainGeom = computeMainGeometry(mainFaces, sidebar, width, {
    team: context.team,
    activity,
    layout,
    namesEnabled,
    newsMode,
    base,
  })
  let cells = mainGeom.cells
  let labels = mainGeom.labels
  let bunk = mainGeom.bunk
  let rail = mainGeom.rail
  let totalHeight = mainGeom.height
  if (needsFaces.length > 0) {
    const needSize = sidebar.needsSize === "large"
      ? clampNumber(Math.round(base * 1.25), 40, 60)
      : Math.max(22, Math.round(base * (2 / 3)))
    const needsGrid = layoutNameGrid(needsFaces, {
      x: 4, top: 18, width: Math.max(24, width - 8), size: needSize,
      maxCols: wideGridMaxCols(width),
      showNames: namesEnabled, gapX: 8, minSize: 22, newsMode: "off",
      statusBand: NEEDS_STATUS_BAND, statusMinW: NEEDS_STATUS_MIN_W,
    })
    const needsCells = needsGrid.cells
    const needsLabels: LayoutLabel[] = [{
      key: "needs-title",
      text: `需要你 · ${needsFaces.length}`,
      left: 4,
      top: 0,
      w: Math.max(24, width - 8),
      h: 16,
      size: 10,
      color: "text-weaker",
      weight: "medium",
      style: "header",
    }]
    const needsHeight = 18 + needsGrid.height
    if (sidebar.needsPlace === "below") {
      const offset = mainGeom.height > 0 ? mainGeom.height + 6 : 0
      for (const cell of needsCells) cell.top += offset
      for (const label of needsLabels) label.top += offset
      cells = [...mainGeom.cells, ...needsCells]
      labels = [...mainGeom.labels, ...needsLabels]
      totalHeight = offset + needsHeight
    } else {
      const gap = mainGeom.height > 0 ? 6 : 0
      const offset = needsHeight + gap
      const mainCells = mainGeom.cells.map((cell) => ({ ...cell, top: cell.top + offset }))
      const mainLabels = mainGeom.labels.map((label) => ({ ...label, top: label.top + offset }))
      bunk = mainGeom.bunk
        ? {
          ...mainGeom.bunk,
          y: mainGeom.bunk.y + offset,
          rail: mainGeom.bunk.rail ? { ...mainGeom.bunk.rail, top: mainGeom.bunk.rail.top + offset } : undefined,
        }
        : null
      rail = mainGeom.rail ? { ...mainGeom.rail, top: mainGeom.rail.top + offset } : null
      cells = [...needsCells, ...mainCells]
      labels = [...needsLabels, ...mainLabels]
      totalHeight = offset + mainGeom.height
    }
  }
  return { cells, labels, height: Math.max(76, totalHeight), showNames: namesEnabled, layout, bunk, rail }
}

/**
 * 团队面板的独立“成员头像”区域：自适应头像墙；传入 onOpenFace 时成员头像可点击打开会话，
 * 未传回调时保持纯展示（设置页预览）。0 成员紧凑空态，布局感知模式按 12 种布局语义排布。
 */
export function renderMemberAvatarWall(view: any, props: MemberAvatarWallProps): unknown {
  const team = props.team
  if (!team || !team.id) return null
  const sidebar = normalizeSidebarSettings(props.sidebar)
  const canOpenFace = typeof props.onOpenFace === "function"
  const visibleMembers = selectCurrentTeamMembers(team)
  const faces = buildTeamFaces([{ ...team, members: visibleMembers }], sidebar, props.memberAvatars, {
    routedSessionID: props.routedSessionID ?? null,
    activeRootKey: props.activeRootKey ?? null,
  }).map((face) => ({ ...face, news: memberNewsText(face, team) }))
  const empty = faces.length === 0
  const useLayout = props.layoutAware === true && !empty
  const stageWidth = flowStageWidth(props.width, props.narrow)
  let stageHeight: number
  let cells: LayoutCell[] = []
  let layoutGeom: ReturnType<typeof computeLayoutGeometry> | null = null

  if (useLayout) {
    layoutGeom = computeLayoutGeometry(faces, sidebar, stageWidth, {
      team,
      activity: Array.isArray((team as any).activity) ? ((team as any).activity as any[]) : [],
    })
    cells = layoutGeom.cells
    stageHeight = Math.max(76, layoutGeom.height)
  } else {
    const unit = Math.max(0.32, Math.min(0.62, stageWidth / 760))
    const size = Math.max(22, Math.round((68 * unit) / 2) * 2)
    const columns = Math.max(1, Math.min(4, faces.length || 1))
    const slot = stageWidth / columns
    const rowGap = size + 26
    const rows = Math.ceil(faces.length / columns)
    const cellW = size + 12
    const cellH = size + 24
    cells = faces.map((face, index) => {
      const centerX = ((index % columns) + 0.5) * slot
      return {
        faceId: face.id,
        left: Math.max(0, Math.round(centerX - cellW / 2)),
        top: 20 + Math.floor(index / columns) * rowGap,
        w: cellW,
        h: cellH,
        size,
        asleep: !awakeOf(face),
        showName: true,
        variant: "card" as const,
        artLeft: 3,
        artTop: 0,
        nameLeft: -4,
        nameRight: -4,
        nameTop: size + 8,
        nameAlign: "center" as const,
      }
    })
    stageHeight = empty ? Math.max(76, Math.round(96 * unit)) : Math.round(20 + rows * rowGap)
  }
  const children: unknown[] = []

  if (empty) {
    const hint = memberFlowEmptyHint(team)
    children.push(
      ui.col({
        key: "empty",
        pin: { left: 0, right: 0, top: 0, bottom: 0 },
        align: "center",
        justify: "center",
        gap: 3,
      }, [
        ui.text("✦", { key: "dot", size: 14, color: "text-faint", noWrap: true }),
        ui.text(hint.title, { key: "t", size: 12, weight: "medium", color: "text-weak", noWrap: true }),
        ui.text(hint.detail, { key: "d", size: 10, color: "text-faint", noWrap: true }),
      ]),
    )
  } else {
    const cellById = new Map(cells.map((cell) => [cell.faceId, cell]))
    if (layoutGeom?.rail) {
      // 休眠区独立弱化卡片（标题与网格均在卡片内，四周留 pad），替代传统裸竖线。
      const card = layoutGeom.rail
      children.push(ui.box({
        key: "sleep-rail-card",
        pin: { left: card.left, top: card.top },
        w: card.width,
        h: card.height,
        radius: 10,
        fill: "surface-2",
        border: "border-weak",
      }))
    }
    if (layoutGeom?.bunk) {
      const bunkInfo = layoutGeom.bunk
      const bunkRail = bunkInfo.rail
      const collapsible = typeof props.onRepaint === "function"
      const nightHelp = bunkInfo.collapsed ? "展开休眠成员" : "收起休眠成员"
      children.push(ui.row({
        key: "night",
        ...(bunkRail
          ? {
            pin: { left: bunkRail.left + bunkRail.pad, top: bunkRail.top + bunkRail.pad },
            w: bunkRail.width - bunkRail.pad * 2,
            h: 16,
          }
          : { pin: { left: 6, right: 6, top: bunkInfo.y } }),
        gap: 4, align: "center",
        ...(collapsible ? { justify: "between" as const } : {}),
        ...(collapsible
          ? {
            cursor: "pointer",
            hover: "surface-hover",
            role: "button",
            focusable: true,
            label: nightHelp,
            help: nightHelp,
            onPress: view.Handler(() => {
              sleepRailOpen = bunkInfo.collapsed === true
              props.onRepaint?.()
            }),
          }
          : {}),
      }, [
        ui.text(bunkInfo.label, { key: "t", size: bunkRail ? 10 : 11, color: "text-weaker", noWrap: true }),
        ...(collapsible
          ? [ui.icon(bunkInfo.collapsed ? "chevron-right" : "chevron-down", { key: "chev", size: 12, color: "text-weaker" })]
          : []),
      ]))
    }
    const renderLabel = (label: LayoutLabel): unknown => {
      const textProps = {
        key: "t", size: label.size, color: label.color, weight: label.weight, noWrap: true,
      }
      if (label.style === "header") {
        return ui.row({
          key: label.key,
          pin: { left: label.left, top: label.top },
          w: label.w,
          gap: 4,
          align: "center",
        }, [
          ui.text(label.text, textProps),
          ui.box({ key: "line", grow: 1, h: 1, fill: "border-weak" }),
        ])
      }
      return ui.row({
        key: label.key,
        pin: { left: label.left, top: label.top },
        w: label.w,
        h: label.h,
        align: "center",
        justify: label.justify ?? "start",
      }, [ui.text(label.text, textProps)])
    }
    if (layoutGeom?.labels) {
      for (const label of layoutGeom.labels) {
        if (label.style !== "plus") children.push(renderLabel(label))
      }
    }

    for (const face of faces) {
      const cell = cellById.get(face.id)
      if (!cell) continue
      const size = cell.size
      const asleep = Boolean(cell.asleep)
      const working = face.state === "working"
      const action = resolveMemberAction(face.role, props.memberActions)
      const sceneNodes = working && size >= 32 ? renderMemberScene(face, size, action) : []
      const src = stillAvatarSrc(face, size, working ? "working" : "idle")
      const newsIcon = cell.newsIcon
      const iconSide = size >= 40 ? 14 : size >= 28 ? 12 : 10
      const cellChildren: unknown[] = [
        ui.frame({ key: "art-box", w: size + 6, h: size + 6, pin: { left: cell.artLeft, top: cell.artTop }, radius: 8 }, [
          src !== null
            ? ui.image({ key: "art", src, w: size, h: size, pin: { left: 3, top: 3 }, label: face.name })
            : ui.box({ key: "art", w: size, h: size, pin: { left: 3, top: 3 } }),
          ...sceneNodes,
          ...needsMark(face.state, size),
          ...roleBadge(face, size),
          ...(newsIcon
            ? [ui.box({
              key: "news",
              pin: { top: 0, left: 0 },
              w: iconSide,
              h: iconSide,
              radius: iconSide / 2,
              fill: face.color || "accent",
              align: "center",
              justify: "center",
              label: `新消息：${newsIcon}`,
              help: newsIcon,
            }, [ui.icon("speech-bubble", { key: "i", size: iconSide - 4, color: "bg-base" })])]
            : []),
        ]),
      ]
      if (cell.showName) {
        cellChildren.push(ui.row({
          key: "name",
          pin: {
            left: cell.nameLeft ?? 0,
            right: cell.nameRight ?? 0,
            top: cell.nameTop ?? size + 8,
          },
          justify: cell.nameAlign === "start" ? "start" : "center",
          gap: 3,
          align: "center",
          help: face.name,
        }, [
          ui.text(plainRoleName(face), {
            key: "t",
            size: cell.nameSize ?? 10,
            color: cell.variant === "card" ? "text-weak" : "text-strong",
            weight: cell.variant === "card" ? undefined : "medium",
            noWrap: true,
            truncate: true,
            help: face.name,
          }),
        ]))
      }
      if (cell.statusText) {
        cellChildren.push(ui.row({
          key: "status",
          pin: {
            left: cell.statusLeft ?? 0,
            right: cell.statusRight ?? 0,
            top: cell.statusTop ?? 0,
          },
          justify: cell.statusAlign === "start" ? "start" : "center",
          align: "center",
          h: 13,
          help: cell.statusText,
        }, [
          ui.text(cell.statusText, {
            key: "t",
            size: cell.statusSize ?? 10,
            color: cell.statusColor || "status-warning",
            noWrap: true,
            truncate: true,
            help: cell.statusText,
          }),
        ]))
      }
      if (cell.summary != null && cell.summary !== "") {
        const summary = cell.summary
        // 与设置页预览 bubble 一致的圆角气泡，位于头像上方；纯展示，不携带 role/onPress。
        cellChildren.push(ui.row({
          key: "summary",
          pin: {
            left: cell.summaryLeft ?? 0,
            right: cell.summaryRight ?? 0,
            top: cell.summaryTop ?? 0,
          },
          h: 17,
          px: 5,
          radius: 6,
          fill: "surface-2",
          border: "border-weak",
          justify: cell.summaryAlign === "start" ? "start" : "center",
          align: "center",
        }, [
          ui.text(summary, {
            key: "s",
            size: cell.summarySize ?? 10,
            color: "text-strong",
            noWrap: true,
            truncate: true,
            help: summary,
          }),
        ]))
      }
      const help = canOpenFace
        ? `打开 ${face.name} 的会话${newsIcon ? ` · ${newsIcon}` : ""}`
        : newsIcon
          ? `${face.name} · ${newsIcon}`
          : face.name
      children.push(
        ui.frame({
          key: face.id,
          w: cell.w,
          h: cell.h,
          pin: { left: cell.left, top: cell.top },
          opacity: asleep ? 0.55 : undefined,
          cursor: canOpenFace ? "pointer" : "default",
          label: face.name,
          help,
          ...(canOpenFace
            ? {
              role: "button",
              focusable: true,
              hover: "surface-hover",
              onPress: handler(view, () => props.onOpenFace!(face)),
            }
            : {}),
        }, cellChildren),
      )
    }
    if (layoutGeom?.labels) {
      for (const label of layoutGeom.labels) {
        if (label.style === "plus") children.push(renderLabel(label))
      }
    }
  }

  return ui.frame({
    key: "face-wall",
    w: stageWidth,
    h: stageHeight,
    radius: 10,
    cursor: "default",
  }, children)
}

/** 供设置页使用的预览（转发到 sidebar-layouts；232 宽、9 位布局示意成员）。 */
export function renderSidebarPreview(
  view: any,
  sidebar: SidebarSettings | Record<string, unknown> | null | undefined,
  memberAvatars?: MemberAvatarMap | null,
): unknown {
  return renderLayoutPreview(view, normalizeSidebarSettings(sidebar), memberAvatars)
}

/** 侧栏设置页的搜索入口（接入层 AddSettingsPage entries 用）。 */
export const SIDEBAR_SETTINGS_ENTRIES = [
  { id: "team.sidebar.layout", title: "侧栏布局", description: "团队侧栏的 12 种布局", keywords: "sidebar layout 侧栏 布局" },
  { id: "team.sidebar.names", title: "成员名称", description: "团队面板成员头像按布局记忆是否显示成员名称", keywords: "names 名称 sidebar 团队面板" },
  { id: "team.sidebar.fill", title: "填满大尺寸位置", description: "团队面板成员头像 awake/pile 布局的填充开关", keywords: "fill 填充 sidebar 团队面板" },
  { id: "team.sidebar.needsPlace", title: "“需要你”的位置", description: "团队面板成员头像中需要你的成员列在主布局上方或下方", keywords: "needs 需要 sidebar 团队面板" },
  { id: "team.sidebar.needsSize", title: "“需要你”中的成员尺寸", description: "团队面板成员头像中需要你成员的尺寸", keywords: "needs size sidebar 团队面板" },
  { id: "team.sidebar.news", title: "新消息", description: "成员的最近活动/待办摘要在团队面板成员头像上的显示方式：文字摘要显示在头像上方，窄列或小头像时自动降级为图标角标", keywords: "news 消息 sidebar 团队面板" },
  { id: "team.sidebar.size", title: "成员头像尺寸", description: "侧栏成员头像的三档尺寸", keywords: "size 尺寸 sidebar" },
  ...MEMBER_ACTION_ROLE_IDS.map((roleId) => ({
    id: `team.memberAction.${roleId}`,
    title: `${roleLabel(roleId)} · 成员动作`,
    description: "团队面板成员头像进行中状态的成员动作场景",
    keywords: `memberAction ${roleId} 动作 场景 成员头像 sidebar`,
  })),
]

// 团队状态文案转出（接入层/测试用）。
export { TEAM_STATUS_LABELS, teamAlerts, visibleMemberCount, findCurrentTeam }
