// 团队侧栏数据模型：把 listTeams 的团队摘要映射成侧栏头像记录（TeamFace）。
// 参照 rune-bots/bots（MIT）的 bots→face 思路，但数据源是 agent-team 的成员/任务摘要。
// 本模块是纯函数集合：不做 UI、不发 RPC、不读全局状态，便于单测（t5）。

import { normalizeAvatarConfig, type AvatarConfig } from "./avatar-picker"

// 与 src/templates.ts 的 ROLES / ROLE_FALLBACK 保持一致：审查独立，不可兼任实现。
export const ROLE_LABELS: Record<string, string> = {
  architect: "架构师",
  backend: "后端",
  frontend: "前端",
  test: "测试/质量",
  review: "审查与安全",
  docs: "文档",
  builder: "全栈工程师",
}

export const ROLE_HATS: Record<string, string> = {
  architect: "边界、接口、技术方案与风险",
  backend: "服务端逻辑、数据与接口实现",
  frontend: "界面、交互与客户端实现",
  test: "验证策略、测试与质量门禁",
  review: "独立审查、安全与交付把关",
  docs: "使用说明、变更记录与交付文档",
  builder: "精简团队中的端到端实现",
}

// 成员/团队状态 → 头像动画状态。Bots 的六态：idle/thinking/working/waiting/blocked/done。
export type FaceState = "idle" | "thinking" | "working" | "waiting" | "blocked" | "done"

export const FACE_STATES: FaceState[] = ["idle", "thinking", "working", "waiting", "blocked", "done"]

export const STATE_LABELS: Record<FaceState, string> = {
  idle: "空闲",
  thinking: "思考中",
  working: "处理中",
  waiting: "等待中",
  blocked: "已阻塞",
  done: "已完成",
}

export const TEAM_STATUS_LABELS: Record<string, string> = {
  planning: "规划中",
  active: "执行中",
  integration_ready: "待集成",
  awaiting_acceptance: "待最终验收",
  blocked: "已阻塞",
  completed: "已完成",
  cancelled: "已取消",
}

// 侧栏设置（对应 engine settings.sidebar；与 src/engine.ts sanitizeSidebarSettings 对齐）。
export type SidebarSettings = {
  layout: string
  names: Record<string, boolean>
  fill: Record<string, boolean>
  needsPlace: "above" | "below"
  needsSize: "small" | "large"
  news: "words" | "icon" | "off"
  size: "small" | "medium" | "large"
}

export const DEFAULT_SIDEBAR: SidebarSettings = {
  layout: "awake",
  names: {},
  fill: {},
  needsPlace: "above",
  needsSize: "small",
  news: "words",
  size: "medium",
}

// GUI 侧的兜底清洗：与服务端 sanitize 相同的规则（cards → grid）。
export function normalizeSidebarSettings(input: unknown): SidebarSettings {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const flags = (value: unknown) => {
    const out: Record<string, boolean> = {}
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (typeof item === "boolean") out[key] = item
      }
    }
    return out
  }
  const pick = (value: unknown, allowed: string[], fallback: string) =>
    typeof value === "string" && allowed.includes(value) ? value : fallback
  const savedLayout = typeof raw.layout === "string" ? raw.layout.trim() : ""
  const mappedLayout = savedLayout === "cards" ? "grid" : savedLayout
  return {
    layout: pick(mappedLayout, SIDEBAR_LAYOUT_IDS, DEFAULT_SIDEBAR.layout),
    names: flags(raw.names),
    fill: flags(raw.fill),
    needsPlace: pick(raw.needsPlace, ["above", "below"], DEFAULT_SIDEBAR.needsPlace) as SidebarSettings["needsPlace"],
    needsSize: pick(raw.needsSize, ["small", "large"], DEFAULT_SIDEBAR.needsSize) as SidebarSettings["needsSize"],
    news: pick(raw.news, ["words", "icon", "off"], DEFAULT_SIDEBAR.news) as SidebarSettings["news"],
    size: pick(raw.size, ["small", "medium", "large"], DEFAULT_SIDEBAR.size) as SidebarSettings["size"],
  }
}

