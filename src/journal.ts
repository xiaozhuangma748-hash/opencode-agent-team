/**
 * TeamJournal — 自包含的团队快照日志、Checkpoint 与投影重建模块。
 *
 * 设计定位：
 * - 权威日志：每团队一条不可变事件流，事件载荷是完整团队快照（snapshot journal），不是命令/增量事件。
 * - 投影缓存：保留 `team:<teamID>` 作为 v1 兼容投影；模块负责读写/校验它，投影内不写任何 journal 前缀或 _liveLead 前缀字段。
 * - 迁移兼容：无 manifest 的旧 `team:<teamID>` 可通过 ensureLegacyTeam/ensureLegacyTeams 生成 baseline。
 *
 * Key 约定（teamID 在 manifest/event/checkpoint 中使用 encodeURIComponent 编码）：
 * - 投影：      team:<teamID>（保持 v1 原始 key，不编码）
 * - manifest：  team-stream:<encodedTeamID>
 * - 事件：      team-event:<encodedTeamID>:<incarnation>:<seq10>
 * - checkpoint：team-ckpt:<encodedTeamID>:<incarnation>:<seq10>
 *
 * 主要 API：
 * - ensureLegacyTeam(team) / ensureLegacyTeams(teams)
 * - persistTeam(team, { reason?, eventType?, recordTelemetry? })
 *     语义变更总是追加事件；仅 member.tokens/cost/lastSeenAt/promptedAt/promptAttempts/idleSince
 *     等遥测字段变化时默认只更新投影，不追加事件；recordTelemetry:true 可强制追加事件。
 *     事件/投影/manifest 写入失败抛 JournalError；checkpoint 写入失败不抛错、不裁剪，通过 warnings 返回。
 * - loadTeams()：轻量加载；正常路径只扫描投影和 manifest，不扫描事件。返回可用团队、隔离/降级诊断。
 * - inspectTeam(teamID) / getStatus(teamID)：只读状态，不修复、不扫描事件。
 * - verifyTeam(teamID)：只读校验 checkpoint/事件链与投影，不写回。
 * - rebuildTeam(teamID, { allowDataLoss? })：显式重建投影；缺口/损坏默认返回 degraded 且不覆盖现有投影；
 *     allowDataLoss:true 时回退到最近连续有效位置并提升 revision（至少 revisionHighWater+1）。
 * - deleteTeam(teamID)：先写 deleting tombstone，再分页清理所有 incarnation 的事件/checkpoint/投影，
 *     最后保留极小 deleted manifest，防止旧流复活。
 *
 * 说明：本模块不做锁；调用方（engine）需在现有 exclusive 文件锁/队列内调用写方法。
 */

import { createHash, randomUUID } from "node:crypto"

export const JOURNAL_MANIFEST_VERSION = 1
export const JOURNAL_EVENT_SCHEMA_VERSION = 2
export const DEFAULT_CHECKPOINT_SCHEMA_VERSION = 2
export const DEFAULT_CHECKPOINT_EVERY = 16
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

const MAX_SEQ = 9_999_999_999
const HEX64 = /^[a-f0-9]{64}$/
const SAFE_INCARNATION = /^[A-Za-z0-9_-]{1,80}$/
const TELEMETRY_MEMBER_FIELDS = ["tokens", "cost", "lastSeenAt", "promptedAt", "promptAttempts", "idleSince"] as const
const MANIFEST_STATES = new Set([
  "active",
  "appending",
  "migrating",
  "degraded",
  "deleting",
  "deleted",
])

export interface JournalStorageEntry {
  key: string
  value: unknown
}

export interface JournalStorageScanOptions {
  prefix: string
  after?: string
  limit?: number
}

export interface JournalStorageScanResult {
  entries: readonly JournalStorageEntry[]
  next?: string
}

/** 与 @opencode/plugin/dist/promise/storage.d.ts 的 StorageDomain 结构一致，但不依赖运行时类型。 */
export interface JournalStorage {
  get(key: string): Promise<unknown | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: JournalStorageScanOptions): Promise<JournalStorageScanResult>
}

export type TeamSnapshot = Record<string, any>

export type JournalDiagnosticSeverity = "warning" | "error"

export interface JournalDiagnostic {
  teamID: string
  code: string
  severity: JournalDiagnosticSeverity
  message: string
  at: number
  state?: string
  seq?: number
  details?: Record<string, unknown>
}

export type ManifestState = "active" | "appending" | "migrating" | "degraded" | "deleting" | "deleted"

export interface PendingEventMeta {
  seq: number
  eventID: string
  hash: string
  type: string
  reason: string
  revision: number
  boardRevision: number
  recordedAt: number
  prevHash: string | null
  /** 精确快照（含遥测字段）的 hash，兼容旧格式与强校验。 */
  projectionHash: string
  /** 权威快照（移除遥测字段）的 hash；新 pending 均写入。 */
  authoritativeHash?: string
  bytes: number
}

export interface TeamManifest {
  manifestVersion: number
  teamID: string
  incarnation: string | null
  state: ManifestState
  lastSeq: number
  checkpointSeq: number
  lastEventID: string | null
  lastEventHash: string | null
  revisionHighWater: number
  /** 精确投影快照（含遥测字段）的 hash；用于精确缓存一致性与向后兼容。 */
  projectionHash: string | null
  /** 投影权威内容（stripTelemetryForHash 后）的 hash；比较口径统一走此字段（旧 manifest 缺失时回退 projectionHash）。 */
  authoritativeHash?: string | null
  bytesSinceCheckpoint: number
  updatedAt: number
  pending?: PendingEventMeta
  diagnostic?: JournalDiagnostic
  deletedAt?: number
}

export type TeamEventPayload =
  | { kind: "team.snapshot"; team: TeamSnapshot }
  | { kind: "team.migrated"; team: TeamSnapshot }
  | { kind: "team.adopted"; team: TeamSnapshot }
  | { kind: "team.deleted"; deletedAt: number; lastRevision: number }

export interface TeamEvent {
  eventSchemaVersion: number
  teamID: string
  incarnation: string
  seq: number
  eventID: string
  type: string
  reason: string
  revision: number
  boardRevision: number
  recordedAt: number
  prevHash: string | null
  hash: string
  payload: TeamEventPayload
}

export interface TeamCheckpoint {
  checkpointSchemaVersion: number
  teamID: string
  incarnation: string
  seq: number
  revision: number
  boardRevision: number
  lastEventID: string
  lastEventHash: string
  createdAt: number
  team: TeamSnapshot
  hash: string
}

export interface TeamJournalOptions {
  storage: JournalStorage
  checkpointEvery?: number
  maxBytes?: number
  prune?: boolean
  now?: () => number
  randomId?: (prefix?: string) => string
  checkpointSchemaVersion?: number
  onWarning?: (message: string, detail?: Record<string, unknown>) => void
}

export interface PersistTeamOptions {
  reason?: string
  eventType?: string
  /** true 时即使只有遥测字段变化（或快照完全不变）也强制追加事件；默认 false。 */
  recordTelemetry?: boolean
  /** 强制本次追加后写 checkpoint。 */
  forceCheckpoint?: boolean
}

export interface PersistResult {
  ok: true
  teamID: string
  incarnation: string
  seq: number
  eventID: string
  checkpointSeq: number
  revision: number
  boardRevision: number
  telemetryOnly: boolean
  changed: boolean
  checkpointCreated: boolean
  prunedEvents: number
  warnings: string[]
  diagnostic?: JournalDiagnostic
  migrated?: boolean
  adopted?: boolean
}

export interface EnsureTeamResult {
  ok: boolean
  teamID: string
  degraded: boolean
  migrated?: boolean
  created?: boolean
  adopted?: boolean
  rebuilt?: boolean
  recreated?: boolean
  already?: boolean
  quarantined?: boolean
  incarnation?: string
  seq?: number
  eventID?: string | null
  checkpointSeq?: number
  revision?: number
  team?: TeamSnapshot
  error?: string
  diagnostic?: JournalDiagnostic
  issues?: JournalDiagnostic[]
}

export interface LoadTeamsResult {
  teams: TeamSnapshot[]
  diagnostics: JournalDiagnostic[]
  legacyTeamIDs: string[]
  degradedTeamIDs: string[]
  deletedTeamIDs: string[]
}

export interface InspectTeamResult {
  teamID: string
  exists: boolean
  state: string
  manifest: TeamManifest | null
  projection: TeamSnapshot | null
  projectionMatches: boolean | null
  degraded: boolean
  diagnostic?: JournalDiagnostic
  manifestCorrupt?: boolean
  projectionCorrupt?: boolean
}

export interface TeamStatus {
  teamID: string
  exists: boolean
  state: string
  incarnation: string | null
  lastSeq: number
  checkpointSeq: number
  lastEventID: string | null
  revisionHighWater: number
  degraded: boolean
  projectionPresent: boolean
  projectionMatches: boolean | null
  diagnostic?: JournalDiagnostic
  manifest: TeamManifest | null
}

export interface VerifyTeamResult {
  ok: boolean
  teamID: string
  state: string
  degraded: boolean
  throughSeq: number
  lastSeq: number
  checkpointSeq?: number
  base?: { kind: "checkpoint" | "genesis"; seq: number }
  team: TeamSnapshot | null
  projectionMatches: boolean
  issues: JournalDiagnostic[]
  manifest: TeamManifest | null
}

export interface RebuildTeamResult {
  ok: boolean
  teamID: string
  state?: string
  degraded: boolean
  rebuilt: boolean
  dataLoss: boolean
  deleted?: boolean
  seq: number
  revision?: number
  checkpointSeq?: number
  eventID?: string | null
  team?: TeamSnapshot | null
  diagnostic?: JournalDiagnostic
  issues: JournalDiagnostic[]
  error?: string
}

export interface DeleteTeamResult {
  ok: true
  teamID: string
  deleted: true
  alreadyDeleted?: boolean
  incarnation: string | null
  removedEvents: number
  removedCheckpoints: number
  projectionRemoved: boolean
  diagnostic?: JournalDiagnostic
}

export class JournalError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = "JournalError"
    this.code = code
    this.details = details
  }
}

// ---------- 通用工具 ----------

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function isEphemeralKey(key: string): boolean {
  return key === "_liveLeadTokens" || key === "_liveLeadCost" || key.startsWith("_live") || key.startsWith("journal") || key.startsWith("_journal")
}

function sanitizeValue(value: unknown, depth = 0): any {
  if (depth > 100) throw new JournalError("invalid_team", "team snapshot nesting is too deep")
  if (value === null) return null
  const type = typeof value
  if (type === "string" || type === "boolean") return value
  if (type === "number") return Number.isFinite(value) ? value : null
  if (type === "undefined" || type === "function" || type === "symbol") return undefined
  if (type === "bigint") throw new JournalError("invalid_json", "BigInt is not JSON-serializable")
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = sanitizeValue(item, depth + 1)
      return normalized === undefined ? null : normalized
    })
  }
  if (isRecord(value)) {
    const out: Record<string, any> = {}
    for (const key of Object.keys(value)) {
      if (isEphemeralKey(key)) continue
      const normalized = sanitizeValue(value[key], depth + 1)
      if (normalized !== undefined) out[key] = normalized
    }
    return out
  }
  // Date 等非普通对象走 JSON 往返，保持 JSON 语义。
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return undefined
    return sanitizeValue(JSON.parse(text), depth + 1)
  } catch {
    throw new JournalError("invalid_json", "value is not JSON-serializable")
  }
}

/** 深拷贝并剥离 _liveLead*、journal* 等非持久临时字段；要求团队有非空字符串 id。 */
export function sanitizeTeamSnapshot(team: unknown): TeamSnapshot {
  if (!isRecord(team)) throw new JournalError("invalid_team", "team snapshot must be a plain object")
  if (!isNonEmptyString(team.id)) throw new JournalError("invalid_team", "team snapshot must have a non-empty string id")
  const out = sanitizeValue(team)
  if (!isRecord(out) || out.id !== team.id) throw new JournalError("invalid_team", "team snapshot normalization failed")
  return out as TeamSnapshot
}

function normalizeCanonical(value: unknown): any {
  if (value === null) return null
  const type = typeof value
  if (type === "string" || type === "boolean") return value
  if (type === "number") return Number.isFinite(value) ? value : null
  if (type === "undefined" || type === "function" || type === "symbol") return undefined
  if (type === "bigint") throw new JournalError("invalid_json", "BigInt is not JSON-serializable")
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = normalizeCanonical(item)
      return normalized === undefined ? null : normalized
    })
  }
  if (isRecord(value)) {
    const out: Record<string, any> = {}
    for (const key of Object.keys(value).sort()) {
      const normalized = normalizeCanonical(value[key])
      if (normalized !== undefined) out[key] = normalized
    }
    return out
  }
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return undefined
    return normalizeCanonical(JSON.parse(text))
  } catch {
    throw new JournalError("invalid_json", "value is not JSON-serializable")
  }
}

