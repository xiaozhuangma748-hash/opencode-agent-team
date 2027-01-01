import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// 侧栏、侧栏设置页与头像引擎作为独立模块引入：bun build 会静态打包这些模块；
// 旧宿主/源码级 mock（new Function 环境没有 require）下降级为空，保证既有面板与看板不回归。
declare const require: ((id: string) => any) | undefined
function loadSidebarUI() {
  if (typeof require !== "function") return null
  try {
    return require("./sidebar.ts")
  } catch (_) {
    return null
  }
}
function loadSidebarSettingsUI() {
  if (typeof require !== "function") return null
  try {
    return require("./sidebar-settings.ts")
  } catch (_) {
    return null
  }
}
function loadAvatarEngine() {
  if (typeof require !== "function") return null
  try {
    return require("./avatar-picker.ts")
  } catch (_) {
    return null
  }
}
function loadSidebarRemindersUI() {
  if (typeof require !== "function") return null
  try {
    return require("./sidebar-reminders.ts")
  } catch (_) {
    return null
  }
}
const sidebarUI = loadSidebarUI()
const sidebarSettingsUI = loadSidebarSettingsUI()
const avatarEngine = loadAvatarEngine()
const sidebarRemindersUI = loadSidebarRemindersUI()

const POLL_SECONDS = 2
const WANTED_TTL = 20000
const CLOCK_BUCKET = 5000

const TEAM_ICON = "team"

const ROLE_FALLBACK = {
  architect: { label: "架构师", hat: "边界、接口、技术方案与风险", color: "avatar-blue", initial: "架" },
  backend: { label: "后端", hat: "服务端逻辑、数据与接口实现", color: "avatar-cyan", initial: "后" },
  frontend: { label: "前端", hat: "界面、交互与客户端实现", color: "avatar-purple", initial: "前" },
  test: { label: "测试/质量", hat: "验证策略、测试与质量门禁", color: "avatar-green", initial: "测" },
  review: { label: "审查与安全", hat: "独立审查、安全与交付把关", color: "avatar-orange", initial: "审" },
  docs: { label: "文档", hat: "使用说明、变更记录与交付文档", color: "avatar-yellow", initial: "文" },
  builder: { label: "全栈工程师", hat: "精简团队中的端到端实现", color: "avatar-cyan", initial: "全" },
}

// 与 src/templates.ts 的角色能力保持一致：审查独立，不可兼任实现。
const ROLE_CAN_IMPLEMENT = Object.keys(ROLE_FALLBACK).filter((id) => id !== "review")
const ROLE_CAN_REVIEW = ["review"]
const SECTION_GUTTER = 12

const TEMPLATE_FALLBACK = {
  standard: "标准小队",
  lean: "精简小队",
  "high-risk": "高风险小队",
}

const DEFAULT_SIDEBAR_GUI = {
  layout: "awake",
  names: {},
  fill: {},
  needsPlace: "above",
  needsSize: "small",
  news: "words",
  size: "medium",
}
const SIDEBAR_LAYOUTS_GUI = [
  "chats", "names", "status", "awake", "pile", "starters", "recent", "grid", "teams", "spotlight", "orbit", "dock",
]
const AVATAR_MATERIALS_GUI = ["flat", "solid", "glass", "metal", "plush", "sticker", "matrix"]
const DEFAULT_ROLE_AVATARS_GUI = {
  architect: { avatarId: "brain", material: "solid", color: "#1f7cf2" },
  backend: { avatarId: "bloub:hexagon:neutral", material: "flat", color: "#14b3a5" },
  frontend: { avatarId: "bloub:squircle:happy", material: "flat", color: "#8b5cf6" },
  test: { avatarId: "magnifier", material: "glass", color: "#1fbf68" },
  review: { avatarId: "shield", material: "metal", color: "#ff6a1a" },
  docs: { avatarId: "book", material: "solid", color: "#f8a01c" },
  builder: { avatarId: "plush:nexo:own", material: "plush", color: "#14b3a5" },
}

const MEMBER_ACTION_CHOICES_GUI = [
  "auto",
  "typing",
  "review-paper",
  "terminal",
  "blueprint",
  "writing",
  "testing",
  "design",
  "inspect",
  "off",
]
const DEFAULT_MEMBER_ACTIONS_GUI = {
  architect: "auto",
  backend: "auto",
  frontend: "auto",
  test: "auto",
  review: "auto",
  docs: "auto",
  builder: "auto",
}

const DEFAULT_SETTINGS_GUI = {
  defaultTemplate: "standard",
  maxConcurrency: 4,
  maxRetries: 2,
  autoDispatch: true,
  parallelWrites: false,
  sandboxMode: "off",
  sandboxNetwork: "deny",
  sandboxGitWrites: "off",
  roleModels: {},
  sidebar: DEFAULT_SIDEBAR_GUI,
  memberAvatars: DEFAULT_ROLE_AVATARS_GUI,
  memberActions: DEFAULT_MEMBER_ACTIONS_GUI,
}

const SANDBOX_MODE_VALUES = ["off", "auto", "read-only", "workspace-write"]
const SANDBOX_NETWORK_VALUES = ["deny", "allow"]
const SANDBOX_GIT_WRITE_VALUES = ["off", "narrow"]

function normalizeSidebarSettingsGUI(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  const flags = (value) => {
    const out = {}
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of SIDEBAR_LAYOUTS_GUI) {
        if (typeof value[key] === "boolean") out[key] = value[key]
      }
    }
    return out
  }
  const pick = (value, allowed, fallback) => (typeof value === "string" && allowed.includes(value) ? value : fallback)
  const savedLayout = typeof raw.layout === "string" ? raw.layout.trim() : ""
  const base = sidebarUI && typeof sidebarUI.normalizeSidebarSettings === "function"
    ? sidebarUI.normalizeSidebarSettings(raw)
    : {
      layout: pick(savedLayout === "cards" ? "grid" : savedLayout, SIDEBAR_LAYOUTS_GUI, DEFAULT_SIDEBAR_GUI.layout),
      names: flags(raw.names),
      fill: flags(raw.fill),
      needsPlace: pick(raw.needsPlace, ["above", "below"], DEFAULT_SIDEBAR_GUI.needsPlace),
      needsSize: pick(raw.needsSize, ["small", "large"], DEFAULT_SIDEBAR_GUI.needsSize),
      news: pick(raw.news, ["words", "icon", "off"], DEFAULT_SIDEBAR_GUI.news),
      size: pick(raw.size, ["small", "medium", "large"], DEFAULT_SIDEBAR_GUI.size),
    }
  // 与 engine sanitizeSidebarSettings 对齐：names/fill 仅保留 12 种合法布局键。
  return { ...base, names: flags(base.names), fill: flags(base.fill) }
}

function normalizeMemberAvatarsGUI(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  const out = {}
  for (const role of Object.keys(ROLE_FALLBACK)) {
    const fallback = DEFAULT_ROLE_AVATARS_GUI[role] || { avatarId: "cat", material: "solid", color: "#1f7cf2" }
    const item = raw[role] && typeof raw[role] === "object" && !Array.isArray(raw[role]) ? raw[role] : {}
    const trimmed = typeof item.avatarId === "string" ? item.avatarId.trim() : ""
    const avatarId =
      trimmed && trimmed.length <= 64 && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : fallback.avatarId
    const material = AVATAR_MATERIALS_GUI.includes(item.material) ? item.material : fallback.material
    const color = typeof item.color === "string" && /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : fallback.color
    out[role] = { avatarId, material, color }
  }
  return out
}

function normalizeMemberActionsGUI(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  const out = {}
  for (const role of Object.keys(ROLE_FALLBACK)) {
    const value = raw[role]
    out[role] = typeof value === "string" && MEMBER_ACTION_CHOICES_GUI.includes(value) ? value : "auto"
  }
  return out
}

function normalizeGuiSettings(settings) {
  const source = settings && typeof settings === "object" ? settings : {}
  return {
    ...DEFAULT_SETTINGS_GUI,
    ...source,
    roleModels: source.roleModels && typeof source.roleModels === "object" ? source.roleModels : {},
    sandboxMode: SANDBOX_MODE_VALUES.includes(source.sandboxMode) ? source.sandboxMode : DEFAULT_SETTINGS_GUI.sandboxMode,
    sandboxNetwork: SANDBOX_NETWORK_VALUES.includes(source.sandboxNetwork)
      ? source.sandboxNetwork
      : DEFAULT_SETTINGS_GUI.sandboxNetwork,
    sandboxGitWrites: SANDBOX_GIT_WRITE_VALUES.includes(source.sandboxGitWrites)
      ? source.sandboxGitWrites
      : DEFAULT_SETTINGS_GUI.sandboxGitWrites,
    sidebar: normalizeSidebarSettingsGUI(source.sidebar),
    memberAvatars: normalizeMemberAvatarsGUI(source.memberAvatars),
    memberActions: normalizeMemberActionsGUI(source.memberActions),
  }
}

function teamsSummarySignature(teams) {
  return (Array.isArray(teams) ? teams : [])
    .map((team) => {
      if (!team || !team.id) return ""
      const needs = team.needs && typeof team.needs === "object" ? team.needs : {}
      const gates = Array.isArray(needs.pendingGates)
        ? needs.pendingGates.map((gate) => `${gate?.taskID || ""}:${gate?.role || ""}`).join(",")
        : ""
      const members = Array.isArray(team.members)
        ? team.members.map((m) => `${m?.id || ""}:${m?.status || ""}:${m?.taskID || ""}`).join(",")
        : ""
      return [
        team.id, team.rootSessionID || "", team.status || "", team.planStatus || "",
        String(team.revision ?? ""), String(team.updatedAt ?? ""),
        needs.awaitingPlan ? "1" : "0", needs.awaitingAcceptance ? "1" : "0",
        needs.blocked ? "1" : "0", needs.dispatchPaused ? "1" : "0",
        gates, members,
      ].join("~")
    })
    .join("|")
}

const TEAM_STATUS = {
  planning: { label: "规划中", variant: "neutral" },
  active: { label: "执行中", variant: "accent" },
  integration_ready: { label: "待集成", variant: "accent" },
  awaiting_acceptance: { label: "待最终验收", variant: "warning" },
  blocked: { label: "已阻塞", variant: "danger" },
  completed: { label: "已完成", variant: "success" },
  cancelled: { label: "已取消", variant: "neutral" },
}

const PLAN_STATUS = {
  draft: "草稿",
  awaiting_approval: "待批准",
  approved: "已批准",
  rejected: "已退回",
}

const TASK_STATUS = {
  pending: { label: "待办", variant: "neutral", short: "待办" },
  in_progress: { label: "进行中", variant: "accent", short: "进行中" },
  review: { label: "审查中", variant: "warning", short: "审查中" },
  rework: { label: "返工中", variant: "warning", short: "返工" },
  blocked: { label: "已阻塞", variant: "danger", short: "阻塞" },
  done: { label: "已完成", variant: "success", short: "完成" },
  cancelled: { label: "已取消", variant: "subtle", short: "取消" },
}

const MEMBER_STATUS = {
  running: { label: "运行中", color: "status-warning" },
  waiting: { label: "等待中", color: "status-warning" },
  idle: { label: "待命", color: "text-weak" },
  done: { label: "已完成", color: "status-success" },
  blocked: { label: "已阻塞", color: "status-danger" },
  error: { label: "出错", color: "status-danger" },
  cancelled: { label: "已取消", color: "text-faint" },
}

const MEMBER_GROUPS = [
  { id: "active", label: "活跃", color: "status-warning" },
  { id: "done", label: "已完成", color: "status-success" },
  { id: "inactive", label: "已停用", color: "text-faint" },
]

const TASK_COLUMNS = [
  { id: "pending", label: "待办", match: (task) => task.status === "pending" },
  { id: "active", label: "进行中", match: (task) => task.status === "in_progress" || task.status === "rework" },
  { id: "review", label: "审查中", match: (task) => task.status === "review" },
  { id: "blocked", label: "已阻塞", match: (task) => task.status === "blocked" },
  { id: "done", label: "已完成", match: (task) => task.status === "done" },
  { id: "cancelled", label: "已取消", match: (task) => task.status === "cancelled" },
]

const BOARD_STATUS_FILTERS = [
  { value: "all", label: "全部" },
  { value: "open", label: "未完成" },
  { value: "pending", label: "待办" },
  { value: "active", label: "进行中" },
  { value: "review", label: "审查中" },
  { value: "blocked", label: "已阻塞" },
  { value: "done", label: "已完成" },
  { value: "cancelled", label: "已取消" },
]

function boardStatusFilterValue(value) {
  return BOARD_STATUS_FILTERS.some((item) => item.value === value) ? value : "all"
}

const BOARD_COLUMN_TONE = {
  pending: "text-faint",
  active: "status-warning",
  review: "status-info",
  blocked: "status-danger",
  done: "status-success",
  cancelled: "text-faint",
}

const TONE_COLOR = {
  success: "status-success",
  warning: "status-warning",
  danger: "status-danger",
  error: "status-danger",
  accent: "accent",
}

function clone(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch (_) {
    return value
  }
}

function fmtTokens(count) {
  const n = Math.max(0, Number(count) || 0)
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(n)
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours) return `${hours}时${String(minutes).padStart(2, "0")}分`
  if (minutes) return `${minutes}分${String(seconds).padStart(2, "0")}秒`
  return `${seconds}秒`
}

