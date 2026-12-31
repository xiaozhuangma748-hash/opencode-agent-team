import { resolve } from "node:path"
import { TEAM_TOOL_NAMES } from "./tools.ts"

export { TEAM_TOOL_NAMES }

export const TEAM_MODE_VERSION = 1
export const DEFAULT_TEAM_MODE_ENABLED = true
export const DRAFT_TTL_MS = 10 * 60 * 1000
export const TEAM_MODE_KEY_PREFIX = "team-mode:"
export const TEAM_MODE_DRAFT_KEY_PREFIX = "team-mode-draft:"

const MAX_PARENT_DEPTH = 64

export function teamModeKey(rootSessionID) {
  return `${TEAM_MODE_KEY_PREFIX}${rootSessionID}`
}

export function normalizeDirKey(directory) {
  if (typeof directory !== "string") return ""
  const trimmed = directory.trim()
  if (!trimmed) return ""
  return resolve(trimmed).replace(/\/+$/, "") || "/"
}

export function draftKeyForDirectory(directory) {
  const key = normalizeDirKey(directory)
  return key ? `${TEAM_MODE_DRAFT_KEY_PREFIX}${key}` : ""
}

export function toEpochMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : Number.NaN
  if (value && typeof value === "object" && typeof value.epochMilliseconds === "number") {
    return Number.isFinite(value.epochMilliseconds) ? value.epochMilliseconds : Number.NaN
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }
  return Number.NaN
}

export function sessionParent(info) {
  return info?.parentID ?? info?.parentId ?? null
}

function unwrapSessionResponse(value) {
  if (value && typeof value === "object" && "data" in value && value.data && typeof value.data === "object" && !("id" in value)) {
    return value.data
  }
  return value || null
}

async function safeGetSession(ctx, sessionID) {
  if (!ctx?.session?.get || !sessionID) return null
  try {
    return unwrapSessionResponse(await ctx.session.get({ sessionID }))
  } catch {
    return null
  }
}

async function safeStorageGet(ctx, key) {
  if (!ctx?.storage?.get || !key) return undefined
  try {
    return await ctx.storage.get(key)
  } catch {
    return undefined
  }
}