// 12 种布局 id（cards 已并入 grid，由服务端与 GUI 双侧映射）。
export const SIDEBAR_LAYOUT_IDS = [
  "chats", "names", "status",
  "awake", "pile", "starters", "recent", "grid", "teams", "spotlight", "orbit", "dock",
]

export type TeamMemberSummary = {
  id: string
  role: string
  phase?: string
  status?: string
  taskID?: string
  sessionID?: string
  createdAt?: number
  retiredAt?: number
  retiredReason?: string
  retiredSeat?: string
}

export type TeamNeedGate = { taskID: string; title: string; role?: string }

export type TeamNeedsSummary = {
  awaitingPlan?: boolean
  pendingGates?: TeamNeedGate[]
  awaitingAcceptance?: boolean
  blocked?: boolean
  dispatchPaused?: boolean
}

// listTeams 摘要（含 t1 扩展的 members / needs）。
export type TeamSummary = {
  id: string
  rootSessionID?: string
  title?: string
  status?: string
  planStatus?: string
  revision?: number
  updatedAt?: number
  tasksTotal?: number
  tasksDone?: number
  running?: number
  members?: TeamMemberSummary[]
  needs?: TeamNeedsSummary
}

export type MemberAvatarMap = Record<string, Partial<AvatarConfig>>

// 一位成员的侧栏头像记录（对应 Bots 的 bot 记录）。
export type TeamFace = {
  // teamId:memberId，侧栏内唯一（也用作动画 sprite 的 owner）。
  id: string
  teamId: string
  teamName: string
  teamStatus: string
  // 角色中文名；同角色多位成员时显示为“后端 1 / 后端 2”。
  name: string
  role: string
  // 当前阶段（work/review）与任务引用（用于新消息/阶段摘要兜底）。
  phase?: string | null
  // 团队内同角色序号：按 members 原始顺序从 1 递增。
  roleIndex: number
  roleCount: number
  avatarId: string
  material: string
  color: string
  state: FaceState
  // 状态之外的说明行：任务号或角色职责（chats/status 等布局的摘要行）。
  description: string
  // “最近活动/待办”摘要行（words 模式的气泡文本；null 表示没有未读动态）。
  news: string | null
  sessionID: string | null
  taskID: string | null
  createdAt: number
  // 元数据：团队代表（架构师或首位成员）、当前会话团队的主脸、预留置顶位。
  leader: boolean
  master: boolean
  pinned: boolean
  // 预览专用：设置页示例成员的假状态与假动态（真实数据不写这两个字段）。
  previewState?: FaceState
  previewNews?: string | null
}

export type BuildTeamFacesOptions = {
  routedSessionID?: string | null
  activeRootKey?: string | null
  // 强制指定当前团队（如看板固定根）；默认由 activeRootKey / routedSessionID 匹配。
  activeTeamId?: string | null
}

/** 需要“你”的状态：等待中或已阻塞（与 Bots needsYou 一致）。 */
export function needsYou(state: FaceState | string): boolean {
  return state === "waiting" || state === "blocked"
}

/** 忙碌状态：思考中或处理中（与 Bots isBusy 一致）。 */
export function isBusy(state: FaceState | string): boolean {
  return state === "thinking" || state === "working"
}

/** 角色中文名，未知角色回退到 id。 */
export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? String(role || "成员")
}

/** 团队是否到了需要用户的节点（审批计划 / 高风险门禁 / 待最终验收 / 阻塞）。 */
export function teamNeedsUser(team: TeamSummary): boolean {
  const needs = team?.needs
  if (!needs) return false
  return Boolean(
    needs.awaitingPlan ||
    needs.awaitingAcceptance ||
    needs.blocked ||
    (Array.isArray(needs.pendingGates) && needs.pendingGates.length > 0),
  )
}

/** 待处理项数量：计划 1 + 每个高风险门禁 1 + 待最终验收 1（“待你批准 · N”）。 */
export function teamAlertCount(team: TeamSummary): number {
  const needs = team?.needs
  if (!needs) return 0
  return (
    (needs.awaitingPlan ? 1 : 0) +
    (needs.awaitingAcceptance ? 1 : 0) +
    (Array.isArray(needs.pendingGates) ? needs.pendingGates.length : 0)
  )
}