function fmtTime(at) {
  const d = new Date(Number(at) || Date.now())
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

// 最近动态时间线事件：按既有 activity.type/text 提炼标题、元信息与正文，不丢事件与内容。
const ACTIVITY_TITLES = {
  "team.created": "创建团队",
  "team.reopened": "重新激活团队",
  "team.adopted": "接管团队",
  "team.migrated": "迁移团队数据",
  "team.snapshot": "团队快照",
  "plan.proposed": "提交计划",
  "plan.approved": "计划已批准",
  "plan.rejected": "计划已退回",
  "task.added": "追加任务",
  "task.gate": "批准高风险任务",
  "task.dispatched": "派发任务",
  "task.submitted": "提交结果",
  "task.passed": "审查通过",
  "task.failed_review": "审查未通过",
  "task.failed-review": "审查未通过",
  "task.rework": "退回返工",
  "task.blocked": "任务阻塞",
  "task.merge-blocked": "合并阻塞",
  "task.retried": "重试任务",
  "task.cancelled": "取消任务",
  "task.edited": "编辑任务",
  "task.reassigned": "重新指派",
  "review.dispatched": "派发独立审查",
  "final.accepted": "接受最终交付",
  "final.rejected": "退回最终交付",
  "final.submitted": "提交最终报告",
  "team.paused": "暂停派发",
  "team.resumed": "恢复派发",
  "team.cancelled": "取消团队",
  "team.cancelled.retained": "取消团队并保留工作",
  "team.retained.cleaned": "清理保留工作",
  "team.apply_failed": "主工作区回写失败",
  "team.integration_ready": "回写完成",
  "team.blocked": "团队阻塞",
  "team.no_deliverable": "无可交付内容",
  "lead.nudged": "提醒负责人",
  "member.deleted": "成员会话已删除",
  "member.reminder": "提醒成员提交",
}

// 冒号前语义已由标题（或 detail）完整表达时，才允许剥离；其余一律保留。
const ACTIVITY_REDUNDANT_PREFIXES = new Set([
  "人类退回了计划", "人类退回了最终交付", "审查未通过", "返工次数耗尽并阻塞",
  "阻塞", "回写主工作区失败",
])

const ACTIVITY_COMPACT_TYPES = new Set([
  "team.created", "team.reopened", "team.adopted", "team.migrated", "team.snapshot",
  "plan.proposed", "plan.approved", "task.added", "task.gate", "task.dispatched",
  "task.submitted", "task.passed", "task.rework", "task.retried", "task.cancelled",
  "task.edited", "task.reassigned", "review.dispatched", "final.accepted",
  "team.paused", "team.resumed", "team.cancelled", "team.cancelled.retained",
  "team.retained.cleaned", "team.integration_ready", "lead.nudged", "member.deleted",
  "member.reminder",
])

function cleanActivityParticipant(label) {
  return String(label || "").trim().replace(/[（(]\s*任务\s+[A-Za-z0-9_.-]+\s*[）)]/g, "").trim()
}

function stripLeadingActivityTask(text, taskID) {
  let s = String(text || "").trim().replace(/^[：:，,·\s]+/, "")
  if (taskID) {
    const escaped = String(taskID).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")
    const match = s.match(new RegExp(`^任务\\s+${escaped}(?=\\s|[：:，,]|的|$)`))
    if (match) {
      s = s.slice(match[0].length).trim().replace(/^[：:，,·\s]+/, "")
      s = s.replace(/^的(?=[\u4e00-\u9fa5])/, "").trim()
    }
  }
  return s
}

function cleanActivityTail(text, taskID) {
  const s = stripLeadingActivityTask(text, taskID)
  return s.replace(/^人类(?:要求|批准)/, "").trim()
}

function stripActivityTaskPrefix(text, fallbackID) {
  let id = fallbackID || ""
  let rest = String(text || "").trim()
  const match = rest.match(/^(?:追加任务|派发任务|派发独立审查|批准高风险任务|重试任务|任务)\s+([a-z0-9][a-z0-9_-]{0,31})(?=\s|[：:，,]|的|$)/)
  if (match) {
    id = id || match[1]
    rest = rest.slice(match[0].length).trim().replace(/^[：:，,·\s]+/, "").replace(/^的(?=[\u4e00-\u9fa5])/, "").trim()
  }
  return { taskID: id, rest }
}

// 带冒号的事件：保留冒号前的阶段/原因说明，仅在语义与标题等义时剥离。
function splitActivityColon(rest, opts = {}) {
  const s = String(rest || "").trim()
  const colon = s.search(/[：:]/)
  if (colon < 0) return { detail: "", body: cleanActivityTail(s, opts.taskID) }
  const prefix = s.slice(0, colon).trim()
  const suffix = s.slice(colon + 1).trim()
  const normalized = prefix
    .replace(/[（(]\s*第\s*\d+\s*次返工\s*[）)]/g, "")
    .replace(/[：:，,。\s]+$/g, "")
    .trim()
  const redundant = Boolean(opts.redundant)
    || ACTIVITY_REDUNDANT_PREFIXES.has(normalized)
    || normalized === opts.title
    || (opts.detail && normalized === opts.detail)
  if (redundant) return { detail: "", body: suffix }
  if (prefix.length <= 20) return { detail: prefix, body: suffix }
  return { detail: "", body: `${prefix}：${suffix}` }
}

function enrichActivityMessageBody(body, team, item) {
  const messages = Array.isArray(team?.messages) ? team.messages : []
  // 引擎在 activity 中保存 message.text.slice(0, 80)；仅当片段确实被截断（80 字符）时才回填全文。
  if (body.length < 80 || !messages.length) return body
  const eligible = messages.filter((message) => {
    const text = String(message?.text || "")
    if (text.length <= body.length || text.slice(0, 80) !== body) return false
    if (item?.taskID && message.toTaskID !== item.taskID && message.fromTaskID !== item.taskID) return false
    return true
  })
  if (!eligible.length) return body
  const at = Number(item?.at) || 0
  const distance = (message) => Math.abs((Number(message?.createdAt) || Number(message?.deliveredAt) || 0) - at)
  eligible.sort((a, b) => distance(a) - distance(b) || String(a?.text || "").length - String(b?.text || "").length)
  return String(eligible[0]?.text || body)
}

function messageActivityStatus(body) {
  const text = String(body || "")
  const version = text.match(/V\d+(?:\.\d+)?/)
  if (version && /已按|已完成|返工完成/.test(text) && /返工|完成/.test(text)) {
    return { text: `${version[0]} 返工完成`, color: "status-success" }
  }
  if (/返工完成|已按.*完成|已完成.*返工/.test(text)) return { text: "返工完成", color: "status-success" }
  if (/审查退回|要求返工|请.*返工|按以下口径返工|退回返工/.test(text)) return { text: "要求返工", color: "status-warning" }
  if (/要求修改|一次改完|按下面口径|仍有\s*\d+\s*项/.test(text)) return { text: "要求修改", color: "status-warning" }
  if (/审查通过|已通过/.test(text)) return { text: "审查通过", color: "status-success" }
  if (/阻塞|失败/.test(text)) return { text: "需处理", color: "status-danger" }
  return null
}

function reviewActivityStatus(body, exhausted) {
  if (exhausted) return { text: "返工次数耗尽", color: "status-danger" }
  const match = String(body || "").match(/(\d+)\s*项[^，。；\n]{0,12}(?:问题|未解决|不一致)/)
  if (match) return { text: `${match[1]} 项问题待处理`, color: "status-danger" }
  return { text: "需返工", color: "status-danger" }
}

function decomposeActivity(item, team) {
  const raw = String(item?.text || "").trim()
  const type = String(item?.type || "")
  const parsed = stripActivityTaskPrefix(raw, item?.taskID)
  const taskID = parsed.taskID || ""
  const rest = parsed.rest
  const result = { taskID, title: "", detail: "", tail: "", body: "", meta: [], expandLabel: "展开全文", compact: false }

  // 消息双向：标题为「负责人 → 成员 docs」，正文为冒号后的完整消息。
  const message = raw.match(/^(.+?)\s*(?:→|->)\s*(.+?)\s*[：:]\s*([\s\S]*)$/)
  if (type === "team.message" && message) {
    result.title = `${cleanActivityParticipant(message[1])} → ${cleanActivityParticipant(message[2])}`
    result.body = enrichActivityMessageBody(message[3].trim(), team, item)
    result.meta.push({ text: "消息" })
    const status = messageActivityStatus(result.body)
    if (status) result.meta.push(status)
    return result
  }

  // 仅已知类型为 task.failed_review 或未知类型文本兜底时才按审查失败展示；
  // 已知类型（final.rejected / plan.rejected / task.blocked 等）正文包含“审查未通过”
  // 不能覆盖其原事件类型语义。
  const knownActivityType = Object.prototype.hasOwnProperty.call(ACTIVITY_TITLES, type)
  const reviewFailureByText = !knownActivityType && /^(?:审查未通过|返工次数耗尽)/.test(rest)
  if (type === "task.failed_review" || type === "task.failed-review" || reviewFailureByText) {
    const exhausted = /返工次数耗尽/.test(rest)
    const rework = rest.match(/[（(]\s*第\s*(\d+)\s*次返工\s*[）)]/)
    result.title = "审查未通过"
    result.detail = rework ? `第 ${rework[1]} 次返工` : exhausted ? "返工次数耗尽并阻塞" : ""
    const split = splitActivityColon(rest, { taskID, title: result.title, detail: result.detail })
    if (split.detail) result.detail = result.detail ? `${result.detail} · ${split.detail}` : split.detail
    result.body = split.body
    result.meta.push({ text: roleMeta("review").label })
    const status = reviewActivityStatus(result.body, exhausted)
    if (status) result.meta.push(status)
    result.expandLabel = "展开审查意见"
    return result
  }

  result.title = ACTIVITY_TITLES[type] || ""
  if (type === "task.rework") {
    const round = rest.match(/第\s*(\d+)\s*次/)
    result.tail = round ? `第 ${round[1]} 次` : cleanActivityTail(rest.replace(/^退回返工\s*/, ""), taskID)
  } else if (type === "task.submitted") {
    const evidence = rest.match(/[（(](\d+)\s*条证据[）)]/)
    const parts = []
    if (evidence) parts.push(`${evidence[1]} 条证据`)
    if (/进入独立审查/.test(rest)) parts.push("进入独立审查")
    result.tail = parts.length ? parts.join(" · ") : cleanActivityTail(rest, taskID)
  } else if (type === "review.dispatched" || type === "task.dispatched") {
    const target = rest.match(/给(.+)$/)
    if (target) {
      const detail = target[1].match(/[（(](.+)[）)]$/)
      const label = cleanActivityParticipant(detail ? target[1].replace(detail[0], "") : target[1])
      result.tail = detail ? `→ ${label} · ${detail[1]}` : `→ ${label}`
    } else {
      result.tail = cleanActivityTail(rest, taskID)
    }
  } else if (type === "plan.approved") {
    result.tail = cleanActivityTail(rest.replace(/^人类批准了计划\s*/, ""), taskID)
  } else if (ACTIVITY_COMPACT_TYPES.has(type)) {
    result.tail = cleanActivityTail(rest, taskID)
  } else if (result.title) {
    const split = splitActivityColon(rest, { taskID, title: result.title })
    if (split.detail) result.detail = split.detail
    result.body = split.body
    result.expandLabel = "展开全文"
    return result
  }

  // 未知类型回退：短文本保持原文单行，长文本折叠展示原文，无正文按类型给出中性标题。
  if (!result.title) {
    if (!raw) {
      result.title = ACTIVITY_TITLES[type] || (type === "team.message" ? "消息" : "动态")
      result.compact = true
      return result
    }
    const cleaned = stripLeadingActivityTask(raw, taskID) || raw
    if (cleaned.length <= 60) {
      result.title = cleaned
      result.compact = true
      return result
    }
    result.title = "动态"
    result.body = cleaned
    result.expandLabel = "展开全文"
    return result
  }
  if (result.title && result.tail.startsWith(result.title)) {
    result.tail = cleanActivityTail(result.tail.slice(result.title.length), taskID)
  }
  // 剥离后仅剩任务编号时交给 #taskID badge 展示，避免行内重复。
  if (taskID && result.tail) {
    const bare = result.tail.replace(/^[：:，,·\s]+|[：:，,。\s]+$/g, "")
    if (bare === taskID || bare === `任务 ${taskID}`) result.tail = ""
  }
  result.compact = true
  return result
}

function roleMeta(roleId, entry) {
  const key = String(roleId || "")
  const fromData = (entry?.data?.roles || []).find((role) => role && role.id === key)
  const fallback = ROLE_FALLBACK[key] || {
    label: key || "成员",
    hat: "",
    color: "avatar-blue",
    initial: key ? key.slice(0, 1).toUpperCase() : "?",
  }
  return {
    id: key,
    label: fromData?.label || fallback.label,
    hat: fromData?.hat || fallback.hat,
    color: fromData?.color || fallback.color,
    initial: fallback.initial,
  }
}

function templateLabel(templateId, entry) {
  const fromData = (entry?.data?.templates || []).find((item) => item && item.id === templateId)
  return fromData?.label || TEMPLATE_FALLBACK[templateId] || String(templateId || "standard")
}

function templateRoleIDs(templateId, entry) {
  const fromData = (entry?.data?.templates || []).find((item) => item && item.id === templateId)
  if (Array.isArray(fromData?.roles) && fromData.roles.length) return fromData.roles.filter(Boolean).map(String)
  return Object.keys(ROLE_FALLBACK)
}

function roleCanImplement(roleId, entry) {
  const fromData = (entry?.data?.roles || []).find((role) => role && role.id === roleId)
  if (fromData && typeof fromData.canImplement === "boolean") return fromData.canImplement
  return ROLE_CAN_IMPLEMENT.includes(String(roleId || ""))
}

function roleCanReview(roleId, entry) {
  const fromData = (entry?.data?.roles || []).find((role) => role && role.id === roleId)
  if (fromData && typeof fromData.canReview === "boolean") return fromData.canReview
  return ROLE_CAN_REVIEW.includes(String(roleId || ""))
}

// 12px 固定槽放置圆点，正文与标题文字同起点（px:5 + 12 + gap:6 = 23）。
// 活动行也使用 px:5，故 gutter 中心 5 + 12/2 = 11 与组头 chevron 中心完全一致。
function sectionGutter(fill, loop) {
  return ui.box(
    { w: SECTION_GUTTER, h: SECTION_GUTTER, align: "center", justify: "center", shrink: false },
    [ui.box({ w: 6, h: 6, radius: 3, fill, ...(loop ? { loop } : {}) })],
  )
}

// 时间线状态槽：顶部 12px 槽与 sectionGutter 同基线放 6px 状态点，
// 下方连接线随行高 grow:1 撑满整行，并以 3px 尾段衔接下一行圆点（行间距由正文 pb 提供）。
// 行级只保留静态元素：运行点闪烁仅加在最靠上的可见运行中分组首行圆点，
// 连续流光由组级 pinned 轨道承载（loop 只加在 in-flow 子节点，不碰 pin / ui.image）。
function timelineGutter(fill, connectorKey, tailKey, opts = {}) {
  return ui.col({ w: SECTION_GUTTER, align: "center", shrink: false }, [
    sectionGutter(fill, opts.blink ? "blink:1.2:0.25" : ""),
    ...(connectorKey
      ? [
          ui.col(
            {
              key: connectorKey,
              w: 1,
              radius: 1,
              fill: "border-weak",
              grow: 1,
              shrink: false,
              clip: true,
              align: "center",
              justify: "end",
            },
            [],
          ),
          ui.box({ key: tailKey, w: 1, h: 3, radius: 1, fill: "border-weak", shrink: false }),
        ]
      : []),
  ])
}

// 团队处于活跃状态且仍有运行中/待审批工作时，最近动态时间线允许运行效果。
function activityTimelineRunning(team) {
  if (!team || team.status !== "active") return false
  const tasks = Array.isArray(team.tasks) ? team.tasks : []
  if (tasks.some((task) => task && ["in_progress", "review", "rework"].includes(task.status))) return true
  if (team.planStatus === "awaiting_approval") return true
  if (tasks.some((task) => task && task.requiresApproval && !task.gateApproved && task.status !== "done" && task.status !== "cancelled")) return true
  const needs = team.needs
  if (needs && (needs.awaitingPlan || (Array.isArray(needs.pendingGates) && needs.pendingGates.length > 0))) return true
  return false
}

// 只有运行中的分组才有流光/闪烁：有 taskID 的分组看对应任务是否 in_progress/review/rework；
// 团队级分组看是否存在待审批计划或待确认门禁；已完成/取消任务与常态团队组保持静态。
function activityGroupRunning(team, group, timelineRunning) {
  if (!timelineRunning) return false
  if (group.taskID) {
    const task = (Array.isArray(team?.tasks) ? team.tasks : []).find((entry) => entry && entry.id === group.taskID)
    return Boolean(task && ["in_progress", "review", "rework"].includes(task.status))
  }
  const needs = team?.needs
  return Boolean(
    team?.planStatus === "awaiting_approval"
    || needs?.awaitingPlan
    || (Array.isArray(needs?.pendingGates) && needs.pendingGates.length > 0),
  )
}

// 动态内容列与组内容包装的纵向留白（行容器无 pt/pb，间距移到 activity-content 的 pt/pb 4，组头下 pt 4）。
const ACTIVITY_ROW_PAD_Y = 4
const ACTIVITY_BODY_PAD_TOP = 4
// 12px 状态槽中心相对行顶的偏移：行无 pt，仅槽中心 6（竖线 gutter 撑满整行并接到下一行圆点）。
const ACTIVITY_DOT_FROM_ROW_TOP = 6
// 流光绿色：比 status-success 更亮的绿色，用于组级连续流光光带。
const ACTIVITY_FLOW_COLOR = "#86efac"

// 按动态内容估算行高，用于组级连续流光的轨道跨度、滑动距离与时长估算（含行 pt/pb）。
function activityFlowDistance(ev, expanded) {
  if (ev.compact) return 28 + ACTIVITY_ROW_PAD_Y
  let height = 20
  if (ev.taskID || (Array.isArray(ev.meta) && ev.meta.length > 0)) height += 17
  if (ev.body) {
    const charsPerLine = 24
    const totalLines = Math.max(1, Math.ceil(String(ev.body).length / charsPerLine))
    const lines = expanded ? totalLines : Math.min(2, totalLines)
    height += lines * 18 + 18
  }
  return Math.max(28, Math.min(140, height + 8)) + ACTIVITY_ROW_PAD_Y
}

// 组级流光柔光渡光：三层同色光带自上而下叠加（拖尾渐隐 + 中层 + 底部亮核），
// 总高 40px，观感向宿主 ui.shimmer 的「高光扫过」靠拢，不再是短硬竖条。
const ACTIVITY_FLOW_LAYERS = [
  { key: "tail", h: 18, opacity: 0.18 },
  { key: "mid", h: 12, opacity: 0.42 },
  { key: "core", h: 10, opacity: 1 },
]
const ACTIVITY_FLOW_HEIGHT = ACTIVITY_FLOW_LAYERS.reduce((sum, layer) => sum + layer.h, 0)

// 组级连续流光：pinned 轨道与活动行 gutter 同列（left:5、w:12、align:center），
// 从组内第一个圆点中心（top:bodyPt+槽中心6=10）连续向下流到最后一个圆点中心（bottom:lastH-6）。
// 宿主 UI 契约只支持 ui.box/ui.frame/ui.shader/ui.canvas 上的 loop（ui.col 无 loop），
// 因此三层柔光层各自作为 in-flow ui.box 携带相同 slide 正 dy，从各自自然位置同步下滑，
// 相对间距不变，形成整体「亮核 + 拖尾」向下滑过整条竖线；容器 col 与 pin 节点均不带 loop。
function activityGroupFlowOverlay(groupKey, heights) {
  const totalH = heights.reduce((sum, h) => sum + h, 0)
  const lastH = heights[heights.length - 1] || 28 + ACTIVITY_ROW_PAD_Y
  const spanH = Math.max(24, totalH - lastH)
  const flowDy = spanH + ACTIVITY_FLOW_HEIGHT
  // 放慢到约原来一半速度：每 30px 约 1 秒，下限 3 秒、上限放宽到 12 秒。
  const seconds = Math.max(3, Math.min(12, Math.round((flowDy / 30) * 10) / 10))
  const loop = `slide:${seconds}:0:${flowDy}`
  return ui.col(
    {
      key: `activity-flow-track:${groupKey}`,
      pin: {
        left: 5,
        top: ACTIVITY_BODY_PAD_TOP + ACTIVITY_DOT_FROM_ROW_TOP,
        bottom: Math.max(0, lastH - ACTIVITY_DOT_FROM_ROW_TOP),
      },
      w: SECTION_GUTTER,
      align: "center",
      justify: "start",
      clip: true,
      shrink: false,
    },
    [
      ui.col(
        {
          key: `activity-flow:${groupKey}`,
          w: 1,
          align: "center",
          justify: "start",
          gap: 0,
          shrink: false,
        },
        ACTIVITY_FLOW_LAYERS.map((layer) =>
          ui.box({
            w: 1,
            h: layer.h,
            fill: ACTIVITY_FLOW_COLOR,
            opacity: layer.opacity,
            shrink: false,
            loop,
            ...(layer.key === "core" ? { radius: 1 } : {}),
          }),
        ),
      ),
    ],
  )
}

function teamStatus(team) {
  return TEAM_STATUS[team?.status] || { label: String(team?.status || "未知"), variant: "neutral" }
}

function isTerminalTeam(team) {
  return team?.status === "cancelled" || team?.status === "completed"
}

function hasRetainedWork(team) {
  if ((team?.members || []).some((member) => member?.cleanup === "session_kept")) return true
  const work = team?.retainedWork
  if (!work) return false
  const hasArrayFields = Array.isArray(work.worktrees) || Array.isArray(work.branches)
  if (!hasArrayFields) return true
  const worktrees = Array.isArray(work.worktrees) ? work.worktrees.filter(Boolean) : []
  const branches = Array.isArray(work.branches) ? work.branches.filter(Boolean) : []
  return worktrees.length > 0 || branches.length > 0
}

function isAwaitingPlan(team) {
  return Boolean(team && !isTerminalTeam(team) && team.planStatus === "awaiting_approval")
}

function planStatusText(team) {
  if (!team || isTerminalTeam(team)) return ""
  return PLAN_STATUS[team.planStatus] || team.planStatus || ""
}

function taskStatus(task) {
  return TASK_STATUS[task?.status] || { label: String(task?.status || "未知"), variant: "neutral", short: String(task?.status || "") }
}

function memberStatus(member) {
  return MEMBER_STATUS[member?.status] || { label: String(member?.status || ""), color: "text-weak" }
}

function isPristinePendingTask(task) {
  return Boolean(
    task &&
      task.status === "pending" &&
      !task.ownerSessionID &&
      !task.reviewerSessionID &&
      !task.authorMemberID &&
      !task.reviewerMemberID &&
      !task.worktreePath &&
      !task.worktreeBranch &&
      !task.worktreeBaseHead &&
      !task.reviewWorktreePath &&
      !task.headCommit &&
      (Number(task.attempts) || 0) === 0 &&
      !task.startedAt &&
      !task.submittedAt &&
      (Array.isArray(task.evidence) ? task.evidence.length : 0) === 0 &&
      (Array.isArray(task.verdicts) ? task.verdicts.length : 0) === 0,
  )
}

function sandboxBadgeText(team) {
  const mode = team?.sandboxMode
  if (!mode || mode === "off") return ""
  const label = mode === "auto" ? "自动" : mode === "read-only" ? "只读" : mode === "workspace-write" ? "可写" : String(mode)
  return `沙箱 · ${label}`
}

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  const Tabs = ctx.GetService("Tabs")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  // 获取输入框焦点服务需容错：旧宿主或测试 mock 可能没有 Composer 服务。
  const Composer = (() => {
    try {
      return ctx.GetService("Composer")
    } catch (_) {
      return null
    }
  })()

  const changed = ctx.CreateSignal()

  // 头像引擎需要宿主图片服务；服务缺失时降级为空（仍可使用 data URL 渲染）。
  try {
    if (avatarEngine && typeof avatarEngine.setAvatarImages === "function") {
      const Images = ctx.GetService("Images")
      if (Images) {
        avatarEngine.setAvatarImages(Images)
      }
    }
  } catch (_) {
    // 兼容旧宿主/mock：无 Images 服务时头像引擎降级不崩溃
  }

  // 侧栏摘要缓存与“需要你”审批提示（仅本窗口内存，不持久化）。
  const sidebarTeamsState = { list: [], signature: "" }
  const approvalSeen = new Set()
  const acceptanceSeen = new Set()
  // 团队消息「展开全文」的消息键（仅本窗口内存，不持久化）。
  const expandedMessages = new Set()

  function notifyApprovalToast(title, message) {
    // 宿主 Toast 契约：位置参数 Toast.Info(title, description)，提示正文包含团队名。
    try {
      if (typeof Toast?.Info === "function") {
        Toast.Info(title, message)
        return
      }
      if (typeof Toast?.Show === "function") {
        Toast.Show({ title, description: message, variant: "default" })
      }
    } catch (_) {}
  }

  // 按团队粒度合并待审批/高风险门禁：一次状态跃迁最多弹一条 Toast，
  // 本地 Set 记录已提示过的团队状态键，离开待审批后清除以便下次重新提示。
  function checkApprovalToasts(teams) {
    const active = new Set()
    const current = new Map()
    for (const team of teams) {
      if (!team || !team.id) continue
      const needs = team.needs && typeof team.needs === "object" ? team.needs : {}
      const gates = (Array.isArray(needs.pendingGates) ? needs.pendingGates : [])
        .filter((gate) => gate && gate.taskID)
        .map((gate) => String(gate.taskID))
        .sort()
      if (!needs.awaitingPlan && gates.length === 0) continue
      const key = `${team.id}|${needs.awaitingPlan ? "plan" : "gates"}|${gates.join(",")}`
      current.set(team.id, key)
      active.add(key)
      if (approvalSeen.has(key)) continue
      const title = team.title || "智能体团队"
      let headline = "需要你批准计划"
      let detail = `${title}：计划等待批准`
      if (needs.awaitingPlan && gates.length > 0) {
        detail += ` / ${gates.length} 个高风险任务待确认（#${gates[0]}）`
      } else if (!needs.awaitingPlan && gates.length > 0) {
        headline = "需要你确认高风险任务"
        detail = `${title}：${gates.length} 个高风险任务待确认（#${gates[0]}）`
      }
      notifyApprovalToast(headline, detail)
    }
    for (const key of [...approvalSeen]) {
      const teamId = String(key).split("|")[0]
      if (current.get(teamId) !== key) approvalSeen.delete(key)
    }
    for (const key of active) approvalSeen.add(key)
  }

  // 团队新进入“待最终验收”时弹一次 Toast（离开待验收后清除，下次再进入可重新提醒）；
  // 侧栏收起或用户不在该会话时也不会漏掉交付提醒。
  function checkAcceptanceToasts(teams) {
    const active = new Set()
    for (const team of teams) {
      if (!team || !team.id) continue
      const needs = team.needs && typeof team.needs === "object" ? team.needs : {}
      const awaiting = team.status === "awaiting_acceptance" || needs.awaitingAcceptance === true
      if (!awaiting) continue
      active.add(team.id)
      if (acceptanceSeen.has(team.id)) continue
      const title = team.title || "智能体团队"
      notifyApprovalToast("团队待你接受交付", `${title}：任务已全部完成，点击左侧栏或打开团队面板接受交付`)
    }
    for (const id of [...acceptanceSeen]) {
      if (!active.has(id)) acceptanceSeen.delete(id)
    }
    for (const id of active) acceptanceSeen.add(id)
  }

  // ---------- 改派角色对话框（自定义 team-reassign modal） ----------
  const REASSIGN_DIALOG_ID = "team-reassign"
  const reassignEditor = typeof ctx.CreateEditor === "function" ? ctx.CreateEditor("") : null
  const reassignState = {
    seq: 0,
    spec: null,
    selected: "",
    query: "",
    resolve: null,
  }
  let reassignContribution: any = null
  let reassignRefreshVersion = 0

  function reassignRefreshView() {
    reassignRefreshVersion += 1
    changed.Fire()
    try {
      reassignContribution?.Refresh?.()
    } catch (_) {}
  }

  function closeReassignDialog() {
    try {
      if (typeof Dialog.IsOpen === "function" && !Dialog.IsOpen(REASSIGN_DIALOG_ID)) return
      if (typeof Dialog.Close === "function") Dialog.Close()
    } catch (_) {}
  }

  function resolveReassign(value) {
    const resolve = reassignState.resolve
    if (!resolve) return
    // 先清 resolver，再关闭弹窗：Dialog.Close 触发 onDismiss 时不会重复 resolve。
    reassignState.resolve = null
    reassignState.spec = null
    reassignState.selected = ""
    reassignState.query = ""
    try {
      reassignEditor?.SetText?.("")
    } catch (_) {}
    closeReassignDialog()
    reassignRefreshView()
    resolve(value)
  }

  function confirmReassign() {
    if (!reassignState.resolve) return
    resolveReassign(reassignState.selected)
  }

  if (reassignEditor) {
    try {
      reassignEditor.Changed?.Connect?.((text) => {
        reassignState.query = String(text || "")
        reassignRefreshView()
      })
      reassignEditor.Submitted?.Connect?.(() => confirmReassign())
      reassignEditor.KeyPressed?.Connect?.((key) => {
        if (key === "Escape" || key === "Esc") resolveReassign(null)
      })
    } catch (_) {}
  }

  function selectReassignRole(spec) {
    // 重复打开先 resolve 旧请求，避免悬挂 Promise。
    if (reassignState.resolve) resolveReassign(null)
    reassignState.seq += 1
    reassignState.spec = spec
    reassignState.selected = spec.initial
    reassignState.query = ""
    try {
      reassignEditor?.SetText?.("")
    } catch (_) {}
    reassignRefreshView()
    return new Promise((resolve) => {
      reassignState.resolve = resolve
      try {
        Dialog.Open(REASSIGN_DIALOG_ID, { ...spec })
      } catch (_) {
        resolveReassign(null)
      }
    })
  }

  // ctx.AddSlot 返回的 Contribution；Refresh() 让宿主立即重渲染该贡献，
  // 不依赖 changed.Signal 的全窗口重绘（草稿 composer.toolbar 需要点击即刷新）。
  let teamModeSlot = null
  function refreshTeamModeSlot() {
    try {
      teamModeSlot?.Refresh?.()
    } catch (_) {
      // 兼容旧宿主/mock：Refresh 缺失或抛错时仍由 changed.Signal 负责重绘
    }
  }

  // 桌面端主循环为事件驱动：changed.Fire() / Refresh() 只把更新排入队列，宿主主线程空闲时
  // 不会立即消费绘制，直到下一次输入事件或 2s poll loop 的宿主机服务调用才唤醒重绘。
  // 状态变化后通过短 task.wait + 宿主机服务调用（与 poll loop 首个调用一致）+ 再次 Fire/Refresh
  // 唤醒主循环；固定两层等待、不递归调用自身，避免无限自循环或每帧调度。
  function kickRepaint() {
    changed.Fire()
    refreshTeamModeSlot()
    // task.defer 在当前 handler / event batch 结束、frame commits 前执行，
    // 让点击当帧就提交 Fire/Refresh；不回调 kickRepaint，避免自循环。
    // 旧宿主/mock 没有 defer 时忽略，仍由下方短 task.wait 唤醒兜底。
    try {
      task.defer(() => {
        try {
          Layout.SideWidth()
        } catch (_) {}
        changed.Fire()
        refreshTeamModeSlot()
      })
    } catch (_) {}
    task.spawn(async () => {
      try {
        await task.wait(0.02)
        Layout.SideWidth()
      } catch (_) {
        // 兼容旧宿主/mock：服务调用抛错时仍继续触发信号
      }
      changed.Fire()
      refreshTeamModeSlot()
      try {
        await task.wait(0.02)
        Layout.SideWidth()
      } catch (_) {}
      changed.Fire()
      refreshTeamModeSlot()
    })
  }

  // root session id -> { key, data, at }
  const teamCache = new Map()
  // requested session id -> teamMode from its own snapshot (preserves isRoot for child sessions)
  const sessionMode = new Map()
  // requested session id -> optimistic { enabled, at } while a toggle is in flight / awaiting fresh snapshot
  const modeOverride = new Map()
  const modeBusy = new Set()
  // normalized directory -> local draft { enabled, token, at }
  const draftMode = new Map()
  const draftBusy = new Set()
  // normalized directory -> in-flight setDraftTeamMode / clear promise
  const draftInflight = new Map()
  // normalized directory -> departure queued while an RPC was in flight
  const pendingDepartures = new Map()
  let draftSeq = 0
  let modeSeq = 0
  // per-window draft composer environment observed by the toolbar slot
  const lastDraftEnv = { active: false, directory: "", knownIDs: new Set() }
  // any member / requested session id -> root session id
  const alias = new Map()
  // session ids that were rendered recently (session id -> last seen ms)
  const wanted = new Map()
  const inflight = new Map()
  const lastFetch = new Map()
  // root session id -> mutation method currently running
  const pending = new Map()
  // root/session + section id -> expanded boolean (defaults to collapsed)
  const sectionExpanded = new Map()
  // root/session + activity key -> expanded boolean (defaults to collapsed)
  const activityBodyExpanded = new Map()
  // sectionSessionID + group key -> collapsed boolean (defaults to expanded)
  const activityGroupCollapsed = new Map()
  // root session id -> { stamp, at } deletion tombstone; rejects stale snapshots
  const deletedTeamAt = new Map()
  let monotonicStamp = 0
  const loggedErrors = new Set()

  const settingsState = {
    loaded: false,
    loading: false,
    saving: false,
    dirty: false,
    data: null,
    error: "",
    editSeq: 0,
    loadSeq: 0,
    reloadPending: false,
  }

  let activeRootKey = null
  let boardPinnedRoot = null
  const boardStatusFilters = new Map()
  const BOARD_PANEL_DEFAULT_WIDTH = 720
  let lastListTeams = 0
  let listTeamsInflight = false
  let pendingForceRefresh = false

  function logOnce(key, message) {
    if (loggedErrors.has(key)) return
    loggedErrors.add(key)
    try {
      console.warn("[agent-team][gui]", key, message)
    } catch (_) {
      // ignore
    }
  }

  function nextMonotonicStamp() {
    const now = Date.now()
    monotonicStamp = now > monotonicStamp ? now : monotonicStamp + 1
    return monotonicStamp
  }

  function markWanted(sessionID) {
    if (!sessionID) return
    wanted.set(sessionID, Date.now())
  }

  function sessionDirectory(sessionID) {
    try {
      if (sessionID) {
        const session = Sessions.Get(sessionID)
        if (session?.directory) return session.directory
      }
    } catch (_) {
      // ignore
    }
    try {
      const routed = Sessions.Routed()
      if (routed?.directory) return routed.directory
    } catch (_) {
      // ignore
    }
    return ""
  }

  // The RPC wire contract expects { input: ... } and returns { output: ... }. Use
  // RequestAsync with that envelope (same pattern as the bundled goal plugin) and unwrap
  // the response payload.
  async function rpcCall(method, input, opts = {}) {
    const directory = opts.directory || sessionDirectory(opts.sessionID || "")
    const query = directory ? `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : ""
    const res = await Server.RequestAsync(
      "POST",
      `/api/rpc/agent-team/${Server.EncodeUri(method)}${query}`,
      { input: input || {} },
      { timeout: opts.timeout || 15 },
    )
    if (!res || !res.ok) {
      return { ok: false, error: res?.error || res?.text || `HTTP ${res?.status || "?"}`, status: res?.status || 0 }
    }
    const json = res.json
    let output = json
    if (json && typeof json === "object") {
      if (Object.prototype.hasOwnProperty.call(json, "output")) output = json.output
      else if (json.data && typeof json.data === "object" && Object.prototype.hasOwnProperty.call(json.data, "output")) {
        output = json.data.output
      }
    }
    if (output === undefined || output === null) return { ok: false, error: "服务器返回空响应" }
    return { ok: true, data: output }
  }

  function rootFor(sessionID) {
    return alias.get(sessionID) || sessionID
  }

  function scheduleFetch(sessionID, force = false) {
    if (!sessionID) return
    markWanted(sessionID)
    if (inflight.has(sessionID)) return
    const last = lastFetch.get(sessionID) || 0
    if (!force && Date.now() - last < 600) return
    task.spawn(async () => {
      const applied = await refreshSession(sessionID, force)
      if (applied) changed.Fire()
    })
  }

  function refreshSession(sessionID, force = false) {
    if (!sessionID) return Promise.resolve(false)
    const running = inflight.get(sessionID)
    if (running) return running
    const last = lastFetch.get(sessionID) || 0
    if (!force && Date.now() - last < 600) return Promise.resolve(false)
    lastFetch.set(sessionID, Date.now())
    const requestStartedAt = nextMonotonicStamp()
    const settingsEditSeqAtRequest = settingsState.editSeq
    const loadSeqAtRequest = settingsState.loadSeq
    const promise = (async () => {
      try {
        const res = await rpcCall("snapshot", { sessionID }, { sessionID, timeout: 15 })
        if (!res.ok) {
          logOnce(sessionID, res.error || "snapshot 请求失败")
          return false
        }
        const data = res.data
        if (!data || data.ok === false || Array.isArray(data)) {
          logOnce(sessionID, data?.error || "snapshot 返回无效数据")
          return false
        }
        loggedErrors.delete(sessionID)
        return applySnapshot(sessionID, data, settingsEditSeqAtRequest, loadSeqAtRequest, requestStartedAt)
      } catch (error) {
        logOnce(sessionID, String(error?.message || error))
        return false
      } finally {
        inflight.delete(sessionID)
      }
    })()
    inflight.set(sessionID, promise)
    return promise
  }

  function applySettingsFromSnapshot(settings, editSeqAtRequest, loadSeqAtRequest = settingsState.loadSeq) {
    if (!settings) return
    // 设置只做首次初始化；后续更新统一走 loadSettings(true) 或保存响应，避免旧 snapshot 覆盖新值。
    if (settingsState.loaded) return
    if (settingsState.saving || settingsState.dirty) return
    if (settingsState.editSeq !== editSeqAtRequest) return
    settingsState.data = normalizeGuiSettings(settings)
    settingsState.loaded = true
    settingsState.error = ""
    // 让在本次 snapshot 请求之前发出的 getSettings 响应失效；若 snapshot 请求之后又发起了新的 force reload，则保留它。
    if (settingsState.loadSeq === loadSeqAtRequest) {
      settingsState.loadSeq += 1
      settingsState.loading = false
    }
  }

  function recordTeamMode(sessionID, mode) {
    if (!sessionID || !mode || typeof mode !== "object") return
    const previous = sessionMode.get(sessionID)
    if (previous?.enabled !== mode.enabled || previous?.isRoot !== mode.isRoot || previous?.rootSessionID !== mode.rootSessionID) {
      modeSeq += 1
    }
    const override = modeOverride.get(sessionID)
    sessionMode.set(sessionID, mode)
    if (override && override.enabled === Boolean(mode.enabled) && Date.now() - override.at < 10000) {
      modeOverride.delete(sessionID)
    }
  }

  function applySnapshot(
    requestSessionID,
    data,
    settingsEditSeqAtRequest = settingsState.editSeq,
    loadSeqAtRequest = settingsState.loadSeq,
    requestStartedAt = nextMonotonicStamp(),
  ) {
    const team = data.team
    if (team && typeof team === "object") {
      const rootKey = team.rootSessionID || requestSessionID
      const tombstone = deletedTeamAt.get(rootKey)
      if (tombstone && requestStartedAt <= tombstone.stamp) {
        // 丢弃删除前/上一接受版本之前发起的旧快照，防止成员会话旧快照复活旧团队。
        return false
      }
      for (const member of team.members || []) {
        if (member?.sessionID) alias.set(member.sessionID, rootKey)
      }
      if (rootKey !== requestSessionID) {
        alias.set(requestSessionID, rootKey)
        const stray = teamCache.get(requestSessionID)
        if (stray?.data?.team && (stray.data.team.rootSessionID || requestSessionID) === rootKey) {
          teamCache.delete(requestSessionID)
        }
      }
      const previous = teamCache.get(rootKey)
      const previousTeam = previous?.data?.team
      if (previousTeam && (Number(team.revision) || 0) < (Number(previousTeam.revision) || 0)) {
        return false
      }
      recordTeamMode(requestSessionID, data.teamMode)
      teamCache.set(rootKey, { key: rootKey, data, at: Date.now() })
      if (tombstone) {
        // 墓碑保留为 per-root 单调接受版本；后续更早发起的快照都会被丢弃。
        deletedTeamAt.set(rootKey, { stamp: requestStartedAt, at: tombstone.at || Date.now() })
      }
      activeRootKey = rootKey
      applySettingsFromSnapshot(data.settings, settingsEditSeqAtRequest, loadSeqAtRequest)
      return true
    }
    const aliasRoot = alias.get(requestSessionID) || requestSessionID
    const tombstone = deletedTeamAt.get(requestSessionID) || deletedTeamAt.get(aliasRoot)
    const previous = teamCache.get(requestSessionID)
    if (previous?.data?.team) {
      if (!tombstone) return false
      if (requestStartedAt <= tombstone.stamp) return false
    }
    recordTeamMode(requestSessionID, data.teamMode)
    teamCache.set(requestSessionID, { key: requestSessionID, data, at: Date.now() })
    applySettingsFromSnapshot(data.settings, settingsEditSeqAtRequest, loadSeqAtRequest)
    return true
  }

  function applyTeam(team, sessionID) {
    if (!team || typeof team !== "object") return
    const rootKey = team.rootSessionID || sessionID
    if (sessionID) alias.set(sessionID, rootKey)
    for (const member of team.members || []) {
      if (member?.sessionID) alias.set(member.sessionID, rootKey)
    }
    const previous = teamCache.get(rootKey)
    const previousTeam = previous?.data?.team
    if (previousTeam && (Number(team.revision) || 0) < (Number(previousTeam.revision) || 0)) return
    const base = previous?.data || {
      ok: true,
      team: null,
      settings: settingsState.data || null,
      now: Date.now(),
      templates: [],
      roles: [],
    }
    teamCache.set(rootKey, {
      key: rootKey,
      data: { ...base, team, now: Date.now() },
      at: Date.now(),
    })
    activeRootKey = rootKey
  }

  function getEntry(sessionID) {
    if (!sessionID) return null
    markWanted(sessionID)
    const direct = teamCache.get(sessionID)
    if (direct) {
      if (direct.data?.team) activeRootKey = direct.data.team.rootSessionID || sessionID
      return direct
    }
    const root = alias.get(sessionID)
    if (root) {
      const entry = teamCache.get(root)
      if (entry) {
        if (entry.data?.team) activeRootKey = entry.data.team.rootSessionID || root
        return entry
      }
    }
    scheduleFetch(sessionID, false)
    return null
  }

  function refreshTeamsDirectory(force = false) {
    if (listTeamsInflight) {
      // 强制刷新抵达时若已有在途请求，标记补刷，避免被 3s 节流吞掉。
      if (force) pendingForceRefresh = true
      return
    }
    if (!force && Date.now() - lastListTeams < 3000) return
    lastListTeams = Date.now()
    listTeamsInflight = true
    const settingsEditSeqAtRequest = settingsState.editSeq
    const loadSeqAtRequest = settingsState.loadSeq
    task.spawn(async () => {
      try {
        const res = await rpcCall("listTeams", {}, { timeout: 10 })
        const json = res.ok ? res.data : null
        if (!json || json.ok === false || !Array.isArray(json.teams)) {
          logOnce("listTeams", !res.ok ? res.error || "listTeams 请求失败" : json?.error || "listTeams 返回无效数据")
          return
        }
        applySettingsFromSnapshot(json.settings, settingsEditSeqAtRequest, loadSeqAtRequest)
        for (const item of json.teams) {
          if (!item?.rootSessionID) continue
          alias.set(item.rootSessionID, item.rootSessionID)
          if (!teamCache.get(item.rootSessionID)) scheduleFetch(item.rootSessionID, true)
        }
        // 侧栏摘要做 diff：相同数据不重复 Fire，避免按帧重绘与重复 Toast。
        const teams = json.teams.filter((item) => item && typeof item === "object" && item.id)
        const signature = teamsSummarySignature(teams)
        if (signature !== sidebarTeamsState.signature) {
          sidebarTeamsState.list = teams
          sidebarTeamsState.signature = signature
          checkApprovalToasts(teams)
          checkAcceptanceToasts(teams)
          changed.Fire()
        }
      } catch (error) {
        logOnce("listTeams", String(error?.message || error))
      } finally {
        listTeamsInflight = false
        if (pendingForceRefresh) {
          pendingForceRefresh = false
          refreshTeamsDirectory(true)
        }
      }
    })
  }

  function openSession(sessionID) {
    if (!sessionID) return
    let server
    try {
      server = Sessions.Get(sessionID)?.serverId
    } catch (_) {
      // ignore
    }
    Tabs.Open({ sessionId: sessionID, server, focus: true })
  }

  function openBoard(sessionID) {
    const sid = sessionID || Sessions.Routed()?.id || activeRootKey
    if (!sid) return
    Layout.OpenPanel("team-board", { sessionId: sid, mode: "open" })
    scheduleFetch(sid, true)
  }

  function togglePanel(sessionID) {
    if (!sessionID) return
    Layout.TogglePanel("team", { sessionId: sessionID })
    scheduleFetch(sessionID, true)
  }

  // 只打开团队面板，不切换当前消息/会话（侧栏点击团队入口不再跳进聊天）。
  function openTeamPanel(sessionID) {
    if (!sessionID) return
    try {
      Layout.OpenPanel("team", { sessionId: sessionID, mode: "open" })
    } catch (_) {
      openSession(sessionID)
    }
    scheduleFetch(sessionID, true)
  }

  // 左侧栏提醒区点击：待验收/待处理先切到该团队根会话再打开团队面板（直接看到最终报告/审批入口）；
  // 进行中只打开团队面板，不打断当前聊天。
  function openTeamFromReminder(item) {
    if (!item) return
    const root = item.rootSessionID || item.teamID
    if (!root) return
    if (item.kind === "acceptance" || item.kind === "attention") {
      openSession(root)
      openTeamPanel(root)
      return
    }
    openTeamPanel(root)
  }

  let teamPanelContribution = null
  let settingsContribution = null

  // 面板里用完整团队对象补齐侧栏摘要所需的 needs 字段。
  function teamSummaryForWall(team) {
    const tasks = Array.isArray(team?.tasks) ? team.tasks : []
    const gates = tasks
      .filter((task) => task && task.requiresApproval && !task.gateApproved && task.status !== "done" && task.status !== "cancelled")
      .map((task) => ({ taskID: task.id, title: task.title, role: task.role }))
    const terminal = team?.status === "completed" || team?.status === "cancelled"
    return {
      ...team,
      needs: {
        awaitingPlan: !terminal && team?.planStatus === "awaiting_approval",
        pendingGates: gates,
        awaitingAcceptance: team?.status === "awaiting_acceptance",
        blocked: team?.status === "blocked",
        dispatchPaused: Boolean(team?.dispatchPaused),
      },
    }
  }

  // ---------- mutations ----------

  async function runAction(sessionID, method, extra, opts = {}) {
    if (!sessionID) return false
    const root = rootFor(sessionID)
    if (pending.has(root)) return false
    pending.set(root, method)
    changed.Fire()
    let succeeded = false
    try {
      const res = await rpcCall(method, { sessionID, ...(extra || {}) }, { sessionID, timeout: 30 })
      if (!res.ok) {
        const message = res.error || "服务器请求失败"
        if (opts.onFailure) opts.onFailure(message, null)
        else Toast.Error("团队操作失败", message)
        return false
      }
      const json = res.data
      if (json && json.ok === false) {
        if (json.team) applyTeam(json.team, sessionID)
        const message = json.error || "操作被拒绝"
        if (opts.onFailure) opts.onFailure(message, json)
        else Toast.Error(opts.failTitle || "团队操作未完成", message)
        return false
      }
      if (json?.team) applyTeam(json.team, sessionID)
      succeeded = true
      const successText =
        opts.success ||
        (json?.cleanupPending
          ? json?.message || json?.warning || "团队已标记删除，清理将在后续自动重试"
          : json?.message) ||
        "操作成功"
      Toast.Success(opts.title || "智能体团队", successText)
      return true
    } catch (error) {
      const message = String(error?.message || error)
      if (opts.onFailure) opts.onFailure(message, null)
      else Toast.Error("团队操作失败", message)
      return false
    } finally {
      pending.delete(root)
      changed.Fire()
      if (!(opts.skipRefresh && succeeded)) scheduleFetch(sessionID, true)
      // 审批/退回/门禁/验收等会改变 needs 摘要：动作完成后强制补刷侧栏，避免计数滞后。
      if (succeeded && (
        method === "approvePlan" ||
        method === "rejectPlan" ||
        method === "approveTaskGate" ||
        method === "acceptFinal" ||
        method === "finalize"
      )) refreshTeamsDirectory(true)
    }
  }

  // ---------- team mode toggle ----------

  // 与服务端 normalizeDirKey 对齐的浏览器端规范化（node:path.resolve 等价 POSIX 逻辑；符号链接由服务端返回目录兜底）
  function draftDirKey(directory) {
    let raw = String(directory || "").trim()
    if (!raw) return ""
    if (!raw.startsWith("/")) {
      try {
        const base = sessionDirectory("").replace(/\/+$/, "")
        if (base.startsWith("/")) raw = `${base}/${raw}`
      } catch (_) {
        // ignore
      }
    }
    const parts = []
    for (const seg of raw.split("/")) {
      if (!seg || seg === ".") continue
      if (seg === "..") {
        parts.pop()
        continue
      }
      parts.push(seg)
    }
    return `/${parts.join("/")}`
  }

  function sessionInfo(sessionID) {
    try {
      return Sessions.Get(sessionID) || null
    } catch (_) {
      return null
    }
  }

  function sessionCreatedMs(sessionID) {
    const value = Number(sessionInfo(sessionID)?.created)
    return Number.isFinite(value) && value > 0 ? value : NaN
  }

  function isChildSession(sessionID) {
    const info = sessionInfo(sessionID)
    return Boolean(info?.parentId || info?.parentID)
  }

  function knownSessionIDs(directory) {
    const ids = new Set()
    let list = []
    try {
      list = Sessions.List({ server: "*", directory }) || []
    } catch (_) {
      try {
        list = Sessions.List() || []
      } catch (_) {
        list = []
      }
    }
    for (const item of list) {
      if (item?.id) ids.add(item.id)
    }
    return ids
  }

  function readSessionTeamMode(sessionID) {
    const entry = getEntry(sessionID)
    const mode = sessionMode.get(sessionID) || entry?.data?.teamMode
    let override = modeOverride.get(sessionID)
    if (override && Date.now() - override.at >= 10000) {
      modeOverride.delete(sessionID)
      override = undefined
    }
    const enabled = override ? override.enabled : mode?.enabled !== false
    // 子会话在首帧快照到达前即隐藏开关（SDK Session.parentId）；根会话加载前默认开启。
    let isRoot = !isChildSession(sessionID)
    if (mode) {
      isRoot = isRoot && mode.isRoot !== false && (!mode.rootSessionID || mode.rootSessionID === sessionID)
    }
    return { enabled, isRoot, loaded: Boolean(mode), busy: modeBusy.has(sessionID) }
  }

  function readDraftTeamMode(directory) {
    const state = draftMode.get(draftDirKey(directory))
    return { enabled: state?.enabled !== false, token: state?.token || "", busy: draftBusy.has(draftDirKey(directory)) }
  }

  function dropLocalDraft(dir) {
    if (!draftMode.has(dir)) return
    draftMode.delete(dir)
    draftSeq += 1
    kickRepaint()
  }

  function runPendingDeparture(dir) {
    const pending = pendingDepartures.get(dir)
    if (!pending) return
    pendingDepartures.delete(dir)
    scheduleDraftDeparture(dir, pending.sessionID, pending.knownIDs)
  }

  async function clearServerDraft(dir, token) {
    draftBusy.add(dir)
    draftSeq += 1
    kickRepaint()
    let promise
    promise = (async () => {
      try {
        if (token) {
          await rpcCall("setDraftTeamMode", { directory: dir, enabled: true, token }, { directory: dir, timeout: 10 })
        }
      } catch (_) {
        // 清除失败也只丢弃本地缓存；服务端草稿会在 TTL 内失效或由重新开启覆盖
      } finally {
        draftBusy.delete(dir)
        if (draftInflight.get(dir) === promise) draftInflight.delete(dir)
        dropLocalDraft(dir)
        runPendingDeparture(dir)
      }
    })()
    draftInflight.set(dir, promise)
    return promise
  }

  function isSubmittedNewRoot(sessionID, dir, draftAt, knownIDs) {
    if (!sessionID || isChildSession(sessionID)) return false
    const info = sessionInfo(sessionID)
    const created = Number(info?.created)
    const createdAfterDraft = Number.isFinite(created) && created > 0 && created > draftAt
    if (info?.directory && draftDirKey(info.directory) !== dir) return false
    const hasKnownSet = Boolean(knownIDs && knownIDs.size > 0)
    if (!hasKnownSet) return createdAfterDraft
    if (knownIDs.has(sessionID)) return createdAfterDraft
    return createdAfterDraft || !Number.isFinite(created)
  }

  function scheduleDraftDeparture(dir, nextSessionID = "", knownIDs = null) {
    if (draftInflight.has(dir) || draftBusy.has(dir)) {
      pendingDepartures.set(dir, { sessionID: nextSessionID, knownIDs })
      return
    }
    task.spawn(async () => {
      const state = draftMode.get(dir)
      if (!state) return
      if (state.enabled !== false || !state.token) {
        dropLocalDraft(dir)
        return
      }
      // 草稿提交创建的新根会话：绝不抢在 context hook 前删除服务端草稿，让 hook 认领；只清本地缓存。
      if (nextSessionID && isSubmittedNewRoot(nextSessionID, dir, state.at, knownIDs)) {
        dropLocalDraft(dir)
        return
      }
      await clearServerDraft(dir, state.token)
    })
  }

  function scheduleDraftSweep(currentDirectory) {
    const current = draftDirKey(currentDirectory)
    task.spawn(async () => {
      for (const [dir, state] of [...draftMode.entries()]) {
        if (!state || state.enabled !== false || !state.token) {
          draftMode.delete(dir)
          draftSeq += 1
          kickRepaint()
          continue
        }
        if (current && dir !== current) scheduleDraftDeparture(dir, "")
      }
    })
  }

  async function toggleRootTeamMode(sessionID, enabled) {
    if (!sessionID || modeBusy.has(sessionID)) return
    if (!readSessionTeamMode(sessionID).isRoot) return
    modeBusy.add(sessionID)
    modeOverride.set(sessionID, { enabled, at: Date.now() })
    modeSeq += 1
    kickRepaint()
    try {
      const res = await rpcCall("setTeamMode", { sessionID, enabled }, { sessionID, timeout: 20 })
      const data = res.ok ? res.data : null
      if (!res.ok || !data || data.ok === false) {
        throw new Error(data?.error || res.error || "团队模式切换失败")
      }
      // 保留乐观值直到新快照确认，避免切换前已发出的旧快照短暂回弹。
      sessionMode.set(
        sessionID,
        data.teamMode && typeof data.teamMode === "object"
          ? data.teamMode
          : { enabled, explicit: true, rootSessionID: sessionID, isRoot: true, defaultEnabled: true },
      )
      Toast.Success("团队模式", data.message || (enabled ? "已开启会话团队模式" : "已关闭会话团队模式"))
      modeSeq += 1
      kickRepaint()
      scheduleFetch(sessionID, true)
    } catch (error) {
      modeOverride.delete(sessionID)
      modeSeq += 1
      kickRepaint()
      Toast.Error("团队模式切换失败", String(error?.message || error))
    } finally {
      modeBusy.delete(sessionID)
      kickRepaint()
    }
  }

  async function toggleDraftTeamMode(directory, enabled) {
    const dir = draftDirKey(directory)
    if (!dir) {
      Toast.Error("团队模式", "无法确定当前工作目录，无法设置草稿团队模式")
      return
    }
    if (draftBusy.has(dir) || draftInflight.has(dir)) return
    const previous = readDraftTeamMode(dir)
    if (previous.enabled === enabled) return
    draftBusy.add(dir)
    draftMode.set(dir, { enabled, token: previous.token || "", at: Date.now() })
    draftSeq += 1
    kickRepaint()
    let promise
    promise = (async () => {
      try {
        const res = await rpcCall(
          "setDraftTeamMode",
          { directory: dir, enabled, ...(enabled && previous.token ? { token: previous.token } : {}) },
          { directory: dir, timeout: 20 },
        )
        const data = res.ok ? res.data : null
        if (!res.ok || !data || data.ok === false) {
          throw new Error(data?.error || res.error || "设置草稿团队模式失败")
        }
        if (enabled && data.cleared === false && data.reason === "token_mismatch") {
          draftMode.set(dir, {
            enabled: false,
            token: data.draft?.token || previous.token || "",
            at: Date.now(),
          })
          draftSeq += 1
          kickRepaint()
          Toast.Error("团队模式", "其他窗口已更新草稿待生效状态，未能自动清除，请重试")
          return
        }
        const canonical = draftDirKey(data.directory || dir) || dir
        if (canonical !== dir) draftMode.delete(dir)
        draftMode.set(canonical, {
          enabled,
          token: enabled ? "" : data.token || previous.token || "",
          at: Date.now(),
        })
        draftSeq += 1
        kickRepaint()
      } catch (error) {
        draftMode.set(dir, previous)
        draftSeq += 1
        kickRepaint()
        Toast.Error("团队模式切换失败", String(error?.message || error))
      } finally {
        draftBusy.delete(dir)
        if (draftInflight.get(dir) === promise) draftInflight.delete(dir)
        kickRepaint()
        // 若关闭请求在途时已离开草稿/切目录，用刚拿到的 token 补做清除。
        runPendingDeparture(dir)
      }
    })()
    draftInflight.set(dir, promise)
    return promise
  }

  function collectTeamSessionIDs(rootKey, sessionID, team) {
    const ids = new Set()
    if (rootKey) ids.add(rootKey)
    if (sessionID) ids.add(sessionID)
    if (team?.rootSessionID) ids.add(team.rootSessionID)
    for (const member of team?.members || []) {
      if (member?.sessionID) ids.add(member.sessionID)
    }
    for (const task of team?.tasks || []) {
      if (task?.ownerSessionID) ids.add(task.ownerSessionID)
      if (task?.reviewerSessionID) ids.add(task.reviewerSessionID)
    }
    for (const [aliasID, aliasRoot] of alias) {
      if (aliasRoot === rootKey) ids.add(aliasID)
    }
    for (const [key, cached] of teamCache) {
      const cachedTeam = cached?.data?.team
      if (cachedTeam && (cachedTeam.rootSessionID || key) === rootKey) ids.add(key)
    }
    return ids
  }

  function clearDeletedTeamLocal(rootKey, ids, snapshotSource) {
    for (const id of ids) alias.delete(id)
    for (const [key, cached] of [...teamCache.entries()]) {
      const cachedTeam = cached?.data?.team
      if (ids.has(key) || (cachedTeam && ids.has(cachedTeam.rootSessionID))) teamCache.delete(key)
    }
    if (activeRootKey && ids.has(activeRootKey)) activeRootKey = null
    if (boardPinnedRoot && ids.has(boardPinnedRoot)) boardPinnedRoot = null
    teamCache.set(rootKey, {
      key: rootKey,
      data: {
        ok: true,
        team: null,
        settings: settingsState.data || snapshotSource?.data?.settings || null,
        now: Date.now(),
        templates: snapshotSource?.data?.templates || [],
        roles: snapshotSource?.data?.roles || [],
      },
      at: Date.now(),
    })
    changed.Fire()
  }

  async function waitForTeamInflight(ids) {
    for (;;) {
      const running = []
      for (const id of ids) {
        const promise = inflight.get(id)
        if (promise) running.push(promise)
      }
      if (!running.length) return
      await Promise.allSettled(running)
    }
  }

  function forgetDeletedTeam(sessionID) {
    if (!sessionID) return
    const rootKey = alias.get(sessionID) || rootFor(sessionID)
    const entry = teamCache.get(rootKey) || teamCache.get(sessionID)
    let oldTeam = entry?.data?.team
    if (!oldTeam) {
      for (const cached of teamCache.values()) {
        const cachedTeam = cached?.data?.team
        if (cachedTeam && (cachedTeam.rootSessionID || cached?.key) === rootKey) {
          oldTeam = cachedTeam
          break
        }
      }
    }
    const existingTombstone = deletedTeamAt.get(rootKey)
    if (existingTombstone && !oldTeam) return
    const tombstone = { stamp: nextMonotonicStamp(), at: Date.now() }
    deletedTeamAt.set(rootKey, tombstone)
    const ids = collectTeamSessionIDs(rootKey, sessionID, oldTeam)
    const clear = () => clearDeletedTeamLocal(rootKey, ids, entry)
    clear()
    task.spawn(async () => {
      await waitForTeamInflight(ids)
      if (deletedTeamAt.get(rootKey)?.stamp !== tombstone.stamp) return
      clear()
      lastFetch.delete(sessionID)
      lastFetch.delete(rootKey)
      await refreshSession(rootKey, true)
      changed.Fire()
    })
  }

  function flowApprovePlan(sessionID, expectedRevision) {
    task.spawn(() =>
      runAction(sessionID, "approvePlan", { expectedRevision }, { success: "计划已批准，团队开始执行" }),
    )
  }

  function flowRejectPlan(sessionID) {
    task.spawn(async () => {
      const reason = await Dialog.PromptAsync({
        title: "退回计划",
        body: "说明需要修改的地方，负责人会收到反馈并修订计划后重新提交。",
        placeholder: "例如：把前端拆成样式与交互两个任务，并补充回归测试…",
        confirmLabel: "退回修改",
        cancelLabel: "取消",
      })
      if (reason === null) return
      await runAction(
        sessionID,
        "rejectPlan",
        { reason: String(reason).trim() || "需要调整计划" },
        { success: "计划已退回，等待负责人修订" },
      )
    })
  }

  function flowApproveGate(sessionID, taskID) {
    task.spawn(() =>
      runAction(
        sessionID,
        "approveTaskGate",
        { taskID },
        { success: `已批准高风险任务 #${taskID}，将按并发上限派发` },
      ),
    )
  }

  function flowRetryTask(sessionID, taskID) {
    task.spawn(() =>
      runAction(sessionID, "retryTask", { taskID }, { success: `已重试任务 #${taskID}` }),
    )
  }

  function flowAcceptFinal(sessionID) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: "接受最终交付？",
        body: "接受后团队将标记为已完成，不能再追加任务。",
        confirmLabel: "接受交付",
        cancelLabel: "再看看",
      })
      if (!ok) return
      await runAction(sessionID, "acceptFinal", {}, { success: "已接受交付，团队完成" })
    })
  }

  function flowRejectFinal(sessionID) {
    task.spawn(async () => {
      const reason = await Dialog.PromptAsync({
        title: "退回最终报告",
        body: "说明未满足的验收点或需要补充的内容，负责人会收到反馈并处理。",
        placeholder: "例如：缺少视觉回归对比证据，请补充后重新提交…",
        confirmLabel: "退回返工",
        cancelLabel: "取消",
      })
      if (reason === null) return
      await runAction(
        sessionID,
        "rejectFinal",
        { reason: String(reason).trim() || "交付未满足验收标准" },
        { success: "最终报告已退回，负责人将收到反馈" },
      )
    })
  }

  function flowCancelTeam(sessionID) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: "取消团队？",
        body: "取消后将停止派发后续任务，成员会话会被中断但历史保留。并行任务保存在 worktree 的未合并改动会保留，分支不会自动删除。",
        confirmLabel: "取消团队",
        cancelLabel: "保留团队",
        destructive: true,
      })
      if (!ok) return
      await runAction(
        sessionID,
        "cancelTeam",
        { reason: "人类取消团队" },
        { success: "团队已取消" },
      )
    })
  }

  function flowNudgeLead(sessionID) {
    task.spawn(() => runAction(sessionID, "nudgeLead", { reason: "" }, { success: "已提醒负责人" }))
  }

  function flowDispatchNow(sessionID) {
    task.spawn(() => runAction(sessionID, "dispatchNow", {}, { success: "已派发就绪任务" }))
  }

  function flowRetryApply(sessionID) {
    task.spawn(() => runAction(sessionID, "retryApply", {}, { success: "已重试回写工作区" }))
  }

  function flowPauseTeam(sessionID, expectedRevision) {
    task.spawn(async () => {
      const reason = await Dialog.PromptAsync({
        title: "暂停派发？",
        body: "暂停后不再派发新阶段任务；在途成员、审批、提交、最终验收与回写仍可继续。可稍后恢复派发。",
        placeholder: "可选：填写暂停原因，例如等待人工确认方向…",
        confirmLabel: "暂停派发",
        cancelLabel: "取消",
      })
      if (reason === null) return
      await runAction(sessionID, "pauseTeam", { reason: String(reason).trim(), expectedRevision }, { title: "暂停派发" })
    })
  }

  function flowResumeTeam(sessionID, expectedRevision) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: "恢复派发？",
        body: "恢复后将重新允许派发新阶段任务；若自动派发开启且团队执行中，会立即派发就绪任务。",
        confirmLabel: "恢复派发",
        cancelLabel: "取消",
      })
      if (!ok) return
      await runAction(sessionID, "resumeTeam", { expectedRevision }, { title: "恢复派发" })
    })
  }

  function flowEditTask(sessionID, taskID, taskItem, expectedRevision) {
    task.spawn(async () => {
      const raw = await Dialog.PromptAsync({
        title: `编辑任务 #${taskID}`,
        body: "输入 JSON patch（对象，仅包含要修改的字段）。允许字段：title、description、acceptanceCriteria、requiredEvidence、writeScopes、role、reviewerRole、risk、requiresApproval、maxRetries、blockedBy。仅尚未派发且无执行历史的 pending 任务可编辑。",
        placeholder: `例如：{"title":"修正后的标题","blockedBy":["t1"]}`,
        confirmLabel: "应用修改",
        cancelLabel: "取消",
      })
      if (raw === null) return
      const text = String(raw).trim()
      if (!text) {
        Toast.Error("编辑任务", "patch 不能为空，请输入包含修改字段的 JSON 对象")
        return
      }
      let patch
      try {
        patch = JSON.parse(text)
      } catch (_) {
        Toast.Error("编辑任务", "JSON 格式无效，请检查后重试")
        return
      }
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        Toast.Error("编辑任务", "patch 必须是一个 JSON 对象")
        return
      }
      if (!Object.keys(patch).length) {
        Toast.Error("编辑任务", "请至少提供一个要修改的字段")
        return
      }
      await runAction(
        sessionID,
        "editTask",
        { taskID, patch, reason: "人类编辑任务", expectedRevision },
        { title: "编辑任务" },
      )
    })
  }

  function flowCancelTask(sessionID, taskID, taskItem, expectedRevision) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: `取消任务 #${taskID}？`,
        body: `将取消「${taskItem?.title || `#${taskID}`}」并退休其实现者/审查者成员。如果存在未完成下游任务会一并取消；若存在已完成下游任务会被拒绝。此操作不可撤销。`,
        confirmLabel: "取消任务",
        cancelLabel: "保留任务",
        destructive: true,
      })
      if (!ok) return
      await runAction(
        sessionID,
        "cancelTask",
        { taskID, reason: "人类取消任务", cascade: true, expectedRevision },
        { title: "取消任务" },
      )
    })
  }

  function reassignOptionRow(view, node) {
    const active = node.selected
    return ui.option(
      {
        key: node.key,
        label: `${node.name} ${node.id}${node.isCurrent ? " 当前" : ""}${active ? " 已选中" : ""}`,
        help: node.hat,
        cursor: "pointer",
        direction: "row",
        align: "center",
        justify: "start",
        w: "full",
        gap: 10,
        px: 9,
        py: 8,
        radius: 6,
        selected: active,
        fill: active ? "accent-subtle" : undefined,
        border: active ? "accent" : undefined,
        hover: "surface-hover",
        onPress: view.Handler(() => {
          reassignState.selected = node.value
          reassignRefreshView()
        }),
      },
      [
        ui.box(
          {
            key: "radio",
            w: 14,
            h: 14,
            radius: 7,
            shrink: false,
            center: true,
            fill: active ? "accent" : undefined,
            border: active ? "accent" : "border-strong",
          },
          [active ? ui.icon("check-small", { size: 9, color: "text-on-accent" }) : null],
        ),
        ui.col({ key: "body", gap: 2, grow: 1, shrink: true, align: "start" }, [
          ui.row({ key: "head", gap: 6, align: "center", wrap: true }, [
            ui.text(node.name, { key: "name", size: 12.5, weight: "medium", color: "text-strong", truncate: true, shrink: true }),
            ui.text(node.id, { key: "id", size: 10.5, mono: true, color: "text-weak", noWrap: true }),
            ...(node.isCurrent ? [ui.badge({ key: "current", text: "当前", variant: "accent" })] : []),
          ]),
          ui.text(node.hat, { key: "hat", size: 11.5, color: "text-weak", truncate: true, wrap: false }),
        ]),
      ],
    )
  }

  function renderReassignDialog(view, props) {
    const spec = reassignState.spec || props?.data || null
    if (!spec) return null
    const query = reassignState.query
    const q = query.trim().toLowerCase()
    const selected = reassignState.selected
    const version = `reassign:${reassignState.seq}:${spec.taskID}:${spec.seat}:${q}:${selected}:${reassignEditor?.Version?.() ?? 0}`
    return view.Memo("team-reassign-dialog", version, () => {
      const current = spec.options.find((item) => item.value === spec.currentRole) || {
        value: spec.currentRole,
        name: spec.currentRole,
        hat: "",
      }
      const selectedOption = selected ? spec.options.find((item) => item.value === selected) : null
      const summaryRole = selectedOption
        ? `${selectedOption.name}（${selectedOption.value}）`
        : `${current.name}（${current.value}）`
      const keepVisible = !q || "保持当前角色".includes(q)
      const visibleRoles = q
        ? spec.options.filter((item) =>
            item.name.toLowerCase().includes(q) ||
            item.value.toLowerCase().includes(q) ||
            item.hat.toLowerCase().includes(q),
          )
        : spec.options
      const rows = []
      if (keepVisible) {
        rows.push(reassignOptionRow(view, {
          key: "reassign-option:keep",
          value: "",
          name: "保持当前角色",
          id: spec.currentRole,
          hat: "不改变角色，仅重新派发新席位",
          isCurrent: true,
          selected: selected === "",
        }))
        if (visibleRoles.length) {
          rows.push(ui.box({ key: "reassign-sep", w: "full", h: 1, fill: "border-weak", mx: 5, my: 4 }))
        }
      }
      for (const option of visibleRoles) {
        rows.push(reassignOptionRow(view, {
          key: `reassign-option:${option.value}`,
          value: option.value,
          name: option.name,
          id: option.value,
          hat: option.hat,
          isCurrent: option.value === spec.currentRole,
          selected: selected === option.value,
        }))
      }
      if (!rows.length) {
        rows.push(ui.text("没有匹配的角色", {
          key: "reassign-empty",
          size: 12,
          color: "text-weaker",
          w: "full",
          textAlign: "center",
          py: 18,
        }))
      }
      return ui.col({ key: "reassign-dialog", gap: 0, w: "full" }, [
        ui.col({ key: "reassign-head", gap: 6, px: 16, pt: 14, pb: 10 }, [
          ui.row({ key: "title-row", gap: 8, align: "center" }, [
            ui.text(`改派${spec.seatLabel}`, { key: "title", size: 15, weight: "medium", color: "text-strong" }),
            ui.box({ key: "fill", grow: 1 }),
            ui.box(
              { key: "task-chip", px: 6, py: 1, radius: 5, border: "border-base", fill: "surface-1", shrink: false },
              [ui.text(`#${spec.taskID}`, { size: 10.5, mono: true, color: "text-weak", noWrap: true })],
            ),
          ]),
          ui.row({ key: "context", gap: 6, align: "center", wrap: true }, [
            ui.text("当前角色", { key: "context-label", size: 12, color: "text-weak" }),
            ui.box(
              { key: "role-tag", gap: 5, align: "center", px: 6, py: 1, radius: 5, border: "border-weak", fill: "surface-1" },
              [
                ui.text(current.name, { key: "current-name", size: 11, weight: "medium", color: "text-strong", noWrap: true }),
                ui.text(current.value, { key: "current-id", size: 10, mono: true, color: "text-weak", noWrap: true }),
              ],
            ),
            ui.text(`· ${spec.retireText}`, { key: "retire", size: 12, color: "text-weak" }),
          ]),
          ui.text("选择一个新角色，或保持当前角色仅重新派发新席位。", { key: "desc", size: 12, color: "text-weak" }),
        ]),
        ui.box({ key: "reassign-search-wrap", px: 16, pb: 10 }, [
          reassignEditor
            ? ui.field({
                key: "reassign-search",
                editor: reassignEditor,
                icon: "magnifying-glass",
                clearable: Boolean(query),
                placeholder: "搜索角色名称或角色 id…",
                size: "small",
                w: "full",
                keys: ["Escape"],
                onSubmit: view.Handler(() => confirmReassign()),
              })
            : null,
        ]),
        ui.listbox({
          key: "reassign-options",
          label: "角色选项",
          mx: 16,
          pad: 4,
          gap: 2,
          maxH: 300,
          scrollY: true,
          border: "border-weak",
          radius: 8,
          fill: "bg-base",
        }, rows),
        ui.row({ key: "reassign-foot", px: 16, pt: 12, pb: 14, gap: 10, align: "center" }, [
          ui.col({ key: "summary", gap: 2, grow: 1, shrink: true }, [
            ui.row({ key: "summary-line", gap: 4, align: "center", wrap: true }, [
              ui.text("将改派为 ", { key: "summary-prefix", size: 11, color: "text-weaker" }),
              ui.text(summaryRole, { key: "summary-role", size: 11, weight: "medium", color: "text-base", truncate: true }),
            ]),
            ui.text("改派后旧席位会退休，新成员将收到任务提示。", { key: "summary-note", size: 11, color: "text-weaker", truncate: true }),
          ]),
          ui.row({ key: "actions", gap: 8, align: "center", shrink: false }, [
            ui.button({
              key: "reassign-cancel",
              text: "取消",
              variant: "ghost",
              size: "small",
              onPress: view.Handler(() => resolveReassign(null)),
            }),
            ui.button({
              key: "reassign-confirm",
              text: "确认改派",
              variant: "primary",
              size: "small",
              onPress: view.Handler(() => confirmReassign()),
            }),
          ]),
        ]),
      ])
    })
  }

  function flowReassignTask(sessionID, taskID, seat, taskItem, expectedRevision) {
    task.spawn(async () => {
      const seatLabel = seat === "owner" ? "实现者" : "审查者"
      const currentRole = seat === "owner" ? taskItem?.ownerRole || taskItem?.role || "" : taskItem?.reviewerRole || "review"
      const entry = getEntry(sessionID)
      const teamTemplate = entry?.data?.team?.template || "standard"
      const reviewerRole = taskItem?.reviewerRole || "review"
      const selectable = templateRoleIDs(teamTemplate, entry).filter((roleId) =>
        seat === "owner"
          ? roleCanImplement(roleId, entry) && roleId !== "review" && roleId !== reviewerRole
          : roleCanReview(roleId, entry),
      )
      const options = selectable.map((roleId) => {
        const meta = roleMeta(roleId, entry)
        return { value: roleId, name: meta.label, hat: meta.hat }
      })
      const initialValue = selectable.includes(currentRole) ? currentRole : ""
      const spec = {
        seat,
        seatLabel,
        taskID,
        currentRole,
        retireText: `中断并退休旧${seatLabel}，等待新成员会话派发`,
        title: `改派${seatLabel}`,
        options,
        initial: initialValue,
      }
      const useDialog = Boolean(reassignContribution && typeof Dialog.Open === "function")
      let roleInput
      if (useDialog) {
        roleInput = await selectReassignRole(spec)
      } else {
        const fallbackOptions = [
          { value: "", label: `保持当前角色（${currentRole}）`, description: "不改变角色，仅重新派发新席位" },
          ...options.map((item) => ({ value: item.value, label: `${item.name}（${item.value}）`, description: item.hat })),
        ]
        const fallbackSpec = {
          title: `改派${seatLabel} · #${taskID}`,
          body: `将中断并退休旧${seatLabel}，等待新的成员会话派发。可选择保持当前角色（${currentRole}）或改派为其它角色。`,
          placeholder: "搜索或选择角色",
          value: initialValue,
          options: fallbackOptions,
        }
        roleInput = typeof Dialog.SelectAsync === "function"
          ? await Dialog.SelectAsync(fallbackSpec)
          : await Dialog.PromptAsync({
              title: fallbackSpec.title,
              body: fallbackSpec.body,
              placeholder: `新角色 id（留空保持 ${currentRole}）`,
              confirmLabel: "继续改派",
              cancelLabel: "取消",
            })
      }
      if (roleInput === null || roleInput === undefined) return
      const role = String(roleInput).trim()
      const baseExtra: any = { taskID, seat, reason: "GUI 改派任务", expectedRevision }
      if (role && role !== currentRole) baseExtra.role = role
      const title = seat === "owner" ? "改派实现者" : "改派审查者"
      let failureMessage = ""
      const firstOk = await runAction(
        sessionID,
        "reassignTask",
        { ...baseExtra, discardWip: false },
        {
          title,
          onFailure: (message) => {
            failureMessage = message
          },
        },
      )
      if (firstOk) return
      const needsDiscard = /未提交改动|discardWip/i.test(failureMessage)
      if (!needsDiscard) {
        Toast.Error("改派失败", failureMessage || "当前无法改派任务")
        return
      }
      const discard = await Dialog.ConfirmAsync({
        title: "丢弃旧工作树的未提交改动并改派？",
        body: `${failureMessage}\n确认后将丢弃旧工作树中的未提交改动并继续改派，此操作无法恢复。`,
        confirmLabel: "丢弃并改派",
        cancelLabel: "取消",
        destructive: true,
      })
      if (!discard) return
      await runAction(sessionID, "reassignTask", { ...baseExtra, discardWip: true }, { title })
    })
  }

  function flowCleanupRetained(sessionID) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: "清理保留的工作区？",
        body: "将删除团队保留的 worktree 与分支，并把成员会话移回主目录；未合并的改动会丢失，无法恢复。",
        confirmLabel: "清理工作树",
        cancelLabel: "取消",
        destructive: true,
      })
      if (!ok) return
      await runAction(sessionID, "cleanupRetained", {}, { title: "清理保留工作区" })
    })
  }

  function flowDeleteTeam(sessionID) {
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: "删除团队记录？",
        body: "将删除该团队的持久化记录，团队面板、看板与会话中的任务历史不再显示；删除后可在同一根会话中重新创建团队。",
        confirmLabel: "删除团队记录",
        cancelLabel: "取消",
        destructive: true,
      })
      if (!ok) return
      const done = await runAction(
        sessionID,
        "deleteTeam",
        {},
        { title: "删除团队记录", skipRefresh: true },
      )
      if (!done) return
      forgetDeletedTeam(sessionID)
    })
  }

  // ---------- settings ----------

  function loadSettings(force = false, options = {}) {
    const preserveError = Boolean(options?.preserveError)
    if (settingsState.loaded && !force) return
    if (settingsState.saving) {
      settingsState.reloadPending = true
      return
    }
    if (settingsState.loading && !force) return
    const loadId = ++settingsState.loadSeq
    const editSeqAtRequest = settingsState.editSeq
    settingsState.loading = true
    if (!preserveError) settingsState.error = ""
    task.spawn(async () => {
      let discarded = false
      try {
        const res = await rpcCall("getSettings", {}, { timeout: 10 })
        const json = res.ok ? res.data : null
        if (loadId !== settingsState.loadSeq) return
        if (json && json.ok !== false && json.settings) {
          const canApply =
            settingsState.editSeq === editSeqAtRequest &&
            !settingsState.saving &&
            !settingsState.dirty
          if (canApply) {
            settingsState.data = normalizeGuiSettings(json.settings)
            settingsState.loaded = true
            settingsState.error = ""
          } else {
            discarded = true
          }
        } else if (!preserveError) {
          settingsState.error = json?.error || res.error || "无法读取团队设置"
        }
      } catch (error) {
        if (loadId === settingsState.loadSeq && !preserveError) {
          settingsState.error = String(error?.message || error)
        }
      } finally {
        if (loadId === settingsState.loadSeq) {
          settingsState.loading = false
          const shouldRetry =
            discarded && !settingsState.loaded && !settingsState.saving && !settingsState.dirty
          changed.Fire()
          if (shouldRetry) loadSettings(false)
        }
      }
    })
  }

  function saveSettings(next) {
    settingsState.editSeq += 1
    settingsState.data = next
    settingsState.error = ""
    settingsState.dirty = true
    changed.Fire()
    if (settingsState.saving) return
    settingsState.saving = true
    task.spawn(async () => {
      let failed = ""
      let failedEditSeq = 0
      let sendingEditSeq = 0
      try {
        while (settingsState.dirty) {
          settingsState.dirty = false
          const payload = settingsState.data
          const editSeqAtSend = settingsState.editSeq
          sendingEditSeq = editSeqAtSend
          const res = await rpcCall("setSettings", { settings: payload }, { timeout: 15 })
          if (!res.ok) {
            failed = res.error || "服务器请求失败"
            failedEditSeq = editSeqAtSend
            break
          }
          const json = res.data
          if (json && json.ok === false) {
            failed = json.error || "设置被拒绝"
            failedEditSeq = editSeqAtSend
            break
          }
          const hasNewerEdit = settingsState.editSeq !== editSeqAtSend || settingsState.dirty
          if (json?.settings && !hasNewerEdit) {
            settingsState.data = normalizeGuiSettings(json.settings)
            settingsState.loaded = true
          } else if (hasNewerEdit) {
            settingsState.dirty = true
          }
        }
      } catch (error) {
        failed = String(error?.message || error)
        failedEditSeq = sendingEditSeq
      } finally {
        settingsState.saving = false
        const pendingReload = settingsState.reloadPending
        settingsState.reloadPending = false
        const hasNewerEdit = settingsState.editSeq !== failedEditSeq || settingsState.dirty
        const failedWithNewerEdit = Boolean(failed) && hasNewerEdit
        if (failed) {
          settingsState.error = failed
          try {
            Toast.Error("保存设置失败", failed)
          } catch (_) {
            // 宿主 Toast 异常不应阻断后续状态收敛与 changed.Fire
          }
          if (!failedWithNewerEdit) settingsState.dirty = false
        }
        // 同一编辑保存失败且期间没有新编辑：强制回读服务端真值回滚。
        // 若期间已有新编辑（dirty 保留）：绝不 force reload 覆盖本地新数据，等待下一次用户操作再保存。
        const shouldReload = pendingReload || (Boolean(failed) && !failedWithNewerEdit)
        if (shouldReload && !settingsState.dirty && !settingsState.saving) {
          loadSettings(true, { preserveError: Boolean(failed) })
        }
        changed.Fire()
      }
    })
  }

  function updateSetting(key, value) {
    const cur = normalizeGuiSettings(settingsState.data)
    const next = { ...cur, roleModels: { ...(cur.roleModels || {}) }, [key]: value }
    saveSettings(next)
  }

  function updateSidebarSetting(patch) {
    const cur = normalizeGuiSettings(settingsState.data)
    const sidebar = normalizeSidebarSettingsGUI({ ...(cur.sidebar || {}), ...(patch || {}) })
    saveSettings({ ...cur, sidebar })
  }

  function updateMemberAvatar(roleId, value) {
    if (!Object.prototype.hasOwnProperty.call(ROLE_FALLBACK, roleId)) return
    const cur = normalizeGuiSettings(settingsState.data)
    const fallback = DEFAULT_ROLE_AVATARS_GUI[roleId]
    const candidate = value && typeof value === "object" ? value : {}
    const trimmed = typeof candidate.avatarId === "string" ? candidate.avatarId.trim() : ""
    const avatarId =
      trimmed && trimmed.length <= 64 && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : fallback.avatarId
    const material = AVATAR_MATERIALS_GUI.includes(candidate.material) ? candidate.material : fallback.material
    const color = typeof candidate.color === "string" && /^#[0-9a-fA-F]{6}$/.test(candidate.color)
      ? candidate.color
      : fallback.color
    saveSettings({ ...cur, memberAvatars: { ...(cur.memberAvatars || {}), [roleId]: { avatarId, material, color } } })
  }

  function updateMemberAction(roleId, actionId) {
    if (!Object.prototype.hasOwnProperty.call(ROLE_FALLBACK, roleId)) return
    const cur = normalizeGuiSettings(settingsState.data)
    const next = MEMBER_ACTION_CHOICES_GUI.includes(actionId) ? actionId : "auto"
    saveSettings({ ...cur, memberActions: { ...(cur.memberActions || {}), [roleId]: next } })
  }

  function setRoleModel(roleId, value) {
    const cur = normalizeGuiSettings(settingsState.data)
    const next = { ...cur, roleModels: { ...(cur.roleModels || {}) } }
    if (!value) {
      delete next.roleModels[roleId]
    } else {
      const slash = String(value).indexOf("/")
      if (slash > 0) {
        const providerID = String(value).slice(0, slash)
        const id = String(value).slice(slash + 1)
        if (providerID && id) next.roleModels[roleId] = { providerID, id }
      }
    }
    saveSettings(next)
  }

  function modelList() {
    try {
      const list = Models?.List ? Models.List() : []
      return Array.isArray(list) ? list : []
    } catch (_) {
      return []
    }
  }

  // ---------- rendering helpers ----------

  function avatar(roleId, entry, size) {
    const meta = roleMeta(roleId, entry)
    const box = size || 22
    // 使用设置页配置的角色头像（OBA / Bloub）；引擎不可用时回退为角色色块+首字。
    try {
      if (avatarEngine && typeof avatarEngine.avatarThumbnail === "function") {
        const s = normalizeGuiSettings(settingsState.data)
        const cfg = (s.memberAvatars && s.memberAvatars[roleId]) || DEFAULT_ROLE_AVATARS_GUI[roleId]
        if (cfg) {
          return avatarEngine.avatarThumbnail(cfg, { key: `member-avatar:${roleId}`, size: box })
        }
      }
    } catch (_) {}
    return ui.box(
      {
        w: box,
        h: box,
        radius: Math.round(box / 2),
        fill: meta.color,
        align: "center",
        justify: "center",
        shrink: false,
      },
      [
        ui.text(meta.initial, {
          size: Math.max(10, Math.round(box * 0.5)),
          weight: "semibold",
          color: "avatar-text",
          textAlign: "center",
        }),
      ],
    )
  }

  // dot 可带宿主 loop 动画（仅 in-flow 节点允许，见 member-scenes.ts 约束）。
  function dot(color, size, loop) {
    const s = size || 6
    return ui.box({ w: s, h: s, radius: Math.round(s / 2), fill: color, shrink: false, ...(loop ? { loop } : {}) })
  }

  function metricBox(label, value, key) {
    return ui.col(
      {
        key,
        gap: 1,
        grow: 1,
        minW: 84,
        pad: 8,
        radius: 8,
        fill: "surface-1",
      },
      [
        ui.text(label, { size: 11, color: "text-faint" }),
        ui.text(value, { size: 13, weight: "semibold", color: "text-base", tabular: true, truncate: true }),
      ],
    )
  }

  function teamElapsed(team) {
    const start = Number(team.createdAt) || Date.now()
    const ended = team.status === "completed" ? team.completedAt : team.status === "cancelled" ? team.cancelledAt : undefined
    const end = Number(ended) || (team.status === "completed" || team.status === "cancelled" ? Number(team.updatedAt) || Date.now() : Date.now())
    return Math.max(0, end - start)
  }

  function teamStats(team) {
    const tasks = team.tasks || []
    const members = team.members || []
    const done = tasks.filter((task) => task.status === "done").length
    const active = tasks.filter((task) => task.status === "in_progress" || task.status === "rework").length
    const reviewing = tasks.filter((task) => task.status === "review").length
    const pending = tasks.filter((task) => task.status === "pending").length
    const blocked = tasks.filter((task) => task.status === "blocked").length
    const cancelled = tasks.filter((task) => task.status === "cancelled").length
    const running = members.filter((member) => member.status === "running" || member.status === "waiting").length
    return { tasks, members, done, active, reviewing, pending, blocked, cancelled, running }
  }

  function renderSummaryHeader(view, entry, team, sessionID, env) {
    const stats = teamStats(team)
    const status = teamStatus(team)
    const actSession = team.rootSessionID || sessionID
    const total = stats.tasks.length
    const countedTotal = Math.max(0, total - stats.cancelled)
    const pct = countedTotal ? Math.max(0, Math.min(100, Math.round((stats.done / countedTotal) * 100))) : 0
    const conflicts = stats.tasks.filter((task) => task.blockedKind === "merge_conflict").length
    const applyFailed = team.integrationState === "apply_failed" || Boolean(team.applyError)
    const sandboxText = sandboxBadgeText(team)
    const paused = Boolean(team.dispatchPaused) && !isTerminalTeam(team)
    const statBits = []
    if (applyFailed) statBits.push(["status-danger", "回写失败"])
    if (conflicts) statBits.push(["status-danger", `合并冲突 ${conflicts}`])
    if (stats.done || countedTotal === 0) statBits.push(["status-success", `已完成 ${stats.done}`])
    if (stats.active + stats.reviewing) statBits.push(["status-warning", `进行中 ${stats.active + stats.reviewing}`])
    if (stats.pending) statBits.push(["border-strong", `待办 ${stats.pending}`])
    if (stats.blocked) statBits.push(["status-danger", `阻塞 ${stats.blocked}`])
    if (stats.cancelled) statBits.push(["border-strong", `已取消 ${stats.cancelled}`])

    return ui.col({ key: "summary", w: "full", gap: 8, pb: 8 }, [
      ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, [
        ui.text(team.title || "智能体团队", {
          size: 16,
          weight: "semibold",
          color: "text-strong",
          grow: 1,
          shrink: true,
          truncate: true,
        }),
        ...(team.parallelWrites ? [ui.badge({ text: "并行写入", variant: "subtle" })] : []),
        ...(sandboxText ? [ui.badge({ text: sandboxText, variant: "subtle" })] : []),
        ...(paused ? [ui.badge({ text: "派发暂停", variant: "warning" })] : []),
        ...(applyFailed ? [ui.badge({ text: "回写失败", variant: "danger" })] : []),
        ui.badge({ text: status.label, variant: status.variant }),
        ui.iconButton({
          icon: "refresh",
          size: "small",
          variant: "ghost",
          help: "刷新团队快照",
          onPress: view.Handler(() => scheduleFetch(actSession, true)),
        }),
      ]),
      ui.row({ gap: 6, align: "center", wrap: true, w: "full" }, [
        ...(team.risk === "high" ? [ui.badge({ text: "高风险", variant: "danger" })] : []),
        ui.text(`${templateLabel(team.template, entry)} · 并发 ${team.concurrency}`, {
          size: 12,
          color: "text-faint",
        }),
        ...(team.planRevision && planStatusText(team)
          ? [
              ui.text(`· 计划 r${team.planRevision} ${planStatusText(team)}`, {
                size: 12,
                color: "text-faint",
              }),
            ]
          : []),
      ]),
      ui.row(
        { key: "progress", gap: 0, align: "center", w: "full", h: 3, radius: 2, fill: "surface-3" },
        pct > 0
          ? [ui.box({ key: "fill", w: `${pct}%`, h: 3, radius: 2, fill: team.status === "blocked" ? "status-danger" : "accent" })]
          : [],
      ),
      ui.row({ key: "stats", gap: 10, align: "center", wrap: true, w: "full" }, [
        ...statBits.map(([color, label], index) =>
          ui.row({ key: `s:${index}`, gap: 5, align: "center" }, [
            dot(color, 6),
            ui.text(label, { size: 12, color: "text-weak", tabular: true }),
          ]),
        ),
        ui.box({ grow: 1 }),
        ...(env?.busy ? [ui.text(`处理中：${env.busy}`, { size: 12, color: "status-warning" })] : []),
        ui.text(`成员 ${stats.members.length}`, { size: 12, color: "text-faint", tabular: true, shrink: false }),
      ]),
      ...(team.brief
        ? [ui.text(team.brief, { key: "brief", size: 12, color: "text-weak", wrap: true, maxLines: 3 })]
        : []),
      ui.box({ key: "rule", w: "full", h: 1, fill: "border-weak" }),
    ])
  }

  function renderPlanCard(view, entry, team, sessionID, compact) {
    if (isTerminalTeam(team)) return null
    if (team.planStatus !== "awaiting_approval") return null
    const actSession = team.rootSessionID || sessionID
    const busy = pending.get(actSession) || ""
    const tasks = team.tasks || []
    return ui.col(
      {
        key: "plan",
        w: "full",
        gap: 8,
        pad: 10,
        radius: 10,
        fill: "surface-2",
        border: "status-warning",
        borderWidth: 1,
      },
      [
        ui.row({ gap: 8, align: "center", w: "full" }, [
          ui.icon("clock", { size: 15, color: "status-warning" }),
          ui.text(`计划待批准 · r${team.planRevision || 1}`, { size: 13, weight: "semibold", grow: 1 }),
          ui.text(`${tasks.length} 个任务`, { size: 12, color: "text-weak", tabular: true }),
        ]),
        ...(team.planSummary
          ? [ui.text(team.planSummary, { size: 12, color: "text-weak", wrap: true, maxLines: compact ? 6 : 12 })]
          : []),
        ...(tasks.length
          ? [
              ui.col({ gap: 4, w: "full" }, tasks.map((task) => {
                const meta = roleMeta(task.role, entry)
                return ui.row({ key: `pt:${task.id}`, gap: 6, align: "center", wrap: true, w: "full" }, [
                  ui.text(`#${task.id}`, { size: 12, mono: true, color: "text-weaker", tabular: true, shrink: false }),
                  ui.text(task.title || "", { size: 12, color: "text-base", grow: 1, shrink: true, truncate: true }),
                  ui.text(meta.label, { size: 11, color: "text-weak", shrink: false }),
                  ...(task.blockedBy?.length
                    ? [
                        ui.text(`等 ${task.blockedBy.map((id) => `#${id}`).join(" ")}`, {
                          size: 11,
                          color: "text-faint",
                          shrink: false,
                        }),
                      ]
                    : []),
                  ...(task.requiresApproval ? [ui.badge({ text: "需确认", variant: "warning" })] : []),
                ])
              })),
            ]
          : []),
        ui.row({ gap: 8, align: "center", wrap: true, w: "full", pt: 2 }, [
          ui.button({
            key: "approve-plan",
            text: "批准计划",
            icon: "check",
            variant: "primary",
            size: "small",
            disabled: Boolean(busy),
            loading: busy === "approvePlan",
            onPress: view.Handler(() => flowApprovePlan(actSession, team.revision)),
          }),
          ui.button({
            key: "reject-plan",
            text: "退回修改",
            icon: "close",
            variant: "outline",
            size: "small",
            disabled: Boolean(busy),
            onPress: view.Handler(() => flowRejectPlan(actSession)),
          }),
        ]),
      ],
    )
  }

  function renderBanner(key, tone, title, body, actions = []) {
    const color = tone === "danger" ? "status-danger" : tone === "warning" ? "status-warning" : tone === "success" ? "status-success" : tone === "accent" ? "status-info" : "border-strong"
    return ui.col(
      { key, w: "full", gap: 5, pad: 10, radius: 10, fill: "surface-1", border: tone === "danger" || tone === "warning" ? color : "border-weak", borderWidth: 1 },
      [
        ui.row({ gap: 8, align: "center", w: "full" }, [
          dot(color, 7),
          ui.text(title, { size: 13, weight: "semibold", color: "text-base", grow: 1, wrap: true }),
        ]),
        ...(body ? [ui.text(body, { size: 12, color: "text-weak", wrap: true, maxLines: 3 })] : []),
        ...(actions && actions.length ? [ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, actions)] : []),
      ],
    )
  }

  function needsManualDispatch(team) {
    return Boolean(
      team &&
        team.status === "active" &&
        team.planStatus === "approved" &&
        !team.dispatchPaused &&
        settingsState.data &&
        settingsState.data.autoDispatch === false,
    )
  }

  function renderPauseBanner(view, team, sessionID) {
    if (!team || isTerminalTeam(team) || !team.dispatchPaused) return null
    const actSession = team.rootSessionID || sessionID
    const busy = pending.get(actSession) || ""
    const reason = team.pauseReason || "人类暂停派发"
    const pausedAt = team.pausedAt ? ` · ${fmtTime(team.pausedAt)}` : ""
    return renderBanner(
      "paused",
      "warning",
      "派发已暂停",
      `${reason}${pausedAt}；在途成员、审批、提交与回写仍可继续，新阶段需恢复后派发。`,
      [
        ui.button({
          key: "resume-team",
          text: "恢复派发",
          icon: "arrow-right",
          variant: "primary",
          size: "small",
          disabled: Boolean(busy),
          loading: busy === "resumeTeam",
          onPress: view.Handler(() => flowResumeTeam(actSession, team.revision)),
        }),
      ],
    )
  }

  function renderManualDispatch(view, team, sessionID) {
    if (!needsManualDispatch(team)) return null
    const actSession = team.rootSessionID || sessionID
    const busy = pending.get(actSession) || ""
    const stats = teamStats(team)
    const running = Number(stats.running) || 0
    return renderBanner(
      "manual-dispatch",
      "accent",
      "自动派发已关闭",
      running > 0
        ? `当前有 ${running} 个任务在运行；完成后点击“继续派发”推进下一批就绪任务。`
        : "计划已批准，但自动派发已关闭；点击“继续派发”开始派发就绪任务。",
      [
        ui.button({
          key: "dispatch-now",
          text: running > 0 ? "继续派发" : "开始派发",
          icon: "arrow-right",
          variant: "primary",
          size: "small",
          disabled: Boolean(busy),
          loading: busy === "dispatchNow",
          onPress: view.Handler(() => flowDispatchNow(actSession)),
        }),
      ],
    )
  }

  function renderFinalCard(view, entry, team, sessionID, compact) {
    const actSession = team.rootSessionID || sessionID
    const busy = pending.get(actSession) || ""
    const status = team.status

    if (team.integrationState === "apply_failed" || team.applyError) {
      const rawError = String(team.applyError || "并行写入的改动已合并到集成分支，但未能回写到主工作区。")
      const errorText = rawError.length > 500 ? `${rawError.slice(0, 500)}…` : rawError
      return ui.col(
        {
          key: "apply-failed",
          w: "full",
          gap: 6,
          pad: 10,
          radius: 10,
          fill: "surface-1",
          border: "status-danger",
          borderWidth: 1,
        },
        [
          ui.row({ gap: 8, align: "center", w: "full" }, [
            dot("status-danger", 7),
            ui.text("回写主工作区失败", { size: 13, weight: "semibold", color: "text-base", grow: 1, wrap: true }),
            ...(team.parallelWrites ? [ui.badge({ text: "并行写入", variant: "subtle" })] : []),
          ]),
          ui.text(errorText, {
            key: "apply-error",
            size: 12,
            color: "text-weak",
            wrap: true,
            maxLines: compact ? 4 : 6,
          }),
          ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, [
            ui.button({
              key: "retry-apply",
              text: "重试回写",
              icon: "refresh",
              variant: "primary",
              size: "small",
              disabled: Boolean(busy),
              loading: busy === "retryApply",
              onPress: view.Handler(() => flowRetryApply(actSession)),
            }),
          ]),
        ],
      )
    }

    if (status === "awaiting_acceptance" && team.finalReport) {
      const report = team.finalReport
      const acceptance = Array.isArray(report.acceptance) ? report.acceptance : []
      const risks = Array.isArray(report.residualRisks) ? report.residualRisks : []
      const files = Array.isArray(report.changedFiles) ? report.changedFiles : []
      return ui.col(
        {
          key: "final",
          w: "full",
          gap: 7,
          pad: 10,
          radius: 10,
          fill: "surface-2",
          border: "status-warning",
          borderWidth: 1,
        },
        [
          ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.icon("checklist", { size: 15, color: "status-warning" }),
            ui.text("最终报告待验收", { size: 13, weight: "semibold", grow: 1 }),
            ui.badge({ text: "待你确认", variant: "warning" }),
          ]),
          ui.text(report.summary || "（无摘要）", {
            size: 12,
            color: "text-base",
            wrap: true,
            maxLines: compact ? 6 : 12,
          }),
          ...(acceptance.length
            ? [
                ui.col({ gap: 4, w: "full" }, acceptance.map((item, index) =>
                  ui.row({ key: `acc:${index}`, gap: 6, align: "start", w: "full" }, [
                    ui.text(item.status === "met" ? "✓" : "✗", {
                      size: 12,
                      color: item.status === "met" ? "status-success" : "status-danger",
                      w: 12,
                      shrink: false,
                    }),
                    ui.col({ gap: 1, grow: 1, shrink: true }, [
                      ui.text(item.criterion || "", { size: 12, color: "text-base", wrap: true, maxLines: 3 }),
                      ...(item.evidence
                        ? [ui.text(item.evidence, { size: 12, color: "text-weak", wrap: true, maxLines: 2 })]
                        : []),
                    ]),
                  ]),
                )),
              ]
            : []),
          ...(risks.length
            ? [
                ui.col({ gap: 2, w: "full" }, [
                  ui.text("残余风险", { size: 12, color: "text-faint" }),
                  ...risks.slice(0, compact ? 4 : 10).map((risk, index) =>
                    ui.text(`· ${risk}`, {
                      key: `risk:${index}`,
                      size: 12,
                      color: "text-weak",
                      wrap: true,
                      maxLines: 2,
                    }),
                  ),
                ]),
              ]
            : []),
          ...(files.length
            ? [ui.text(`改动文件 ${files.length} 个`, { size: 12, color: "text-weak" })]
            : []),
          ui.row({ gap: 8, align: "center", wrap: true, w: "full", pt: 2 }, [
            ui.button({
              key: "accept-final",
              text: "接受交付",
              icon: "check",
              variant: "primary",
              size: "small",
              disabled: Boolean(busy),
              loading: busy === "acceptFinal",
              onPress: view.Handler(() => flowAcceptFinal(actSession)),
            }),
            ui.button({
              key: "reject-final",
              text: "退回返工",
              icon: "close",
              variant: "outline",
              size: "small",
              disabled: Boolean(busy),
              onPress: view.Handler(() => flowRejectFinal(actSession)),
            }),
          ]),
        ],
      )
    }

    if (status === "integration_ready") {
      return renderBanner(
        "integration",
        "accent",
        "全部任务已独立审查通过",
        "等待负责人进行集成检查并提交最终报告（team_finalize）；人类验收后才能完成交付。",
        [
          ui.button({
            key: "nudge-integration",
            text: "提醒负责人提交最终报告",
            icon: "notifications",
            variant: "outline",
            size: "small",
            disabled: Boolean(busy),
            loading: busy === "nudgeLead",
            onPress: view.Handler(() => flowNudgeLead(actSession)),
          }),
        ],
      )
    }

    if (status === "blocked") {
      const blockedTasks = (team.tasks || []).filter((task) => task.status === "blocked")
      return renderBanner(
        "blocked",
        "danger",
        blockedTasks.length ? `存在 ${blockedTasks.length} 个阻塞任务` : "团队已阻塞",
        blockedTasks
          .slice(0, 4)
          .map((task) => `#${task.id} ${task.title}：${task.blockedReason || "阻塞"}`)
          .join("\n"),
        [
          ui.button({
            key: "nudge-blocked",
            text: "提醒负责人处理阻塞",
            icon: "notifications",
            variant: "outline",
            size: "small",
            disabled: Boolean(busy),
            loading: busy === "nudgeLead",
            onPress: view.Handler(() => flowNudgeLead(actSession)),
          }),
        ],
      )
    }

    if (status === "completed" || status === "cancelled") {
      const actions = []
      if (team.parallelWrites && hasRetainedWork(team)) {
        actions.push(
          ui.button({
            key: "cleanup-retained",
            text: "清理保留工作树",
            icon: "refresh",
            variant: "outline",
            size: "small",
            disabled: Boolean(busy),
            loading: busy === "cleanupRetained",
            onPress: view.Handler(() => flowCleanupRetained(actSession)),
          }),
        )
      }
      if (!hasRetainedWork(team)) {
        actions.push(
          ui.button({
            key: "delete-team",
            text: "删除团队记录",
            icon: "close",
            variant: "outline",
            size: "small",
            disabled: Boolean(busy),
            loading: busy === "deleteTeam",
            onPress: view.Handler(() => flowDeleteTeam(actSession)),
          }),
        )
      }
      if (status === "completed") {
        return renderBanner(
          "completed",
          "success",
          "已通过最终验收 · 团队完成",
          team.finalReport?.summary ? String(team.finalReport.summary).slice(0, 600) : `完成于 ${fmtTime(team.completedAt || team.updatedAt)}`,
          actions,
        )
      }
      const cancelBody = [
        team.cancelledReason || "",
        team.parallelWrites
          ? hasRetainedWork(team)
            ? "并行任务的工作树与分支已保留，未合并改动未删除。"
            : "无保留的并行工作树或分支。"
          : "",
      ]
        .filter(Boolean)
        .join("\n")
      return renderBanner("cancelled", "neutral", "团队已取消", cancelBody, actions)
    }

    if (team.planStatus === "rejected") {
      return renderBanner(
        "plan-rejected",
        "warning",
        "计划已被退回，等待负责人修订",
        team.planRejectedReason || "",
      )
    }

    if (status === "planning" && team.planStatus === "draft") {
      return renderBanner(
        "planning",
        "neutral",
        "等待负责人提交计划",
        "负责人会调用 team_propose_plan 提交任务计划；提交后这里会出现批准入口。",
      )
    }

    return null
  }

  function memberTokens(member) {
    return Math.max(0, Number(member?.tokens) || 0)
  }

  function isInactiveMember(member) {
    return Boolean(member?.retiredAt || member?.retiredReason || member?.retiredSeat) || member?.status === "cancelled"
  }

  function memberGroup(member) {
    if (isInactiveMember(member)) return "inactive"
    if (member?.status === "done") return "done"
    return "active"
  }

  function memberBarColor(member) {
    if (isInactiveMember(member)) return "text-faint"
    const status = String(member?.status || "")
    if (status === "done") return "status-success"
    if (status === "error" || status === "blocked") return "status-danger"
    if (status === "running" || status === "waiting") return "status-warning"
    return "accent"
  }

  // 成员用量的分组行：头像 + 名称/次要信息 + 占总量的水平进度条 + token 数与占比。
  function renderMemberRow(view, entry, team, member, totalTokens) {
    const meta = roleMeta(member.role, entry)
    const st = memberStatus(member)
    const task = (team.tasks || []).find((item) => item.id === member.taskID)
    const retired = Boolean(member.retiredAt || member.retiredReason || member.retiredSeat)
    const inactive = isInactiveMember(member)
    const clickable = Boolean(member.sessionID) && !inactive
    const taskSuffix = task || member.taskID ? ` · #${task ? task.id : member.taskID}` : ""
    const secondary = retired
      ? `已退休（${member.retiredReason || "任务改派"}）· 会话已停用${taskSuffix}`
      : member.status === "cancelled"
        ? `已取消 · 会话已停用${taskSuffix}`
        : `${st.label}${taskSuffix || (meta.hat ? ` · ${meta.hat}` : "")}`
    const tokens = memberTokens(member)
    const pct = totalTokens > 0 ? Math.round((tokens / totalTokens) * 100) : 0
    const props: any = {
      key: member.id,
      w: "full",
      gap: 8,
      align: "center",
      py: 6,
      radius: 8,
    }
    if (clickable) {
      props.cursor = "pointer"
      props.hover = "surface-hover"
      props.help = "打开成员子会话"
      props.role = "button"
      props.label = `打开成员 ${meta.label} 子会话`
      props.onPress = view.Handler(() => openSession(member.sessionID))
    } else if (inactive) {
      props.help = retired ? "已退休，会话已停用" : "成员已取消，会话已停用"
    }
    return ui.row(props, [
      avatar(member.role, entry, 22),
      ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
        ui.text(meta.label, {
          size: 13,
          weight: "medium",
          color: inactive ? "text-faint" : "text-base",
          truncate: true,
        }),
        ui.text(secondary, {
          size: 11,
          mono: !inactive && Boolean(task || member.taskID),
          color: "text-faint",
          ...(inactive ? { wrap: true, maxLines: 2 } : { truncate: true }),
        }),
      ]),
      ui.row(
        {
          key: `member-bar:${member.id || member.sessionID || meta.id}`,
          gap: 0,
          align: "center",
          w: 96,
          h: 4,
          radius: 2,
          fill: "surface-3",
          shrink: false,
        },
        pct > 0 ? [ui.box({ key: "fill", w: `${pct}%`, h: 4, radius: 2, fill: memberBarColor(member) })] : [],
      ),
      ui.col({ gap: 2, align: "end", shrink: false, minW: 62 }, [
        ui.text(`${fmtTokens(tokens)} tok`, { size: 11, color: "text-faint", tabular: true, shrink: false }),
        ui.text(totalTokens > 0 ? `${pct}%` : "—", {
          size: 11,
          color: inactive ? "text-faint" : st.color,
          weight: "medium",
          tabular: true,
          shrink: false,
        }),
      ]),
    ])
  }

  // 次要任务操作：ui.button size:"small" 字号偏大，改用紧凑的可点击文本行。
  function taskTextAction(view, opts) {
    const disabled = Boolean(opts.disabled)
    const loading = Boolean(opts.loading)
    const label = opts.text
    return ui.row(
      {
        key: opts.key,
        role: "button",
        label: opts.label || label,
        help: opts.help || (loading ? `${label}中…` : label),
        cursor: disabled ? "not-allowed" : "pointer",
        px: 5,
        py: 2,
        radius: 4,
        ...(disabled ? {} : { hover: "surface-hover" }),
        disabled,
        ...(disabled ? { opacity: 0.5 } : {}),
        onPress: disabled ? undefined : view.Handler(opts.onPress),
      },
      [
        ui.text(loading ? `${label}…` : label, {
          size: 11,
          weight: "medium",
          color: disabled ? "text-faint" : "text-interactive",
          shrink: false,
        }),
      ],
    )
  }

  // 分区折叠状态保存在插件内存中，按 root/session + section id 区分；默认折叠。
  function sectionStateKey(sessionID, id) {
    return `${rootFor(sessionID) || sessionID || "draft"}:${id}`
  }

  function isSectionExpanded(sessionID, id) {
    return sectionExpanded.get(sectionStateKey(sessionID, id)) === true
  }

  function toggleSection(sessionID, id) {
    const key = sectionStateKey(sessionID, id)
    sectionExpanded.set(key, !isSectionExpanded(sessionID, id))
    changed.Fire()
  }

  function activityBodyStateKey(sessionID, key) {
    return `${rootFor(sessionID) || sessionID || "draft"}:activity:${key}`
  }

  function toggleActivityBody(sessionID, key) {
    const stateKey = activityBodyStateKey(sessionID, key)
    activityBodyExpanded.set(stateKey, !activityBodyExpanded.get(stateKey))
    changed.Fire()
  }

  // 动态按任务分组：折叠状态按 ${sectionSessionID}:${groupKey} 记忆，默认展开。
  function activityGroupStateKey(sessionID, groupKey) {
    return `${sessionID || "draft"}:${groupKey}`
  }

  function isActivityGroupCollapsed(sessionID, groupKey) {
    return activityGroupCollapsed.get(activityGroupStateKey(sessionID, groupKey)) === true
  }

  function toggleActivityGroup(sessionID, groupKey) {
    const stateKey = activityGroupStateKey(sessionID, groupKey)
    activityGroupCollapsed.set(stateKey, !(activityGroupCollapsed.get(stateKey) === true))
    changed.Fire()
  }

  function renderCollapsibleSection(view, sessionID, id, title, hint, body) {
    const expanded = isSectionExpanded(sessionID, id)
    return ui.col({ key: `section:${id}`, gap: 6, w: "full", pt: 4 }, [
      ui.row(
        {
          key: `section-head:${id}`,
          role: "button",
          label: `${title}，${expanded ? "已展开，点击收起" : "已折叠，点击展开"}`,
          help: expanded ? `收起${title}` : `展开${title}`,
          cursor: "pointer",
          px: 5,
          py: 3,
          radius: 6,
          hover: "surface-hover",
          gap: 6,
          align: "center",
          w: "full",
          onPress: view.Handler(() => toggleSection(sessionID, id)),
        },
        [
          ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "text-faint", shrink: false }),
          ui.text(title, { size: 12, weight: "medium", color: "text-weak", grow: 1 }),
          ...(hint ? [ui.text(hint, { size: 11, color: "text-faint", shrink: false })] : []),
        ],
      ),
      // 正文与标题同用 px:5 内边距；圆点采用 12px 居中槽 + gap:6，文字起点与标题一致（23px）。
      ...(expanded && body ? [ui.col({ key: `section-body:${id}`, w: "full", px: 5 }, [body])] : []),
    ])
  }

  // 空态与正文保持同一 12px 前导槽与右边缘。
  function renderSectionEmpty(text, opts = {}) {
    return ui.row({ gap: 6, align: "start", w: "full" }, [
      ui.box({ w: SECTION_GUTTER, shrink: false }),
      ui.text(text, { size: opts.size || 12, color: opts.color || "text-weak", wrap: true, grow: 1, shrink: true, minW: 0 }),
    ])
  }

  function renderMembersSection(view, entry, team, sectionSessionID) {
    const members = team.members || []
    const totalTokens = members.reduce((sum, member) => sum + memberTokens(member), 0)
    const hasClickable = members.some((member) => Boolean(member?.sessionID) && !isInactiveMember(member))
    const hint = members.length ? (hasClickable ? "点击打开子会话" : "成员会话已停用") : "暂无成员"
    const groups = MEMBER_GROUPS.map((group) => ({
      ...group,
      members: members.filter((member) => memberGroup(member) === group.id),
    })).filter((group) => group.members.length > 0)
    return renderCollapsibleSection(
      view,
      sectionSessionID,
      "members",
      `成员 ${members.length}`,
      hint,
      members.length
        ? ui.col({ key: "members-body", gap: 4, w: "full" }, [
            ui.row({ key: "members-summary", gap: 8, align: "center", w: "full", pb: 2 }, [
              ui.text("成员用量", { size: 11, weight: "medium", color: "text-weak", shrink: false }),
              ui.text(`${fmtTokens(totalTokens)} tok`, { size: 11, color: "text-faint", tabular: true, shrink: false }),
              ui.box({ grow: 1 }),
              ui.text(`${members.length} 位成员`, { size: 11, color: "text-faint", tabular: true, shrink: false }),
            ]),
            ...groups.flatMap((group, index) => [
              ui.row(
                { key: `members-group:${group.id}`, gap: 6, align: "center", w: "full", pt: index ? 4 : 2 },
                [
                  dot(group.color, 6),
                  ui.text(group.label, { size: 11, weight: "medium", color: "text-faint", shrink: false }),
                  ui.text(`${group.members.length}`, { size: 11, color: "text-faint", tabular: true, shrink: false }),
                ],
              ),
              ...group.members.map((member) => renderMemberRow(view, entry, team, member, totalTokens)),
            ]),
          ])
        : ui.col({ key: "members-body", w: "full" }, [
            renderSectionEmpty("尚无成员会话：计划批准并派发任务后，会按需物化对应角色的成员。"),
          ]),
    )
  }

  function renderTaskCard(view, entry, team, task, opts = {}) {
    const compact = Boolean(opts.compact)
    const actSession = team.rootSessionID || opts.sessionID
    const busy = pending.get(actSession) || ""
    const ownerMeta = roleMeta(task.ownerRole || task.role, entry)
    const reviewerMeta = roleMeta(task.reviewerRole || "review", entry)
    const st = taskStatus(task)
    const statusColor =
      task.status === "done"
        ? "status-success"
        : task.status === "blocked"
          ? "status-danger"
          : task.status === "review" || task.status === "rework"
            ? "status-warning"
            : task.status === "in_progress"
              ? "text-interactive"
              : "text-faint"
    const typeLabel = task.mode === "read" ? "只读" : task.role === "docs" ? "文档" : ownerMeta.label
    // 卡片状态点动效：审查/返工缓慢脉动，阻塞红色快闪（in-flow 节点，符合 loop 约束）。
    const statusDotLoop =
      task.status === "review" || task.status === "rework"
        ? "blink:0.9:0.3"
        : task.status === "blocked"
          ? "blink:0.7:0.25"
          : undefined
    const deps = (task.blockedBy || []).map((id) => {
      const dep = (team.tasks || []).find((item) => item.id === id)
      const depState = dep ? TASK_STATUS[dep.status]?.short || dep.status : ""
      return `#${id}${depState ? ` ${depState}` : ""}`
    })
    const evidence = Array.isArray(task.evidence) ? task.evidence : []
    const verdicts = Array.isArray(task.verdicts) ? task.verdicts : []
    const passedEvidence = evidence.filter((item) => item && item.status === "passed").length
    const passVerdicts = verdicts.filter((item) => item && item.decision === "pass").length
    const failVerdicts = verdicts.filter((item) => item && item.decision === "fail").length
    // 证据进度条：按已通过证据占比填充；进行中/返工呼吸、审查慢脉动，无证据时做不定长活动条。
    const evidencePct = evidence.length ? Math.round((passedEvidence / evidence.length) * 100) : -1
    const progressPreset = {
      in_progress: { width: evidencePct >= 0 ? Math.max(6, evidencePct) : 22, fill: "accent", loop: "blink:1.4:0.55" },
      rework: { width: evidencePct >= 0 ? Math.max(6, evidencePct) : 22, fill: "status-warning", loop: "blink:1.4:0.55" },
      review: { width: evidencePct >= 0 ? Math.max(6, evidencePct) : 40, fill: "status-warning", loop: "blink:1.8:0.45" },
      blocked: { width: evidencePct >= 0 ? Math.max(6, evidencePct) : 30, fill: "status-danger" },
      done: evidencePct >= 0 ? { width: evidencePct, fill: "status-success" } : undefined,
    }[task.status]
    const evidenceBits = []
    if (evidence.length) evidenceBits.push(`证据 ${passedEvidence}/${evidence.length}`)
    if (verdicts.length) evidenceBits.push(`审查 ${passVerdicts}过/${failVerdicts}返工`)
    const blockedKind = task.blockedKind || ""
    const conflictFiles = Array.isArray(task.conflictFiles) ? task.conflictFiles.map((item) => String(item || "")).filter(Boolean) : []
    const conflictPreview = conflictFiles.slice(0, 3).join("、")
    const conflictLabel = conflictFiles.length
      ? `合并冲突：${conflictPreview}${conflictFiles.length > 3 ? ` 等共 ${conflictFiles.length} 个文件` : ""}`
      : "合并冲突"
    const worktreeBits = []
    if (task.worktreeBranch) worktreeBits.push(String(task.worktreeBranch))
    if (task.headCommit) worktreeBits.push(String(task.headCommit).slice(0, 7))
    const assignmentCount = Array.isArray(task.assignmentHistory) ? task.assignmentHistory.length : 0
    const reassignCount = Number(task.assignmentRound) || assignmentCount
    const editCount = Array.isArray(task.editHistory) ? task.editHistory.length : 0
    const historyBits = []
    if (reassignCount) historyBits.push(`改派 ${reassignCount} 次`)
    if (editCount) historyBits.push(`编辑 ${editCount} 次`)

    const controlActions = []
    if (task.requiresApproval && !task.gateApproved && task.status !== "done" && task.status !== "cancelled") {
      controlActions.push(
        ui.button({
          key: `gate:${task.id}`,
          text: "批准高风险任务",
          size: "small",
          variant: "primary",
          grow: 1,
          disabled: Boolean(busy),
          loading: busy === "approveTaskGate",
          onPress: view.Handler(() => flowApproveGate(actSession, task.id)),
        }),
      )
    }
    if (task.status === "blocked") {
      controlActions.push(
        ui.button({
          key: `retry:${task.id}`,
          text: "重试任务",
          size: "small",
          variant: "outline",
          grow: 1,
          disabled: Boolean(busy),
          loading: busy === "retryTask",
          onPress: view.Handler(() => flowRetryTask(actSession, task.id)),
        }),
      )
    }
    const taskOpen = !isTerminalTeam(team) && task.status !== "done" && task.status !== "cancelled"
    if (!isTerminalTeam(team) && isPristinePendingTask(task)) {
      controlActions.push(
        taskTextAction(view, {
          key: `edit:${task.id}`,
          text: "编辑任务",
          disabled: Boolean(busy),
          loading: busy === "editTask",
          onPress: () => flowEditTask(actSession, task.id, task, team.revision),
        }),
      )
    }
    if (taskOpen) {
      controlActions.push(
        taskTextAction(view, {
          key: `reassign-owner:${task.id}`,
          text: "改派实现者",
          disabled: Boolean(busy),
          loading: busy === "reassignTask",
          onPress: () => flowReassignTask(actSession, task.id, "owner", task, team.revision),
        }),
        taskTextAction(view, {
          key: `reassign-reviewer:${task.id}`,
          text: "改派审查者",
          disabled: Boolean(busy),
          loading: busy === "reassignTask",
          onPress: () => flowReassignTask(actSession, task.id, "reviewer", task, team.revision),
        }),
        taskTextAction(view, {
          key: `cancel-task:${task.id}`,
          text: "取消任务",
          disabled: Boolean(busy),
          loading: busy === "cancelTask",
          onPress: () => flowCancelTask(actSession, task.id, task, team.revision),
        }),
      )
    }

    const sessionLinks = []
    const sessionInactive = (sessionID) => {
      if (!sessionID) return true
      if (task.status === "cancelled") return true
      const member = (team.members || []).find((item) => item?.sessionID === sessionID)
      if (!member) return false
      return Boolean(member.status === "cancelled" || member.retiredAt || member.retiredReason || member.retiredSeat)
    }
    if (task.ownerSessionID) {
      const inactive = sessionInactive(task.ownerSessionID)
      sessionLinks.push(
        inactive
          ? ui.text("实现会话已停用", {
              key: `owner:${task.id}`,
              size: 12,
              weight: "regular",
              color: "text-faint",
              shrink: false,
              help: "实现会话已停用",
            })
          : ui.text("实现会话", {
              key: `owner:${task.id}`,
              size: 12,
              weight: "regular",
              color: "text-interactive",
              cursor: "pointer",
              shrink: false,
              help: "打开实现会话",
              onPress: view.Handler(() => openSession(task.ownerSessionID)),
            }),
      )
    }
    if (task.reviewerSessionID) {
      const inactive = sessionInactive(task.reviewerSessionID)
      sessionLinks.push(
        inactive
          ? ui.text("审查会话已停用", {
              key: `reviewer:${task.id}`,
              size: 12,
              weight: "regular",
              color: "text-faint",
              shrink: false,
              help: "审查会话已停用",
            })
          : ui.text("审查会话", {
              key: `reviewer:${task.id}`,
              size: 12,
              weight: "regular",
              color: "text-interactive",
              cursor: "pointer",
              shrink: false,
              help: "打开审查会话",
              onPress: view.Handler(() => openSession(task.reviewerSessionID)),
            }),
      )
    }

    const depsPending =
      deps.length && task.blockedBy.some((id) => (team.tasks || []).find((item) => item.id === id)?.status !== "done")
    const scopes = Array.isArray(task.writeScopes) ? task.writeScopes : []
    const shortScopes = scopes.map((scope) => {
      const clean = String(scope).replace(/\/+$/, "")
      return clean.split("/").pop() || scope
    })

    const children = [
      ui.row({ key: "top", gap: 6, align: "center", w: "full" }, [
        ui.text(typeLabel, { size: 11, color: "text-faint" }),
        ui.box({ grow: 1 }),
        dot(statusColor, 6, statusDotLoop),
        ui.text(st.label, { size: 11, color: "text-weak", weight: "regular", shrink: false }),
      ]),
      ui.text(task.title || "", {
        key: "title",
        size: 13,
        weight: "medium",
        color: "text-base",
        wrap: true,
        maxLines: compact ? 2 : 3,
      }),
      ...(task.requiresApproval && !task.gateApproved && task.status !== "done" && task.status !== "cancelled"
        ? [ui.text("需人工确认后派发", { key: "gate-note", size: 11, color: "status-warning", loop: "blink:1.2:0.4" })]
        : []),
      ui.text(`${ownerMeta.label} · 审查 ${reviewerMeta.label}`, {
        key: "roles",
        size: 12,
        color: "text-weak",
        wrap: true,
        maxLines: 2,
      }),
      ...(historyBits.length
        ? [ui.text(historyBits.join(" · "), { key: "history", size: 11, color: "text-faint" })]
        : []),
      ...(shortScopes.length
        ? [
            ui.text(shortScopes.join(" · "), {
              key: "files",
              size: 12,
              color: "text-faint",
              wrap: true,
              maxLines: 2,
            }),
          ]
        : []),
      ...(deps.length
        ? [
            ui.text(deps.join(" · "), {
              key: "deps",
              size: 11,
              color: depsPending ? "status-warning" : "text-faint",
              wrap: true,
              maxLines: 2,
            }),
          ]
        : []),
      ...(worktreeBits.length
        ? [
            ui.text(worktreeBits.join(" · "), {
              key: "worktree",
              size: 11,
              color: "text-faint",
              mono: true,
              truncate: true,
              ...(task.worktreePath ? { help: `worktree: ${task.worktreePath}` } : {}),
            }),
          ]
        : []),
      ...(blockedKind === "merge_conflict" || conflictFiles.length
        ? [
            ui.text(conflictLabel, {
              key: "merge-conflict",
              size: 11,
              color: "status-danger",
              wrap: true,
              maxLines: 2,
              ...(conflictFiles.length > 3 ? { help: conflictFiles.join("\n") } : {}),
            }),
          ]
        : []),
      ...(blockedKind === "integration_error"
        ? [
            ui.text("集成回写失败：合并到集成分支时出错，请在团队面板重试回写或提醒负责人处理。", {
              key: "integration-error",
              size: 11,
              color: "status-danger",
              wrap: true,
              maxLines: 2,
            }),
          ]
        : []),
      ...(task.status === "blocked" && task.blockedReason
        ? [ui.text(task.blockedReason, { key: "blocked-reason", size: 12, color: "status-danger", wrap: true, maxLines: 3 })]
        : []),
      ...((task.status === "rework" || task.status === "blocked") && task.lastReviewSummary
        ? [ui.text(task.lastReviewSummary, { key: "review-feedback", size: 12, color: "text-weak", wrap: true, maxLines: 3 })]
        : []),
      ...(task.status === "cancelled"
        ? [
            ui.text(
              `${task.cancelReason ? `取消原因：${task.cancelReason}` : "任务已取消"}${task.cancelAt ? ` · ${fmtTime(task.cancelAt)}` : ""}`,
              { key: "cancel-info", size: 11, color: "text-faint", wrap: true, maxLines: 2 },
            ),
          ]
        : []),
      ...(progressPreset
        ? [
            ui.row(
              { key: "task-progress", w: "full", h: 4, radius: 2, fill: "surface-3", gap: 0, align: "center", shrink: false },
              [
                ui.box({
                  key: "task-progress-fill",
                  w: `${progressPreset.width}%`,
                  h: 4,
                  radius: 2,
                  fill: progressPreset.fill,
                  ...(progressPreset.loop ? { loop: progressPreset.loop } : {}),
                }),
              ],
            ),
          ]
        : []),
      ui.box({ key: "foot-rule", w: "full", h: 1, fill: "border-weak" }),
      ui.row({ key: "footer", gap: 12, align: "center", wrap: true, w: "full" }, [
        task.status === "cancelled"
          ? ui.text("已取消", { size: 11, color: "text-faint" })
          : task.status === "done" && task.firstPass === true
            ? ui.text("首次通过", { size: 11, color: "text-weak", weight: "regular" })
            : ui.text(evidenceBits.length ? evidenceBits.join(" · ") : "待提交", { size: 11, color: "text-faint" }),
        ui.box({ grow: 1 }),
        ...sessionLinks,
      ]),
      ...(controlActions.length ? [ui.row({ key: "controls", gap: 6, align: "center", wrap: true, w: "full" }, controlActions)] : []),
    ]

    return ui.col(
      {
        key: `task:${task.id}`,
        w: "full",
        gap: 6,
        pad: compact ? 11 : 12,
        radius: 10,
        fill: "surface-1",
      },
      children,
    )
  }

  function renderTasksSection(view, entry, team, env, sectionSessionID) {
    const tasks = team.tasks || []
    const sid = sectionSessionID || team.rootSessionID || env?.sessionID
    const expanded = isSectionExpanded(sid, "tasks")
    const emptyText = isAwaitingPlan(team)
      ? "批准计划后将开始派发任务。"
      : "尚无任务：负责人提交计划后会出现在这里。"
    const body = tasks.length === 0
      ? ui.col({ key: "tasks-body", w: "full" }, [
          renderSectionEmpty(emptyText, { color: "text-faint" }),
        ])
      : ui.col({ key: "tasks-body", gap: 6, w: "full" }, tasks.map((task) =>
          renderTaskCard(view, entry, team, task, {
            compact: true,
            flat: true,
            sessionID: team.rootSessionID,
          }),
        ))
    return ui.col({ key: "tasks", gap: 6, w: "full", pt: 4 }, [
      ui.row({ key: "tasks-head", gap: 6, align: "center", w: "full" }, [
        ui.row(
          {
            key: "tasks-head-toggle",
            role: "button",
            label: `任务 · ${tasks.length}，${expanded ? "已展开，点击收起" : "已折叠，点击展开"}`,
            help: expanded ? "收起任务列表" : "展开任务列表",
            cursor: "pointer",
            px: 5,
            py: 3,
            radius: 6,
            hover: "surface-hover",
            gap: 6,
            align: "center",
            grow: 1,
            shrink: true,
            minW: 0,
            onPress: view.Handler(() => toggleSection(sid, "tasks")),
          },
          [
            ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "text-faint", shrink: false }),
            ui.text(`任务 · ${tasks.length}`, { size: 12, weight: "medium", color: "text-weak", grow: 1 }),
          ],
        ),
        ui.row(
          {
            key: "tasks-head-board",
            role: "button",
            label: "打开任务看板",
            help: "打开任务看板",
            cursor: "pointer",
            px: 5,
            py: 3,
            radius: 6,
            hover: "surface-hover",
            shrink: false,
            onPress: view.Handler(() => openBoard(sectionSessionID)),
          },
          [
            ui.text("打开看板", {
              size: 12,
              weight: "regular",
              color: "text-interactive",
              shrink: false,
            }),
          ],
        ),
      ]),
      ...(expanded ? [ui.col({ key: "section-body:tasks", w: "full", px: 5 }, [body])] : []),
    ])
  }

  // 消息发送者的角色色点：负责人用 accent，成员用成员头像设置的角色色（hex），未知回退灰。
  function messageDotColor(roleId) {
    const key = String(roleId || "").toLowerCase()
    if (!key || key === "lead" || key === "owner") return "accent"
    const s = normalizeGuiSettings(settingsState.data)
    const hex = s.memberAvatars?.[key]?.color
    if (/^#[0-9a-fA-F]{6}$/.test(String(hex))) return hex
    return DEFAULT_ROLE_AVATARS_GUI[key]?.color || "text-faint"
  }

  function messageRoleLabel(roleId, taskID, entry) {
    const id = String(roleId || "")
    const label = id === "lead" ? "负责人" : roleMeta(id, entry).label
    return taskID ? `${label} #${taskID}` : label
  }

  function messageDeliveryState(team, message) {
    if (message?.deliveredAt) {
      return { key: "delivered", label: "", color: "accent", variant: null, detail: "" }
    }
    if (message?.stoppedAt || team?.status === "cancelled" || team?.status === "completed") {
      const rawReason = String(message?.stoppedReason || "").trim()
      const reason = rawReason.length > 80 ? `${rawReason.slice(0, 80)}…` : rawReason
      return {
        key: "stopped",
        label: "已停止",
        color: "text-faint",
        variant: "subtle",
        detail: reason ? `停止原因：${reason}` : "",
      }
    }
    if ((Number(message?.attempts) || 0) >= 3) {
      return { key: "failed", label: "投递失败", color: "status-danger", variant: "danger", detail: "" }
    }
    return { key: "pending", label: "待投递", color: "status-warning", variant: "warning", detail: "" }
  }

  function renderMessagesSection(view, team, limit, entry, sectionSessionID) {
    const all = Array.isArray(team?.messages) ? team.messages : []
    const items = all.slice(-Math.max(1, Number(limit) || 5)).reverse()
    const attention = items.filter((message) => {
      const state = messageDeliveryState(team, message).key
      return state === "failed" || state === "pending"
    }).length
    const baseHint = all.length
      ? all.length > items.length ? `最近 ${items.length} / ${all.length} 条` : `共 ${items.length} 条`
      : "暂无消息"
    const hint = all.length && attention ? `${baseHint} · ${attention} 条未送达` : baseHint
    const body = all.length
      ? ui.col(
          { key: "messages-body", gap: 6, w: "full" },
          items.map((message, index) => {
            const raw = String(message?.text || "")
            const summary = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw
            const expandedText = raw.length > 600 ? `${raw.slice(0, 600)}…` : raw
            const delivery = messageDeliveryState(team, message)
            const needsCare = delivery.key === "failed" || delivery.key === "pending"
            const from = messageRoleLabel(message?.fromRole, message?.fromTaskID, entry)
            const to = messageRoleLabel(message?.toRole, message?.toTaskID, entry)
            const key = message?.id || `msg:${index}:${message?.createdAt || 0}`
            const stateKey = `${sectionSessionID}:${key}`
            const open = expandedMessages.has(stateKey)
            return ui.col(
              {
                key: `message:${key}`,
                gap: 4,
                w: "full",
                shrink: true,
                minW: 0,
                px: 8,
                py: 6,
                radius: 8,
                fill: "surface-1",
                border: needsCare ? "status-danger" : "border-weak",
                borderWidth: 1,
              },
              [
                ui.row(
                  {
                    key: `message-head:${key}`,
                    gap: 6,
                    align: "center",
                    w: "full",
                    cursor: "pointer",
                    hover: "surface-hover",
                    role: "button",
                    focusable: true,
                    label: open ? "收起消息全文" : "展开消息全文",
                    help: open ? "收起消息全文" : "展开消息全文",
                    onPress: view.Handler(() => {
                      if (expandedMessages.has(stateKey)) expandedMessages.delete(stateKey)
                      else expandedMessages.add(stateKey)
                      changed.Fire()
                    }),
                  },
                  [
                    dot(messageDotColor(message?.fromRole), 7),
                    ui.text(from, {
                      size: 12,
                      weight: "medium",
                      color: "text-base",
                      shrink: true,
                      minW: 0,
                      truncate: true,
                    }),
                    ui.text(`→ ${to}`, { size: 11, color: "text-faint", shrink: true, minW: 0, truncate: true }),
                    ...(delivery.label ? [ui.badge({ text: delivery.label, variant: delivery.variant })] : []),
                    ui.box({ grow: 1 }),
                    ui.text(fmtTime(message?.createdAt), {
                      size: 11,
                      color: "text-faint",
                      tabular: true,
                      shrink: false,
                    }),
                    ui.icon(open ? "chevron-down" : "chevron-right", { key: `chev:${key}`, size: 12, color: "text-faint" }),
                  ],
                ),
                ...(raw
                  ? [
                      open
                        ? ui.text(expandedText, {
                            key: `message-full:${key}`,
                            size: 12,
                            color: "text-weak",
                            wrap: true,
                            maxLines: 12,
                            shrink: true,
                            minW: 0,
                          })
                        : ui.text(summary, {
                            key: `message-sum:${key}`,
                            size: 12,
                            color: "text-weak",
                            noWrap: true,
                            truncate: true,
                            shrink: true,
                            minW: 0,
                          }),
                    ]
                  : []),
                ...(delivery.detail
                  ? [
                      ui.text(delivery.detail, {
                        key: `stop:${key}`,
                        size: 11,
                        color: "text-faint",
                        wrap: true,
                        maxLines: 2,
                        shrink: true,
                        minW: 0,
                      }),
                    ]
                  : []),
              ],
            )
          }),
        )
      : ui.col({ key: "messages-body", w: "full" }, [renderSectionEmpty("暂无团队消息。", { size: 11, color: "text-faint" })])
    return renderCollapsibleSection(view, sectionSessionID, "messages", "团队消息", hint, body)
  }

  function renderActivitySection(view, sectionSessionID, team, limit) {
    const items = [...(team.activity || [])].slice(-limit)
    const timelineRunning = activityTimelineRunning(team)
    const tasks = Array.isArray(team.tasks) ? team.tasks : []
    // 最近 24 条内按 at 倒序（同一 at 保留原数组后出现者在前，沿用最新在上）。
    const orderedItems = items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => (Number(b.item?.at) || 0) - (Number(a.item?.at) || 0) || b.index - a.index)
      .map((entry) => entry.item)
    // 按 taskID 分组：同一 taskID 一组；无 taskID 的团队级动态进入「团队」组。
    const groupMap = new Map()
    for (const item of orderedItems) {
      const key = item.id || `${item.at}:${item.type}`
      const ev = decomposeActivity(item, team)
      const taskID = String(ev.taskID || item?.taskID || "")
      const groupKey = taskID ? `task:${taskID}` : "team"
      let group = groupMap.get(groupKey)
      if (!group) {
        group = { key: groupKey, taskID, entries: [] }
        groupMap.set(groupKey, group)
      }
      group.entries.push({ item, ev, key })
    }
    const groups = [...groupMap.values()]
    for (const group of groups) group.running = activityGroupRunning(team, group, timelineRunning)
    const topVisibleRunningGroupKey = (groups.find((group) => !isActivityGroupCollapsed(sectionSessionID, group.key) && group.running) || {}).key || ""
    const bodyChildren = []
    groups.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        bodyChildren.push(
          ui.box({
            key: `activity-group-divider:${group.key}`,
            w: "full",
            h: 1,
            fill: "border-weak",
            mx: 5,
            my: 8,
          }),
        )
      }
      const collapsed = isActivityGroupCollapsed(sectionSessionID, group.key)
      const task = group.taskID ? tasks.find((entry) => entry && entry.id === group.taskID) : null
      const latest = group.entries[0]
      const fallbackTitle = group.taskID ? String(latest?.ev?.title || latest?.item?.text || "").trim() : ""
      const groupTitle = group.taskID ? String(task?.title || "").trim() || fallbackTitle : ""
      const badgeText = group.taskID ? `#${group.taskID}` : "团队"
      const groupLabel = `${badgeText}${groupTitle ? ` ${groupTitle}` : ""}，${collapsed ? "已折叠，点击展开" : "已展开，点击收起"}`
      const header = ui.row(
        {
          key: `activity-group-head:${group.key}`,
          role: "button",
          label: groupLabel,
          help: collapsed ? "展开该组动态" : "收起该组动态",
          cursor: "pointer",
          px: 5,
          py: 4,
          radius: 6,
          hover: "surface-hover",
          gap: 6,
          align: "center",
          w: "full",
          onPress: view.Handler(() => toggleActivityGroup(sectionSessionID, group.key)),
        },
        [
          ui.icon(collapsed ? "chevron-right" : "chevron-down", { size: 12, color: "text-faint", shrink: false }),
          ui.badge({ key: `activity-group-badge:${group.key}`, text: badgeText, variant: "subtle" }),
          ...(groupTitle
            ? [
                ui.text(groupTitle, {
                  key: `activity-group-title:${group.key}`,
                  size: 12,
                  weight: "medium",
                  color: "text-base",
                  truncate: true,
                  shrink: true,
                  minW: 0,
                  grow: 1,
                  help: groupTitle,
                }),
              ]
            : [ui.box({ grow: 1 })]),
          ui.text(`${group.entries.length} 条`, {
            key: `activity-group-count:${group.key}`,
            size: 11,
            color: "text-faint",
            shrink: false,
          }),
          ui.text(fmtTime(latest?.item?.at), {
            key: `activity-group-time:${group.key}`,
            size: 11,
            color: "text-faint",
            tabular: true,
            shrink: false,
          }),
        ],
      )
      const groupChildren = [header]
      if (!collapsed) {
        const rowNodes = []
        const rowHeights = []
        group.entries.forEach((entry, index) => {
          const { item, ev, key } = entry
          const color = TONE_COLOR[item.tone] || "border-strong"
          const connected = index < group.entries.length - 1
          const expanded = ev.body ? activityBodyExpanded.get(activityBodyStateKey(sectionSessionID, key)) === true : false
          rowHeights.push(activityFlowDistance(ev, expanded))
          const time = fmtTime(item.at)
          const rows = ev.compact
            ? [
                ui.row({ key: `activity-compact:${key}`, gap: 6, align: "center", w: "full" }, [
                  ui.text(ev.title, { size: 12, weight: "regular", color: "text-base", shrink: false }),
                  ...(ev.tail
                    ? [
                        ui.text(ev.tail, {
                          size: 11,
                          color: "text-weak",
                          truncate: true,
                          grow: 1,
                          shrink: true,
                          minW: 0,
                        }),
                      ]
                    : [ui.box({ grow: 1 })]),
                  ui.text(time, { size: 11, color: "text-faint", tabular: true, shrink: false }),
                ]),
              ]
            : [
                ui.row({ key: `activity-head:${key}`, gap: 5, align: "center", w: "full" }, [
                  ui.text(ev.title, {
                    size: 12,
                    weight: "regular",
                    color: "text-base",
                    truncate: true,
                    shrink: true,
                    minW: 0,
                  }),
                  ...(ev.detail
                    ? [
                        ui.text("·", { size: 11, color: "text-faint", shrink: false }),
                        ui.text(ev.detail, { size: 12, weight: "regular", color: "text-weak", shrink: false }),
                      ]
                    : []),
                  ui.box({ grow: 1 }),
                  ui.text(time, { size: 11, color: "text-faint", tabular: true, shrink: false }),
                ]),
                ...(ev.meta.length
                  ? [
                      ui.row({ key: `activity-meta:${key}`, gap: 6, align: "center", w: "full" }, [
                        ...ev.meta.map((meta, i) =>
                          ui.text(meta.text, {
                            key: `activity-meta-text:${key}:${i}`,
                            size: 11,
                            color: meta.color || "text-weak",
                            shrink: false,
                          }),
                        ),
                      ]),
                    ]
                  : []),
                ...(ev.body
                  ? [
                      ui.text(ev.body, {
                        key: `activity-body-text:${key}`,
                        size: 12,
                        weight: "regular",
                        color: "text-weak",
                        wrap: true,
                        ...(expanded ? {} : { maxLines: 2 }),
                        grow: 1,
                        shrink: true,
                        minW: 0,
                      }),
                      taskTextAction(view, {
                        key: `activity-toggle:${key}`,
                        label: expanded ? `收起动态 ${key}` : `${ev.expandLabel} ${key}`,
                        text: expanded ? "收起" : ev.expandLabel,
                        onPress: () => toggleActivityBody(sectionSessionID, key),
                      }),
                    ]
                  : []),
              ]
          rowNodes.push(
            ui.row({ key, px: 5, gap: 6, align: "stretch", w: "full" }, [
              timelineGutter(
                color,
                connected ? `activity-connector:${key}` : "",
                connected ? `activity-connector-tail:${key}` : "",
                {
                  blink: group.running && group.key === topVisibleRunningGroupKey && index === 0,
                },
              ),
              ui.col({ key: `activity-content:${key}`, pt: ACTIVITY_ROW_PAD_Y, pb: ACTIVITY_ROW_PAD_Y, gap: 4, grow: 1, shrink: true, minW: 0 }, rows),
            ]),
          )
        })
        const flowOverlay = group.running && rowNodes.length >= 2 ? activityGroupFlowOverlay(group.key, rowHeights) : null
        groupChildren.push(
          ui.col({ key: `activity-group-body:${group.key}`, w: "full", pt: ACTIVITY_BODY_PAD_TOP }, [
            ...(flowOverlay ? [flowOverlay] : []),
            ...rowNodes,
          ]),
        )
      }
      bodyChildren.push(ui.col({ key: `activity-group:${group.key}`, gap: 0, w: "full" }, groupChildren))
    })
    const body = ui.col(
      { key: "activity-body", gap: 0, w: "full" },
      groups.length ? bodyChildren : [renderSectionEmpty("暂无动态。")],
    )
    return renderCollapsibleSection(
      view,
      sectionSessionID,
      "activity",
      "最近动态",
      groups.length ? `来自任务板与成员会话 · 共 ${items.length} 条` : "来自任务板与成员会话",
      body,
    )
  }

  function renderMetrics(team) {
    const metrics = team.metrics || {}
    const tasks = team.tasks || []
    const completedTasks = tasks.filter((task) => task.status === "done")
    const completed = Number(metrics.tasksCompleted) || completedTasks.length
    const firstPassAccepted = Number(metrics.firstPassAccepted) || 0
    const firstPassRate = completed > 0 ? `${Math.round((firstPassAccepted / completed) * 100)}%` : "—"
    const cycled = completedTasks.filter((task) => typeof task.cycleTimeMs === "number" && task.cycleTimeMs >= 0)
    const avgCycle = cycled.length
      ? cycled.reduce((sum, task) => sum + mathClamp(task.cycleTimeMs), 0) / cycled.length
      : null
    return ui.col({ key: "metrics", gap: 6, w: "full", pt: 4 }, [
      ui.text("指标", { size: 12, weight: "medium", color: "text-weak" }),
      ui.row({ gap: 6, align: "stretch", wrap: true, w: "full" }, [
        metricBox("首次通过率", firstPassRate, "m:fp"),
        metricBox("返工轮次", String(Number(metrics.reworkRounds) || 0), "m:rw"),
        metricBox("人工干预", String(Number(metrics.humanInterventions) || 0), "m:hi"),
        metricBox("平均周期", avgCycle === null ? "—" : fmtDuration(avgCycle), "m:ct"),
      ]),
    ])
  }

  function mathClamp(value) {
    const n = Number(value) || 0
    return n < 0 ? 0 : n
  }

  function renderNoTeam(view, sessionID) {
    return ui.col({ w: "full", gap: 10, pad: 16, align: "center" }, [
      ui.box(
        { w: 36, h: 36, radius: 18, fill: "surface-2", align: "center", justify: "center" },
        [ui.icon(TEAM_ICON, { size: 20, color: "text-weak" })],
      ),
      ui.text("当前会话还没有智能体团队", { size: 13, weight: "medium", color: "text-base", textAlign: "center" }),
      ui.text("让负责人在对话中调用 team_create 创建团队并提交计划；计划提交后会在这里等待你批准。", {
        size: 12,
        color: "text-weak",
        wrap: true,
        textAlign: "center",
      }),
      ui.row({ gap: 8, align: "center", justify: "center", wrap: true }, [
        ui.button({
          text: "刷新",
          icon: "refresh",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => scheduleFetch(sessionID, true)),
        }),
        ui.button({
          text: "打开任务看板",
          icon: "layout-right",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => openBoard(sessionID)),
        }),
      ]),
    ])
  }

  function renderPanelLoading(view) {
    // 加载状态可能是请求失败后残留（没有任何在途请求）或网络抖动时等待超长；同时提供重试入口，避免永远转圈。
    const busy = inflight.size > 0
    return ui.col({ w: "full", gap: 8, pad: 16, align: "center" }, [
      ui.text(busy ? "正在加载团队…" : "团队信息暂未加载成功", { size: 13, color: "text-weak", textAlign: "center" }),
      ui.row({ gap: 8, align: "center", justify: "center", wrap: true }, [
        ui.button({
          text: "重试",
          icon: "refresh",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            const routed = Sessions.Routed()
            const target = routed?.id || activeRootKey
            if (target) {
              lastFetch.delete(target)
              scheduleFetch(target, true)
            }
            changed.Fire()
          }),
        }),
        ui.button({
          text: "打开任务看板",
          icon: "layout-right",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => {
            const routed = Sessions.Routed()
            openBoard(routed?.id || activeRootKey)
          }),
        }),
      ]),
    ])
  }

  function renderMemberAvatarsSection(view, entry, team, actSession, env) {
    if (!sidebarUI || typeof sidebarUI.renderMemberFlowCard !== "function") return null
    const s = normalizeGuiSettings(settingsState.data)
    return sidebarUI.renderMemberFlowCard(view, {
      team: teamSummaryForWall(team),
      sidebar: s.sidebar,
      memberAvatars: s.memberAvatars,
      memberActions: s.memberActions,
      routedSessionID: null,
      activeRootKey: actSession,
      width: env?.width,
      narrow: env?.narrow,
      onRepaint: () => changed.Fire(),
    })
  }

  function renderPanel(view, entry, team, sessionID, env) {
    const actSession = team.rootSessionID || sessionID
    const canCancel = team.status !== "completed" && team.status !== "cancelled"
    const messagesSection = renderMessagesSection(view, team, 5, entry, actSession)
    const pauseCard = renderPauseBanner(view, team, sessionID)
    return ui.col({ w: "full", h: "full", pad: env?.narrow ? 8 : 12, gap: env?.narrow ? 8 : 10, scrollY: true }, [
      renderSummaryHeader(view, entry, team, sessionID, env),
      renderMemberAvatarsSection(view, entry, team, actSession, env),
      ...(pauseCard ? [pauseCard] : []),
      renderPlanCard(view, entry, team, sessionID, false),
      renderFinalCard(view, entry, team, sessionID, false),
      renderManualDispatch(view, team, sessionID),
      renderMembersSection(view, entry, team, actSession),
      renderTasksSection(view, entry, team, env, actSession),
      messagesSection,
      renderActivitySection(view, actSession, team, 24),
      renderMetrics(team),
      ui.row({ gap: 8, align: "center", wrap: true, w: "full", pt: 6, pb: 4 }, [
        ui.button({
          text: "打开任务看板",
          icon: "layout-right",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => openBoard(actSession)),
        }),
        ...(canCancel
          ? [
              team.dispatchPaused
                ? ui.button({
                    text: "恢复派发",
                    icon: "arrow-right",
                    size: "small",
                    variant: "outline",
                    disabled: Boolean(env?.busy),
                    loading: env?.busy === "resumeTeam",
                    onPress: view.Handler(() => flowResumeTeam(actSession, team.revision)),
                  })
                : ui.button({
                    text: "暂停派发",
                    icon: "clock",
                    size: "small",
                    variant: "ghost",
                    disabled: Boolean(env?.busy),
                    loading: env?.busy === "pauseTeam",
                    onPress: view.Handler(() => flowPauseTeam(actSession, team.revision)),
                  }),
              ui.button({
                text: "取消团队",
                size: "small",
                variant: "ghost",
                disabled: Boolean(env?.busy),
                onPress: view.Handler(() => flowCancelTeam(actSession)),
              }),
            ]
          : []),
      ]),
    ])
  }

  function boardTeams() {
    const list = []
    for (const [key, entry] of teamCache) {
      const team = entry?.data?.team
      if (team) list.push({ key, team })
    }
    list.sort((a, b) => (Number(b.team.updatedAt) || 0) - (Number(a.team.updatedAt) || 0))
    return list
  }

  function renderBoardEmpty(view, routed) {
    const steps = ["创建团队", "提交并批准计划", "跟踪执行与验收"]
    return ui.col({ w: "full", h: "full", pad: 24, align: "center", justify: "center" }, [
      ui.col(
        {
          w: "full",
          maxW: 470,
          gap: 14,
          pad: 24,
          radius: 16,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          align: "center",
        },
        [
          ui.box(
            { w: 52, h: 52, radius: 16, fill: "accent-subtle", align: "center", justify: "center" },
            [ui.icon(TEAM_ICON, { size: 26, color: "accent" })],
          ),
          ui.text("还没有可展示的智能体团队", { size: 16, weight: "semibold", color: "text-strong", textAlign: "center" }),
          ui.text("在任意顶层会话中让负责人调用 team_create 创建团队并提交计划；批准计划后任务会在这里实时展示。", {
            size: 13,
            color: "text-weak",
            wrap: true,
            textAlign: "center",
            maxLines: 3,
          }),
          ui.row({ gap: 6, align: "center", justify: "center", wrap: true, w: "full" }, steps.map((step, index) =>
            ui.row(
              {
                key: `step:${index}`,
                gap: 5,
                align: "center",
                pad: 6,
                px: 9,
                radius: 12,
                fill: "surface-2",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(String(index + 1), { size: 11, weight: "semibold", color: "text-faint", tabular: true }),
                ui.text(step, { size: 12, color: "text-weak" }),
              ],
            ),
          )),
          ui.row({ gap: 8, align: "center", justify: "center", wrap: true }, [
            ui.button({
              text: "刷新团队列表",
              icon: "refresh",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => {
                refreshTeamsDirectory(true)
                const session = Sessions.Routed()
                if (session?.id) scheduleFetch(session.id, true)
                changed.Fire()
              }),
            }),
            ...(routed?.id
              ? [
                  ui.button({
                    text: "打开团队面板",
                    icon: "layout-right",
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => {
                      openSession(routed.id)
                      togglePanel(routed.id)
                    }),
                  }),
                ]
              : []),
          ]),
        ],
      ),
    ])
  }

  function renderBoard(view, props) {
    const boardWidth = Number(props?.width) || BOARD_PANEL_DEFAULT_WIDTH
    const perRow = boardWidth >= 1180 ? TASK_COLUMNS.length : boardWidth >= 700 ? 3 : 2
    const routed = Sessions.Routed()
    const routedEntry = routed?.id ? getEntry(routed.id) : null
    if (!settingsState.loaded && !settingsState.loading) loadSettings()
    refreshTeamsDirectory(false)

    let chosen = null
    let chosenKey = null
    if (boardPinnedRoot) {
      const entry = teamCache.get(boardPinnedRoot)
      if (entry?.data?.team) {
        chosen = entry
        chosenKey = boardPinnedRoot
      }
    }
    if (!chosen && routedEntry?.data?.team) {
      chosen = routedEntry
      chosenKey = routedEntry.key || routed.id
    }
    if (!chosen && activeRootKey) {
      const entry = teamCache.get(activeRootKey)
      if (entry?.data?.team) {
        chosen = entry
        chosenKey = activeRootKey
      }
    }
    if (!chosen) {
      const teams = boardTeams()
      if (teams.length) {
        chosenKey = teams[0].key
        chosen = teamCache.get(chosenKey) || null
      }
    }

    // Keep a reactive subscription to global refreshes without putting a global
    // tick, 5s clock or raw pixel size into the memo version (those rebuilt the
    // whole board and caused visible flicker).
    const refreshTick = changed.Version()
    void refreshTick
    if (!chosen || !chosen.data?.team) {
      const emptyTeams = boardTeams()
      const emptyKey = emptyTeams.map((item) => `${item.key}:${item.team?.title || ""}:${item.team?.status || ""}`).join(",")
      const version = `board-empty:${routed?.id || ""}:${emptyKey}`
      return view.Memo("team-board", version, () => renderBoardEmpty(view, routed))
    }

    const entry = chosen
    const team = entry.data.team
    const actSession = team.rootSessionID || chosenKey
    activeRootKey = actSession
    const busy = pending.get(actSession) || ""
    const teams = boardTeams()
    const settingsAuto = settingsState.data ? settingsState.data.autoDispatch !== false : true
    const teamsKey = teams.map((item) => `${item.key}:${item.team?.title || ""}:${item.team?.status || ""}`).join(",")
    const messageTail = (team.messages || []).slice(-5).map((message) => [
      message?.id,
      message?.fromRole,
      message?.fromTaskID,
      message?.toRole,
      message?.toTaskID,
      message?.deliveredAt || 0,
      message?.stoppedAt || 0,
      message?.stoppedReason || "",
      String(message?.text || "").slice(0, 200),
      message?.createdAt || 0,
    ])
    const memberTail = (team.members || []).map((member) => [
      member?.sessionID,
      member?.status,
      member?.cleanup || "",
      member?.retiredAt || 0,
      member?.retiredReason || "",
      member?.role || "",
      member?.taskID || "",
    ])
    const statusFilter = boardStatusFilterValue(chosenKey ? boardStatusFilters.get(chosenKey) : "all")
    const version = `board:${JSON.stringify({
      chosenKey,
      pinned: boardPinnedRoot || "",
      statusFilter,
      busy,
      perRow,
      autoDispatch: settingsAuto,
      teamsKey,
      root: team.rootSessionID || "",
      revision: team.revision ?? -1,
      boardRevision: team.boardRevision ?? -1,
      status: team.status,
      planStatus: team.planStatus,
      planRevision: team.planRevision ?? -1,
      planSummary: team.planSummary || "",
      planRejectedReason: team.planRejectedReason || "",
      title: team.title || "",
      template: team.template || "",
      concurrency: team.concurrency ?? 0,
      parallelWrites: Boolean(team.parallelWrites),
      sandboxMode: team.sandboxMode || "off",
      dispatchPaused: Boolean(team.dispatchPaused),
      pausedAt: team.pausedAt || 0,
      pauseReason: team.pauseReason || "",
      integrationState: team.integrationState || "",
      applyError: team.applyError || "",
      finalReport: team.finalReport || null,
      retainedWork: team.retainedWork || null,
      tasks: team.tasks || [],
      messages: messageTail,
      members: memberTail,
      sections: ["members", "tasks", "messages", "activity"].map((id) => `${id}:${isSectionExpanded(actSession, id) ? 1 : 0}`).join(","),
    })}`

    return view.Memo("team-board", version, () => {
      const stats = teamStats(team)
      const status = teamStatus(team)
      const modelOptions = []
      if (teams.length > 1) {
        for (const item of teams) {
          modelOptions.push({
            value: item.key,
            label: `${item.team.title || "团队"} · ${(TEAM_STATUS[item.team.status]?.label) || item.team.status || ""}`,
          })
        }
      }
      const visibleColumns = statusFilter === "all"
        ? TASK_COLUMNS
        : statusFilter === "open"
          ? TASK_COLUMNS.filter((column) => column.id !== "done" && column.id !== "cancelled")
          : TASK_COLUMNS.filter((column) => column.id === statusFilter)
      const columns = visibleColumns.map((column) => ({
        ...column,
        items: stats.tasks.filter(column.match),
      }))
      const total = stats.tasks.length
      const shownTotal = columns.reduce((sum, column) => sum + column.items.length, 0)
      const countedTotal = Math.max(0, total - stats.cancelled)
      const pct = countedTotal ? Math.max(0, Math.min(100, Math.round((stats.done / countedTotal) * 100))) : 0
      const activeTotal = stats.active + stats.reviewing
      const sandboxText = sandboxBadgeText(team)
      const paused = Boolean(team.dispatchPaused) && !isTerminalTeam(team)
      const rowSize = Math.min(perRow, Math.max(1, columns.length))
      const columnRows = []
      for (let index = 0; index < columns.length; index += rowSize) {
        columnRows.push(columns.slice(index, index + rowSize))
      }
      const singleRow = columnRows.length === 1
      const planCard = renderPlanCard(view, entry, team, actSession, true)
      const finalCard = renderFinalCard(view, entry, team, actSession, true)
      const manualCard = renderManualDispatch(view, team, actSession)
      const pauseCard = renderPauseBanner(view, team, actSession)
      const barColors = {
        pending: "border-strong",
        active: "accent",
        review: "status-warning",
        blocked: "status-danger",
        done: "status-success",
        cancelled: "border-strong",
      }

      return ui.col({ w: "full", h: "full", px: 14, pb: 14, pt: 14, gap: 12, scrollY: !singleRow }, [
        ui.row({ gap: 10, align: "center", wrap: true, w: "full" }, [
          ui.row(
            {
              key: "board-title-hit",
              gap: 10,
              align: "center",
              wrap: true,
              grow: 1,
              shrink: true,
              minW: 140,
            },
            [
              ui.text(team.title || "智能体团队", {
                size: 20,
                weight: "semibold",
                color: "text-strong",
                grow: 1,
                shrink: true,
                truncate: true,
                minW: 140,
              }),
              ...(team.parallelWrites ? [ui.badge({ text: "并行写入", variant: "subtle" })] : []),
              ...(sandboxText ? [ui.badge({ text: sandboxText, variant: "subtle" })] : []),
              ...(paused ? [ui.badge({ text: "派发暂停", variant: "warning" })] : []),
              ...(team.integrationState === "apply_failed" || team.applyError
                ? [ui.badge({ text: "回写失败", variant: "danger" })]
                : []),
              ui.badge({ text: status.label, variant: status.variant }),
            ],
          ),
          ...(isTerminalTeam(team)
            ? []
            : [
                team.dispatchPaused
                  ? ui.button({
                      key: "resume-team",
                      text: "恢复派发",
                      icon: "arrow-right",
                      size: "small",
                      variant: "outline",
                      disabled: Boolean(busy),
                      loading: busy === "resumeTeam",
                      onPress: view.Handler(() => flowResumeTeam(actSession, team.revision)),
                    })
                  : ui.button({
                      key: "pause-team",
                      text: "暂停派发",
                      icon: "clock",
                      size: "small",
                      variant: "ghost",
                      disabled: Boolean(busy),
                      loading: busy === "pauseTeam",
                      onPress: view.Handler(() => flowPauseTeam(actSession, team.revision)),
                    }),
              ]),
          ...(teams.length > 1
            ? [
                ui.select({
                  key: "team-board-picker",
                  value: chosenKey,
                  options: modelOptions,
                  w: 200,
                  onChange: view.Handler((event) => {
                    if (event?.value) boardPinnedRoot = event.value
                    changed.Fire()
                  }),
                }),
              ]
            : []),
          ui.iconButton({
            icon: "refresh",
            size: "small",
            variant: "ghost",
            help: "刷新团队快照",
            onPress: view.Handler(() => scheduleFetch(actSession, true)),
          }),
        ]),
        ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, [
          ui.text(
            `${templateLabel(team.template, entry)} / 并发 ${team.concurrency} / 成员 ${stats.members.length}${
              team.planRevision && planStatusText(team) ? ` / 计划 r${team.planRevision} ${planStatusText(team)}` : ""
            }`,
            { size: 12, color: "text-faint", grow: 1, shrink: true, wrap: true },
          ),
          ...(stats.tasks.some((task) => task.blockedKind === "merge_conflict")
            ? [
                ui.text(
                  `合并冲突 ${stats.tasks.filter((task) => task.blockedKind === "merge_conflict").length}`,
                  { size: 12, color: "status-danger", shrink: false },
                ),
              ]
            : []),
          ...(busy ? [ui.text(`处理中：${busy}`, { size: 12, color: "status-warning" })] : []),
          ui.text(
            `${stats.done}/${countedTotal} 已完成${activeTotal ? ` · ${activeTotal} 进行中` : ""}${stats.cancelled ? ` · 已取消 ${stats.cancelled}` : ""}`,
            {
              size: 12,
              color: "text-weak",
              tabular: true,
              shrink: false,
            },
          ),
        ]),
        ui.row({ key: "board-filter", gap: 8, align: "center", wrap: true, w: "full" }, [
          ui.text("状态筛选", { size: 12, color: "text-faint", shrink: false }),
          ui.select({
            key: "board-status-filter",
            value: statusFilter,
            options: BOARD_STATUS_FILTERS,
            w: 136,
            onChange: view.Handler((event) => {
              const next = boardStatusFilterValue(event?.value)
              if (chosenKey) boardStatusFilters.set(chosenKey, next)
              changed.Fire()
            }),
          }),
          ui.text(`显示 ${shownTotal} / 总 ${total} 个任务`, {
            size: 12,
            color: "text-faint",
            tabular: true,
            grow: 1,
            textAlign: "end",
            shrink: true,
            wrap: true,
          }),
        ]),
        ui.row(
          { key: "progress", gap: 0, align: "center", w: "full", h: 3, radius: 2, fill: "surface-3" },
          pct > 0
            ? [ui.box({ key: "fill", w: `${pct}%`, h: 3, radius: 2, fill: team.status === "blocked" ? "status-danger" : "accent" })]
            : [],
        ),
        ...(pauseCard ? [pauseCard] : []),
        ...(planCard ? [planCard] : []),
        ...(finalCard ? [finalCard] : []),
        ...(manualCard ? [manualCard] : []),
        ...columnRows.map((rowColumns, rowIndex) =>
          ui.row(
            {
              key: `columns:${rowIndex}`,
              gap: 14,
              align: "stretch",
              w: "full",
              ...(singleRow ? { grow: 1, pt: 4 } : { pt: 8 }),
            },
            rowColumns.map((column) =>
              ui.col(
                {
                  key: `col:${column.id}`,
                  w: 0,
                  grow: 1,
                  shrink: true,
                  minW: 0,
                  gap: 10,
                  ...(singleRow ? { h: "full" } : {}),
                },
                [
                  ui.box({ key: "col-bar", w: "full", h: 2, radius: 1, fill: barColors[column.id] || "border-strong" }),
                  ui.row({ key: "col-head", gap: 6, align: "center", w: "full" }, [
                    dot(barColors[column.id] || "border-strong", 7),
                    ui.text(column.label, { size: 13, weight: "semibold", color: "text-base", grow: 1 }),
                    ui.badge({ key: "count", text: String(column.items.length), variant: "subtle" }),
                  ]),
                  ui.col(
                    {
                      key: "col-list",
                      w: "full",
                      gap: 10,
                      ...(singleRow ? { grow: 1, scrollY: true } : {}),
                    },
                    column.items.length
                      ? column.items.map((task) =>
                          renderTaskCard(view, entry, team, task, { compact: false, sessionID: actSession }),
                        )
                      : [ui.text("暂无任务", { key: "empty", size: 12, color: "text-faint", py: 8 })],
                  ),
                ],
              ),
            ),
          ),
        ),
        ...(stats.cancelled && stats.cancelled === stats.tasks.length && team.status === "cancelled"
          ? [ui.text(`团队已取消：${team.cancelledReason || ""}`, { size: 12, color: "text-weak" })]
          : []),
      ])
    })
  }

  function composerPill(sessionID) {
    const entry = getEntry(sessionID)
    const team = entry?.data?.team
    if (!team) return null
    const actSession = team.rootSessionID || sessionID
    const stats = teamStats(team)
    const countedTotal = Math.max(0, stats.tasks.length - stats.cancelled)
    const busy = pending.get(actSession) || ""
    const awaitingPlan = isAwaitingPlan(team)
    const awaitingFinal = team.status === "awaiting_acceptance"
    const paused = Boolean(team.dispatchPaused) && !isTerminalTeam(team)
    const gated = stats.tasks.filter((task) => task.requiresApproval && !task.gateApproved && task.status !== "done" && task.status !== "cancelled")

    let label = `团队 · ${stats.running} 运行中`
    let tone: any
    if (team.integrationState === "apply_failed" || team.applyError) {
      label = "团队 · 回写失败"
      tone = "danger"
    } else if (paused) {
      label = "团队 · 派发暂停"
      tone = "warning"
    } else if (awaitingPlan) {
      label = "团队 · 计划待批准"
      tone = "warning"
    } else if (awaitingFinal) {
      label = "团队 · 待最终验收"
      tone = "warning"
    } else if (team.status === "blocked") {
      label = "团队 · 有阻塞"
      tone = "danger"
    } else if (team.status === "completed") {
      label = `团队 · 已完成 ${stats.done}/${countedTotal}`
      tone = "success"
    } else if (team.status === "cancelled") {
      label = "团队 · 已取消"
    } else if (team.status === "integration_ready") {
      label = "团队 · 待提交最终报告"
      tone = "success"
    } else if (stats.running > 0) {
      label = `团队 · ${stats.running} 运行中`
      tone = "warning"
    } else if (stats.tasks.length) {
      label = `团队 · ${stats.done}/${countedTotal} 完成${stats.cancelled ? ` · 已取消 ${stats.cancelled}` : ""}`
    }

    const rows: any[] = [
      {
        id: "panel",
        label: "打开团队面板",
        icon: "layout-right",
        detail: "查看计划、成员与任务",
        run: () => togglePanel(sessionID),
      },
      {
        id: "board",
        label: "打开任务看板",
        icon: "checklist",
        detail: "右侧栏看板",
        run: () => openBoard(actSession),
      },
      {
        id: "refresh",
        label: "刷新快照",
        icon: "refresh",
        run: () => scheduleFetch(actSession, true),
      },
    ]

    if (awaitingPlan) {
      rows.push({
        id: "approve-plan",
        label: "批准计划",
        icon: "check",
        tone: "success",
        detail: `计划 r${team.planRevision || 1}`,
        run: () => flowApprovePlan(actSession, team.revision),
      })
      rows.push({
        id: "reject-plan",
        label: "退回修改计划",
        icon: "close",
        tone: "warning",
        run: () => flowRejectPlan(actSession),
      })
    }
    for (const task of gated.slice(0, 3)) {
      rows.push({
        id: `gate:${task.id}`,
        label: `批准高风险任务 #${task.id}`,
        icon: "lock",
        tone: "warning",
        detail: task.title ? String(task.title).slice(0, 16) : "",
        run: () => flowApproveGate(actSession, task.id),
      })
    }
    if (awaitingFinal) {
      rows.push({
        id: "accept-final",
        label: "接受最终交付",
        icon: "check",
        tone: "success",
        run: () => flowAcceptFinal(actSession),
      })
      rows.push({
        id: "reject-final",
        label: "退回最终报告",
        icon: "close",
        tone: "warning",
        run: () => flowRejectFinal(actSession),
      })
    }
    if (needsManualDispatch(team)) {
      rows.push({
        id: "dispatch-now",
        label: stats.running > 0 ? "继续派发就绪任务" : "派发就绪任务",
        icon: "arrow-right",
        tone: "accent",
        detail: "自动派发已关闭",
        run: () => flowDispatchNow(actSession),
      })
    }
    if (team.status === "integration_ready" || team.status === "blocked") {
      rows.push({
        id: "nudge",
        label: "提醒负责人",
        icon: "notifications",
        tone: "warning",
        run: () => flowNudgeLead(actSession),
      })
    }
    if (!isTerminalTeam(team)) {
      if (paused) {
        rows.push({
          id: "resume-team",
          label: "恢复派发",
          icon: "arrow-right",
          tone: "success",
          detail: `暂停原因：${team.pauseReason || "等待恢复"}`,
          run: () => flowResumeTeam(actSession, team.revision),
        })
      } else {
        rows.push({
          id: "pause-team",
          label: "暂停派发",
          icon: "clock",
          tone: "warning",
          detail: "在途任务继续，暂停新阶段派发",
          run: () => flowPauseTeam(actSession, team.revision),
        })
      }
      rows.push({
        id: "cancel",
        label: "取消团队",
        icon: "circle-ban-sign",
        tone: "danger",
        run: () => flowCancelTeam(actSession),
      })
    } else if (team.parallelWrites && hasRetainedWork(team)) {
      rows.push({
        id: "cleanup-retained",
        label: "清理保留工作树",
        icon: "refresh",
        tone: "warning",
        detail: "删除保留的 worktree 与分支",
        run: () => flowCleanupRetained(actSession),
      })
    } else if (!hasRetainedWork(team)) {
      rows.push({
        id: "delete-team",
        label: "删除团队记录",
        icon: "close",
        tone: "danger",
        run: () => flowDeleteTeam(actSession),
      })
    }

    return {
      label,
      icon: TEAM_ICON,
      tone,
      title: `${team.title || "智能体团队"}（${statusLabelOf(team.status)}）${paused ? ` · 派发暂停：${team.pauseReason || "等待恢复"}` : ""} · 点击查看操作`,
      rows: busy ? rows.filter((row) => row.id === "panel" || row.id === "board" || row.id === "refresh") : rows,
    }
  }

  function statusLabelOf(status) {
    return TEAM_STATUS[status]?.label || String(status || "")
  }

  const SETTINGS_TABS = [
    { id: "general", label: "通用" },
    { id: "models", label: "角色模型" },
    { id: "sidebar", label: "侧栏" },
  ]
  let settingsTab = "general"

  function settingsTabForTarget(target) {
    const id = String(target || "")
    if (id.startsWith("team.sidebar.") || id.startsWith("team.memberAvatar.") || id.startsWith("team.memberAction.")) return "sidebar"
    if (id.startsWith("team.roleModel.")) return "models"
    if (id.startsWith("team.")) return "general"
    return ""
  }

  function renderSettings(view, props) {
    const target = String(props?.target || "")
    const targetTab = settingsTabForTarget(target)
    if (targetTab) settingsTab = targetTab
    if (!settingsState.loaded && !settingsState.loading) loadSettings()
    const models = modelList()
    const modelsVersion = String(models.length)
    const s = normalizeGuiSettings(settingsState.data)
    const roleModels = s.roleModels || {}
    const version = `settings:${settingsTab}:${target}:${changed.Version()}:${JSON.stringify(s)}:${settingsState.loading}:${settingsState.saving}:${settingsState.error}:${modelsVersion}`
    return view.Memo("team-settings", version, () => {
      const templateOptions = [
        { value: "standard", label: "标准小队 · 6 个席位" },
        { value: "lean", label: "精简小队 · 全栈 + 审查" },
        { value: "high-risk", label: "高风险小队 · 高风险需审批" },
      ]
      const concurrencyItems = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: String(n), label: String(n) }))
      const retryItems = [0, 1, 2, 3, 4, 5].map((n) => ({ id: String(n), label: String(n) }))
      const sandboxModeOptions = [
        { value: "off", label: "off · 关闭" },
        { value: "auto", label: "auto · 自动" },
        { value: "read-only", label: "read-only · 只读" },
        { value: "workspace-write", label: "workspace-write · 可写" },
      ]
      const sandboxNetworkOptions = [
        { value: "deny", label: "deny · 默认拒网" },
        { value: "allow", label: "allow · 允许网络" },
      ]
      const sandboxGitWritesOptions = [
        { value: "off", label: "off · 关闭" },
        { value: "narrow", label: "narrow · 有限 Git 写" },
      ]
      const modelOptions = [{ value: "", label: "默认（继承主会话模型）" }]
      const seen = new Set()
      const sortedModels = [...models].sort((a, b) => {
        const pa = String(a?.providerName || a?.providerId || "")
        const pb = String(b?.providerName || b?.providerId || "")
        if (pa !== pb) return pa.localeCompare(pb)
        return String(a?.name || a?.modelId || "").localeCompare(String(b?.name || b?.modelId || ""))
      })
      for (const model of sortedModels.slice(0, 600)) {
        if (!model?.providerId || !model?.modelId) continue
        const value = `${model.providerId}/${model.modelId}`
        if (seen.has(value)) continue
        seen.add(value)
        const provider = model.providerName || model.providerId
        modelOptions.push({
          value,
          label: `${provider} · ${model.name || model.modelId}`,
        })
      }

      const roleRows = Object.keys(ROLE_FALLBACK).map((roleId) => {
        const meta = roleMeta(roleId, null)
        const current = roleModels[roleId]
        const value = current?.providerID && current?.id ? `${current.providerID}/${current.id}` : ""
        const options = value && !seen.has(value) ? [...modelOptions, { value, label: `${value}（当前配置）` }] : modelOptions
        return ui.settingsRow(
          {
            id: `team.roleModel.${roleId}`,
            title: `${meta.label} · 模型`,
            description: meta.hat,
          },
          ui.select({
            key: `role-model:${roleId}`,
            value,
            options,
            onChange: view.Handler((event) => setRoleModel(roleId, event?.value || "")),
          }),
        )
      })

      const tabBar = ui.row({ key: "team-settings-tabs", gap: 4, w: "full", align: "center" },
        SETTINGS_TABS.map((tab) =>
          ui.button({
            key: `settings-tab:${tab.id}`,
            text: tab.label,
            variant: settingsTab === tab.id ? "primary" : "ghost",
            size: "small",
            onPress: view.Handler(() => {
              if (settingsTab === tab.id) return
              settingsTab = tab.id
              changed.Fire()
            }),
          }),
        ),
      )

      const generalNodes = [
        ui.text("以下为新建团队的默认值；已创建团队保留自身设置。", {
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
        ui.settingsList({ title: "默认配置" }, [
          ui.settingsRow(
            { id: "team.template", title: "默认团队模板", description: "team_create 未指定模板时使用" },
            ui.select({
              key: "team-default-template",
              value: s.defaultTemplate || "standard",
              options: templateOptions,
              onChange: view.Handler((event) => updateSetting("defaultTemplate", event?.value || "standard")),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.concurrency",
              title: "全局并发上限",
              description: "同时执行的任务数上限（1-8）；每个团队还受自身 concurrency 约束",
            },
            ui.segmented({
              items: concurrencyItems,
              value: String(s.maxConcurrency ?? 4),
              onChange: view.Handler((event) => {
                const value = Number(event?.value)
                if (Number.isInteger(value)) updateSetting("maxConcurrency", value)
              }),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.retries",
              title: "最大返工次数",
              description: "独立审查未通过时的最大返工轮次（0-5）",
            },
            ui.segmented({
              items: retryItems,
              value: String(s.maxRetries ?? 2),
              onChange: view.Handler((event) => {
                const value = Number(event?.value)
                if (Number.isInteger(value)) updateSetting("maxRetries", value)
              }),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.autoDispatch",
              title: "自动派发任务",
              description: "计划批准后自动派发就绪任务；关闭后改为手动派发",
            },
            ui.switch({
              checked: s.autoDispatch !== false,
              onChange: view.Handler((event) => updateSetting("autoDispatch", Boolean(event?.checked))),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.parallelWrites",
              title: "并行写入（Git worktree）",
              description: "写任务使用独立 git worktree，完成后合并并回写主工作区（未提交）；需干净的 Git 仓库，仅影响新团队",
            },
            ui.switch({
              checked: s.parallelWrites === true,
              onChange: view.Handler((event) => updateSetting("parallelWrites", Boolean(event?.checked))),
            }),
          ),
        ]),
        ui.settingsList({ title: "沙箱" }, [
          ui.settingsRow(
            {
              id: "team.sandboxMode",
              title: "沙箱模式",
              description: "off 关闭（原生工具可用）；auto 写任务可写、其他只读；read-only 全只读；workspace-write 写任务可写、审查/读只读。仅新团队生效，需 macOS sandbox-exec。",
            },
            ui.select({
              key: "team-sandbox-mode",
              value: s.sandboxMode,
              options: sandboxModeOptions,
              onChange: view.Handler((event) => updateSetting("sandboxMode", event?.value || "off")),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.sandboxNetwork",
              title: "沙箱网络",
              description: "deny 默认拒网；allow 允许网络。仅启用沙箱时生效，仅新团队生效。",
            },
            ui.select({
              key: "team-sandbox-network",
              value: s.sandboxNetwork,
              options: sandboxNetworkOptions,
              onChange: view.Handler((event) => updateSetting("sandboxNetwork", event?.value || "deny")),
            }),
          ),
          ui.settingsRow(
            {
              id: "team.sandboxGitWrites",
              title: "沙箱 Git 写",
              description: "off 禁止 git commit/merge；narrow 仅并行写入的沙箱团队可有限 Git 写（谨慎）。仅新团队生效。",
            },
            ui.select({
              key: "team-sandbox-git-writes",
              value: s.sandboxGitWrites,
              options: sandboxGitWritesOptions,
              onChange: view.Handler((event) => updateSetting("sandboxGitWrites", event?.value || "off")),
            }),
          ),
        ]),
        ui.col({ gap: 4, w: "full" }, [
          ui.text("说明：沙箱只作用于 team_exec（原生 edit/read 不是内核沙箱）；读策略放开，不隐藏 .env/HOME 等文件，仅限制写入与网络。", {
            size: 12,
            color: "text-faint",
            wrap: true,
          }),
          ui.text("启用需 macOS sandbox-exec；沙箱设置仅对新团队生效；narrow 存在共享 Git objects 风险。", {
            size: 12,
            color: "text-faint",
            wrap: true,
          }),
          ui.text(
            "说明：并行写入回写不提交、不改 index；writeScopes 仅是审查契约与权限的尽力约束，shell 等工具可能绕过，仍需独立审查兜底。",
            {
              size: 12,
              color: "text-faint",
              wrap: true,
            },
          ),
        ]),
      ]

      const modelNodes = [
        ui.settingsList({ title: "角色模型" }, [
          ...roleRows,
        ]),
      ]

      const sidebarNodes = sidebarSettingsUI && typeof sidebarSettingsUI.renderSidebarSettings === "function"
        ? sidebarSettingsUI.renderSidebarSettings(view, {
          sidebar: s.sidebar,
          memberAvatars: s.memberAvatars,
          memberActions: s.memberActions,
          onChangeSidebar: updateSidebarSetting,
          onChangeMemberAvatar: updateMemberAvatar,
          onChangeMemberAction: updateMemberAction,
          onRepaint: () => changed.Fire(),
        })
        : [
          ui.text("侧栏模块未加载，保留既有设置。", {
            size: 12,
            color: "text-weak",
            wrap: true,
          }),
        ]

      return ui.col({ w: "full", pad: 16, gap: 14 }, [
        ui.row({ gap: 8, align: "center", w: "full" }, [
          ui.icon(TEAM_ICON, { size: 20, color: "text-base" }),
          ui.text("智能体团队", { size: 16, weight: "semibold", grow: 1 }),
          settingsState.loading
            ? ui.text("正在读取…", { size: 12, color: "text-weak" })
            : settingsState.saving
              ? ui.text("保存中…", { size: 12, color: "status-warning" })
              : settingsState.loaded
                ? ui.text("已同步", { size: 12, color: "text-faint" })
                : null,
          ui.iconButton({
            icon: "refresh",
            size: "small",
            variant: "ghost",
            help: "重新读取团队设置",
            onPress: view.Handler(() => loadSettings(true)),
          }),
        ]),
        tabBar,
        ...(settingsState.error
          ? [
              ui.text(`读取/保存失败：${settingsState.error}`, {
                size: 12,
                color: "status-danger",
                wrap: true,
              }),
            ]
          : []),
        ...(settingsTab === "models" ? modelNodes : settingsTab === "sidebar" ? sidebarNodes : generalNodes),
      ])
    })
  }

  // ---------- reactive wiring ----------

  Sessions.Changed.Connect(() => changed.Fire())
  if (Sessions.RoutedChanged?.Connect) {
    Sessions.RoutedChanged.Connect((session) => {
      const id = session?.id || Sessions.Routed()?.id
      if (id) scheduleFetch(id, true)
      scheduleDraftSweep(session?.directory || sessionDirectory(id || ""))
      changed.Fire()
    })
  }
  Server.OnEvent("rpc.agent-team.changed", { allServers: true }).Connect((event) => {
    const raw = event?.data
    const payload =
      raw && typeof raw === "object" && raw.rootSessionID == null && raw.data && typeof raw.data === "object"
        ? raw.data
        : raw || {}
    const root = payload.rootSessionID
    if (payload.detail && root) {
      const detailType = String(payload.detail.type || "")
      if (detailType === "task.dispatched" || detailType === "review.dispatched" || detailType === "team.message") {
        refreshTeamsDirectory(true)
      }
    }
    if (payload.reason === "team.mode" && root) {
      markWanted(root)
      if (typeof payload.enabled === "boolean") {
        sessionMode.set(root, {
          enabled: payload.enabled,
          explicit: Boolean(payload.explicit),
          rootSessionID: root,
          isRoot: true,
          defaultEnabled: true,
        })
        // 防止事件前已发出的旧快照回弹；新快照确认后由 recordTeamMode 清除。
        modeOverride.set(root, { enabled: payload.enabled, at: Date.now() })
        modeSeq += 1
        kickRepaint()
      }
      scheduleFetch(root, true)
    } else if (payload.reason === "team.deleted" && root) {
      forgetDeletedTeam(root)
      refreshTeamsDirectory(true)
    } else if (root) {
      if (teamCache.get(root) || wanted.has(root)) {
        // The event only hints that something changed; the snapshot is the source of truth.
        scheduleFetch(root, true)
      }
      refreshTeamsDirectory(false)
    } else {
      refreshTeamsDirectory(false)
    }
    if (payload.reason === "settings") {
      loadSettings(true)
      refreshTeamsDirectory(true)
    }
    changed.Fire()
  })

  task.spawn(async () => {
    let lastSideWidth = Layout.SideWidth()
    let lastClock = Math.floor(Date.now() / CLOCK_BUCKET)
    for (;;) {
      await task.wait(POLL_SECONDS)
      const sideWidth = Layout.SideWidth()
      if (sideWidth !== lastSideWidth) {
        lastSideWidth = sideWidth
        changed.Fire()
      }
      const now = Date.now()
      refreshTeamsDirectory(false)
      const routed = Sessions.Routed()
      if (routed?.id) markWanted(routed.id)
      const boardState = Layout.PanelState?.("team-board", routed?.id || activeRootKey)
      const boardOpen = Boolean(boardState && boardState !== "closed" && boardState !== "listed")
      if (boardOpen && activeRootKey) markWanted(activeRootKey)
      let interest = false
      for (const [sessionID, seenAt] of [...wanted.entries()]) {
        if (now - seenAt > WANTED_TTL) {
          wanted.delete(sessionID)
          continue
        }
        interest = true
        const entry = teamCache.get(sessionID) || teamCache.get(alias.get(sessionID))
        const last = lastFetch.get(sessionID) || 0
        if (!inflight.has(sessionID) && (now - last > 1200 || !entry)) {
          scheduleFetch(sessionID, false)
        }
      }
      const clock = Math.floor(now / CLOCK_BUCKET)
      if (interest && clock !== lastClock) {
        lastClock = clock
        changed.Fire()
      }
    }
  })

  // ---------- contributions ----------

  // 左侧栏“智能体团队”提醒区：只读小区域（待验收/待处理/进行中），空时整块隐藏；
  // order 0 让它在 sidebar.section 中尽量靠前（是否位于宿主置顶区之上由宿主排序决定）。
  ctx.AddSlot({
    id: "team-reminders",
    at: "sidebar.section",
    order: 0,
    render: (view) => {
      if (typeof sidebarRemindersUI?.renderTeamReminders !== "function") return null
      const s = normalizeGuiSettings(settingsState.data)
      return sidebarRemindersUI.renderTeamReminders(view, {
        teams: sidebarTeamsState.list,
        memberAvatars: s.memberAvatars,
        onOpen: openTeamFromReminder,
      })
    },
  })

  teamModeSlot = ctx.AddSlot({
    id: "team-mode-toggle",
    at: "composer.toolbar",
    order: 12,
    render: (view, props) => {
      const sessionID = props.sessionId
      const directory = draftDirKey(props.directory || sessionDirectory(sessionID || ""))
      // 检测草稿环境消失/切换（含同目录切到既有会话），异步清理待生效草稿，避免渲染期副作用。
      if (!sessionID) {
        if (lastDraftEnv.active && lastDraftEnv.directory && lastDraftEnv.directory !== directory) {
          const previousDir = lastDraftEnv.directory
          lastDraftEnv.directory = directory
          scheduleDraftDeparture(previousDir, "")
          scheduleDraftSweep(directory)
        } else if (!lastDraftEnv.active) {
          lastDraftEnv.active = true
          lastDraftEnv.directory = directory
          lastDraftEnv.knownIDs = knownSessionIDs(directory)
          scheduleDraftSweep(directory)
        }
      } else if (lastDraftEnv.active) {
        const previousDir = lastDraftEnv.directory
        const knownIDs = lastDraftEnv.knownIDs
        lastDraftEnv.active = false
        lastDraftEnv.directory = ""
        lastDraftEnv.knownIDs = new Set()
        if (previousDir) scheduleDraftDeparture(previousDir, sessionID, knownIDs)
      }
      let enabled = true
      let busy = false
      let isDraft = false
      let isRoot = true
      if (!sessionID) {
        const draft = readDraftTeamMode(directory)
        enabled = draft.enabled
        busy = draft.busy
        isDraft = true
      } else {
        const mode = readSessionTeamMode(sessionID)
        enabled = mode.enabled
        busy = mode.busy
        isRoot = mode.isRoot
      }
      if (!isDraft && !isRoot) return null
      const compact = Boolean(props.compact)
      // 桌面端按 key 复用 composer.toolbar 已挂载的开关 widget：宿主 key 与开关 key
      // 都保持稳定（不含 enabled/busy），仅通过 props/Memo version 更新状态，
      // 保留 ui.switch 原生过渡动效，不因状态切换销毁重建节点。
      const hostKey = isDraft ? "team-mode-toggle-host:draft" : "team-mode-toggle-host:session"
      // 订阅宿主 changed 信号：toggleDraftTeamMode / toggleRootTeamMode 的 changed.Fire()
      // 必须让 Memo version 变化，草稿点击开关后无需再点其他控件即可即时刷新。
      const version = `team-mode-toggle:${sessionID || "draft"}:${directory}:${enabled ? 1 : 0}:${busy ? 1 : 0}:${compact ? 1 : 0}:${hostKey}:${modeSeq}:${draftSeq}:${changed.Version()}`
      return view.Memo("team-mode-toggle", version, () => {
        const help = isDraft
          ? enabled
            ? "新会话默认开启智能体团队模式；关闭开关将在下一个新根会话生效"
            : "已设置下一个新根会话关闭团队模式；开启开关恢复默认"
          : enabled
            ? "当前根会话已开启团队模式；关闭开关（有未结束团队时不可关闭）"
            : "当前根会话已关闭团队模式；开启开关恢复"
        return ui.row({ key: hostKey, gap: 5, align: "center" }, [
          ui.switch({
            key: "team-mode-toggle",
            checked: enabled,
            disabled: busy,
            label: "团队模式开关",
            help,
            onChange: view.Handler((ev) => {
              const next = typeof ev?.checked === "boolean" ? ev.checked : !enabled
              if (next === enabled) return
              // 焦点变化唤醒宿主当帧提交重绘：此刻开关仍 enabled，可获焦；
              // 随后同步乐观更新状态，handler 返回后宿主因焦点事件立即提交当帧。
              try {
                Layout.Focus("team-mode-toggle")
              } catch (_) {}
              if (isDraft) void toggleDraftTeamMode(directory, next)
              else if (sessionID) void toggleRootTeamMode(sessionID, next)
              // 80ms 后把焦点归还输入框，避免焦点停在工具栏或打断继续输入。
              try {
                setTimeout(() => {
                  try {
                    Composer?.Focus?.()
                  } catch (_) {}
                }, 80)
              } catch (_) {}
            }),
          }),
          ui.text("团队", {
            key: "team-mode-toggle-label",
            size: compact ? 12 : 13,
            color: enabled ? "text-base" : "text-weak",
            weight: enabled ? "medium" : "regular",
          }),
        ])
      })
    },
  })

  ctx.AddSlot({
    id: "team-badge",
    at: "session.header",
    order: 15,
    render: (view, props) => {
      const sessionID = props.sessionId
      if (!sessionID) return null
      const entry = getEntry(sessionID)
      const team = entry?.data?.team
      const version = `badge:${sessionID}:${team?.rootSessionID || ""}:${team?.revision ?? -1}:${team?.status || ""}:${team?.runningCount ?? 0}:${team?.members?.length ?? 0}:${changed.Version()}`
      return view.Memo("team-badge", version, () => {
        if (!team) return null
        const stats = teamStats(team)
        const total = stats.members.length || team.concurrency || 1
        const running = stats.running
        const label = props.compact ? `团队 ${running}/${total}` : `团队 ${running}/${total}`
        const active = running > 0
        const dotColor = active
          ? "status-warning"
          : team.status === "completed"
            ? "status-success"
            : team.status === "blocked"
              ? "status-danger"
              : team.status === "awaiting_acceptance" || isAwaitingPlan(team)
                ? "status-warning"
                : "border-strong"
        return ui.row(
          {
            role: "button",
            label: `打开团队面板：${team.title || "智能体团队"}，${running}/${total} 位成员${active ? "运行中" : "活跃"}`,
            cursor: "pointer",
            gap: 5,
            align: "center",
            px: 7,
            py: 3,
            radius: 6,
            hover: "surface-hover",
            help: "在侧边栏查看智能体团队",
            onPress: view.Handler(() => togglePanel(sessionID)),
          },
          [
            ui.icon(TEAM_ICON, { size: 15, color: "text-weak" }),
            ui.text(label, { size: 13, color: "text-base", weight: "medium", tabular: true }),
            dot(dotColor, 6),
          ],
        )
      })
    },
  })

  teamPanelContribution = ctx.AddPanel({
    id: "team",
    title: "团队",
    description: "查看团队计划、成员、共享任务板与最近动态",
    icon: TEAM_ICON,
    width: 360,
    order: 15,
    mobile: { title: "团队", order: 15, kind: "menu", icon: TEAM_ICON },
    onFocus: (props) => {
      if (props?.sessionId) scheduleFetch(props.sessionId, true)
    },
    render: (view, props) => {
      const sessionID = props.sessionId
      if (!sessionID) return ui.text("无会话", { color: "text-weak" })
      if (!settingsState.loaded && !settingsState.loading) loadSettings()
      const entry = getEntry(sessionID)
      const side = Layout.SideWidth() || 0
      const width = props.width && props.width > 0 ? (side ? Math.min(props.width, side) : props.width) : side
      const narrow = width > 0 && width < 330
      const team = entry?.data?.team
      const actSession = team?.rootSessionID || sessionID
      const busy = pending.get(rootFor(actSession)) || ""
      const sections = ["members", "tasks", "messages", "activity"].map((id) => `${id}:${isSectionExpanded(actSession, id) ? 1 : 0}`).join(",")
      const s = normalizeGuiSettings(settingsState.data)
      const version = `panel:${actSession}:${team?.revision ?? -1}:${changed.Version()}:${sections}:${width}:${narrow}:${busy}:${JSON.stringify(s.sidebar)}:${JSON.stringify(s.memberAvatars)}:${JSON.stringify(s.memberActions)}`
      return view.Memo("team-panel", version, () => {
        if (!entry) return renderPanelLoading(view)
        if (!team) return renderNoTeam(view, sessionID)
        return renderPanel(view, entry, team, sessionID, { width, narrow, busy })
      })
    },
  })

  ctx.AddPanel({
    id: "team-board",
    title: "任务看板",
    description: "查看任务列、计划与交付进度",
    icon: "layout-right",
    width: 720,
    order: 16,
    mobile: { title: "任务看板", order: 16, kind: "menu", icon: "layout-right" },
    onFocus: (props) => {
      if (props?.sessionId) scheduleFetch(props.sessionId, true)
    },
    render: (view, props) => renderBoard(view, props),
  })

  ctx.AddComposerPill({
    id: "team",
    order: 20,
    show: (props) => {
      if (!props?.sessionId) return null
      return composerPill(props.sessionId)
    },
  })

  settingsContribution = ctx.AddSettingsPage({
    id: "settings",
    title: "智能体团队",
    description: "团队默认模板、并发与重试上限、自动派发、角色模型、侧栏布局与成员头像",
    icon: TEAM_ICON,
    entries: [
      { id: "team.template", title: "默认团队模板", description: "team_create 未指定模板时使用", keywords: "template 模板 standard lean high-risk" },
      { id: "team.concurrency", title: "全局并发上限", description: "同时执行的任务数上限（1-8）", keywords: "concurrency 并发 并行" },
      { id: "team.retries", title: "最大返工次数", description: "独立审查未通过时的最大返工轮次（0-5）", keywords: "retry 重试 返工 maxRetries" },
      { id: "team.autoDispatch", title: "自动派发任务", description: "计划批准后自动派发就绪任务；关闭后可手动继续派发", keywords: "dispatch 派发 自动 继续派发" },
      {
        id: "team.parallelWrites",
        title: "并行写入（Git worktree）",
        description: "每个写任务在独立 git worktree 执行，完成后合并并回写主工作区",
        keywords: "parallel 并行 写入 worktree",
      },
      { id: "team.sandboxMode", title: "沙箱模式", description: "off / auto / read-only / workspace-write，仅新团队生效", keywords: "sandbox 沙箱 模式" },
      { id: "team.sandboxNetwork", title: "沙箱网络", description: "deny 默认拒网；allow 允许网络", keywords: "sandbox 沙箱 网络 network" },
      { id: "team.sandboxGitWrites", title: "沙箱 Git 写", description: "off 禁止 Git 写；narrow 有限 Git 写", keywords: "sandbox 沙箱 git 写" },
      ...Object.keys(ROLE_FALLBACK).map((roleId) => ({
        id: `team.roleModel.${roleId}`,
        title: `${roleMeta(roleId, null).label} · 模型`,
        description: "为该团队角色指定模型",
        keywords: "model 模型 role 角色",
      })),
      ...(Array.isArray(sidebarUI?.SIDEBAR_SETTINGS_ENTRIES) ? sidebarUI.SIDEBAR_SETTINGS_ENTRIES : []),
      ...Object.keys(ROLE_FALLBACK).map((roleId) => ({
        id: `team.memberAvatar.${roleId}`,
        title: `${roleMeta(roleId, null).label} · 头像`,
        description: "选择该角色在团队侧栏中的头像",
        keywords: "avatar 头像 sidebar 侧栏 member 成员 OBA Bloub",
      })),
    ],
    render: (view, props) => renderSettings(view, props),
  })

  ctx.AddMentionProvider({
    id: "roles",
    label: "团队角色",
    icon: TEAM_ICON,
    query: (text) => {
      const q = String(text || "").trim().toLowerCase()
      return Object.keys(ROLE_FALLBACK)
        .map((id) => {
          const role = ROLE_FALLBACK[id]
          return {
            id,
            label: role.label,
            hat: role.hat,
            text: `@${role.label} `,
            note: `团队角色：${role.label}（${id}）`,
          }
        })
        .filter((role) => {
          if (!q) return true
          return (
            role.id.includes(q) ||
            role.label.toLowerCase().includes(q) ||
            role.hat.toLowerCase().includes(q) ||
            `@${role.label}`.toLowerCase().includes(q)
          )
        })
        .slice(0, 12)
        .map((role) => ({
          id: `role:${role.id}`,
          label: role.label,
          description: role.hat,
          text: role.text,
          note: role.note,
        }))
    },
  })

  if (typeof ctx.AddDialog === "function" && reassignEditor) {
    reassignContribution = ctx.AddDialog({
      id: REASSIGN_DIALOG_ID,
      title: "改派角色",
      size: "normal",
      render: (view, props) => renderReassignDialog(view, props),
      onDismiss: () => resolveReassign(null),
    })
  }

  ctx.AddCommand({
    id: "open",
    title: "智能体团队：打开团队面板",
    description: "在当前会话打开或收起智能体团队面板",
    keywords: "team 团队 面板 智能体",
    group: "团队",
    order: 20,
    slash: { name: "team" },
    run: () => {
      const session = Sessions.Routed()
      if (!session?.id) {
        Toast.Info("智能体团队", "当前没有活动会话")
        return
      }
      togglePanel(session.id)
    },
  })

  ctx.AddCommand({
    id: "board",
    title: "智能体团队：打开任务看板",
    description: "在右侧栏打开任务看板，查看任务列与交付进度",
    keywords: "team 团队 看板 board 任务",
    group: "团队",
    order: 21,
    slash: { name: "team-board" },
    run: () => {
      const session = Sessions.Routed()
      openBoard(session?.id || activeRootKey)
    },
  })

  ctx.AddCommand({
    id: "settings",
    title: "智能体团队：团队设置",
    description: "打开智能体团队设置页（通用、角色模型与侧栏/成员头像）",
    keywords: "team 团队 设置 settings 模型",
    group: "团队",
    order: 22,
    slash: { name: "team-settings" },
    run: () => {
      Layout.OpenSettings("settings")
    },
  })

  // 组件卸载/宿主关闭时清理动效定时器与队列，不留残帧或线条。
  try {

  } catch (_) {}
})