function randomToken() {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

// 沿 parentID ?? parentId 向上解析根会话；找不到父会话或出现环时返回 null（调用方按默认开启降级）。
export async function resolveRootSession(sessionID, getSession) {
  if (!sessionID || typeof getSession !== "function") return null
  let current = sessionID
  const visited = new Set([current])
  let info = await getSession(current).catch(() => null)
  if (!info) return null
  let parent = sessionParent(info)
  while (parent) {
    if (visited.has(parent) || visited.size >= MAX_PARENT_DEPTH) return null
    visited.add(parent)
    const parentInfo = await getSession(parent).catch(() => null)
    if (!parentInfo) return null
    current = parent
    info = parentInfo
    parent = sessionParent(parentInfo)
  }
  return { rootSessionID: current, isRoot: current === sessionID }
}

export function normalizeTeamModeRecord(value) {
  if (!value || typeof value !== "object") return null
  if (value.version !== TEAM_MODE_VERSION || typeof value.enabled !== "boolean") return null
  return {
    version: TEAM_MODE_VERSION,
    enabled: value.enabled,
    updatedAt: Number.isFinite(Number(value.updatedAt)) ? Number(value.updatedAt) : 0,
  }
}

export function normalizeDraftRecord(value) {
  if (!value || typeof value !== "object") return null
  if (value.version !== TEAM_MODE_VERSION || value.enabled !== false) return null
  if (typeof value.token !== "string" || !value.token) return null
  const at = Number(value.at)
  if (!Number.isFinite(at) || at <= 0) return null
  return { version: TEAM_MODE_VERSION, enabled: false, at, token: value.token }
}

export function filterTeamTools(tools, enabled) {
  if (enabled !== false || !tools || typeof tools !== "object") return tools
  const filtered = { ...tools }
  for (const name of TEAM_TOOL_NAMES) delete filtered[name]
  return filtered
}

// 无锁读取根会话模式：子会话继承根会话设置；仅在根会话且无显式记录时尝试认领草稿。
export async function readRootTeamMode(ctx, sessionID, options = {}) {
  const info = options.info !== undefined ? options.info : await safeGetSession(ctx, sessionID)
  const resolved = await resolveRootSession(sessionID, async (id) =>
    id === sessionID && info ? info : safeGetSession(ctx, id),
  )
  const rootSessionID = resolved?.rootSessionID || sessionID || ""
  const isRoot = Boolean(resolved?.isRoot)
  const record = rootSessionID
    ? normalizeTeamModeRecord(await safeStorageGet(ctx, teamModeKey(rootSessionID)))
    : null
  let enabled = record ? record.enabled : DEFAULT_TEAM_MODE_ENABLED
  let draftClaimed = false
  if (options.claimDraft && isRoot && rootSessionID && !record && info) {
    const created = toEpochMs(info?.time?.created)
    const at = options.at ?? Date.now()
    const claimed = await claimDraftTeamMode(ctx.storage, {
      rootSessionID,
      sessionCreatedAt: created,
      directory: info?.location?.directory,
      at,
      ttlMs: options.ttlMs ?? DRAFT_TTL_MS,
    }).catch(() => null)
    if (claimed?.claimed) {
      enabled = false
      draftClaimed = true
    }
  }
  return {
    enabled,
    explicit: Boolean(record),
    rootSessionID,
    isRoot,
    defaultEnabled: DEFAULT_TEAM_MODE_ENABLED,
    draftClaimed,
  }
}

// 草稿写入/清除；enabled=false 返回 token，后续清除/覆盖用 token 校验避免旧窗口误删新草稿。
export async function setDraftTeamModeRecord(storage, { directory, enabled, token, at = Date.now() }) {
  const dirKey = normalizeDirKey(directory)
  if (!dirKey) throw new Error("设置草稿团队模式需要有效的目录")
  const key = draftKeyForDirectory(dirKey)
  const current = normalizeDraftRecord(await storage.get(key).catch(() => undefined))
  if (enabled !== false) {
    if (token && current && current.token !== token) {
      return { ok: true, cleared: false, reason: "token_mismatch", draft: current }
    }
    await storage.remove(key)
    return { ok: true, cleared: true, draft: null }
  }
  const nextToken = token && current?.token === token ? token : randomToken()
  const draft = { version: TEAM_MODE_VERSION, enabled: false, at, token: nextToken }
  await storage.set(key, draft)
  return { ok: true, cleared: false, draft, token: nextToken }
}

async function draftKeysForClaim(storage, directory) {
  const key = directory ? draftKeyForDirectory(directory) : ""
  if (key) return [key]
  try {
    const page = await storage.scan({ prefix: TEAM_MODE_DRAFT_KEY_PREFIX, limit: 50 })
    return (page?.entries || []).map((entry) => entry.key).filter(Boolean)
  } catch {
    return []
  }
}

// 首次新根会话认领草稿：created 必须在草稿之后、TTL 内、且无显式 team-mode 记录。
export async function claimDraftTeamMode(storage, { rootSessionID, sessionCreatedAt, directory, at = Date.now(), ttlMs = DRAFT_TTL_MS }) {
  if (!rootSessionID || !Number.isFinite(sessionCreatedAt)) return { claimed: false, reason: "no_created_time" }
  const keys = await draftKeysForClaim(storage, directory)
  for (const key of keys) {
    const raw = await storage.get(key).catch(() => undefined)
    const draft = normalizeDraftRecord(raw)
    if (!draft) {
      if (raw) await storage.remove(key).catch(() => {})
      continue
    }
    const age = at - draft.at
    if (age > ttlMs || age < 0) {
      await storage.remove(key).catch(() => {})
      continue
    }
    if (sessionCreatedAt <= draft.at) continue
    await storage.set(teamModeKey(rootSessionID), {
      version: TEAM_MODE_VERSION,
      enabled: false,
      updatedAt: at,
    })
    const after = normalizeDraftRecord(await storage.get(key).catch(() => undefined))
    if (!after || after.token === draft.token) await storage.remove(key).catch(() => {})
    return { claimed: true, draft, key }
  }
  return { claimed: false, reason: "no_draft" }
}

export function buildTeamGuidance({ enabled, isRoot, team }) {
  if (enabled === false || !isRoot) return null
  const lines = [
    "【智能体团队模式（已开启）】",
    "对于需要实际执行、改文件或交付成果的任务，应由你在根会话主动使用团队工具组织执行，不要要求用户手动创建团队。",
    "简单问答、解释、方案讨论或只读查阅可直接回答，无需建团或追加任务。",
  ]
  if (!team) {
    lines.push(
      "当前根会话还没有团队：对需要实际执行/交付的任务，先自动调用 team_create（从用户提示词提炼 title/brief/acceptanceCriteria，并按任务量选择 template/concurrency），紧接着立即调用 team_propose_plan 提交可执行的 tasks（含角色、验收标准、writeScopes 与必需证据）；计划等待人类批准，批准后引擎自动派发。",
    )
    return lines.join("\n")
  }
  lines.push(
    `当前根会话已有团队「${team.title}」（teamID=${team.id}，status=${team.status}，planStatus=${team.planStatus}）：禁止再次调用 team_create；同一根会话始终复用同一团队。`,
  )
  if (team.status === "cancelled") {
    lines.push("团队已取消，取消是终态，不能在当前会话复活或重建团队；如需新的团队交付，请在新根会话开始。")
    return lines.join("\n")
  }
  switch (team.status) {
    case "planning":
      if (team.planStatus === "awaiting_approval") {
        lines.push("计划已提交，等待人类在团队面板/看板批准；批准前不要自行改文件或催促派发。")
      } else if (team.planStatus === "rejected") {
        lines.push(`计划已被人类退回（原因：${team.planRejectedReason || "见团队面板"}），请按原因调用 team_propose_plan 重新提交计划。`)
      } else {
        lines.push("请立即调用 team_propose_plan 提交计划，任务必须声明角色、验收标准、writeScopes 与必需证据。")
      }
      break
    case "active":
    case "blocked":
    case "integration_ready":
      lines.push("按团队流程推进：只处理阻塞/裁决（team_message、team_report_blocker），补充遗漏用 team_add_task；按人类要求撤回/替代旧任务时用 team_cancel_task 或 team_add_task 的 supersedes，需恢复 blocked 任务时用 team_retry_task；全部任务通过独立审查后调用 team_finalize 提交最终报告，再由人类验收。")
      if (team.status === "integration_ready") lines.push("当前全部任务已通过审查，请检查交付并尽快调用 team_finalize。")
      if (team.status === "blocked") lines.push("当前团队阻塞，请按阻塞原因处理，或用 team_add_task 追加（或 supersedes 替代）修复任务；也可按人类要求用 team_retry_task 重试 blocked 任务或 team_cancel_task 取消任务。")
      break
    case "awaiting_acceptance":
    case "completed":
      lines.push(
        `上一轮最终报告处于${team.status === "completed" ? "已完成最终验收" : "等待人类验收"}状态；若用户要求继续交付或补充遗漏，直接调用 team_add_task 在同一团队追加任务即可重新激活（不要调用 team_create；上一份最终报告会归档，历史任务/证据/审查结论保留）。若只是问答可直接回答。`,
      )
      break
    default:
      lines.push("请用 team_status 查看团队状态并按面板指引推进。")
  }
  return lines.join("\n")
}

// session.hook 入口：绝不调用 engine.exclusive / snapshot / getStatus；团队状态仅同步读内存 Map。
export async function evaluateSessionHook(event, { ctx, engine, injectGuidance = false, at = Date.now() }) {
  const mode = await readRootTeamMode(ctx, event?.sessionID, { claimDraft: true, at })
  if (mode.enabled === false) event.tools = filterTeamTools(event.tools, false)
  let guidanceInjected = false
  if (injectGuidance && mode.enabled && mode.isRoot && mode.rootSessionID && Array.isArray(event.system)) {
    let team = null
    try {
      team = engine?.findTeamBySession?.(mode.rootSessionID) || null
    } catch {
      team = null
    }
    const text = buildTeamGuidance({ enabled: mode.enabled, isRoot: mode.isRoot, team })
    if (text) {
      event.system.push({ type: "text", text })
      guidanceInjected = true
    }
  }
  return { ...mode, guidanceInjected }
}

export async function evaluateToolGuard(ctx, event) {
  const tool = typeof event?.tool === "string" ? event.tool : event?.info?.name
  if (!TEAM_TOOL_NAMES.includes(tool)) return { blocked: false }
  const mode = await readRootTeamMode(ctx, event?.sessionID, { claimDraft: true })
  if (mode.enabled === false) {
    throw new Error("当前根会话已关闭「团队」模式，团队工具不可用；请在根会话打开「团队」开关后重试（子会话继承根会话设置）。")
  }
  return { blocked: false, mode }
}