export type TeamAlert = {
  kind: "plan" | "gate" | "acceptance" | "blocked"
  taskID?: string
  title?: string
  // 侧栏行的提示文本（简体中文）。
  text: string
}

/** 团队级“需要你”清单，用于侧栏团队行与审批快捷按钮（首行汇总“待你批准 · N”）。 */
export function teamAlerts(team: TeamSummary): TeamAlert[] {
  const alerts: TeamAlert[] = []
  const needs = team?.needs
  if (!needs) return alerts
  const gateList = (Array.isArray(needs.pendingGates) ? needs.pendingGates : []).filter((gate) => gate && gate.taskID)
  if (needs.awaitingPlan) {
    alerts.push({ kind: "plan", text: `待你批准 · ${String(1 + gateList.length)}` })
  }
  for (const gate of gateList) {
    alerts.push({ kind: "gate", taskID: gate.taskID, title: gate.title, text: `高风险任务 #${gate.taskID} 待确认` })
  }
  if (needs.awaitingAcceptance) alerts.push({ kind: "acceptance", text: "待最终验收 · 1" })
  if (needs.blocked && alerts.length === 0) alerts.push({ kind: "blocked", text: "团队已阻塞 · 等待处理" })
  return alerts
}

/** 成员角色头像：memberAvatars[role]，缺失回退默认（引擎默认色）。 */
function avatarForRole(memberAvatars: MemberAvatarMap | undefined, role: string): AvatarConfig {
  const saved = memberAvatars && typeof memberAvatars === "object" ? memberAvatars[role] : undefined
  return normalizeAvatarConfig(saved)
}

/**
 * 找到“当前会话的团队”：优先 activeTeamId，其次 activeRootKey 匹配 rootSessionID，
 * 最后当前 routedSessionID 命中任一成员会话。找不到返回 null。
 */
export function findCurrentTeam(
  teams: TeamSummary[] | undefined | null,
  opts: { routedSessionID?: string | null; activeRootKey?: string | null; activeTeamId?: string | null } = {},
): TeamSummary | null {
  const list = Array.isArray(teams) ? teams : []
  const wantedTeamId = opts.activeTeamId ?? null
  const rootKey = opts.activeRootKey ?? null
  const routed = opts.routedSessionID ?? null
  if (wantedTeamId) {
    const hit = list.find((team) => team && team.id === wantedTeamId)
    if (hit) return hit
  }
  if (rootKey) {
    const hit = list.find((team) => team && team.rootSessionID === rootKey)
    if (hit) return hit
  }
  if (routed) {
    for (const team of list) {
      if (!team || !team.id) continue
      if (team.rootSessionID === routed) return team
      for (const member of team.members ?? []) {
        if (member?.sessionID && member.sessionID === routed) return team
      }
    }
  }
  return null
}

/** 当前团队可展示的成员数（不含已退休成员）。 */
export function visibleMemberCount(team: TeamSummary | null | undefined): number {
  if (!team) return 0
  const members = Array.isArray(team.members) ? team.members : []
  return members.filter((member) => member && member.id && !member.retiredAt).length
}

/**
 * 把 listTeams 团队摘要转成侧栏头像记录（纯函数）。
 * - 已取消团队不展示；已完成团队全部休眠（done/idle）。
 * - 团队级“需要你”（待批准计划 / 高风险门禁 / 待最终验收）落到对应成员：
 *   负责人（架构师或首位成员）进入 waiting，门禁对应角色/任务成员进入 blocked，
 *   阻塞团队全部成员 blocked —— 它们进入“需要你”分组。
 * - 当前会话团队（activeRootKey / routedSessionID 匹配）标记为主并置顶。
 */