/** 稳定 JSON：对象 key 排序、数组保序、对象中的 undefined 丢弃、数组中的 undefined 转 null。 */
export function canonicalJson(value: unknown): string {
  const normalized = normalizeCanonical(value)
  return JSON.stringify(normalized === undefined ? null : normalized)
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

export const hashJson = hashCanonical

/** 仅用于比较“权威字段是否变化”：忽略成员遥测字段，保留 revision/updatedAt/状态/消息/队列等。 */
export function stripTelemetryForHash(team: TeamSnapshot): TeamSnapshot {
  const snapshot = sanitizeTeamSnapshot(team)
  if (Array.isArray(snapshot.members)) {
    snapshot.members = snapshot.members.map((member: any) => {
      if (!isRecord(member)) return member
      const copy = { ...member }
      for (const field of TELEMETRY_MEMBER_FIELDS) delete copy[field]
      return copy
    })
  }
  return snapshot
}

/** 投影/快照的权威哈希：忽略成员遥测字段，严格覆盖所有非遥测字段。 */
export function hashTeamAuthoritative(team: TeamSnapshot): string {
  return hashCanonical(stripTelemetryForHash(team))
}

/** manifest 的权威哈希口径：新 manifest 用 authoritativeHash；旧 manifest 回退 projectionHash。 */
function manifestAuthoritativeHash(manifest: TeamManifest): string | null {
  if (isNonEmptyString(manifest.authoritativeHash)) return manifest.authoritativeHash
  return manifest.projectionHash
}

/** 统一投影匹配：新 manifest 只认权威哈希；旧 manifest 兼容权威哈希或精确 full hash。 */
function projectionMatchesManifest(team: TeamSnapshot, manifest: TeamManifest): boolean {
  if (isNonEmptyString(manifest.authoritativeHash)) {
    return hashTeamAuthoritative(team) === manifest.authoritativeHash
  }
  if (!manifest.projectionHash) return false
  return hashTeamAuthoritative(team) === manifest.projectionHash || hashCanonical(team) === manifest.projectionHash
}

// ---------- key 与序列化 ----------

export function encodeTeamID(teamID: string): string {
  if (!isNonEmptyString(teamID)) throw new JournalError("invalid_team_id", "teamID must be a non-empty string")
  return encodeURIComponent(teamID)
}

export function teamProjectionKey(teamID: string): string {
  return `team:${teamID}`
}

export function manifestKey(teamID: string): string {
  return `team-stream:${encodeTeamID(teamID)}`
}

export function formatSeq(seq: number): string {
  if (!isPositiveInteger(seq) || seq > MAX_SEQ) throw new JournalError("invalid_seq", `seq must be an integer between 1 and ${MAX_SEQ}`)
  return String(seq).padStart(10, "0")
}

function assertIncarnation(incarnation: string): string {
  if (typeof incarnation !== "string" || !SAFE_INCARNATION.test(incarnation)) {
    throw new JournalError("invalid_incarnation", "incarnation must match /^[A-Za-z0-9_-]{1,80}$/")
  }
  return incarnation
}

export function eventKey(teamID: string, incarnation: string, seq: number): string {
  return `team-event:${encodeTeamID(teamID)}:${assertIncarnation(incarnation)}:${formatSeq(seq)}`
}

export function checkpointKey(teamID: string, incarnation: string, seq: number): string {
  return `team-ckpt:${encodeTeamID(teamID)}:${assertIncarnation(incarnation)}:${formatSeq(seq)}`
}

export function eventPrefix(teamID: string, incarnation?: string): string {
  const base = `team-event:${encodeTeamID(teamID)}:`
  return incarnation ? `${base}${assertIncarnation(incarnation)}:` : base
}

export function checkpointPrefix(teamID: string, incarnation?: string): string {
  const base = `team-ckpt:${encodeTeamID(teamID)}:`
  return incarnation ? `${base}${assertIncarnation(incarnation)}:` : base
}

function parseSeqFromKey(key: string, prefix: string): number | null {
  if (!key.startsWith(prefix)) return null
  const tail = key.slice(prefix.length)
  if (!/^\d{10}$/.test(tail)) return null
  const seq = Number(tail)
  return isPositiveInteger(seq) ? seq : null
}

// ---------- 事件与 checkpoint 规范化/校验 ----------

function normalizeEventPayload(payload: unknown): TeamEventPayload {
  if (!isRecord(payload)) throw new JournalError("invalid_event", "event payload must be an object")
  const kind = payload.kind
  if (kind === "team.snapshot" || kind === "team.migrated" || kind === "team.adopted") {
    const team = sanitizeTeamSnapshot(payload.team)
    return { kind, team }
  }
  if (kind === "team.deleted") {
    return {
      kind,
      deletedAt: isFiniteNumber(payload.deletedAt) ? payload.deletedAt : 0,
      lastRevision: isFiniteNumber(payload.lastRevision) ? payload.lastRevision : 0,
    }
  }
  throw new JournalError("invalid_event", `unsupported event payload kind: ${String(kind)}`)
}

function eventHashBase(event: {
  teamID: string
  incarnation: string
  seq: number
  type: string
  reason: string
  revision: number
  boardRevision: number
  recordedAt: number
  prevHash: string | null
  payload: unknown
}) {
  return {
    eventSchemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    teamID: event.teamID,
    incarnation: event.incarnation,
    seq: event.seq,
    type: event.type,
    reason: event.reason,
    revision: event.revision,
    boardRevision: event.boardRevision,
    recordedAt: event.recordedAt,
    prevHash: event.prevHash,
    payload: normalizeEventPayload(event.payload),
  }
}

export function computeEventHash(event: {
  teamID: string
  incarnation: string
  seq: number
  type: string
  reason: string
  revision: number
  boardRevision: number
  recordedAt: number
  prevHash: string | null
  payload: unknown
}): string {
  return hashCanonical(eventHashBase(event))
}

export function createTeamEvent(input: {
  teamID: string
  incarnation: string
  seq: number
  type: string
  reason: string
  revision: number
  boardRevision: number
  recordedAt: number
  prevHash: string | null
  payload: TeamEventPayload
}): TeamEvent {
  const payload = normalizeEventPayload(input.payload)
  if ((payload.kind === "team.snapshot" || payload.kind === "team.migrated" || payload.kind === "team.adopted") && payload.team.id !== input.teamID) {
    throw new JournalError("invalid_event", "event payload team.id does not match teamID")
  }
  const base = eventHashBase({ ...input, payload })
  const hash = hashCanonical(base)
  const eventID = `evt_${hash.slice(0, 24)}`
  return {
    eventSchemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    teamID: input.teamID,
    incarnation: assertIncarnation(input.incarnation),
    seq: input.seq,
    eventID,
    type: input.type,
    reason: input.reason,
    revision: input.revision,
    boardRevision: input.boardRevision,
    recordedAt: input.recordedAt,
    prevHash: input.prevHash,
    hash,
    payload,
  }
}

export function parseTeamEvent(raw: unknown): TeamEvent | null {
  try {
    if (!isRecord(raw)) return null
    if (raw.eventSchemaVersion !== JOURNAL_EVENT_SCHEMA_VERSION) return null
    if (!isNonEmptyString(raw.teamID) || !isNonEmptyString(raw.incarnation) || !SAFE_INCARNATION.test(raw.incarnation)) return null
    if (!isPositiveInteger(raw.seq)) return null
    if (!isNonEmptyString(raw.eventID) || !isNonEmptyString(raw.type) || !isNonEmptyString(raw.reason)) return null
    if (!isNonNegativeInteger(raw.revision) || !isNonNegativeInteger(raw.boardRevision)) return null
    if (!isFiniteNumber(raw.recordedAt)) return null
    if (raw.prevHash !== null && !isHex64(raw.prevHash)) return null
    if (!isHex64(raw.hash)) return null
    const payload = normalizeEventPayload(raw.payload)
    if ((payload.kind === "team.snapshot" || payload.kind === "team.migrated" || payload.kind === "team.adopted") && payload.team.id !== raw.teamID) return null
    const base = eventHashBase({
      teamID: raw.teamID,
      incarnation: raw.incarnation,
      seq: raw.seq,
      type: raw.type,
      reason: raw.reason,
      revision: raw.revision,
      boardRevision: raw.boardRevision,
      recordedAt: raw.recordedAt,
      prevHash: raw.prevHash,
      payload,
    })
    const hash = hashCanonical(base)
    if (raw.hash !== hash) return null
    if (raw.eventID !== `evt_${hash.slice(0, 24)}`) return null
    return {
      eventSchemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      teamID: raw.teamID,
      incarnation: raw.incarnation,
      seq: raw.seq,
      eventID: raw.eventID,
      type: raw.type,
      reason: raw.reason,
      revision: raw.revision,
      boardRevision: raw.boardRevision,
      recordedAt: raw.recordedAt,
      prevHash: raw.prevHash,
      hash,
      payload,
    }
  } catch {
    return null
  }
}

function checkpointHashBase(checkpoint: {
  checkpointSchemaVersion: number
  teamID: string
  incarnation: string
  seq: number
  revision: number
  boardRevision: number
  lastEventID: string
  lastEventHash: string
  createdAt: number
  team: unknown
}) {
  return {
    checkpointSchemaVersion: checkpoint.checkpointSchemaVersion,
    teamID: checkpoint.teamID,
    incarnation: checkpoint.incarnation,
    seq: checkpoint.seq,
    revision: checkpoint.revision,
    boardRevision: checkpoint.boardRevision,
    lastEventID: checkpoint.lastEventID,
    lastEventHash: checkpoint.lastEventHash,
    createdAt: checkpoint.createdAt,
    team: sanitizeTeamSnapshot(checkpoint.team),
  }
}

export function createCheckpoint(input: {
  checkpointSchemaVersion: number
  teamID: string
  incarnation: string
  seq: number
  revision: number
  boardRevision: number
  lastEventID: string
  lastEventHash: string
  createdAt: number
  team: TeamSnapshot
}): TeamCheckpoint {
  const base = checkpointHashBase(input)
  const hash = hashCanonical(base)
  return { ...base, team: base.team, hash }
}

export function parseCheckpoint(raw: unknown, expectedSchemaVersion: number): TeamCheckpoint | null {
  try {
    if (!isRecord(raw)) return null
    if (raw.checkpointSchemaVersion !== expectedSchemaVersion) return null
    if (!isNonEmptyString(raw.teamID) || !isNonEmptyString(raw.incarnation) || !SAFE_INCARNATION.test(raw.incarnation)) return null
    if (!isPositiveInteger(raw.seq)) return null
    if (!isNonNegativeInteger(raw.revision) || !isNonNegativeInteger(raw.boardRevision)) return null
    if (!isNonEmptyString(raw.lastEventID) || !isHex64(raw.lastEventHash)) return null
    if (!isFiniteNumber(raw.createdAt)) return null
    if (!isHex64(raw.hash)) return null
    const base = checkpointHashBase({
      checkpointSchemaVersion: raw.checkpointSchemaVersion,
      teamID: raw.teamID,
      incarnation: raw.incarnation,
      seq: raw.seq,
      revision: raw.revision,
      boardRevision: raw.boardRevision,
      lastEventID: raw.lastEventID,
      lastEventHash: raw.lastEventHash,
      createdAt: raw.createdAt,
      team: raw.team,
    })
    if (base.team.id !== raw.teamID) return null
    const hash = hashCanonical(base)
    if (raw.hash !== hash) return null
    return { ...base, hash }
  } catch {
    return null
  }
}

function parsePendingMeta(raw: unknown): PendingEventMeta | null {
  try {
    if (!isRecord(raw)) return null
    if (!isPositiveInteger(raw.seq)) return null
    if (!isNonEmptyString(raw.eventID) || !isHex64(raw.hash)) return null
    if (!isNonEmptyString(raw.type) || !isNonEmptyString(raw.reason)) return null
    if (!isNonNegativeInteger(raw.revision) || !isNonNegativeInteger(raw.boardRevision)) return null
    if (!isFiniteNumber(raw.recordedAt)) return null
    if (raw.prevHash !== null && !isHex64(raw.prevHash)) return null
    if (!isHex64(raw.projectionHash)) return null
    if (raw.authoritativeHash !== undefined && !isHex64(raw.authoritativeHash)) return null
    if (!isFiniteNumber(raw.bytes) || raw.bytes < 0) return null
    return {
      seq: raw.seq,
      eventID: raw.eventID,
      hash: raw.hash,
      type: raw.type,
      reason: raw.reason,
      revision: raw.revision,
      boardRevision: raw.boardRevision,
      recordedAt: raw.recordedAt,
      prevHash: raw.prevHash,
      projectionHash: raw.projectionHash,
      ...(raw.authoritativeHash !== undefined ? { authoritativeHash: raw.authoritativeHash } : {}),
      bytes: raw.bytes,
    }
  } catch {
    return null
  }
}

function parseDiagnostic(raw: unknown): JournalDiagnostic | undefined {
  if (!isRecord(raw)) return undefined
  if (!isNonEmptyString(raw.teamID) || !isNonEmptyString(raw.code) || !isNonEmptyString(raw.message)) return undefined
  if (raw.severity !== "warning" && raw.severity !== "error") return undefined
  if (!isFiniteNumber(raw.at)) return undefined
  const out: JournalDiagnostic = {
    teamID: raw.teamID,
    code: raw.code,
    severity: raw.severity,
    message: raw.message,
    at: raw.at,
  }
  if (isNonEmptyString(raw.state)) out.state = raw.state
  if (isFiniteNumber(raw.seq)) out.seq = raw.seq
  if (isRecord(raw.details)) out.details = raw.details
  return out
}

function parseManifest(raw: unknown): TeamManifest | null {
  try {
    if (!isRecord(raw)) return null
    if (raw.manifestVersion !== JOURNAL_MANIFEST_VERSION) return null
    if (!isNonEmptyString(raw.teamID)) return null
    if (raw.incarnation !== null && (typeof raw.incarnation !== "string" || !SAFE_INCARNATION.test(raw.incarnation))) return null
    if (typeof raw.state !== "string" || !MANIFEST_STATES.has(raw.state)) return null
    if (!isNonNegativeInteger(raw.lastSeq)) return null
    if (!isNonNegativeInteger(raw.checkpointSeq) || raw.checkpointSeq > raw.lastSeq) return null
    if (raw.lastEventID !== null && !isNonEmptyString(raw.lastEventID)) return null
    if (raw.lastEventHash !== null && !isHex64(raw.lastEventHash)) return null
    if (!isFiniteNumber(raw.revisionHighWater) || raw.revisionHighWater < 0) return null
    if (raw.projectionHash !== null && !isHex64(raw.projectionHash)) return null
    if (raw.authoritativeHash !== undefined && raw.authoritativeHash !== null && !isHex64(raw.authoritativeHash)) return null
    if (!isFiniteNumber(raw.bytesSinceCheckpoint) || raw.bytesSinceCheckpoint < 0) return null
    if (!isFiniteNumber(raw.updatedAt)) return null
    let pending: PendingEventMeta | undefined
    if (raw.pending !== undefined) {
      const parsedPending = parsePendingMeta(raw.pending)
      if (!parsedPending) return null
      pending = parsedPending
    }
    const out: TeamManifest = {
      manifestVersion: JOURNAL_MANIFEST_VERSION,
      teamID: raw.teamID,
      incarnation: raw.incarnation,
      state: raw.state as ManifestState,
      lastSeq: raw.lastSeq,
      checkpointSeq: raw.checkpointSeq,
      lastEventID: raw.lastEventID,
      lastEventHash: raw.lastEventHash,
      revisionHighWater: raw.revisionHighWater,
      projectionHash: raw.projectionHash,
      ...(raw.authoritativeHash !== undefined ? { authoritativeHash: raw.authoritativeHash } : {}),
      bytesSinceCheckpoint: raw.bytesSinceCheckpoint,
      updatedAt: raw.updatedAt,
    }
    if (pending) out.pending = pending
    const diagnostic = parseDiagnostic(raw.diagnostic)
    if (diagnostic) out.diagnostic = diagnostic
    if (isFiniteNumber(raw.deletedAt)) out.deletedAt = raw.deletedAt
    return out
  } catch {
    return null
  }
}

function defaultRandomId(prefix = "id"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`
}

// ---------- 主类 ----------

export class TeamJournal {
  readonly storage: JournalStorage
  readonly checkpointEvery: number
  readonly maxBytes: number
  readonly prune: boolean
  readonly checkpointSchemaVersion: number
  private readonly nowFn: () => number
  private readonly randomIdFn: (prefix?: string) => string
  private readonly onWarning?: (message: string, detail?: Record<string, unknown>) => void

  constructor(options: TeamJournalOptions) {
    if (!options || !options.storage) throw new JournalError("invalid_options", "storage is required")
    const { storage } = options
    for (const method of ["get", "set", "remove", "scan"] as const) {
      if (typeof (storage as any)[method] !== "function") throw new JournalError("invalid_options", `storage.${method} is required`)
    }
    this.storage = storage
    this.checkpointEvery = options.checkpointEvery === undefined
      ? DEFAULT_CHECKPOINT_EVERY
      : options.checkpointEvery === Infinity
        ? Infinity
        : Math.max(1, Math.floor(options.checkpointEvery))
    this.maxBytes = options.maxBytes === undefined ? DEFAULT_MAX_BYTES : options.maxBytes
    this.prune = options.prune !== false
    this.checkpointSchemaVersion = isPositiveInteger(options.checkpointSchemaVersion)
      ? options.checkpointSchemaVersion
      : DEFAULT_CHECKPOINT_SCHEMA_VERSION
    this.nowFn = typeof options.now === "function" ? options.now : () => Date.now()
    this.randomIdFn = typeof options.randomId === "function" ? options.randomId : defaultRandomId
    this.onWarning = typeof options.onWarning === "function" ? options.onWarning : undefined
  }

  private now(): number {
    return this.nowFn()
  }

  private warn(message: string, detail?: Record<string, unknown>): void {
    try {
      this.onWarning?.(message, detail)
    } catch {
      // ignore warning callback failures
    }
  }

  private diagnostic(teamID: string, code: string, severity: JournalDiagnosticSeverity, message: string, extra: Partial<JournalDiagnostic> = {}): JournalDiagnostic {
    return {
      teamID,
      code,
      severity,
      message,
      at: this.now(),
      ...(extra.state ? { state: extra.state } : {}),
      ...(extra.seq !== undefined ? { seq: extra.seq } : {}),
      ...(extra.details ? { details: extra.details } : {}),
    }
  }

  private newIncarnation(): string {
    const value = this.randomIdFn("inc")
    return assertIncarnation(String(value))
  }

  // ---------- 存储访问 ----------

  private async scanAll(prefix: string): Promise<JournalStorageEntry[]> {
    const entries: JournalStorageEntry[] = []
    const seenCursors = new Set<string>()
    let after: string | undefined
    for (;;) {
      let result: JournalStorageScanResult
      try {
        result = await this.storage.scan({ prefix, ...(after ? { after } : {}) })
      } catch (error) {
        throw new JournalError("scan_failed", `storage scan failed for prefix ${prefix}: ${errorMessage(error)}`)
      }
      const page = Array.isArray(result?.entries) ? result.entries : []
      for (const entry of page) {
        if (entry && typeof entry.key === "string") entries.push(entry)
      }
      const next = result?.next
      if (!next) break
      if (typeof next !== "string" || seenCursors.has(next)) {
        throw new JournalError("scan_cursor_loop", `storage scan cursor loop for prefix ${prefix}`)
      }
      seenCursors.add(next)
      after = next
    }
    return entries
  }

  private async readManifest(teamID: string): Promise<{
    key: string
    exists: boolean
    corrupt: boolean
    manifest: TeamManifest | null
    error?: string
  }> {
    const key = manifestKey(teamID)
    let raw: unknown
    try {
      raw = await this.storage.get(key)
    } catch (error) {
      throw new JournalError("manifest_read_failed", `failed to read manifest for ${teamID}: ${errorMessage(error)}`)
    }
    if (raw === undefined || raw === null) return { key, exists: false, corrupt: false, manifest: null }
    const manifest = parseManifest(raw)
    if (!manifest || manifest.teamID !== teamID) {
      return { key, exists: true, corrupt: true, manifest: null, error: "manifest is corrupt or teamID mismatch" }
    }
    return { key, exists: true, corrupt: false, manifest }
  }

  private async writeManifestChecked(manifest: TeamManifest): Promise<void> {
    const key = manifestKey(manifest.teamID)
    const expected = canonicalJson(manifest)
    try {
      await this.storage.set(key, manifest)
    } catch (error) {
      let back: unknown
      try {
        back = await this.storage.get(key)
      } catch {
        back = undefined
      }
      if (back !== undefined && back !== null && canonicalJson(back) === expected) return
      throw new JournalError("manifest_write_failed", `failed to write manifest for ${manifest.teamID}: ${errorMessage(error)}`, { cause: errorMessage(error) })
    }
    let back: unknown
    try {
      back = await this.storage.get(key)
    } catch (error) {
      throw new JournalError("manifest_verification_failed", `failed to verify manifest for ${manifest.teamID}: ${errorMessage(error)}`)
    }
    if (back === undefined || back === null || canonicalJson(back) !== expected) {
      throw new JournalError("manifest_verification_failed", `manifest verification failed for ${manifest.teamID}`)
    }
  }

  private async readProjection(teamID: string): Promise<{
    key: string
    exists: boolean
    valid: boolean
    team: TeamSnapshot | null
    error?: string
  }> {
    const key = teamProjectionKey(teamID)
    let raw: unknown
    try {
      raw = await this.storage.get(key)
    } catch (error) {
      throw new JournalError("projection_read_failed", `failed to read projection for ${teamID}: ${errorMessage(error)}`)
    }
    if (raw === undefined || raw === null) return { key, exists: false, valid: false, team: null }
    try {
      const team = sanitizeTeamSnapshot(raw)
      if (team.id !== teamID) throw new JournalError("invalid_projection", "projection team.id mismatch")
      return { key, exists: true, valid: true, team }
    } catch (error) {
      return { key, exists: true, valid: false, team: null, error: errorMessage(error) }
    }
  }

  private async writeProjectionChecked(teamID: string, snapshot: TeamSnapshot): Promise<void> {
    const key = teamProjectionKey(teamID)
    const expected = hashCanonical(snapshot)
    try {
      await this.storage.set(key, snapshot)
    } catch (error) {
      let back: unknown
      try {
        back = await this.storage.get(key)
      } catch {
        back = undefined
      }
      if (back !== undefined && back !== null) {
        try {
          if (hashCanonical(sanitizeTeamSnapshot(back)) === expected) return
        } catch {
          // fallthrough
        }
      }
      throw new JournalError("projection_write_failed", `failed to write projection for ${teamID}: ${errorMessage(error)}`, { cause: errorMessage(error) })
    }
    let back: unknown
    try {
      back = await this.storage.get(key)
    } catch (error) {
      throw new JournalError("projection_verification_failed", `failed to verify projection for ${teamID}: ${errorMessage(error)}`)
    }
    if (back === undefined || back === null) {
      throw new JournalError("projection_verification_failed", `projection verification failed for ${teamID}: missing`)
    }
    try {
      if (hashCanonical(sanitizeTeamSnapshot(back)) !== expected) {
        throw new JournalError("projection_verification_failed", `projection verification failed for ${teamID}: hash mismatch`)
      }
    } catch (error) {
      if (error instanceof JournalError) throw error
      throw new JournalError("projection_verification_failed", `projection verification failed for ${teamID}: ${errorMessage(error)}`)
    }
  }

  private async readEvent(teamID: string, incarnation: string, seq: number): Promise<{ key: string; raw: unknown; event: TeamEvent | null }> {
    const key = eventKey(teamID, incarnation, seq)
    let raw: unknown
    try {
      raw = await this.storage.get(key)
    } catch (error) {
      throw new JournalError("event_read_failed", `failed to read event ${seq} for ${teamID}: ${errorMessage(error)}`)
    }
    if (raw === undefined || raw === null) return { key, raw: undefined, event: null }
    return { key, raw, event: parseTeamEvent(raw) }
  }

  private async listCheckpoints(teamID: string, incarnation: string): Promise<{
    valid: TeamCheckpoint[]
    invalid: { key: string; error: string }[]
  }> {
    const prefix = checkpointPrefix(teamID, incarnation)
    const entries = await this.scanAll(prefix)
    const valid: TeamCheckpoint[] = []
    const invalid: { key: string; error: string }[] = []
    for (const entry of entries) {
      const checkpoint = parseCheckpoint(entry.value, this.checkpointSchemaVersion)
      if (!checkpoint || checkpoint.teamID !== teamID || checkpoint.incarnation !== incarnation) {
        invalid.push({ key: entry.key, error: "checkpoint invalid, schema mismatch, or hash mismatch" })
        continue
      }
      const keySeq = parseSeqFromKey(entry.key, prefix)
      if (keySeq !== checkpoint.seq) {
        invalid.push({ key: entry.key, error: "checkpoint key seq does not match payload seq" })
        continue
      }
      valid.push(checkpoint)
    }
    valid.sort((a, b) => b.seq - a.seq)
    return { valid, invalid }
  }

  private async writeCheckpoint(params: {
    teamID: string
    incarnation: string
    seq: number
    snapshot: TeamSnapshot
    lastEventID: string
    lastEventHash: string
    createdAt?: number
  }): Promise<{ ok: boolean; checkpoint?: TeamCheckpoint; reused?: boolean; error?: string }> {
    let checkpoint: TeamCheckpoint
    try {
      checkpoint = createCheckpoint({
        checkpointSchemaVersion: this.checkpointSchemaVersion,
        teamID: params.teamID,
        incarnation: params.incarnation,
        seq: params.seq,
        revision: isNonNegativeInteger(params.snapshot.revision) ? params.snapshot.revision : 0,
        boardRevision: isNonNegativeInteger(params.snapshot.boardRevision) ? params.snapshot.boardRevision : 0,
        lastEventID: params.lastEventID,
        lastEventHash: params.lastEventHash,
        createdAt: params.createdAt ?? this.now(),
        team: params.snapshot,
      })
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
    const key = checkpointKey(params.teamID, params.incarnation, params.seq)
    let existingRaw: unknown
    try {
      existingRaw = await this.storage.get(key)
    } catch (error) {
      return { ok: false, error: `checkpoint pre-read failed: ${errorMessage(error)}` }
    }
    if (existingRaw !== undefined && existingRaw !== null) {
      const existing = parseCheckpoint(existingRaw, this.checkpointSchemaVersion)
      if (existing && canonicalJson(existing) === canonicalJson(checkpoint)) return { ok: true, checkpoint, reused: true }
      return { ok: false, error: "checkpoint key already exists with different or invalid content" }
    }
    try {
      await this.storage.set(key, checkpoint)
    } catch (error) {
      let back: unknown
      try {
        back = await this.storage.get(key)
      } catch {
        back = undefined
      }
      const parsed = parseCheckpoint(back, this.checkpointSchemaVersion)
      if (parsed && canonicalJson(parsed) === canonicalJson(checkpoint)) return { ok: true, checkpoint, reused: false }
      return { ok: false, error: `checkpoint write failed: ${errorMessage(error)}` }
    }
    let back: unknown
    try {
      back = await this.storage.get(key)
    } catch (error) {
      return { ok: false, error: `checkpoint verification read failed: ${errorMessage(error)}` }
    }
    const parsed = parseCheckpoint(back, this.checkpointSchemaVersion)
    if (!parsed || canonicalJson(parsed) !== canonicalJson(checkpoint)) {
      return { ok: false, error: "checkpoint verification failed" }
    }
    return { ok: true, checkpoint, reused: false }
  }

  private shouldCheckpoint(manifest: TeamManifest, nextSeq: number, bytesAfter: number, force = false): boolean {
    if (force) return true
    if (manifest.lastSeq === 0) return true
    if (nextSeq - manifest.checkpointSeq >= this.checkpointEvery) return true
    if (this.maxBytes > 0 && Number.isFinite(this.maxBytes) && bytesAfter >= this.maxBytes) return true
    return false
  }

  private async pruneAfterCheckpoint(teamID: string, incarnation: string): Promise<{ removedEvents: number; removedCheckpoints: number; warnings: string[] }> {
    const warnings: string[] = []
    if (!this.prune) return { removedEvents: 0, removedCheckpoints: 0, warnings }
    let checkpoints: TeamCheckpoint[]
    try {
      checkpoints = (await this.listCheckpoints(teamID, incarnation)).valid
    } catch (error) {
      warnings.push(`checkpoint scan failed during prune: ${errorMessage(error)}`)
      return { removedEvents: 0, removedCheckpoints: 0, warnings }
    }
    if (checkpoints.length < 2) return { removedEvents: 0, removedCheckpoints: 0, warnings }
    const older = checkpoints[1]
    let removedEvents = 0
    let removedCheckpoints = 0
    const evPrefix = eventPrefix(teamID, incarnation)
    try {
      const entries = await this.scanAll(evPrefix)
      for (const entry of entries) {
        const seq = parseSeqFromKey(entry.key, evPrefix)
        if (seq === null || seq > older.seq) continue
        try {
          await this.storage.remove(entry.key)
          removedEvents += 1
        } catch (error) {
          warnings.push(`prune event ${seq} failed: ${errorMessage(error)}`)
        }
      }
    } catch (error) {
      warnings.push(`event scan failed during prune: ${errorMessage(error)}`)
    }
    const ckPrefix = checkpointPrefix(teamID, incarnation)
    try {
      const entries = await this.scanAll(ckPrefix)
      for (const entry of entries) {
        const seq = parseSeqFromKey(entry.key, ckPrefix)
        if (seq === null || seq >= older.seq) continue
        try {
          await this.storage.remove(entry.key)
          removedCheckpoints += 1
        } catch (error) {
          warnings.push(`prune checkpoint ${seq} failed: ${errorMessage(error)}`)
        }
      }
    } catch (error) {
      warnings.push(`checkpoint scan failed during prune: ${errorMessage(error)}`)
    }
    return { removedEvents, removedCheckpoints, warnings }
  }

  // ---------- 追加协议 ----------

  private async appendSnapshotEvent(params: {
    manifest: TeamManifest
    snapshot: TeamSnapshot
    type: string
    reason: string
    payloadKind?: "team.snapshot" | "team.migrated" | "team.adopted"
    forceCheckpoint?: boolean
    diagnosticOnSuccess?: JournalDiagnostic
  }): Promise<PersistResult> {
    const snapshot = sanitizeTeamSnapshot(params.snapshot)
    const teamID = snapshot.id
    const manifest = params.manifest
    const incarnation = manifest.incarnation
    if (!incarnation) throw new JournalError("invalid_manifest", `manifest for ${teamID} has no incarnation`)
    const seq = manifest.lastSeq + 1
    formatSeq(seq)
    const prevHash = manifest.lastSeq === 0 ? null : manifest.lastEventHash
    if (manifest.lastSeq > 0 && !prevHash) throw new JournalError("invalid_manifest", `manifest for ${teamID} has no lastEventHash`)
    const revision = isNonNegativeInteger(snapshot.revision) ? snapshot.revision : 0
    const boardRevision = isNonNegativeInteger(snapshot.boardRevision) ? snapshot.boardRevision : 0
    const recordedAt = this.now()
    const payloadKind = params.payloadKind || "team.snapshot"
    const event = createTeamEvent({
      teamID,
      incarnation,
      seq,
      type: params.type,
      reason: params.reason,
      revision,
      boardRevision,
      recordedAt,
      prevHash,
      payload: { kind: payloadKind, team: snapshot } as TeamEventPayload,
    })
    const eventBytes = utf8Bytes(canonicalJson(event))
    const projectionHash = hashCanonical(snapshot)
    const authoritativeHash = hashTeamAuthoritative(snapshot)
    const bytesAfter = manifest.bytesSinceCheckpoint + eventBytes
    const pending: PendingEventMeta = {
      seq,
      eventID: event.eventID,
      hash: event.hash,
      type: event.type,
      reason: event.reason,
      revision,
      boardRevision,
      recordedAt,
      prevHash,
      projectionHash,
      authoritativeHash,
      bytes: eventBytes,
    }
    const eKey = eventKey(teamID, incarnation, seq)
    let existingRaw: unknown
    try {
      existingRaw = await this.storage.get(eKey)
    } catch (error) {
      throw new JournalError("event_read_failed", `failed to read event ${seq} before append for ${teamID}: ${errorMessage(error)}`)
    }
    let eventPresent = false
    if (existingRaw !== undefined && existingRaw !== null) {
      const existing = parseTeamEvent(existingRaw)
      if (!existing || canonicalJson(existing) !== canonicalJson(event)) {
        // 在写 pending manifest 之前检测冲突，避免留下指向冲突事件的 pending 状态。
        throw new JournalError("event_conflict", `event seq ${seq} already exists with different or invalid content for ${teamID}`, { seq })
      }
      eventPresent = true
    }
    const pendingManifest: TeamManifest = {
      ...manifest,
      state: manifest.lastSeq === 0 ? "migrating" : "appending",
      pending,
      updatedAt: this.now(),
      diagnostic: undefined,
    }
    await this.writeManifestChecked(pendingManifest).catch((error) => {
      if (error instanceof JournalError) throw error
      throw new JournalError("manifest_pending_failed", `failed to write pending manifest for ${teamID}: ${errorMessage(error)}`)
    })
    if (!eventPresent) {
      try {
        await this.storage.set(eKey, event)
      } catch (error) {
        let back: unknown
        try {
          back = await this.storage.get(eKey)
        } catch {
          back = undefined
        }
        const parsed = parseTeamEvent(back)
        if (!parsed || canonicalJson(parsed) !== canonicalJson(event)) {
          throw new JournalError("event_write_failed", `failed to write event ${seq} for ${teamID}: ${errorMessage(error)}`, { seq, cause: errorMessage(error) })
        }
      }
      let back: unknown
      try {
        back = await this.storage.get(eKey)
      } catch (error) {
        throw new JournalError("event_verification_failed", `failed to verify event ${seq} for ${teamID}: ${errorMessage(error)}`)
      }
      const parsed = parseTeamEvent(back)
      if (!parsed || canonicalJson(parsed) !== canonicalJson(event)) {
        throw new JournalError("event_verification_failed", `event ${seq} verification failed for ${teamID}`, { seq })
      }
    }

    const warnings: string[] = []
    let checkpointCreated = false
    let checkpointSeq = manifest.checkpointSeq
    let bytesForManifest = bytesAfter
    if (this.shouldCheckpoint(manifest, seq, bytesAfter, params.forceCheckpoint)) {
      const cp = await this.writeCheckpoint({
        teamID,
        incarnation,
        seq,
        snapshot,
        lastEventID: event.eventID,
        lastEventHash: event.hash,
      })
      if (cp.ok) {
        checkpointCreated = true
        checkpointSeq = seq
        bytesForManifest = 0
      } else {
        warnings.push(`checkpoint not written at seq ${seq}: ${cp.error}`)
        this.warn(`checkpoint not written at seq ${seq} for ${teamID}: ${cp.error}`, { teamID, seq })
      }
    }

    await this.writeProjectionChecked(teamID, snapshot)

    const active: TeamManifest = {
      ...manifest,
      state: "active",
      incarnation,
      lastSeq: seq,
      checkpointSeq,
      lastEventID: event.eventID,
      lastEventHash: event.hash,
      revisionHighWater: Math.max(manifest.revisionHighWater || 0, revision),
      projectionHash,
      authoritativeHash,
      bytesSinceCheckpoint: bytesForManifest,
      updatedAt: this.now(),
      pending: undefined,
      diagnostic: params.diagnosticOnSuccess,
    }
    await this.writeManifestChecked(active)

    let prunedEvents = 0
    if (this.prune && checkpointSeq === seq) {
      try {
        const pruned = await this.pruneAfterCheckpoint(teamID, incarnation)
        prunedEvents = pruned.removedEvents
        for (const warning of pruned.warnings) {
          warnings.push(warning)
          this.warn(warning, { teamID, seq })
        }
      } catch (error) {
        warnings.push(`prune failed: ${errorMessage(error)}`)
        this.warn(`prune failed for ${teamID}: ${errorMessage(error)}`, { teamID })
      }
    }

    return {
      ok: true,
      teamID,
      incarnation,
      seq,
      eventID: event.eventID,
      checkpointSeq,
      revision,
      boardRevision,
      telemetryOnly: false,
      changed: true,
      checkpointCreated,
      prunedEvents,
      warnings,
      diagnostic: params.diagnosticOnSuccess,
    }
  }

  // ---------- 恢复 pending / deleting ----------

  private async markDegraded(teamID: string, manifest: TeamManifest, diagnostic: JournalDiagnostic): Promise<TeamManifest> {
    const degraded: TeamManifest = {
      ...manifest,
      state: "degraded",
      pending: undefined,
      diagnostic,
      updatedAt: this.now(),
    }
    await this.writeManifestChecked(degraded)
    return degraded
  }

  private async recoverPending(teamID: string, manifest: TeamManifest): Promise<{
    manifest: TeamManifest | null
    recovered: boolean
    cleared: boolean
    degraded: boolean
    diagnostic?: JournalDiagnostic
    warnings: string[]
  }> {
    const warnings: string[] = []
    if (manifest.state !== "appending" && manifest.state !== "migrating") {
      return { manifest, recovered: false, cleared: false, degraded: false, warnings }
    }
    const incarnation = manifest.incarnation
    const pending = manifest.pending
    if (!incarnation || !pending) {
      if (manifest.state === "migrating" && manifest.lastSeq === 0) {
        try {
          await this.storage.remove(manifestKey(teamID))
        } catch (error) {
          throw new JournalError("manifest_remove_failed", `failed to clear incomplete migrating manifest for ${teamID}: ${errorMessage(error)}`)
        }
        return { manifest: null, recovered: false, cleared: true, degraded: false, warnings }
      }
      const active: TeamManifest = { ...manifest, state: "active", pending: undefined, updatedAt: this.now() }
      await this.writeManifestChecked(active)
      return { manifest: active, recovered: false, cleared: true, degraded: false, warnings }
    }

    const read = await this.readEvent(teamID, incarnation, pending.seq)
    if (!read.raw) {
      if (manifest.state === "migrating") {
        // baseline 事件未落盘：移除 manifest，保留 v1 投影，后续可重新迁移。
        try {
          await this.storage.remove(manifestKey(teamID))
        } catch (error) {
          throw new JournalError("manifest_remove_failed", `failed to clear pending migrating manifest for ${teamID}: ${errorMessage(error)}`)
        }
        return { manifest: null, recovered: false, cleared: true, degraded: false, warnings }
      }
      const proj = await this.readProjection(teamID)
      const oldAuthoritative = manifestAuthoritativeHash(manifest)
      const targetAuthoritative = pending.authoritativeHash || pending.projectionHash
      const targetSameAsOld = manifest.authoritativeHash
        ? oldAuthoritative !== null && oldAuthoritative === targetAuthoritative
        : manifest.projectionHash === pending.projectionHash || manifest.projectionHash === targetAuthoritative
      // 只有“投影确实前进到 pending 的权威目标，且目标与旧投影不一致”时才 degraded。
      // 若目标快照与旧投影权威内容一致（如 recordTelemetry:true 强制的相同快照或仅遥测变化），事件缺失可安全清除 pending。
      const currentAuthoritative = proj.exists && proj.valid ? hashTeamAuthoritative(proj.team!) : null
      const projectionAdvanced = proj.exists && proj.valid && (
        manifest.authoritativeHash
          ? oldAuthoritative !== null && oldAuthoritative !== targetAuthoritative && currentAuthoritative === targetAuthoritative
          : hashCanonical(proj.team!) === pending.projectionHash && !targetSameAsOld
      )
      if (projectionAdvanced) {
        const diagnostic = this.diagnostic(teamID, "pending_projection_without_event", "error", `pending event seq ${pending.seq} is missing but projection already advanced`, {
          state: "degraded",
          seq: pending.seq,
        })
        const degraded = await this.markDegraded(teamID, manifest, diagnostic)
        return { manifest: degraded, recovered: false, cleared: false, degraded: true, diagnostic, warnings }
      }
      const active: TeamManifest = { ...manifest, state: "active", pending: undefined, updatedAt: this.now() }
      await this.writeManifestChecked(active)
      return { manifest: active, recovered: false, cleared: true, degraded: false, warnings }
    }

    const event = read.event
    const expectedPrev = manifest.lastSeq === 0 ? null : manifest.lastEventHash
    const pendingMismatch = !event
      || event.teamID !== teamID
      || event.incarnation !== incarnation
      || event.seq !== pending.seq
      || event.eventID !== pending.eventID
      || event.hash !== pending.hash
      || event.type !== pending.type
      || event.reason !== pending.reason
      || event.revision !== pending.revision
      || event.boardRevision !== pending.boardRevision
      || event.recordedAt !== pending.recordedAt
      || event.prevHash !== pending.prevHash
      || event.prevHash !== expectedPrev
      || event.payload.kind === "team.deleted"
      || hashCanonical((event.payload as any).team) !== pending.projectionHash
      || (pending.authoritativeHash !== undefined && hashTeamAuthoritative((event.payload as any).team) !== pending.authoritativeHash)
    if (pendingMismatch) {
      const diagnostic = this.diagnostic(teamID, "pending_event_corrupt", "error", `pending event seq ${pending.seq} is corrupt or does not match pending manifest`, {
        state: "degraded",
        seq: pending.seq,
      })
      const degraded = await this.markDegraded(teamID, manifest, diagnostic)
      return { manifest: degraded, recovered: false, cleared: false, degraded: true, diagnostic, warnings }
    }
    const snapshot = sanitizeTeamSnapshot((event as any).payload.team)

    const cps = await this.listCheckpoints(teamID, incarnation)
    let validCheckpoints = cps.valid.filter((cp) => cp.seq <= pending.seq)
    for (const invalid of cps.invalid) {
      warnings.push(`ignored invalid checkpoint ${invalid.key}: ${invalid.error}`)
    }
    let checkpointSeq = validCheckpoints[0]?.seq ?? 0
    if (pending.seq === 1 && checkpointSeq !== 1) {
      const cp = await this.writeCheckpoint({
        teamID,
        incarnation,
        seq: 1,
        snapshot,
        lastEventID: event.eventID,
        lastEventHash: event.hash,
      })
      if (cp.ok) {
        checkpointSeq = 1
        validCheckpoints = [cp.checkpoint!]
      } else {
        warnings.push(`baseline checkpoint recovery failed at seq 1: ${cp.error}`)
        this.warn(`baseline checkpoint recovery failed for ${teamID}: ${cp.error}`, { teamID })
      }
    }
    const checkpointAtPending = checkpointSeq === pending.seq
    const bytesForManifest = checkpointAtPending ? 0 : manifest.bytesSinceCheckpoint + pending.bytes

    await this.writeProjectionChecked(teamID, snapshot)
    const diagnostic = this.diagnostic(teamID, "pending_recovered", "warning", `recovered pending event seq ${pending.seq}`, {
      state: "active",
      seq: pending.seq,
      details: { previousSeq: manifest.lastSeq },
    })
    const active: TeamManifest = {
      ...manifest,
      state: "active",
      incarnation,
      lastSeq: pending.seq,
      checkpointSeq,
      lastEventID: pending.eventID,
      lastEventHash: pending.hash,
      revisionHighWater: Math.max(manifest.revisionHighWater || 0, pending.revision),
      projectionHash: pending.projectionHash,
      authoritativeHash: pending.authoritativeHash || hashTeamAuthoritative(snapshot),
      bytesSinceCheckpoint: bytesForManifest,
      updatedAt: this.now(),
      pending: undefined,
      diagnostic,
    }
    await this.writeManifestChecked(active)
    if (this.prune && checkpointAtPending) {
      try {
        const pruned = await this.pruneAfterCheckpoint(teamID, incarnation)
        for (const warning of pruned.warnings) warnings.push(warning)
      } catch (error) {
        warnings.push(`prune after recovery failed: ${errorMessage(error)}`)
      }
    }
    return { manifest: active, recovered: true, cleared: false, degraded: false, diagnostic, warnings }
  }

  private async cleanupKeysByPrefix(prefix: string): Promise<number> {
    const entries = await this.scanAll(prefix)
    let removed = 0
    for (const entry of entries) {
      try {
        await this.storage.remove(entry.key)
        removed += 1
      } catch (error) {
        throw new JournalError("delete_cleanup_failed", `failed to remove key ${entry.key}: ${errorMessage(error)}`, { cleanupPending: true, key: entry.key })
      }
    }
    return removed
  }

  private async cleanupDeleting(teamID: string, manifest: TeamManifest): Promise<{
    removedEvents: number
    removedCheckpoints: number
    projectionRemoved: boolean
    manifest: TeamManifest
  }> {
    let removedEvents = 0
    let removedCheckpoints = 0
    let projectionRemoved = false
    try {
      removedEvents = await this.cleanupKeysByPrefix(eventPrefix(teamID))
      removedCheckpoints = await this.cleanupKeysByPrefix(checkpointPrefix(teamID))
      const projKey = teamProjectionKey(teamID)
      const existing = await this.storage.get(projKey)
      if (existing !== undefined && existing !== null) {
        await this.storage.remove(projKey)
        projectionRemoved = true
      }
    } catch (error) {
      if (error instanceof JournalError) {
        if (error.code === "delete_cleanup_failed" && error.details?.cleanupPending === true) throw error
        throw new JournalError("delete_cleanup_failed", error.message, {
          ...(error.details || {}),
          cleanupPending: true,
          causeCode: error.code,
        })
      }
      throw new JournalError("delete_cleanup_failed", `failed to clean deleted team ${teamID}: ${errorMessage(error)}`, { cleanupPending: true, teamID })
    }
    const deleted: TeamManifest = {
      manifestVersion: JOURNAL_MANIFEST_VERSION,
      teamID,
      incarnation: manifest.incarnation,
      state: "deleted",
      lastSeq: manifest.lastSeq,
      checkpointSeq: 0,
      lastEventID: null,
      lastEventHash: null,
      revisionHighWater: manifest.revisionHighWater,
      projectionHash: null,
      authoritativeHash: null,
      bytesSinceCheckpoint: 0,
      updatedAt: this.now(),
      deletedAt: manifest.deletedAt ?? this.now(),
    }
    try {
      await this.writeManifestChecked(deleted)
    } catch (error) {
      throw new JournalError("delete_cleanup_failed", `failed to finalize deleted manifest for ${teamID}: ${errorMessage(error)}`, {
        cleanupPending: true,
        teamID,
        causeCode: error instanceof JournalError ? error.code : undefined,
      })
    }
    return { removedEvents, removedCheckpoints, projectionRemoved, manifest: deleted }
  }

  // ---------- 迁移 ----------

  private async baselineManifest(teamID: string, incarnation: string): Promise<TeamManifest> {
    return {
      manifestVersion: JOURNAL_MANIFEST_VERSION,
      teamID,
      incarnation,
      state: "migrating",
      lastSeq: 0,
      checkpointSeq: 0,
      lastEventID: null,
      lastEventHash: null,
      revisionHighWater: 0,
      projectionHash: null,
      authoritativeHash: null,
      bytesSinceCheckpoint: 0,
      updatedAt: this.now(),
    }
  }

  async ensureLegacyTeam(team: unknown, opts: { useProvided?: boolean } = {}): Promise<EnsureTeamResult> {
    const provided = sanitizeTeamSnapshot(team)
    const teamID = provided.id
    let read = await this.readManifest(teamID)
    if (read.corrupt) {
      const diagnostic = this.diagnostic(teamID, "manifest_corrupt", "error", "manifest is corrupt; refusing to overwrite", { state: "corrupt" })
      return { ok: false, teamID, degraded: true, error: diagnostic.message, diagnostic }
    }
    let manifest = read.manifest
    let recreate = false

    if (manifest && (manifest.state === "appending" || manifest.state === "migrating")) {
      const rec = await this.recoverPending(teamID, manifest)
      if (rec.degraded) {
        return { ok: false, teamID, degraded: true, error: rec.diagnostic?.message || "pending recovery degraded", diagnostic: rec.diagnostic }
      }
      manifest = rec.manifest
      if (!manifest) {
        read = { key: manifestKey(teamID), exists: false, corrupt: false, manifest: null }
      }
    }
    if (manifest && (manifest.state === "deleting" || manifest.state === "deleted")) {
      if (manifest.state === "deleting") {
        const cleaned = await this.cleanupDeleting(teamID, manifest)
        manifest = cleaned.manifest
      }
      recreate = true
      manifest = null
    }

    if (!manifest) {
      const proj = await this.readProjection(teamID)
      if (proj.exists && !proj.valid) {
        const diagnostic = this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: "corrupt" })
        return { ok: false, teamID, degraded: true, error: diagnostic.message, diagnostic }
      }
      const source = recreate || opts.useProvided === true ? provided : (proj.exists ? proj.team! : provided)
      const isLegacy = !recreate && proj.exists
      const incarnation = this.newIncarnation()
      const baseManifest = await this.baselineManifest(teamID, incarnation)
      const diagnostic = isLegacy
        ? this.diagnostic(teamID, "legacy_migrated", "warning", "migrated legacy team projection to baseline event", {
          state: "active",
          seq: 1,
          details: { legacy: true, recreated: recreate },
        })
        : undefined
      const result = await this.appendSnapshotEvent({
        manifest: baseManifest,
        snapshot: source,
        type: isLegacy ? "team.migrated" : "team.snapshot",
        reason: isLegacy ? "team.migrated.v1" : "team.created",
        payloadKind: isLegacy ? "team.migrated" : "team.snapshot",
        forceCheckpoint: true,
        diagnosticOnSuccess: diagnostic,
      })
      return {
        ok: true,
        teamID,
        degraded: false,
        migrated: isLegacy,
        created: !isLegacy,
        recreated: recreate,
        incarnation: result.incarnation,
        seq: result.seq,
        eventID: result.eventID,
        checkpointSeq: result.checkpointSeq,
        revision: result.revision,
        team: sanitizeTeamSnapshot(source),
        diagnostic,
        issues: result.warnings.map((warning) => this.diagnostic(teamID, "checkpoint_warning", "warning", warning)),
      }
    }

    if (manifest.state === "degraded") {
      const diagnostic = manifest.diagnostic || this.diagnostic(teamID, "team_degraded", "error", "team journal is degraded; explicit rebuild required", { state: "degraded", seq: manifest.lastSeq })
      return { ok: false, teamID, degraded: true, error: diagnostic.message, diagnostic }
    }
    if (manifest.state !== "active") {
      const diagnostic = this.diagnostic(teamID, "unexpected_manifest_state", "error", `unexpected manifest state: ${manifest.state}`, { state: manifest.state })
      return { ok: false, teamID, degraded: true, error: diagnostic.message, diagnostic }
    }

    const proj = await this.readProjection(teamID)
    if (!proj.exists) {
      const diagnostic = this.diagnostic(teamID, "projection_missing", "error", "active manifest exists but projection is missing; explicit rebuildTeam(teamID) is required", {
        state: "quarantined",
        seq: manifest.lastSeq,
      })
      return { ok: false, teamID, degraded: true, quarantined: true, error: diagnostic.message, diagnostic }
    }
    if (!proj.valid) {
      const diagnostic = this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: "quarantined" })
      return { ok: false, teamID, degraded: true, quarantined: true, error: diagnostic.message, diagnostic }
    }
    if (projectionMatchesManifest(proj.team!, manifest)) {
      return {
        ok: true,
        teamID,
        degraded: false,
        migrated: false,
        already: true,
        incarnation: manifest.incarnation ?? undefined,
        seq: manifest.lastSeq,
        eventID: manifest.lastEventID,
        checkpointSeq: manifest.checkpointSeq,
        revision: manifest.revisionHighWater,
        team: proj.team!,
      }
    }
    if (this.isExternalNewer(proj.team!, manifest)) {
      const diagnostic = this.diagnostic(teamID, "legacy_adopted", "warning", "adopted externally modified projection as a new snapshot event", {
        state: "active",
        seq: manifest.lastSeq + 1,
      })
      const result = await this.appendSnapshotEvent({
        manifest,
        snapshot: proj.team!,
        type: "team.adopted",
        reason: "team.adopted.legacy",
        payloadKind: "team.adopted",
        diagnosticOnSuccess: diagnostic,
      })
      return {
        ok: true,
        teamID,
        degraded: false,
        migrated: false,
        adopted: true,
        incarnation: result.incarnation,
        seq: result.seq,
        eventID: result.eventID,
        checkpointSeq: result.checkpointSeq,
        revision: result.revision,
        team: proj.team!,
        diagnostic,
        issues: result.warnings.map((warning) => this.diagnostic(teamID, "checkpoint_warning", "warning", warning)),
      }
    }
    const rebuilt = await this.rebuildTeam(teamID, { allowDataLoss: false })
    if (rebuilt.ok && rebuilt.team) {
      return {
        ok: true,
        teamID,
        degraded: false,
        migrated: false,
        rebuilt: true,
        incarnation: manifest.incarnation ?? undefined,
        seq: rebuilt.seq,
        eventID: rebuilt.eventID ?? null,
        checkpointSeq: rebuilt.checkpointSeq,
        revision: rebuilt.revision,
        team: rebuilt.team,
        diagnostic: rebuilt.diagnostic,
        issues: rebuilt.issues,
      }
    }
    return {
      ok: false,
      teamID,
      degraded: true,
      error: rebuilt.diagnostic?.message || rebuilt.error || "projection mismatch and journal rebuild failed",
      diagnostic: rebuilt.diagnostic,
      issues: rebuilt.issues,
    }
  }

  async ensureLegacyTeams(teams: Iterable<unknown>, opts: { useProvided?: boolean } = {}): Promise<EnsureTeamResult[]> {
    const results: EnsureTeamResult[] = []
    for (const team of teams) {
      const teamID = isRecord(team) && typeof team.id === "string" ? team.id : ""
      try {
        results.push(await this.ensureLegacyTeam(team, opts))
      } catch (error) {
        const diagnostic = this.diagnostic(teamID, "ensure_legacy_failed", "error", errorMessage(error), { state: "error" })
        results.push({ ok: false, teamID, degraded: false, error: errorMessage(error), diagnostic })
      }
    }
    return results
  }

  // ---------- 持久化 ----------

  private isExternalNewer(projection: TeamSnapshot, manifest: TeamManifest): boolean {
    const revision = isFiniteNumber(projection.revision) ? projection.revision : 0
    const updatedAt = isFiniteNumber(projection.updatedAt) ? projection.updatedAt : 0
    return revision > manifest.revisionHighWater || (updatedAt > manifest.updatedAt && revision >= manifest.revisionHighWater)
  }

  async persistTeam(team: unknown, opts: PersistTeamOptions = {}): Promise<PersistResult> {
    const incoming = sanitizeTeamSnapshot(team)
    const teamID = incoming.id
    let read = await this.readManifest(teamID)
    if (read.corrupt) throw new JournalError("manifest_corrupt", `manifest is corrupt for ${teamID}; refusing to write`)
    let manifest = read.manifest

    if (manifest && (manifest.state === "appending" || manifest.state === "migrating")) {
      const rec = await this.recoverPending(teamID, manifest)
      if (rec.degraded) throw new JournalError("recovery_failed", rec.diagnostic?.message || `pending recovery degraded for ${teamID}`, { diagnostic: rec.diagnostic })
      manifest = rec.manifest
      if (!manifest) read = { key: manifestKey(teamID), exists: false, corrupt: false, manifest: null }
    }
    if (manifest && manifest.state === "deleting") {
      const cleaned = await this.cleanupDeleting(teamID, manifest)
      manifest = cleaned.manifest
    }
    if (manifest && manifest.state === "deleted") {
      manifest = null
    }
    if (manifest && manifest.state === "degraded") {
      throw new JournalError("team_degraded", manifest.diagnostic?.message || `team journal is degraded for ${teamID}; explicit rebuild required`, { diagnostic: manifest.diagnostic })
    }

    // 无 manifest：新团队或 v1 旧记录。
    let migratedLegacy = false
    if (!manifest) {
      const proj = await this.readProjection(teamID)
      if (proj.exists && !proj.valid) {
        throw new JournalError("projection_corrupt", `projection is corrupt for ${teamID}: ${proj.error || "invalid"}`)
      }
      if (!proj.exists) {
        const incarnation = this.newIncarnation()
        const baseManifest = await this.baselineManifest(teamID, incarnation)
        return this.appendSnapshotEvent({
          manifest: baseManifest,
          snapshot: incoming,
          type: opts.eventType || "team.snapshot",
          reason: opts.reason || opts.eventType || "team.created",
          payloadKind: "team.snapshot",
          forceCheckpoint: true,
        })
      }
      // 有旧投影、无 manifest：先把旧投影迁为 baseline，再处理本次写入。
      const legacyHash = hashCanonical(proj.team!)
      const incomingHash = hashCanonical(incoming)
      const incarnation = this.newIncarnation()
      const baseManifest = await this.baselineManifest(teamID, incarnation)
      const diagnostic = this.diagnostic(teamID, "legacy_migrated", "warning", "migrated legacy team projection to baseline event", {
        state: "active",
        seq: 1,
      })
      const migrated = await this.appendSnapshotEvent({
        manifest: baseManifest,
        snapshot: proj.team!,
        type: "team.migrated",
        reason: "team.migrated.v1",
        payloadKind: "team.migrated",
        forceCheckpoint: true,
        diagnosticOnSuccess: diagnostic,
      })
      if (legacyHash === incomingHash) {
        return { ...migrated, migrated: true }
      }
      migratedLegacy = true
      read = await this.readManifest(teamID)
      manifest = read.manifest
      if (!manifest || manifest.state !== "active") throw new JournalError("manifest_write_failed", `manifest not active after migrating ${teamID}`)
    }

    // manifest active：确认投影与 manifest 一致；外部旧版本写入先收养，损坏则重建。
    let proj = await this.readProjection(teamID)
    if (!proj.exists) {
      throw new JournalError("projection_missing", `active manifest exists but projection is missing for ${teamID}; explicit rebuildTeam(teamID) is required`)
    }
    if (!proj.valid) throw new JournalError("projection_corrupt", `projection is corrupt for ${teamID}: ${proj.error || "invalid"}`)
    const earlyCurrentRevision = isNonNegativeInteger(proj.team!.revision) ? proj.team!.revision : 0
    const earlyIncomingRevision = isNonNegativeInteger(incoming.revision) ? incoming.revision : 0
    if (earlyIncomingRevision < earlyCurrentRevision) {
      throw new JournalError("stale_revision", `refusing to persist snapshot with revision ${earlyIncomingRevision} below current revision ${earlyCurrentRevision} for ${teamID}`, {
        currentRevision: earlyCurrentRevision,
        incomingRevision: earlyIncomingRevision,
      })
    }
    let projHash = hashCanonical(proj.team!)
    let adopted = false
    if (!projectionMatchesManifest(proj.team!, manifest)) {
      if (this.isExternalNewer(proj.team!, manifest)) {
        const diagnostic = this.diagnostic(teamID, "legacy_adopted", "warning", "adopted externally modified projection as a new snapshot event", {
          state: "active",
          seq: manifest.lastSeq + 1,
        })
        const adoptedResult = await this.appendSnapshotEvent({
          manifest,
          snapshot: proj.team!,
          type: "team.adopted",
          reason: "team.adopted.legacy",
          payloadKind: "team.adopted",
          diagnosticOnSuccess: diagnostic,
        })
        adopted = true
        read = await this.readManifest(teamID)
        manifest = read.manifest
        if (!manifest || manifest.state !== "active") throw new JournalError("manifest_write_failed", `manifest not active after adopting ${teamID}`)
        proj = await this.readProjection(teamID)
        if (!proj.exists || !proj.valid) throw new JournalError("projection_missing", `projection missing after adopting ${teamID}`)
        projHash = hashCanonical(proj.team!)
        if (!projectionMatchesManifest(proj.team!, manifest)) throw new JournalError("projection_verification_failed", `projection mismatch after adopting ${teamID}`)
      } else {
        const rebuilt = await this.rebuildTeam(teamID, { allowDataLoss: false })
        if (!rebuilt.ok || !rebuilt.team) {
          throw new JournalError("rebuild_failed", rebuilt.diagnostic?.message || `projection mismatch and rebuild failed for ${teamID}`, { diagnostic: rebuilt.diagnostic, issues: rebuilt.issues })
        }
        read = await this.readManifest(teamID)
        manifest = read.manifest
        if (!manifest || manifest.state !== "active") throw new JournalError("manifest_write_failed", `manifest not active after rebuilding ${teamID}`)
        proj = await this.readProjection(teamID)
        if (!proj.exists || !proj.valid) throw new JournalError("projection_missing", `projection missing after rebuilding ${teamID}`)
        projHash = hashCanonical(proj.team!)
        if (!projectionMatchesManifest(proj.team!, manifest)) throw new JournalError("projection_verification_failed", `projection mismatch after rebuilding ${teamID}`)
      }
    }

    const current = proj.team!
    const incomingHash = hashCanonical(incoming)
    const currentRevision = isNonNegativeInteger(current.revision) ? current.revision : 0
    const incomingRevision = isNonNegativeInteger(incoming.revision) ? incoming.revision : 0
    if (incomingRevision < currentRevision) {
      throw new JournalError("stale_revision", `refusing to persist snapshot with revision ${incomingRevision} below current revision ${currentRevision} for ${teamID}`, { currentRevision, incomingRevision })
    }
    const currentAuthoritative = hashTeamAuthoritative(current)
    const incomingAuthoritative = hashTeamAuthoritative(incoming)
    const sameAuthoritative = currentAuthoritative === incomingAuthoritative
    if (sameAuthoritative && !opts.recordTelemetry) {
      if (projHash === incomingHash) {
        return {
          ok: true,
          teamID,
          incarnation: manifest.incarnation!,
          seq: manifest.lastSeq,
          eventID: manifest.lastEventID || "",
          checkpointSeq: manifest.checkpointSeq,
          revision: isNonNegativeInteger(current.revision) ? current.revision : 0,
          boardRevision: isNonNegativeInteger(current.boardRevision) ? current.boardRevision : 0,
          telemetryOnly: true,
          changed: false,
          checkpointCreated: false,
          prunedEvents: 0,
          warnings: [],
          migrated: migratedLegacy || undefined,
          adopted: adopted || undefined,
        }
      }
      await this.writeProjectionChecked(teamID, incoming)
      const updated: TeamManifest = {
        ...manifest,
        projectionHash: incomingHash,
        authoritativeHash: incomingAuthoritative,
        revisionHighWater: Math.max(manifest.revisionHighWater || 0, isNonNegativeInteger(incoming.revision) ? incoming.revision : 0),
        updatedAt: this.now(),
      }
      await this.writeManifestChecked(updated)
      return {
        ok: true,
        teamID,
        incarnation: manifest.incarnation!,
        seq: manifest.lastSeq,
        eventID: manifest.lastEventID || "",
        checkpointSeq: manifest.checkpointSeq,
        revision: isNonNegativeInteger(incoming.revision) ? incoming.revision : 0,
        boardRevision: isNonNegativeInteger(incoming.boardRevision) ? incoming.boardRevision : 0,
        telemetryOnly: true,
        changed: true,
        checkpointCreated: false,
        prunedEvents: 0,
        warnings: [],
        migrated: migratedLegacy || undefined,
        adopted: adopted || undefined,
      }
    }

    const type = opts.eventType || "team.snapshot"
    const reason = opts.reason || type
    const result = await this.appendSnapshotEvent({
      manifest,
      snapshot: incoming,
      type,
      reason,
      payloadKind: "team.snapshot",
      forceCheckpoint: opts.forceCheckpoint,
    })
    return { ...result, migrated: migratedLegacy || undefined, adopted: adopted || undefined }
  }

  /**
   * 仅更新投影缓存（用于 member.tokens/cost/lastSeenAt 等纯遥测写入）：
   * - 要求 manifest active、当前投影权威内容与 manifest 一致、仅遥测字段变化；
   * - 不追加事件、不改变 checkpoint/revision，只写 team:<id> 投影并同步 manifest 的精确/权威 hash。
   * 语义字段变化会抛 telemetry_only_violation，避免绕过事件日志。
   */
  async persistProjection(team: unknown): Promise<PersistResult> {
    const incoming = sanitizeTeamSnapshot(team)
    const teamID = incoming.id
    const read = await this.readManifest(teamID)
    if (read.corrupt) throw new JournalError("manifest_corrupt", `manifest is corrupt for ${teamID}; refusing to write projection`)
    const manifest = read.manifest
    if (!manifest) throw new JournalError("manifest_missing", `no manifest for ${teamID}; persistProjection requires an active journal stream`)
    if (manifest.state === "degraded") {
      throw new JournalError("team_degraded", manifest.diagnostic?.message || `team journal is degraded for ${teamID}; explicit rebuild required`, { diagnostic: manifest.diagnostic })
    }
    if (manifest.state !== "active") {
      throw new JournalError("manifest_not_active", `manifest state is ${manifest.state} for ${teamID}; persistProjection requires active state`)
    }
    const proj = await this.readProjection(teamID)
    if (!proj.exists) throw new JournalError("projection_missing", `active manifest exists but projection is missing for ${teamID}; explicit rebuildTeam(teamID) is required`)
    if (!proj.valid) throw new JournalError("projection_corrupt", `projection is corrupt for ${teamID}: ${proj.error || "invalid"}`)
    const currentAuthoritative = hashTeamAuthoritative(proj.team!)
    if (!projectionMatchesManifest(proj.team!, manifest)) {
      throw new JournalError("projection_mismatch", `projection does not match manifest for ${teamID}; refuse telemetry-only write`, { expected: manifestAuthoritativeHash(manifest), actual: currentAuthoritative })
    }
    if (currentAuthoritative !== hashTeamAuthoritative(incoming)) {
      throw new JournalError("telemetry_only_violation", `persistProjection received authoritative changes for ${teamID}; use persistTeam instead`)
    }
    const currentFullHash = hashCanonical(proj.team!)
    const incomingHash = hashCanonical(incoming)
    const incomingAuthoritative = hashTeamAuthoritative(incoming)
    const revision = isNonNegativeInteger(incoming.revision) ? incoming.revision : 0
    const boardRevision = isNonNegativeInteger(incoming.boardRevision) ? incoming.boardRevision : 0
    if (incomingHash === currentFullHash) {
      return {
        ok: true,
        teamID,
        incarnation: manifest.incarnation!,
        seq: manifest.lastSeq,
        eventID: manifest.lastEventID || "",
        checkpointSeq: manifest.checkpointSeq,
        revision,
        boardRevision,
        telemetryOnly: true,
        changed: false,
        checkpointCreated: false,
        prunedEvents: 0,
        warnings: [],
      }
    }
    await this.writeProjectionChecked(teamID, incoming)
    const updated: TeamManifest = {
      ...manifest,
      projectionHash: incomingHash,
      authoritativeHash: incomingAuthoritative,
      revisionHighWater: Math.max(manifest.revisionHighWater || 0, revision),
      updatedAt: this.now(),
    }
    await this.writeManifestChecked(updated)
    return {
      ok: true,
      teamID,
      incarnation: manifest.incarnation!,
      seq: manifest.lastSeq,
      eventID: manifest.lastEventID || "",
      checkpointSeq: manifest.checkpointSeq,
      revision,
      boardRevision,
      telemetryOnly: true,
      changed: true,
      checkpointCreated: false,
      prunedEvents: 0,
      warnings: [],
    }
  }

  // ---------- 读取/检查 ----------

  async loadTeams(): Promise<LoadTeamsResult> {
    const diagnostics: JournalDiagnostic[] = []
    const teams: TeamSnapshot[] = []
    const legacyTeamIDs: string[] = []
    const degradedTeamIDs: string[] = []
    const deletedTeamIDs: string[] = []

    const projectionEntries = await this.scanAll("team:")
    const projectionMap = new Map<string, { raw: unknown; team: TeamSnapshot | null; corrupt: boolean; error?: string }>()
    for (const entry of projectionEntries) {
      const teamID = entry.key.slice("team:".length)
      if (!teamID) continue
      try {
        const team = sanitizeTeamSnapshot(entry.value)
        if (team.id !== teamID) throw new JournalError("invalid_projection", "projection team.id does not match key")
        projectionMap.set(teamID, { raw: entry.value, team, corrupt: false })
      } catch (error) {
        projectionMap.set(teamID, { raw: entry.value, team: null, corrupt: true, error: errorMessage(error) })
      }
    }

    const manifestEntries = await this.scanAll("team-stream:")
    const manifestMap = new Map<string, { manifest: TeamManifest | null; corrupt: boolean; error?: string; key: string }>()
    for (const entry of manifestEntries) {
      const encoded = entry.key.slice("team-stream:".length)
      const decoded = safeDecode(encoded)
      const parsed = parseManifest(entry.value)
      if (!parsed || manifestKey(parsed.teamID) !== entry.key) {
        manifestMap.set(decoded, { manifest: null, corrupt: true, error: "manifest invalid or key mismatch", key: entry.key })
        continue
      }
      manifestMap.set(parsed.teamID, { manifest: parsed, corrupt: false, key: entry.key })
    }

    const seen = new Set<string>()
    for (const [teamID, mEntry] of manifestMap) {
      seen.add(teamID)
      if (mEntry.corrupt || !mEntry.manifest) {
        const diagnostic = this.diagnostic(teamID, "manifest_corrupt", "error", mEntry.error || "manifest corrupt", { state: "corrupt" })
        diagnostics.push(diagnostic)
        const proj = projectionMap.get(teamID)
        if (proj?.team) {
          teams.push(proj.team)
          degradedTeamIDs.push(teamID)
        } else {
          degradedTeamIDs.push(teamID)
        }
        continue
      }
      let manifest = mEntry.manifest
      if (manifest.state === "deleted") {
        deletedTeamIDs.push(teamID)
        const proj = projectionMap.get(teamID)
        if (proj?.raw !== undefined) {
          try {
            await this.storage.remove(teamProjectionKey(teamID))
          } catch (error) {
            diagnostics.push(this.diagnostic(teamID, "deleted_projection_cleanup_failed", "warning", `failed to remove residual projection: ${errorMessage(error)}`, { state: "deleted" }))
          }
        }
        continue
      }
      if (manifest.state === "deleting") {
        try {
          await this.cleanupDeleting(teamID, manifest)
          deletedTeamIDs.push(teamID)
        } catch (error) {
          diagnostics.push(this.diagnostic(teamID, "delete_cleanup_pending", "error", errorMessage(error), { state: "deleting" }))
          degradedTeamIDs.push(teamID)
        }
        continue
      }
      if (manifest.state === "appending" || manifest.state === "migrating") {
        try {
          const rec = await this.recoverPending(teamID, manifest)
          for (const warning of rec.warnings) this.warn(warning, { teamID })
          if (rec.diagnostic) diagnostics.push(rec.diagnostic)
          if (rec.degraded) {
            degradedTeamIDs.push(teamID)
            continue
          }
          manifest = rec.manifest
          if (!manifest) {
            // baseline 事件缺失被清理；投影作为 legacy 走下面的无 manifest 分支。
            manifestMap.delete(teamID)
            seen.delete(teamID)
            continue
          }
          // recovery 可能刚写入/修正了投影；刷新 scan 前拿到的快照，避免误判为 missing/mismatch。
          const refreshed = await this.readProjection(teamID)
          projectionMap.set(teamID, {
            raw: refreshed.exists ? (refreshed.team ?? true) : undefined,
            team: refreshed.valid ? refreshed.team : null,
            corrupt: refreshed.exists && !refreshed.valid,
            error: refreshed.error,
          })
        } catch (error) {
          diagnostics.push(this.diagnostic(teamID, "pending_recovery_failed", "error", errorMessage(error), { state: manifest.state, seq: manifest.lastSeq }))
          degradedTeamIDs.push(teamID)
          continue
        }
      }
      if (!manifest || (manifest.state !== "active" && manifest.state !== "degraded")) continue
      const proj = projectionMap.get(teamID)
      if (!proj || proj.raw === undefined) {
        diagnostics.push(this.diagnostic(teamID, "projection_missing", "error", "active manifest exists but projection is missing; explicit rebuildTeam(teamID) is required", {
          state: "quarantined",
          seq: manifest.lastSeq,
        }))
        degradedTeamIDs.push(teamID)
        continue
      }
      if (proj.corrupt || !proj.team) {
        diagnostics.push(this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: "quarantined" }))
        degradedTeamIDs.push(teamID)
        continue
      }
      if (manifest.state === "degraded") {
        const diagnostic = manifest.diagnostic || this.diagnostic(teamID, "team_degraded", "error", "team journal is degraded; explicit rebuild required", { state: "degraded", seq: manifest.lastSeq })
        diagnostics.push(diagnostic)
        degradedTeamIDs.push(teamID)
        continue
      }
      if (projectionMatchesManifest(proj.team, manifest)) {
        teams.push(proj.team)
        if (manifest.diagnostic) diagnostics.push(manifest.diagnostic)
        continue
      }
      if (this.isExternalNewer(proj.team, manifest)) {
        diagnostics.push(this.diagnostic(teamID, "external_projection_change", "warning", "projection changed outside journal (possibly old plugin version); adopt via persistTeam/ensureLegacyTeam", {
          state: "active",
          seq: manifest.lastSeq,
        }))
        teams.push(proj.team)
        continue
      }
      const rebuilt = await this.rebuildTeam(teamID, { allowDataLoss: false })
      if (rebuilt.ok && rebuilt.team) {
        teams.push(rebuilt.team)
        diagnostics.push(rebuilt.diagnostic || this.diagnostic(teamID, "team_rebuilt", "warning", "projection rebuilt from journal", { state: "active", seq: rebuilt.seq }))
      } else {
        diagnostics.push(rebuilt.diagnostic || this.diagnostic(teamID, "rebuild_failed", "error", rebuilt.error || "projection mismatch and rebuild failed", { state: "degraded", seq: manifest.lastSeq }))
        degradedTeamIDs.push(teamID)
      }
    }

    for (const [teamID, proj] of projectionMap) {
      if (seen.has(teamID)) continue
      // manifest 已删除/迁移缺失清理后，不能把残留投影当团队复活。
      const mEntry = manifestMap.get(teamID)
      if (mEntry?.manifest?.state === "deleted" || mEntry?.manifest?.state === "deleting") continue
      if (proj.corrupt || !proj.team) {
        diagnostics.push(this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: "corrupt" }))
        degradedTeamIDs.push(teamID)
        continue
      }
      teams.push(proj.team)
      legacyTeamIDs.push(teamID)
      diagnostics.push(this.diagnostic(teamID, "legacy_unmigrated", "warning", "legacy team projection has no journal manifest; call ensureLegacyTeam/ensureLegacyTeams to migrate", { state: "legacy" }))
    }

    teams.sort((a, b) => String(a.id).localeCompare(String(b.id)))
    return {
      teams,
      diagnostics,
      legacyTeamIDs: [...new Set(legacyTeamIDs)].sort(),
      degradedTeamIDs: [...new Set(degradedTeamIDs)].sort(),
      deletedTeamIDs: [...new Set(deletedTeamIDs)].sort(),
    }
  }

  async inspectTeam(teamID: string): Promise<InspectTeamResult> {
    const read = await this.readManifest(teamID)
    const proj = await this.readProjection(teamID)
    const projection = proj.valid ? proj.team : null
    if (read.corrupt) {
      const diagnostic = this.diagnostic(teamID, "manifest_corrupt", "error", read.error || "manifest corrupt", { state: "corrupt" })
      return {
        teamID,
        exists: true,
        state: "corrupt",
        manifest: null,
        projection,
        projectionMatches: null,
        degraded: true,
        diagnostic,
        manifestCorrupt: true,
        projectionCorrupt: proj.exists && !proj.valid,
      }
    }
    if (!read.manifest) {
      if (proj.valid) {
        return {
          teamID,
          exists: true,
          state: "legacy",
          manifest: null,
          projection,
          projectionMatches: null,
          degraded: false,
          projectionCorrupt: false,
        }
      }
      if (proj.exists) {
        const diagnostic = this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: "corrupt" })
        return { teamID, exists: true, state: "corrupt", manifest: null, projection: null, projectionMatches: null, degraded: true, diagnostic, projectionCorrupt: true }
      }
      return { teamID, exists: false, state: "missing", manifest: null, projection: null, projectionMatches: null, degraded: false }
    }
    const manifest = read.manifest
    let projectionMatches: boolean | null = null
    if (manifestAuthoritativeHash(manifest) !== null) {
      projectionMatches = Boolean(proj.valid && proj.team && projectionMatchesManifest(proj.team, manifest))
    }
    const externalNewer = manifest.state === "active" && projectionMatches === false && proj.valid && proj.team && this.isExternalNewer(proj.team, manifest)
    let degraded = manifest.state === "degraded"
    if (manifest.state === "active" && (!proj.valid || (projectionMatches === false && !externalNewer))) {
      degraded = true
    }
    const diagnostic = (externalNewer
      ? this.diagnostic(teamID, "external_projection_change", "warning", "projection changed outside journal (possibly old plugin version); adopt via persistTeam/ensureLegacyTeam", { state: manifest.state, seq: manifest.lastSeq })
      : proj.exists && !proj.valid
        ? this.diagnostic(teamID, "projection_corrupt", "error", `projection is corrupt: ${proj.error || "invalid"}`, { state: manifest.state })
        : manifest.diagnostic)
    return {
      teamID,
      exists: true,
      state: manifest.state,
      manifest,
      projection,
      projectionMatches,
      degraded,
      diagnostic,
      projectionCorrupt: proj.exists && !proj.valid,
    }
  }

  async getStatus(teamID: string): Promise<TeamStatus> {
    const inspected = await this.inspectTeam(teamID)
    const manifest = inspected.manifest
    return {
      teamID,
      exists: inspected.exists,
      state: inspected.state,
      incarnation: manifest?.incarnation ?? null,
      lastSeq: manifest?.lastSeq ?? 0,
      checkpointSeq: manifest?.checkpointSeq ?? 0,
      lastEventID: manifest?.lastEventID ?? null,
      revisionHighWater: manifest?.revisionHighWater ?? 0,
      degraded: inspected.degraded,
      projectionPresent: inspected.projection !== null,
      projectionMatches: inspected.projectionMatches,
      diagnostic: inspected.diagnostic,
      manifest,
    }
  }

  // ---------- 重建/校验 ----------

  private async reconstruct(manifest: TeamManifest, maxSeq: number): Promise<{
    ok: boolean
    throughSeq: number
    lastEventHash: string | null
    lastEventID: string | null
    revision: number
    boardRevision: number
    team: TeamSnapshot | null
    base: { kind: "checkpoint" | "genesis"; seq: number }
    validCheckpoints: TeamCheckpoint[]
    issues: JournalDiagnostic[]
  }> {
    const teamID = manifest.teamID
    const incarnation = manifest.incarnation
    const issues: JournalDiagnostic[] = []
    const validCheckpoints: TeamCheckpoint[] = []
    if (!incarnation) {
      issues.push(this.diagnostic(teamID, "manifest_invalid", "error", "manifest has no incarnation", { state: manifest.state }))
      return { ok: false, throughSeq: 0, lastEventHash: null, lastEventID: null, revision: 0, boardRevision: 0, team: null, base: { kind: "genesis", seq: 0 }, validCheckpoints, issues }
    }

    let listed: { valid: TeamCheckpoint[]; invalid: { key: string; error: string }[] }
    try {
      listed = await this.listCheckpoints(teamID, incarnation)
    } catch (error) {
      issues.push(this.diagnostic(teamID, "checkpoint_scan_failed", "error", errorMessage(error), { state: manifest.state }))
      listed = { valid: [], invalid: [] }
    }
    for (const invalid of listed.invalid) {
      issues.push(this.diagnostic(teamID, "checkpoint_invalid", "warning", `${invalid.key}: ${invalid.error}`, { state: manifest.state }))
    }
    const checkpoints = listed.valid.filter((cp) => cp.seq <= maxSeq)
    validCheckpoints.push(...checkpoints)

    let best: {
      throughSeq: number
      lastEventHash: string | null
      lastEventID: string | null
      revision: number
      boardRevision: number
      team: TeamSnapshot | null
      base: { kind: "checkpoint" | "genesis"; seq: number }
    } | null = null

    const tryBase = async (
      base: { kind: "checkpoint" | "genesis"; seq: number },
      snapshot: TeamSnapshot | null,
      baseHash: string | null,
      baseRevision: number,
      baseBoardRevision: number,
      baseEventID: string | null,
    ) => {
      let currentTeam = snapshot
      let currentHash = baseHash
      let currentRevision = baseRevision
      let currentBoardRevision = baseBoardRevision
      let currentEventID = baseEventID
      let throughSeq = base.seq
      let failed = false
      for (let seq = base.seq + 1; seq <= maxSeq; seq += 1) {
        const read = await this.readEvent(teamID, incarnation, seq)
        if (!read.raw) {
          issues.push(this.diagnostic(teamID, "event_missing", "error", `event seq ${seq} is missing`, { state: manifest.state, seq, details: { base: base.kind, baseSeq: base.seq } }))
          failed = true
          break
        }
        const event = read.event
        if (!event) {
          issues.push(this.diagnostic(teamID, "event_corrupt", "error", `event seq ${seq} is corrupt or hash mismatch`, { state: manifest.state, seq }))
          failed = true
          break
        }
        if (event.teamID !== teamID || event.incarnation !== incarnation || event.seq !== seq) {
          issues.push(this.diagnostic(teamID, "event_identity_mismatch", "error", `event seq ${seq} identity mismatch`, { state: manifest.state, seq }))
          failed = true
          break
        }
        if (event.prevHash !== currentHash) {
          issues.push(this.diagnostic(teamID, "event_chain_mismatch", "error", `event seq ${seq} prevHash does not match previous hash`, { state: manifest.state, seq }))
          failed = true
          break
        }
        if (event.payload.kind === "team.deleted") {
          issues.push(this.diagnostic(teamID, "event_unexpected_deleted", "error", `event seq ${seq} is a deleted tombstone inside an active stream`, { state: manifest.state, seq }))
          failed = true
          break
        }
        if (event.revision < currentRevision || event.boardRevision < currentBoardRevision) {
          issues.push(this.diagnostic(teamID, "event_revision_regressed", "error", `event seq ${seq} revision/boardRevision regressed`, { state: manifest.state, seq }))
          failed = true
          break
        }
        currentTeam = sanitizeTeamSnapshot(event.payload.team)
        currentHash = event.hash
        currentRevision = event.revision
        currentBoardRevision = event.boardRevision
        currentEventID = event.eventID
        throughSeq = seq
      }
      if (!best || throughSeq > best.throughSeq) {
        best = {
          throughSeq,
          lastEventHash: currentHash,
          lastEventID: currentEventID,
          revision: currentRevision,
          boardRevision: currentBoardRevision,
          team: currentTeam,
          base,
        }
      }
      if (failed) return false
      if (maxSeq === 0) {
        if (manifest.lastEventHash !== null) {
          issues.push(this.diagnostic(teamID, "head_hash_mismatch", "error", "manifest lastEventHash should be null for empty stream", { state: manifest.state }))
          return false
        }
        return true
      }
      if (manifest.lastEventHash !== currentHash) {
        issues.push(this.diagnostic(teamID, "head_hash_mismatch", "error", "reconstructed head hash does not match manifest.lastEventHash", { state: manifest.state, seq: maxSeq }))
        return false
      }
      return true
    }

    // 优先尝试最新 checkpoint，再逐个回退到更旧的有效 checkpoint。
    for (const cp of checkpoints) {
      const ok = await tryBase(
        { kind: "checkpoint", seq: cp.seq },
        cp.team,
        cp.lastEventHash,
        cp.revision,
        cp.boardRevision,
        cp.lastEventID,
      )
      if (ok && best) {
        return {
          ok: true,
          throughSeq: best.throughSeq,
          lastEventHash: best.lastEventHash,
          lastEventID: best.lastEventID,
          revision: best.revision,
          boardRevision: best.boardRevision,
          team: best.team,
          base: best.base,
          validCheckpoints,
          issues,
        }
      }
    }

    // 无有效 checkpoint 或 checkpoint 无法到达 head：从 genesis 尝试（若事件仍保留）。
    const genesisOk = await tryBase({ kind: "genesis", seq: 0 }, null, null, -1, -1, null)
    if (genesisOk && best) {
      return {
        ok: true,
        throughSeq: best.throughSeq,
        lastEventHash: best.lastEventHash,
        lastEventID: best.lastEventID,
        revision: best.revision,
        boardRevision: best.boardRevision,
        team: best.team,
        base: best.base,
        validCheckpoints,
        issues,
      }
    }

    return {
      ok: false,
      throughSeq: best?.throughSeq ?? 0,
      lastEventHash: best?.lastEventHash ?? null,
      lastEventID: best?.lastEventID ?? null,
      revision: best?.revision ?? 0,
      boardRevision: best?.boardRevision ?? 0,
      team: best?.team ?? null,
      base: best?.base ?? { kind: "genesis", seq: 0 },
      validCheckpoints,
      issues,
    }
  }

  /**
   * 校验当前 incarnation 所有“仍在存储中”的事件与 checkpoint（已裁剪的旧 seq 不要求存在）。
   * - 事件：key/seq、hash、eventID、schema、身份、payload 类型、连续 seq、prevHash 链、revision 非降；
   * - checkpoint：hash/schema/身份/seq、与同 seq 事件的 hash/id/revision/快照一致性、作为链锚点；
   * - 额外 key/非法 key/损坏内容/缺口/链断裂均作为 error issue 报告。
   */
  private async verifyRetainedLog(teamID: string, manifest: TeamManifest, headSeq: number): Promise<{
    issues: JournalDiagnostic[]
    validCheckpoints: TeamCheckpoint[]
  }> {
    const issues: JournalDiagnostic[] = []
    const incarnation = manifest.incarnation
    if (!incarnation) {
      issues.push(this.diagnostic(teamID, "manifest_invalid", "error", "manifest has no incarnation", { state: manifest.state }))
      return { issues, validCheckpoints: [] }
    }
    let listed: { valid: TeamCheckpoint[]; invalid: { key: string; error: string }[] }
    try {
      listed = await this.listCheckpoints(teamID, incarnation)
    } catch (error) {
      issues.push(this.diagnostic(teamID, "checkpoint_scan_failed", "error", `failed to scan retained checkpoints: ${errorMessage(error)}`, { state: manifest.state }))
      listed = { valid: [], invalid: [] }
    }
    for (const invalid of listed.invalid) {
      issues.push(this.diagnostic(teamID, "checkpoint_invalid", "error", `${invalid.key}: ${invalid.error}`, {
        state: manifest.state,
        details: { key: invalid.key },
      }))
    }
    const checkpoints: TeamCheckpoint[] = []
    for (const cp of listed.valid) {
      if (cp.seq > headSeq) {
        issues.push(this.diagnostic(teamID, "checkpoint_beyond_head", "error", `checkpoint seq ${cp.seq} exceeds manifest.lastSeq ${headSeq}`, {
          state: manifest.state,
          seq: cp.seq,
        }))
        continue
      }
      checkpoints.push(cp)
    }
    checkpoints.sort((a, b) => a.seq - b.seq)
    const cpBySeq = new Map(checkpoints.map((cp) => [cp.seq, cp]))

    const evPrefix = eventPrefix(teamID, incarnation)
    let entries: JournalStorageEntry[]
    try {
      entries = await this.scanAll(evPrefix)
    } catch (error) {
      issues.push(this.diagnostic(teamID, "event_scan_failed", "error", `failed to scan retained events: ${errorMessage(error)}`, { state: manifest.state }))
      entries = []
    }
    const events = new Map<number, TeamEvent>()
    for (const entry of entries) {
      const seq = parseSeqFromKey(entry.key, evPrefix)
      if (seq === null) {
        issues.push(this.diagnostic(teamID, "event_key_invalid", "error", `invalid event key: ${entry.key}`, {
          state: manifest.state,
          details: { key: entry.key },
        }))
        continue
      }
      if (seq > headSeq) {
        issues.push(this.diagnostic(teamID, "event_beyond_head", "error", `event seq ${seq} exceeds manifest.lastSeq ${headSeq}`, {
          state: manifest.state,
          seq,
        }))
        continue
      }
      const event = parseTeamEvent(entry.value)
      if (!event) {
        issues.push(this.diagnostic(teamID, "event_corrupt", "error", `event seq ${seq} is corrupt or hash mismatch`, { state: manifest.state, seq }))
        continue
      }
      if (event.teamID !== teamID || event.incarnation !== incarnation || event.seq !== seq) {
        issues.push(this.diagnostic(teamID, "event_identity_mismatch", "error", `event seq ${seq} identity mismatch`, { state: manifest.state, seq }))
        continue
      }
      if (event.payload.kind === "team.deleted") {
        issues.push(this.diagnostic(teamID, "event_unexpected_deleted", "error", `event seq ${seq} is a deleted tombstone inside an active stream`, { state: manifest.state, seq }))
        continue
      }
      events.set(seq, event)
    }
    const seqs = [...events.keys()].sort((a, b) => a - b)
    const firstSeq = seqs.length ? seqs[0] : null

    // checkpoint 与同 seq 事件必须一致；若 checkpoint seq 落在保留事件区间内却缺少事件，报告缺口。
    for (const cp of checkpoints) {
      const ev = events.get(cp.seq)
      if (!ev) {
        if (firstSeq !== null && cp.seq >= firstSeq) {
          issues.push(this.diagnostic(teamID, "event_missing", "error", `event seq ${cp.seq} is missing while checkpoint at same seq is retained`, {
            state: manifest.state,
            seq: cp.seq,
          }))
        }
        continue
      }
      const payloadTeam = (ev.payload as any).team as TeamSnapshot
      if (ev.hash !== cp.lastEventHash || ev.eventID !== cp.lastEventID) {
        issues.push(this.diagnostic(teamID, "checkpoint_event_mismatch", "error", `checkpoint seq ${cp.seq} lastEventID/lastEventHash does not match event`, {
          state: manifest.state,
          seq: cp.seq,
        }))
      }
      if (ev.revision !== cp.revision || ev.boardRevision !== cp.boardRevision) {
        issues.push(this.diagnostic(teamID, "checkpoint_event_mismatch", "error", `checkpoint seq ${cp.seq} revision/boardRevision does not match event`, {
          state: manifest.state,
          seq: cp.seq,
        }))
      }
      if (canonicalJson(payloadTeam) !== canonicalJson(cp.team)) {
        issues.push(this.diagnostic(teamID, "checkpoint_event_mismatch", "error", `checkpoint seq ${cp.seq} snapshot does not match event payload`, {
          state: manifest.state,
          seq: cp.seq,
        }))
      }
    }

    if (seqs.length > 0) {
      const first = events.get(seqs[0])!
      if (seqs[0] === 1) {
        if (first.prevHash !== null) {
          issues.push(this.diagnostic(teamID, "event_genesis_mismatch", "error", "event seq 1 prevHash must be null", { state: manifest.state, seq: 1 }))
        }
      } else {
        const anchor = cpBySeq.get(seqs[0] - 1)
        if (!anchor) {
          issues.push(this.diagnostic(teamID, "event_chain_unanchored", "error", `first retained event seq ${seqs[0]} has no valid checkpoint anchor at seq ${seqs[0] - 1}`, {
            state: manifest.state,
            seq: seqs[0],
          }))
        } else {
          if (first.prevHash !== anchor.lastEventHash) {
            issues.push(this.diagnostic(teamID, "event_chain_mismatch", "error", `event seq ${first.seq} prevHash does not match checkpoint seq ${anchor.seq}`, {
              state: manifest.state,
              seq: first.seq,
            }))
          }
          if (first.revision < anchor.revision || first.boardRevision < anchor.boardRevision) {
            issues.push(this.diagnostic(teamID, "event_revision_regressed", "error", `event seq ${first.seq} revision/boardRevision regressed against checkpoint seq ${anchor.seq}`, {
              state: manifest.state,
              seq: first.seq,
            }))
          }
        }
      }
      for (let index = 1; index < seqs.length; index += 1) {
        const prev = events.get(seqs[index - 1])!
        const current = events.get(seqs[index])!
        if (current.seq !== prev.seq + 1) {
          issues.push(this.diagnostic(teamID, "event_gap", "error", `retained events have a gap between seq ${prev.seq} and seq ${current.seq}`, {
            state: manifest.state,
            seq: current.seq,
            details: { previousSeq: prev.seq, nextSeq: current.seq },
          }))
        }
        if (current.prevHash !== prev.hash) {
          issues.push(this.diagnostic(teamID, "event_chain_mismatch", "error", `event seq ${current.seq} prevHash does not match previous retained event seq ${prev.seq}`, {
            state: manifest.state,
            seq: current.seq,
          }))
        }
        if (current.revision < prev.revision || current.boardRevision < prev.boardRevision) {
          issues.push(this.diagnostic(teamID, "event_revision_regressed", "error", `event seq ${current.seq} revision/boardRevision regressed against seq ${prev.seq}`, {
            state: manifest.state,
            seq: current.seq,
          }))
        }
      }
    } else if (headSeq > 0) {
      const latest = checkpoints[checkpoints.length - 1]
      if (!latest || latest.seq !== headSeq || latest.lastEventHash !== manifest.lastEventHash) {
        issues.push(this.diagnostic(teamID, "event_missing", "error", `no retained events and no checkpoint covers manifest head seq ${headSeq}`, {
          state: manifest.state,
          seq: headSeq,
        }))
      }
    }

    return { issues, validCheckpoints: checkpoints }
  }

  async verifyTeam(teamID: string): Promise<VerifyTeamResult> {
    const read = await this.readManifest(teamID)
    const proj = await this.readProjection(teamID)
    if (read.corrupt) {
      const issue = this.diagnostic(teamID, "manifest_corrupt", "error", read.error || "manifest corrupt", { state: "corrupt" })
      return { ok: false, teamID, state: "corrupt", degraded: true, throughSeq: 0, lastSeq: 0, team: null, projectionMatches: false, issues: [issue], manifest: null }
    }
    if (!read.manifest) {
      const state = proj.valid ? "legacy" : proj.exists ? "corrupt" : "missing"
      const issue = this.diagnostic(teamID, "manifest_missing", proj.valid ? "warning" : "error", proj.valid ? "legacy projection has no manifest" : "team not found", { state })
      return { ok: false, teamID, state, degraded: state === "corrupt", throughSeq: 0, lastSeq: 0, team: proj.valid ? proj.team : null, projectionMatches: false, issues: [issue], manifest: null }
    }
    const manifest = read.manifest
    if (manifest.state === "deleted") {
      const issues: JournalDiagnostic[] = []
      const projectionMatches = !proj.exists
      if (proj.exists) issues.push(this.diagnostic(teamID, "deleted_projection_residual", "warning", "deleted manifest still has a projection key", { state: "deleted" }))
      return { ok: projectionMatches, teamID, state: "deleted", degraded: !projectionMatches, throughSeq: 0, lastSeq: manifest.lastSeq, team: null, projectionMatches, issues, manifest }
    }
    if (manifest.state === "deleting") {
      const issue = this.diagnostic(teamID, "delete_cleanup_pending", "error", "delete cleanup is pending", { state: "deleting" })
      return { ok: false, teamID, state: "deleting", degraded: true, throughSeq: 0, lastSeq: manifest.lastSeq, team: null, projectionMatches: false, issues: [issue], manifest }
    }
    if (manifest.state === "appending" || manifest.state === "migrating") {
      const issue = this.diagnostic(teamID, "pending_transaction", "error", "pending transaction has not been recovered", { state: manifest.state, seq: manifest.pending?.seq })
      return { ok: false, teamID, state: manifest.state, degraded: true, throughSeq: manifest.lastSeq, lastSeq: manifest.lastSeq, team: null, projectionMatches: false, issues: [issue], manifest }
    }
    const recon = await this.reconstruct(manifest, manifest.lastSeq)
    const retained = await this.verifyRetainedLog(teamID, manifest, manifest.lastSeq)
    const issueMap = new Map<string, JournalDiagnostic>()
    for (const issue of [...recon.issues, ...retained.issues]) {
      const key = `${issue.code}|${issue.seq ?? ""}|${issue.message}`
      const existing = issueMap.get(key)
      if (!existing || (existing.severity !== "error" && issue.severity === "error")) issueMap.set(key, issue)
    }
    const issues: JournalDiagnostic[] = [...issueMap.values()]
    try {
      const extras = await this.listExtraKeys(teamID, manifest.incarnation!, manifest.lastSeq)
      if (extras.length > 0) {
        issues.push(this.diagnostic(teamID, "extra_events_beyond_head", "error", `found ${extras.length} event/checkpoint key(s) beyond manifest.lastSeq ${manifest.lastSeq}`, {
          state: manifest.state,
          seq: manifest.lastSeq,
          details: { extraCount: extras.length, extraKeys: extras.slice(0, 20) },
        }))
      }
    } catch (error) {
      issues.push(this.diagnostic(teamID, "extra_scan_failed", "error", errorMessage(error), { state: manifest.state, seq: manifest.lastSeq }))
    }
    let projectionMatches = false
    if (!proj.exists || !proj.valid || !proj.team) {
      issues.push(this.diagnostic(teamID, proj.exists ? "projection_corrupt" : "projection_missing", "error", proj.exists ? `projection is corrupt: ${proj.error || "invalid"}` : "projection is missing", { state: manifest.state, seq: manifest.lastSeq }))
    } else {
      const projAuthoritative = hashTeamAuthoritative(proj.team)
      const reconAuthoritative = recon.team ? hashTeamAuthoritative(recon.team) : null
      projectionMatches = projectionMatchesManifest(proj.team, manifest) && Boolean(recon.team && projAuthoritative === reconAuthoritative)
      if (!projectionMatches) {
        issues.push(this.diagnostic(teamID, "projection_mismatch", "error", "projection does not match journal head", { state: manifest.state, seq: manifest.lastSeq }))
      }
    }
    const extraFatal = issues.some((issue) => issue.code === "extra_events_beyond_head" || issue.code === "extra_scan_failed")
    const retainedFatal = retained.issues.some((issue) => issue.severity === "error")
    const degraded = !recon.ok || manifest.state === "degraded" || !projectionMatches || extraFatal || retainedFatal
    const verifiedTeam = recon.ok
      ? (proj.valid && proj.team && recon.team && hashTeamAuthoritative(proj.team) === hashTeamAuthoritative(recon.team) ? proj.team : recon.team)
      : null
    return {
      ok: !degraded,
      teamID,
      state: manifest.state,
      degraded,
      throughSeq: recon.throughSeq,
      lastSeq: manifest.lastSeq,
      checkpointSeq: manifest.checkpointSeq,
      base: recon.base,
      team: verifiedTeam,
      projectionMatches,
      issues,
      manifest,
    }
  }

  private async listExtraKeys(teamID: string, incarnation: string, lastSeq: number): Promise<string[]> {
    const extras: string[] = []
    for (const prefix of [eventPrefix(teamID, incarnation), checkpointPrefix(teamID, incarnation)]) {
      const entries = await this.scanAll(prefix)
      for (const entry of entries) {
        const seq = parseSeqFromKey(entry.key, prefix)
        if (seq !== null && seq > lastSeq) extras.push(entry.key)
      }
    }
    return extras
  }

  private async removeEventsAndCheckpointsAfter(teamID: string, incarnation: string, throughSeq: number): Promise<number> {
    let removed = 0
    const evPrefix = eventPrefix(teamID, incarnation)
    const ckPrefix = checkpointPrefix(teamID, incarnation)
    for (const [prefix, kind] of [[evPrefix, "event"], [ckPrefix, "checkpoint"]] as const) {
      let entries: JournalStorageEntry[]
      try {
        entries = await this.scanAll(prefix)
      } catch (error) {
        throw new JournalError("data_loss_cleanup_failed", `failed to scan ${kind} keys for ${teamID}: ${errorMessage(error)}`)
      }
      for (const entry of entries) {
        const seq = parseSeqFromKey(entry.key, prefix)
        // throughSeq=0 时清理全部；seq 无法解析的损坏 key 也清理，避免新 baseline 被旧 key 干扰。
        if (seq !== null && seq <= throughSeq) continue
        try {
          await this.storage.remove(entry.key)
          removed += 1
        } catch (error) {
          throw new JournalError("data_loss_cleanup_failed", `failed to remove ${kind} key ${entry.key}: ${errorMessage(error)}`)
        }
      }
    }
    return removed
  }

  async rebuildTeam(teamID: string, options: { allowDataLoss?: boolean } = {}): Promise<RebuildTeamResult> {
    const allowDataLoss = options.allowDataLoss === true
    const read = await this.readManifest(teamID)
    if (read.corrupt) {
      const diagnostic = this.diagnostic(teamID, "manifest_corrupt", "error", read.error || "manifest corrupt", { state: "corrupt" })
      return { ok: false, teamID, state: "corrupt", degraded: true, rebuilt: false, dataLoss: false, seq: 0, issues: [diagnostic], diagnostic, error: diagnostic.message }
    }
    let manifest = read.manifest
    if (!manifest) {
      const diagnostic = this.diagnostic(teamID, "manifest_missing", "error", "no manifest; use ensureLegacyTeam for v1 migration", { state: "missing" })
      return { ok: false, teamID, state: "missing", degraded: true, rebuilt: false, dataLoss: false, seq: 0, issues: [diagnostic], diagnostic, error: diagnostic.message }
    }
    if (manifest.state === "deleted") {
      return { ok: true, teamID, state: "deleted", degraded: false, rebuilt: false, dataLoss: false, deleted: true, seq: 0, team: null, issues: [] }
    }
    if (manifest.state === "deleting") {
      try {
        await this.cleanupDeleting(teamID, manifest)
        return { ok: true, teamID, state: "deleted", degraded: false, rebuilt: false, dataLoss: false, deleted: true, seq: 0, team: null, issues: [] }
      } catch (error) {
        const diagnostic = this.diagnostic(teamID, "delete_cleanup_failed", "error", errorMessage(error), { state: "deleting" })
        return { ok: false, teamID, state: "deleting", degraded: true, rebuilt: false, dataLoss: false, seq: 0, issues: [diagnostic], diagnostic, error: diagnostic.message }
      }
    }
    if (manifest.state === "appending" || manifest.state === "migrating") {
      try {
        const rec = await this.recoverPending(teamID, manifest)
        if (rec.degraded) {
          return { ok: false, teamID, state: "degraded", degraded: true, rebuilt: false, dataLoss: false, seq: manifest.lastSeq, issues: rec.diagnostic ? [rec.diagnostic] : [], diagnostic: rec.diagnostic, error: rec.diagnostic?.message || "pending recovery degraded" }
        }
        manifest = rec.manifest
        if (!manifest) {
          const diagnostic = this.diagnostic(teamID, "manifest_missing", "error", "pending migration cleared; no active manifest", { state: "missing" })
          return { ok: false, teamID, state: "missing", degraded: true, rebuilt: false, dataLoss: false, seq: 0, issues: [diagnostic], diagnostic, error: diagnostic.message }
        }
      } catch (error) {
        const diagnostic = this.diagnostic(teamID, "pending_recovery_failed", "error", errorMessage(error), { state: manifest.state })
        return { ok: false, teamID, state: manifest.state, degraded: true, rebuilt: false, dataLoss: false, seq: manifest.lastSeq, issues: [diagnostic], diagnostic, error: diagnostic.message }
      }
    }
    if (manifest.state !== "active" && manifest.state !== "degraded") {
      const diagnostic = this.diagnostic(teamID, "invalid_manifest_state", "error", `unexpected manifest state: ${manifest.state}`, { state: manifest.state })
      return { ok: false, teamID, state: manifest.state, degraded: true, rebuilt: false, dataLoss: false, seq: manifest.lastSeq, issues: [diagnostic], diagnostic, error: diagnostic.message }
    }

    const recon = await this.reconstruct(manifest, manifest.lastSeq)
    const extras = await this.listExtraKeys(teamID, manifest.incarnation!, manifest.lastSeq)
    if (recon.ok && recon.team && extras.length === 0) {
      const reconSnapshot = sanitizeTeamSnapshot(recon.team)
      const currentProj = await this.readProjection(teamID)
      let snapshot = reconSnapshot
      let preservedTelemetry = false
      // 当前投影存在且权威内容与重建快照一致时，保留当前投影中的遥测缓存（tokens/cost/lastSeenAt 等）。
      if (currentProj.exists && currentProj.valid && currentProj.team && hashTeamAuthoritative(currentProj.team) === hashTeamAuthoritative(reconSnapshot)) {
        snapshot = sanitizeTeamSnapshot(currentProj.team)
        preservedTelemetry = true
      }
      const projHash = hashCanonical(snapshot)
      const authoritativeHash = hashTeamAuthoritative(snapshot)
      await this.writeProjectionChecked(teamID, snapshot)
      const checkpointSeq = recon.validCheckpoints.some((cp) => cp.seq === manifest.checkpointSeq)
        ? manifest.checkpointSeq
        : (recon.validCheckpoints[0]?.seq ?? 0)
      const diagnostic = this.diagnostic(teamID, "team_rebuilt", "warning", "projection rebuilt from journal", {
        state: "active",
        seq: manifest.lastSeq,
        details: { throughSeq: recon.throughSeq, base: recon.base, preservedTelemetry },
      })
      const active: TeamManifest = {
        ...manifest,
        state: "active",
        checkpointSeq,
        lastEventID: recon.lastEventID,
        lastEventHash: recon.lastEventHash,
        revisionHighWater: Math.max(manifest.revisionHighWater || 0, isNonNegativeInteger(snapshot.revision) ? snapshot.revision : 0),
        projectionHash: projHash,
        authoritativeHash,
        updatedAt: this.now(),
        pending: undefined,
        diagnostic,
      }
      await this.writeManifestChecked(active)
      return {
        ok: true,
        teamID,
        state: "active",
        degraded: false,
        rebuilt: true,
        dataLoss: false,
        seq: manifest.lastSeq,
        revision: isNonNegativeInteger(snapshot.revision) ? snapshot.revision : 0,
        checkpointSeq,
        eventID: recon.lastEventID,
        team: snapshot,
        diagnostic,
        issues: recon.issues,
      }
    }

    const extraDiagnostic = extras.length > 0
      ? this.diagnostic(teamID, "extra_events_beyond_head", "error", `found ${extras.length} event/checkpoint key(s) beyond manifest.lastSeq ${manifest.lastSeq}`, {
        state: "degraded",
        seq: manifest.lastSeq,
        details: { lastSeq: manifest.lastSeq, extraKeys: extras.slice(0, 20), extraCount: extras.length },
      })
      : undefined
    const failureDiagnostic = recon.ok
      ? extraDiagnostic!
      : this.diagnostic(teamID, "rebuild_incomplete", "error", `cannot rebuild to manifest.lastSeq ${manifest.lastSeq}; last contiguous seq is ${recon.throughSeq}`, {
        state: "degraded",
        seq: recon.throughSeq,
        details: { lastSeq: manifest.lastSeq, throughSeq: recon.throughSeq },
      })
    const issues = [
      ...recon.issues,
      ...(extraDiagnostic ? [extraDiagnostic] : []),
      ...(recon.ok ? [] : [failureDiagnostic]),
    ]
    const throughSeq = recon.ok ? manifest.lastSeq : recon.throughSeq
    if (!allowDataLoss) {
      return {
        ok: false,
        teamID,
        state: "degraded",
        degraded: true,
        rebuilt: false,
        dataLoss: false,
        seq: throughSeq,
        team: null,
        diagnostic: failureDiagnostic,
        issues,
        error: failureDiagnostic.message,
      }
    }

    // allowDataLoss：优先使用当前有效投影（如果 revision 不低于日志部分重建结果），否则使用日志最后连续有效快照。
    const currentProj = await this.readProjection(teamID)
    let salvage: TeamSnapshot | null = recon.team ? sanitizeTeamSnapshot(recon.team) : null
    if (currentProj.exists && currentProj.valid && currentProj.team) {
      if (!salvage || (isNonNegativeInteger(currentProj.team.revision) ? currentProj.team.revision : 0) >= (isNonNegativeInteger(salvage.revision) ? salvage.revision : 0)) {
        salvage = currentProj.team
      }
    }
    if (!salvage) {
      const diagnostic = this.diagnostic(teamID, "rebuild_unrecoverable", "error", "no valid checkpoint, event, or projection available for allowDataLoss rebuild", {
        state: "degraded",
        seq: 0,
      })
      return { ok: false, teamID, state: "degraded", degraded: true, rebuilt: false, dataLoss: false, seq: 0, team: null, diagnostic, issues: [...issues, diagnostic], error: diagnostic.message }
    }
    const incarnation = manifest.incarnation!
    let removed = 0
    try {
      removed = await this.removeEventsAndCheckpointsAfter(teamID, incarnation, throughSeq)
    } catch (error) {
      const diagnostic = this.diagnostic(teamID, "data_loss_cleanup_failed", "error", errorMessage(error), { state: "degraded", seq: throughSeq })
      return { ok: false, teamID, state: "degraded", degraded: true, rebuilt: false, dataLoss: false, seq: throughSeq, team: null, diagnostic, issues: [...issues, diagnostic], error: diagnostic.message }
    }
    const highWater = Math.max(
      manifest.revisionHighWater || 0,
      isNonNegativeInteger(currentProj.team?.revision) ? currentProj.team!.revision : 0,
      isNonNegativeInteger(salvage.revision) ? salvage.revision : 0,
      isNonNegativeInteger(recon.team?.revision) ? recon.team!.revision : 0,
    )
    const newRevision = highWater + 1
    const recovered: TeamSnapshot = sanitizeTeamSnapshot({
      ...salvage,
      revision: newRevision,
      updatedAt: this.now(),
    })
    const baseManifest: TeamManifest = {
      ...manifest,
      state: throughSeq === 0 ? "migrating" : "active",
      lastSeq: throughSeq,
      checkpointSeq: 0,
      lastEventID: throughSeq === 0 ? null : recon.lastEventID,
      lastEventHash: throughSeq === 0 ? null : recon.lastEventHash,
      revisionHighWater: highWater,
      projectionHash: throughSeq === 0 ? null : hashCanonical(salvage),
      authoritativeHash: throughSeq === 0 ? null : hashTeamAuthoritative(salvage),
      bytesSinceCheckpoint: 0,
      pending: undefined,
      diagnostic: undefined,
      updatedAt: this.now(),
    }
    const diagnostic = this.diagnostic(teamID, "team_rebuilt_data_loss", "warning", `rebuilt with data loss from seq ${throughSeq}; revision bumped to ${newRevision}`, {
      state: "active",
      seq: throughSeq + 1,
      details: {
        previousLastSeq: manifest.lastSeq,
        throughSeq,
        newSeq: throughSeq + 1,
        oldRevisionHighWater: highWater,
        newRevision,
        removedKeys: removed,
        dataLoss: true,
      },
    })
    const result = await this.appendSnapshotEvent({
      manifest: baseManifest,
      snapshot: recovered,
      type: "team.snapshot",
      reason: "team.recovered.data_loss",
      payloadKind: "team.snapshot",
      forceCheckpoint: true,
      diagnosticOnSuccess: diagnostic,
    })
    return {
      ok: true,
      teamID,
      state: "active",
      degraded: false,
      rebuilt: true,
      dataLoss: true,
      seq: result.seq,
      revision: newRevision,
      checkpointSeq: result.checkpointSeq,
      eventID: result.eventID,
      team: recovered,
      diagnostic,
      issues,
    }
  }

  // ---------- 删除 ----------

  async deleteTeam(teamID: string): Promise<DeleteTeamResult> {
    const read = await this.readManifest(teamID)
    const proj = await this.readProjection(teamID)
    const manifest = read.corrupt ? null : read.manifest
    if (!manifest && !proj.exists && !read.exists) {
      // 没有 manifest/projection，但可能有残留事件/checkpoint（异常清理场景）。
      const residualEvents = await this.scanAll(eventPrefix(teamID))
      const residualCheckpoints = await this.scanAll(checkpointPrefix(teamID))
      if (residualEvents.length === 0 && residualCheckpoints.length === 0) {
        throw new JournalError("team_not_found", `team ${teamID} not found`)
      }
    }
    if (manifest?.state === "deleted" && !proj.exists) {
      // 仍做一次幂等清理，处理删除后崩溃残留。
      const cleaned = await this.cleanupDeleting(teamID, manifest)
      return {
        ok: true,
        teamID,
        deleted: true,
        alreadyDeleted: true,
        incarnation: cleaned.manifest.incarnation,
        removedEvents: cleaned.removedEvents,
        removedCheckpoints: cleaned.removedCheckpoints,
        projectionRemoved: cleaned.projectionRemoved,
      }
    }
    const now = this.now()
    const deleting: TeamManifest = {
      manifestVersion: JOURNAL_MANIFEST_VERSION,
      teamID,
      incarnation: manifest?.incarnation ?? null,
      state: "deleting",
      lastSeq: manifest?.lastSeq ?? 0,
      checkpointSeq: 0,
      lastEventID: null,
      lastEventHash: null,
      revisionHighWater: manifest?.revisionHighWater ?? 0,
      projectionHash: null,
      authoritativeHash: null,
      bytesSinceCheckpoint: 0,
      updatedAt: now,
      deletedAt: now,
    }
    // 先落 tombstone，再清理任何 key；tombstone 写失败时不删除任何东西。
    await this.writeManifestChecked(deleting)
    const cleaned = await this.cleanupDeleting(teamID, deleting)
    const diagnostic = this.diagnostic(teamID, "team_deleted", "warning", "team deleted; deleted manifest tombstone retained", {
      state: "deleted",
      details: { removedEvents: cleaned.removedEvents, removedCheckpoints: cleaned.removedCheckpoints },
    })
    return {
      ok: true,
      teamID,
      deleted: true,
      alreadyDeleted: false,
      incarnation: cleaned.manifest.incarnation,
      removedEvents: cleaned.removedEvents,
      removedCheckpoints: cleaned.removedCheckpoints,
      projectionRemoved: cleaned.projectionRemoved,
      diagnostic,
    }
  }
}