export function buildTeamFaces(
  teams: TeamSummary[] | undefined | null,
  _sidebar: SidebarSettings | undefined | null,
  memberAvatars: MemberAvatarMap | undefined | null,
  opts: BuildTeamFacesOptions = {},
): TeamFace[] {
  const list = Array.isArray(teams) ? teams : []
  const routed = opts.routedSessionID ?? null
  const rootKey = opts.activeRootKey ?? null
  const wantedTeamId = opts.activeTeamId ?? null

  const isCurrent = (team: TeamSummary) => {
    if (wantedTeamId && team.id === wantedTeamId) return true
    if (rootKey && team.rootSessionID === rootKey) return true
    if (routed) {
      for (const member of team.members ?? []) {
        if (member?.sessionID && member.sessionID === routed) return true
      }
    }
    return false
  }

  // 当前团队置顶，其余保持 listTeams 的 updatedAt 倒序。
  const ordered = [...list].sort((a, b) => {
    const aMain = isCurrent(a) ? 0 : 1
    const bMain = isCurrent(b) ? 0 : 1
    if (aMain !== bMain) return aMain - bMain
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })

  const faces: TeamFace[] = []
  for (const team of ordered) {
    if (!team || typeof team !== "object" || !team.id) continue
    if (team.status === "cancelled") continue
    const members = Array.isArray(team.members) ? team.members : []
    const visible = members.filter((member) => member && member.id && !member.retiredAt)
    if (visible.length === 0) continue
    const current = isCurrent(team)
    const needs = team.needs ?? {}
    const terminal = team.status === "completed" || team.status === "cancelled"
    const leaderIndex = Math.max(
      0,
      visible.findIndex((member) => member.role === "architect"),
    )
    const gates = Array.isArray(needs.pendingGates) ? needs.pendingGates : []

    // 团队内同角色编号：按 members 原始顺序从 1 递增。
    const roleSeen = new Map<string, number>()
    const roleTotal = new Map<string, number>()
    for (const member of visible) {
      const role = String(member.role ?? "")
      roleTotal.set(role, (roleTotal.get(role) ?? 0) + 1)
    }

    visible.forEach((member, index) => {
      const role = String(member.role ?? "")
      const index1 = (roleSeen.get(role) ?? 0) + 1
      roleSeen.set(role, index1)
      const count = roleTotal.get(role) ?? 1
      const label = roleLabel(role)
      const avatar = avatarForRole(memberAvatars as MemberAvatarMap | undefined, role)
      const isLeader = index === leaderIndex
      let state: FaceState
      if (terminal) {
        state = member.status === "done" ? "done" : "idle"
      } else if (needs.blocked) {
        state = "blocked"
      } else if (member.status === "blocked" || member.status === "error") {
        state = "blocked"
      } else if (member.status === "running" || member.status === "waiting") {
        state = "working"
      } else if (member.status === "done") {
        state = "done"
      } else {
        state = "idle"
      }
      // 团队级节点落到对应成员：负责人等待（计划审批 / 最终验收），门禁对应成员阻塞。
      if (!terminal && !needs.blocked) {
        if ((needs.awaitingPlan || needs.awaitingAcceptance) && isLeader) {
          state = "waiting"
        }
        if (gates.length > 0) {
          const hit = gates.some(
            (gate) =>
              gate &&
              ((member.taskID && gate.taskID && member.taskID === gate.taskID) ||
                (gate.role && member.role && gate.role === member.role)),
          )
          if (hit) state = "blocked"
        }
      }
      const name = count > 1 ? `${label} ${index1}` : label
      const description = member.taskID ? `任务 #${member.taskID}` : ROLE_HATS[role] ?? label
      faces.push({
        id: `${team.id}:${member.id}`,
        teamId: team.id,
        teamName: team.title || "智能体团队",
        teamStatus: String(team.status ?? "active"),
        name,
        role,
        phase: member.phase ?? null,
        roleIndex: index1,
        roleCount: count,
        avatarId: avatar.avatarId,
        material: avatar.material,
        color: avatar.color,
        state,
        description,
        // 真实未读摘要由接入层（t4）补充；模型层默认没有未读（无未读时省略气泡）。
        news: null,
        sessionID: member.sessionID ?? null,
        taskID: member.taskID ?? null,
        createdAt: Number(member.createdAt) || Number(team.updatedAt) || 0,
        leader: isLeader,
        master: current && isLeader,
        pinned: false,
      })
    })
  }
  return faces
}
