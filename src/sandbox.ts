import { spawn } from "node:child_process"
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export const SANDBOX_MODES = ["off", "auto", "read-only", "workspace-write"] as const
export type SandboxMode = (typeof SANDBOX_MODES)[number]

export const SANDBOX_EFFECTIVE_MODES = ["off", "read-only", "workspace-write"] as const
export type SandboxEffectiveMode = (typeof SANDBOX_EFFECTIVE_MODES)[number]

export const SANDBOX_NETWORK_MODES = ["deny", "allow"] as const
export type SandboxNetworkMode = (typeof SANDBOX_NETWORK_MODES)[number]

export const SANDBOX_GIT_WRITE_MODES = ["off", "narrow"] as const
export type SandboxGitWriteMode = (typeof SANDBOX_GIT_WRITE_MODES)[number]

export const SANDBOX_TOOL_MODES = ["read-only", "workspace-write"] as const

export const SANDBOX_UNAVAILABLE_CODE = "SANDBOX_UNAVAILABLE" as const
export const SANDBOX_MODE_OFF_CODE = "SANDBOX_MODE_OFF" as const
export const SANDBOX_INVALID_OPTIONS_CODE = "SANDBOX_INVALID_OPTIONS" as const
export const SANDBOX_SPAWN_FAILED_CODE = "SANDBOX_SPAWN_FAILED" as const
export const SANDBOX_EXEC_FAILED_CODE = "SANDBOX_EXEC_FAILED" as const
export const SANDBOX_CANCELLED_CODE = "SANDBOX_CANCELLED" as const
export const SANDBOX_SETUP_FAILED_CODE = "SANDBOX_SETUP_FAILED" as const

export const DEFAULT_SANDBOX_MODE: SandboxMode = "off"
export const DEFAULT_SANDBOX_NETWORK: SandboxNetworkMode = "deny"
export const DEFAULT_SANDBOX_GIT_WRITES: SandboxGitWriteMode = "off"

export const SANDBOX_TEAM_TOOL_NAMES = [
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

export const SANDBOX_READ_ONLY_TOOL_NAMES = ["read", "grep", "glob"] as const
export const SANDBOX_EDIT_TOOL_NAMES = ["edit", "write", "patch"] as const

export const DEFAULT_SANDBOX_TIMEOUT_MS = 120_000
export const MIN_SANDBOX_TIMEOUT_MS = 1_000
export const MAX_SANDBOX_TIMEOUT_MS = 600_000
export const DEFAULT_SANDBOX_MAX_OUTPUT_BYTES = 64 * 1024

export interface SandboxPermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

export interface SandboxTaskLike {
  mode?: string
  writeScopes?: unknown
}

export interface SanitizedSandboxSettings {
  sandboxMode: SandboxMode
  sandboxNetwork: SandboxNetworkMode
  sandboxGitWrites: SandboxGitWriteMode
}

export type SandboxSettingsInput =
  | {
      sandboxMode?: unknown
      sandboxNetwork?: unknown
      sandboxGitWrites?: unknown
    }
  | null
  | undefined

export function normalizeSandboxMode(value: unknown): SandboxMode {
  return SANDBOX_MODES.includes(value as SandboxMode) ? (value as SandboxMode) : DEFAULT_SANDBOX_MODE
}

export function normalizeSandboxNetwork(value: unknown): SandboxNetworkMode {
  return SANDBOX_NETWORK_MODES.includes(value as SandboxNetworkMode) ? (value as SandboxNetworkMode) : DEFAULT_SANDBOX_NETWORK
}

export function normalizeSandboxGitWrites(value: unknown): SandboxGitWriteMode {
  return SANDBOX_GIT_WRITE_MODES.includes(value as SandboxGitWriteMode)
    ? (value as SandboxGitWriteMode)
    : DEFAULT_SANDBOX_GIT_WRITES
}

export function sanitizeSandboxSettings(input: unknown): SanitizedSandboxSettings {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  return {
    sandboxMode: normalizeSandboxMode(source.sandboxMode),
    sandboxNetwork: normalizeSandboxNetwork(source.sandboxNetwork),
    sandboxGitWrites: normalizeSandboxGitWrites(source.sandboxGitWrites),
  }
}

export function isSandboxEnabled(sandboxMode: unknown): boolean {
  return normalizeSandboxMode(sandboxMode) !== "off"
}

export function resolveEffectiveSandboxMode(
  teamSandboxMode: unknown,
  context: { mode?: string; phase?: string } = {},
): SandboxEffectiveMode {
  const teamMode = normalizeSandboxMode(teamSandboxMode)
  if (teamMode === "off") return "off"
  const taskMode = String(context.mode || "")
  const phase = String(context.phase || "work")
  if (teamMode === "read-only") return "read-only"
  if (teamMode === "workspace-write") {
    return phase === "review" || taskMode === "read" ? "read-only" : "workspace-write"
  }
  // auto：写任务 work → workspace-write；读任务/审查 → read-only
  return taskMode === "write" && phase !== "review" ? "workspace-write" : "read-only"
}

function engineScope(scopeRaw: unknown): string {
  const scope = String(scopeRaw ?? "")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
  return scope
}

export function buildSandboxTaskPermissions(input: { task?: SandboxTaskLike | null; isReviewer?: boolean }): SandboxPermissionRule[] {
  const task = input?.task || {}
  const isReviewer = input?.isReviewer === true
  // MVP 契约：沙箱只限制写入与网络，文件读取放开；显式覆盖 agent 默认的 .env ask，不把 .env 当保密边界。
  const rules: SandboxPermissionRule[] = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "allow" },
    { action: "read", resource: "*.env.*", effect: "allow" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    ...SANDBOX_TEAM_TOOL_NAMES.map((name) => ({ action: name, resource: "*", effect: "allow" as const })),
    { action: "edit", resource: "*", effect: "deny" },
  ]
  if (!isReviewer && task.mode === "write") {
    for (const scopeRaw of Array.isArray(task.writeScopes) ? task.writeScopes : []) {
      const scope = engineScope(scopeRaw)
      if (!scope) continue
      rules.push({ action: "edit", resource: scope, effect: "allow" })
      rules.push({ action: "edit", resource: `${scope}/**`, effect: "allow" })
    }
  }
  return rules
}

export interface SandboxToolPolicyOptions {
  /** 生效沙箱模式；也兼容传 team 模式 auto（会按 taskMode/phase 解析）。 */
  mode?: SandboxMode | SandboxEffectiveMode | string
  phase?: string
  taskMode?: string
  codemode?: boolean
}

export function normalizeSandboxToolName(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.trim().toLowerCase()
}

function unwrapSandboxValue(value: unknown): any {
  if (value && typeof value === "object" && "data" in value) return (value as any).data
  return value
}

/**
 * tool.execute.before 的沙箱兜底：仅对非终态团队中启用沙箱的成员生效。
 * 非沙箱团队、未知会话、终态团队直接放行；活跃沙箱团队中的退休/取消成员或任务取消一律拒绝所有工具调用；
 * 其他不在允许列表内的工具抛错（adapter 会转为 Tool.Error）。
 */
export async function evaluateSandboxToolHook(ctx: any, event: any): Promise<void> {
  if (!ctx || !event || !event.sessionID) return
  let info: any
  try {
    info = unwrapSandboxValue(await ctx.session.get({ sessionID: event.sessionID }))
  } catch {
    return
  }
  const meta = info?.metadata?.agentTeam
  if (!meta?.teamID) return
  let team: any
  try {
    team = unwrapSandboxValue(await ctx.storage.get(`team:${meta.teamID}`))
  } catch {
    return
  }
  if (!team || typeof team !== "object") return
  if (team.status === "completed" || team.status === "cancelled") return
  if (!isSandboxEnabled(team.sandboxMode)) return
  const member = (team.members || []).find((item: any) => item.sessionID === event.sessionID)
  const task = (team.tasks || []).find((item: any) => item.id === (member?.taskID || meta.taskID))
  if ((member && (member.status === "cancelled" || member.retiredAt)) || task?.status === "cancelled") {
    throw new Error("成员已退休或任务已取消，禁止调用任何工具")
  }
  if (!member || !task) return
  const options: SandboxToolPolicyOptions = {
    mode: team.sandboxMode,
    phase: member.phase,
    taskMode: task.mode,
    codemode: event.codemode === true,
  }
  if (isSandboxToolCallAllowed(event, options)) return
  const names = [...new Set([event.tool, event?.info?.id, event?.info?.name].filter((value) => value !== undefined && value !== null && String(value !== "")).map((value) => String(value)))]
  const displayName = names.length ? names.join(" / ") : "(未知工具)"
  throw new Error(missingToolBlockMessage(displayName, options))
}

function resolveToolPolicyMode(options: SandboxToolPolicyOptions = {}): SandboxEffectiveMode {
  const raw = normalizeSandboxMode(options.mode)
  if (raw === "off") return "off"
  if (raw === "auto") {
    return resolveEffectiveSandboxMode("auto", { mode: options.taskMode, phase: options.phase })
  }
  if (raw === "read-only") return "read-only"
  if (raw === "workspace-write") {
    return options.phase === "review" || options.taskMode === "read"
      ? "read-only"
      : "workspace-write"
  }
  return "off"
}

export function isSandboxToolAllowed(toolName: unknown, options: SandboxToolPolicyOptions = {}): boolean {
  if (options.codemode === true) return false
  const mode = resolveToolPolicyMode(options)
  if (mode === "off") return false
  const candidates = Array.isArray(toolName) ? toolName : [toolName]
  if (candidates.length === 0) return false
  return candidates.every((candidate) => {
    const name = normalizeSandboxToolName(candidate)
    if (!name) return false
    if ((SANDBOX_TEAM_TOOL_NAMES as readonly string[]).includes(name)) return true
    if ((SANDBOX_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)) return true
    if (mode === "workspace-write" && options.phase !== "review" && options.taskMode === "write") {
      return (SANDBOX_EDIT_TOOL_NAMES as readonly string[]).includes(name)
    }
    return false
  })
}

export function isSandboxToolCallAllowed(
  event: { tool?: unknown; toolName?: unknown; info?: { id?: unknown; name?: unknown } | null } | null | undefined,
  options: SandboxToolPolicyOptions = {},
): boolean {
  if (!event) return false
  const names: unknown[] = []
  if (event.tool !== undefined) names.push(event.tool)
  if (event.toolName !== undefined) names.push(event.toolName)
  if (event.info && event.info.id !== undefined) names.push(event.info.id)
  if (event.info && event.info.name !== undefined) names.push(event.info.name)
  if (names.length === 0) return false
  return names.every((name) => isSandboxToolAllowed(name, options))
}

export function missingToolBlockMessage(
  toolName: unknown,
  options: SandboxToolPolicyOptions & { detail?: string } = {},
): string {
  const name = String(toolName ?? "") || "(未知工具)"
  const mode = resolveToolPolicyMode(options)
  const modeText = mode === "off" ? "off" : mode
  const base = `沙箱模式（${modeText}）禁止调用工具「${name}」`
  const suffix = options.codemode === true ? "；Code Mode 嵌套工具调用一律禁止" : ""
  const detail = options.detail ? `；${options.detail}` : ""
  return `${base}${suffix}${detail}；请使用 team_exec 或允许的只读/团队工具，无法继续请调用 team_report_blocker。`
}

export interface SandboxDetectOptions {
  platform?: string
  sandboxExecPath?: string
  executable?: string
  existsSync?: (path: string) => boolean
  isExecutable?: (path: string) => boolean
}

export interface SandboxBackendAvailable {
  available: true
  backend: "seatbelt"
  executable: string
}

export interface SandboxBackendUnavailable {
  available: false
  code: typeof SANDBOX_UNAVAILABLE_CODE
  error: string
}

export type SandboxBackendInfo = SandboxBackendAvailable | SandboxBackendUnavailable

function defaultIsExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function detectSandboxBackend(opts: SandboxDetectOptions = {}): SandboxBackendInfo {
  const platform = opts.platform ?? process.platform
  const executable = opts.sandboxExecPath ?? opts.executable ?? "/usr/bin/sandbox-exec"
  if (platform !== "darwin") {
    return {
      available: false,
      code: SANDBOX_UNAVAILABLE_CODE,
      error: `沙箱后端不可用：当前平台 ${platform} 仅支持 macOS Seatbelt（sandbox-exec）；fail-closed，不会回退到无沙箱执行`,
    }
  }
  const exists = opts.existsSync ?? existsSync
  if (!exists(executable)) {
    return {
      available: false,
      code: SANDBOX_UNAVAILABLE_CODE,
      error: `沙箱后端不可用：找不到 ${executable}（fail-closed，不会回退到无沙箱执行）`,
    }
  }
  const checkExecutable = opts.isExecutable ?? defaultIsExecutable
  if (!checkExecutable(executable)) {
    return {
      available: false,
      code: SANDBOX_UNAVAILABLE_CODE,
      error: `沙箱后端不可用：${executable} 不存在或不可执行（fail-closed，不会回退到无沙箱执行）`,
    }
  }
  return { available: true, backend: "seatbelt", executable }
}

export class SandboxUnavailableError extends Error {
  readonly code = SANDBOX_UNAVAILABLE_CODE
  constructor(message: string) {
    super(message)
    this.name = "SandboxUnavailableError"
  }
}

export interface SandboxGitInfo {
  /** linked worktree 的 gitdir：<common>/worktrees/<name> */
  gitDir: string
  /** common git dir：<repo>/.git；缺省时从 gitDir 推导 */
  commonDir?: string
  /** common objects 目录；缺省 <commonDir>/objects */
  objectsDir?: string
  /** 任务分支 ref 绝对路径：<commonDir>/refs/heads/agent-team/... */
  branchRef: string
  branchRefLock?: string
  /** 任务分支 reflog 绝对路径；缺省从 branchRef 推导 */
  reflogPath?: string
  reflogLockPath?: string
  /** worktree 的 .git 指针文件；缺省 <workspacePath>/.git */
  worktreeGitFile?: string
  /** 额外需要保护禁止写入的主分支 ref（默认自动加 refs/heads/main、refs/heads/master） */
  mainRefs?: string[]
}

export interface SeatbeltProfileOptions {
  mode: SandboxMode | SandboxEffectiveMode | string
  workspacePath: string
  writableScopes?: string[]
  network?: SandboxNetworkMode | string
  tmpDir: string
  gitWrites?: SandboxGitWriteMode | string
  gitInfo?: SandboxGitInfo
}

export interface BuiltSeatbeltProfile {
  profile: string
  params: Record<string, string>
}

export interface SandboxRunSuccess {
  ok: true
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  cancelled: boolean
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  backend: "seatbelt"
  mode: SandboxEffectiveMode
}

export interface SandboxRunFailure {
  ok: false
  code: string
  error: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  cancelled: boolean
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  backend?: "seatbelt"
  mode?: SandboxEffectiveMode
}

export type SandboxRunResult = SandboxRunSuccess | SandboxRunFailure

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
}

function canonicalizePath(input: string): string {
  const abs = resolve(input)
  const suffix: string[] = []
  let current = abs
  for (;;) {
    try {
      const real = realpathSync(current)
      return suffix.length ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return abs
      suffix.push(basename(current))
      current = parent
    }
  }
}

function hasGitSegment(relativePath: string): boolean {
  return relativePath.split(/[\\/]+/).some((segment) => segment.toLowerCase() === ".git")
}

function buildProfileParts(options: SeatbeltProfileOptions): BuiltSeatbeltProfile {
  const mode = normalizeSandboxMode(options.mode)
  if (mode !== "read-only" && mode !== "workspace-write") {
    throw new Error(`buildSeatbeltProfile 需要生效模式 read-only 或 workspace-write，收到 ${String(options.mode)}`)
  }
  if (!options.workspacePath || typeof options.workspacePath !== "string") {
    throw new Error("buildSeatbeltProfile 缺少 workspacePath")
  }
  if (!options.tmpDir || typeof options.tmpDir !== "string") {
    throw new Error("buildSeatbeltProfile 缺少 tmpDir")
  }
  const workspacePath = canonicalizePath(options.workspacePath)
  const tmpDir = canonicalizePath(options.tmpDir)
  if (isInside(workspacePath, tmpDir)) {
    throw new Error("buildSeatbeltProfile 拒绝将 tmpDir 放在 workspacePath 内")
  }
  const network = normalizeSandboxNetwork(options.network)
  const gitWrites = mode === "workspace-write" ? normalizeSandboxGitWrites(options.gitWrites) : "off"

  const params: Record<string, string> = {}
  const allow: string[] = []
  const deny: string[] = []

  const addParam = (key: string, value: string): string => {
    params[key] = value
    return `(param ${JSON.stringify(key)})`
  }

  const tmpParam = addParam("TMP", tmpDir)
  allow.push(`(subpath ${tmpParam})`, `(literal "/dev/null")`)

  let workspaceParam = ""
  const isScopedWorkspace = Array.isArray(options.writableScopes)
  if (mode === "workspace-write" && isScopedWorkspace) {
    const scopes = options.writableScopes || []
    if (scopes.length === 0) {
      throw new Error("workspace-write 串行模式必须提供非空 writableScopes；并行模式请省略 writableScopes")
    }
    const seen = new Set<string>()
    let index = 0
    for (const rawScope of scopes) {
      if (typeof rawScope !== "string" || !rawScope.trim()) {
        throw new Error("writableScopes 包含空路径")
      }
      const resolvedScope = canonicalizePath(isAbsolute(rawScope) ? rawScope : resolve(workspacePath, rawScope))
      if (!isInside(workspacePath, resolvedScope) || resolvedScope === workspacePath) {
        throw new Error(`writableScope 必须位于 workspacePath 内且不能是 workspace 根目录：${rawScope}`)
      }
      const rel = relative(workspacePath, resolvedScope)
      if (hasGitSegment(rel)) {
        throw new Error(`writableScope 不能包含 .git 路径段：${rawScope}`)
      }
      if (seen.has(resolvedScope)) continue
      seen.add(resolvedScope)
      const param = addParam(`S${index++}`, resolvedScope)
      allow.push(`(literal ${param})`, `(subpath ${param})`)
    }
  } else if (mode === "workspace-write") {
    workspaceParam = addParam("WT", workspacePath)
    allow.push(`(subpath ${workspaceParam})`)
  }

  if (mode === "workspace-write") {
    // 工作树/团队目录根下的 .git 指针文件或 .git 目录一律禁止写入
    const workspaceGit = addParam("WT_GIT", join(workspacePath, ".git"))
    deny.push(`(literal ${workspaceGit})`, `(subpath ${workspaceGit})`)
  }

  const gitInfo = options.gitInfo
  if (mode === "workspace-write" && gitInfo) {
    const gitDir = canonicalizePath(gitInfo.gitDir)
    let commonDir = gitInfo.commonDir ? canonicalizePath(gitInfo.commonDir) : ""
    if (!commonDir) {
      if (basename(dirname(gitDir)) === "worktrees") commonDir = dirname(dirname(gitDir))
      else throw new Error("gitInfo 缺少 commonDir，且无法从 gitDir 推导")
    }
    const objectsDir = canonicalizePath(gitInfo.objectsDir || join(commonDir, "objects"))
    const worktreeGitFile = canonicalizePath(gitInfo.worktreeGitFile || join(workspacePath, ".git"))
    const worktreeGitParam = addParam("GIT_WORKTREE_FILE", worktreeGitFile)
    deny.push(`(literal ${worktreeGitParam})`, `(subpath ${worktreeGitParam})`)

    addParam("GIT_COMMON", commonDir)
    const gitDirParam = addParam("GIT_DIR", gitDir)
    const gitDirCommon = addParam("GIT_DIR_COMMONDIR", join(gitDir, "commondir"))
    const gitDirSelf = addParam("GIT_DIR_GITDIR", join(gitDir, "gitdir"))
    const hooksParam = addParam("GIT_HOOKS", join(commonDir, "hooks"))
    const configParam = addParam("GIT_CONFIG", join(commonDir, "config"))
    const configWorktreeParam = addParam("GIT_CONFIG_WORKTREE", join(commonDir, "config.worktree"))
    const packedRefsParam = addParam("GIT_PACKED_REFS", join(commonDir, "packed-refs"))
    const packedRefsLockParam = addParam("GIT_PACKED_REFS_LOCK", join(commonDir, "packed-refs.lock"))

    deny.push(
      `(literal ${gitDirCommon})`,
      `(literal ${gitDirSelf})`,
      `(subpath ${hooksParam})`,
      `(literal ${configParam})`,
      `(literal ${configWorktreeParam})`,
      `(literal ${packedRefsParam})`,
      `(literal ${packedRefsLockParam})`,
    )
    const mainRefs = new Set<string>([
      join(commonDir, "refs/heads/main"),
      join(commonDir, "refs/heads/master"),
      ...(Array.isArray(gitInfo.mainRefs) ? gitInfo.mainRefs.map((item) => canonicalizePath(item)) : []),
    ])
    let mainIndex = 0
    for (const ref of mainRefs) {
      const refParam = addParam(`GIT_MAIN_REF_${mainIndex}`, ref)
      const refLockParam = addParam(`GIT_MAIN_REF_${mainIndex}_LOCK`, `${ref}.lock`)
      deny.push(`(literal ${refParam})`, `(literal ${refLockParam})`)
      mainIndex++
    }

    if (gitWrites === "narrow") {
      if (!gitInfo.branchRef || typeof gitInfo.branchRef !== "string") {
        throw new Error("gitWrites=narrow 需要 gitInfo.branchRef")
      }
      const branchRef = canonicalizePath(gitInfo.branchRef)
      const branchRefLock = canonicalizePath(gitInfo.branchRefLock || `${gitInfo.branchRef}.lock`)
      let reflogPath = ""
      if (gitInfo.reflogPath) {
        reflogPath = canonicalizePath(gitInfo.reflogPath)
      } else {
        const relRef = relative(commonDir, branchRef)
        if (!relRef.startsWith(`refs${sep}heads${sep}`) || relRef.startsWith(`..${sep}`)) {
          throw new Error("gitWrites=narrow 需要 gitInfo.reflogPath（无法从 branchRef 推导）")
        }
        reflogPath = canonicalizePath(join(commonDir, "logs", relRef))
      }
      const reflogLock = canonicalizePath(gitInfo.reflogLockPath || `${reflogPath}.lock`)
      const branchParam = addParam("GIT_BRANCH_REF", branchRef)
      const branchLockParam = addParam("GIT_BRANCH_REF_LOCK", branchRefLock)
      const logParam = addParam("GIT_REFLOG", reflogPath)
      const logLockParam = addParam("GIT_REFLOG_LOCK", reflogLock)
      allow.push(
        `(subpath ${gitDirParam})`,
        `(subpath ${addParam("GIT_OBJECTS", objectsDir)})`,
        `(literal ${branchParam})`,
        `(literal ${branchLockParam})`,
        `(literal ${logParam})`,
        `(literal ${logLockParam})`,
      )
      // 防止 narrow 路径本身被配置误指向受保护路径
      const protectedRefs = new Set<string>([
        join(commonDir, "refs/heads/main"),
        join(commonDir, "refs/heads/master"),
        ...(Array.isArray(gitInfo.mainRefs) ? gitInfo.mainRefs.map((item) => canonicalizePath(item)) : []),
      ])
      const relBranch = relative(commonDir, branchRef)
      if (
        !relBranch.startsWith(`refs${sep}heads${sep}`) ||
        relBranch.startsWith(`..${sep}`) ||
        isAbsolute(relBranch) ||
        protectedRefs.has(branchRef) ||
        branchRef === join(commonDir, "config") ||
        branchRef === join(commonDir, "packed-refs") ||
        branchRef.startsWith(join(commonDir, "hooks") + sep) ||
        branchRef === gitDir ||
        branchRef.startsWith(gitDir + sep)
      ) {
        throw new Error("gitInfo.branchRef 指向受保护路径或不在 refs/heads 下，拒绝构建 narrow profile")
      }
    }
  }

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow file-read*)",
    `(allow file-write* ${allow.join(" ")})`,
  ]
  if (deny.length > 0) lines.push(`(deny file-write* ${deny.join(" ")})`)
  if (network === "allow") lines.push("(allow network*)")
  return { profile: lines.join("\n") + "\n", params }
}

export function buildSeatbeltProfileWithParams(options: SeatbeltProfileOptions): BuiltSeatbeltProfile {
  return buildProfileParts(options)
}

export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  return buildProfileParts(options).profile
}

export interface SandboxRunOptions {
  command: string
  cwd?: string
  mode: SandboxMode | SandboxEffectiveMode | string
  workspacePath?: string
  writableScopes?: string[]
  network?: SandboxNetworkMode | string
  tmpRoot?: string
  gitWrites?: SandboxGitWriteMode | string
  gitInfo?: SandboxGitInfo
  timeoutMs?: number
  signal?: AbortSignal
  maxOutputBytes?: number
  /** 后端探测测试注入 */
  opts?: SandboxDetectOptions
}

function baseFailure(code: string, error: string, extra: Partial<SandboxRunFailure> = {}): SandboxRunFailure {
  return {
    ok: false,
    code,
    error,
    exitCode: extra.exitCode ?? null,
    signal: extra.signal ?? null,
    timedOut: extra.timedOut ?? false,
    cancelled: extra.cancelled ?? false,
    stdout: extra.stdout ?? "",
    stderr: extra.stderr ?? "",
    stdoutTruncated: extra.stdoutTruncated ?? false,
    stderrTruncated: extra.stderrTruncated ?? false,
    ...(extra.backend ? { backend: extra.backend } : {}),
    ...(extra.mode ? { mode: extra.mode } : {}),
  }
}

function clampTimeout(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_SANDBOX_TIMEOUT_MS
  return Math.min(MAX_SANDBOX_TIMEOUT_MS, Math.max(MIN_SANDBOX_TIMEOUT_MS, number))
}

export async function runSandboxedCommand(options: SandboxRunOptions): Promise<SandboxRunResult> {
  if (!options || typeof options !== "object") {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, "runSandboxedCommand 需要 options 对象")
  }
  if (options.mode === "off") {
    return baseFailure(SANDBOX_MODE_OFF_CODE, "沙箱模式为 off，禁止调用 runSandboxedCommand（不会回退到无沙箱执行）")
  }
  const modeRaw = normalizeSandboxMode(options.mode)
  if (modeRaw !== "read-only" && modeRaw !== "workspace-write") {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, `runSandboxedCommand 不接受未解析的沙箱模式：${String(options.mode)}；请先 resolveEffectiveSandboxMode`)
  }
  const mode: SandboxEffectiveMode = modeRaw
  if (typeof options.command !== "string" || !options.command.trim()) {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, "command 不能为空")
  }

  const backend = detectSandboxBackend(options.opts)
  if (!backend.available) {
    return baseFailure(SANDBOX_UNAVAILABLE_CODE, backend.error, { backend: undefined, mode })
  }

  const signal = options.signal
  if (signal && signal.aborted) {
    return baseFailure(SANDBOX_CANCELLED_CODE, "沙箱命令在启动前已被取消", { cancelled: true, backend: "seatbelt", mode })
  }

  const rawCwd = options.cwd ? resolve(options.cwd) : options.workspacePath ? resolve(options.workspacePath) : ""
  const rawWorkspace = options.workspacePath ? resolve(options.workspacePath) : rawCwd
  if (!rawCwd || !rawWorkspace) {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, "缺少 cwd/workspacePath", { backend: "seatbelt", mode })
  }
  const cwd = canonicalizePath(rawCwd)
  const workspacePath = canonicalizePath(rawWorkspace)
  try {
    if (!statSync(cwd).isDirectory()) {
      return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, `cwd 不是目录：${cwd}`, { backend: "seatbelt", mode })
    }
  } catch {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, `cwd 不存在：${cwd}`, { backend: "seatbelt", mode })
  }
  if (!isInside(workspacePath, cwd)) {
    return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, "cwd 必须位于 workspacePath 内", { backend: "seatbelt", mode })
  }

  const timeoutMs = clampTimeout(options.timeoutMs)
  const network = normalizeSandboxNetwork(options.network)
  const gitWrites = mode === "workspace-write" ? normalizeSandboxGitWrites(options.gitWrites) : "off"
  const rawMaxOutput = options.maxOutputBytes
  const maxOutputBytes =
    typeof rawMaxOutput === "number" && Number.isFinite(rawMaxOutput) && rawMaxOutput > 0
      ? Math.floor(rawMaxOutput)
      : DEFAULT_SANDBOX_MAX_OUTPUT_BYTES

  const tmpBase = canonicalizePath(options.tmpRoot ? resolve(options.tmpRoot) : tmpdir())
  let runDir = ""
  let tmpDir = ""
  let profilePath = ""
  try {
    mkdirSync(tmpBase, { recursive: true, mode: 0o700 })
    runDir = mkdtempSync(join(tmpBase, "agent-team-sandbox-"))
    chmodSync(runDir, 0o700)
    tmpDir = join(runDir, "tmp")
    mkdirSync(tmpDir, { mode: 0o700 })
    chmodSync(tmpDir, 0o700)
    profilePath = join(runDir, "profile.sb")

    let built: BuiltSeatbeltProfile
    try {
      built = buildSeatbeltProfileWithParams({
        mode,
        workspacePath,
        writableScopes: options.writableScopes,
        network,
        tmpDir,
        gitWrites,
        gitInfo: options.gitInfo,
      })
    } catch (error) {
      rmSync(runDir, { recursive: true, force: true })
      return baseFailure(SANDBOX_INVALID_OPTIONS_CODE, `构建 Seatbelt profile 失败：${error?.message || error}`, {
        backend: "seatbelt",
        mode,
      })
    }
    try {
      writeFileSync(profilePath, built.profile, { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      rmSync(runDir, { recursive: true, force: true })
      return baseFailure(SANDBOX_SETUP_FAILED_CODE, `写入沙箱 profile 失败：${error?.message || error}`, {
        backend: "seatbelt",
        mode,
      })
    }
    if (signal && signal.aborted) {
      rmSync(runDir, { recursive: true, force: true })
      return baseFailure(SANDBOX_CANCELLED_CODE, "沙箱命令在启动前已被取消", { cancelled: true, backend: "seatbelt", mode })
    }

    const args: string[] = ["-f", profilePath]
    for (const [key, value] of Object.entries(built.params)) args.push("-D", `${key}=${value}`)
    args.push("/bin/sh", "-c", options.command)

    const env: Record<string, string | undefined> = {
      ...process.env,
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
    }
    if (gitWrites !== "narrow") env.GIT_OPTIONAL_LOCKS = "0"

    return await new Promise<SandboxRunResult>((resolvePromise) => {
      let settled = false
      let timedOut = false
      let cancelled = false
      let terminationReason: "timeout" | "cancel" | null = null
      let spawnError: Error | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      let childPid = 0
      let childKill: ((signal?: NodeJS.Signals | number) => boolean) | undefined
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let stdoutTruncated = false
      let stderrTruncated = false

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (graceTimer) clearTimeout(graceTimer)
        if (runDir) {
          try {
            rmSync(runDir, { recursive: true, force: true })
          } catch {
            // ignore cleanup errors
          }
        }
      }

      const finish = (result: SandboxRunResult) => {
        if (settled) return
        settled = true
        if (signal) {
          try {
            signal.removeEventListener("abort", onAbort)
          } catch {
            // ignore
          }
        }
        cleanup()
        resolvePromise(result)
      }

      const terminate = () => {
        if (!childPid) return
        if (process.platform !== "win32") {
          try {
            process.kill(-childPid, "SIGKILL")
          } catch {
            // process group may already be gone
          }
        }
        try {
          childKill?.("SIGKILL")
        } catch {
          // ignore
        }
        if (!graceTimer && !settled) {
          graceTimer = setTimeout(() => {
            if (settled) return
            finish(
              baseFailure(SANDBOX_EXEC_FAILED_CODE, "终止沙箱进程后未收到退出事件", {
                exitCode: null,
                signal: null,
                timedOut,
                cancelled,
                stdout: Buffer.concat(stdoutChunks).toString("utf8"),
                stderr: Buffer.concat(stderrChunks).toString("utf8"),
                stdoutTruncated,
                stderrTruncated,
                backend: "seatbelt",
                mode,
              }),
            )
          }, 3_000)
          graceTimer.unref?.()
        }
      }

      const onAbort = () => {
        if (settled || terminationReason) return
        cancelled = true
        terminationReason = "cancel"
        terminate()
      }

      if (signal) {
        try {
          signal.addEventListener("abort", onAbort, { once: true })
        } catch {
          // ignore
        }
        if (signal.aborted) {
          cancelled = true
          terminationReason = "cancel"
          finish(
            baseFailure(SANDBOX_CANCELLED_CODE, "沙箱命令在启动前已被取消", {
              cancelled: true,
              backend: "seatbelt",
              mode,
            }),
          )
          return
        }
      }

      let child: ReturnType<typeof spawn>
      try {
        child = spawn(backend.executable, args, {
          cwd,
          env,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        })
      } catch (error) {
        finish(
          baseFailure(SANDBOX_SETUP_FAILED_CODE, `启动 sandbox-exec 失败：${error?.message || error}`, {
            backend: "seatbelt",
            mode,
          }),
        )
        return
      }
      childPid = child.pid || 0
      childKill = child.kill.bind(child)

      const appendChunk = (target: "stdout" | "stderr", chunk: Buffer | string) => {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        if (target === "stdout") {
          if (stdoutBytes < maxOutputBytes) {
            const room = maxOutputBytes - stdoutBytes
            if (buffer.length > room) {
              stdoutChunks.push(buffer.subarray(0, room))
              stdoutTruncated = true
            } else {
              stdoutChunks.push(buffer)
            }
          } else if (buffer.length > 0) {
            stdoutTruncated = true
          }
          stdoutBytes += buffer.length
        } else {
          if (stderrBytes < maxOutputBytes) {
            const room = maxOutputBytes - stderrBytes
            if (buffer.length > room) {
              stderrChunks.push(buffer.subarray(0, room))
              stderrTruncated = true
            } else {
              stderrChunks.push(buffer)
            }
          } else if (buffer.length > 0) {
            stderrTruncated = true
          }
          stderrBytes += buffer.length
        }
      }

      child.stdout?.on("data", (chunk: Buffer | string) => appendChunk("stdout", chunk))
      child.stderr?.on("data", (chunk: Buffer | string) => appendChunk("stderr", chunk))

      child.on("error", (error: Error) => {
        spawnError = error
        if (!childPid) {
          finish(
            baseFailure(SANDBOX_SPAWN_FAILED_CODE, `无法启动沙箱执行器 ${backend.executable}：${error.message}`, {
              backend: "seatbelt",
              mode,
            }),
          )
        }
      })

      child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
        if (settled) return
        const stdout = Buffer.concat(stdoutChunks).toString("utf8")
        const stderr = Buffer.concat(stderrChunks).toString("utf8")
        if (spawnError) {
          finish(
            baseFailure(SANDBOX_SPAWN_FAILED_CODE, `无法启动沙箱执行器 ${backend.executable}：${spawnError.message}`, {
              exitCode: code,
              signal: closeSignal,
              timedOut,
              cancelled,
              stdout,
              stderr,
              stdoutTruncated,
              stderrTruncated,
              backend: "seatbelt",
              mode,
            }),
          )
          return
        }
        const trimmedErr = stderr.trimStart()
        if (!timedOut && !cancelled && (code === 65 || code === 71) && trimmedErr.startsWith("sandbox-exec:")) {
          finish(
            baseFailure(SANDBOX_EXEC_FAILED_CODE, `sandbox-exec 无法运行命令或 profile 无效（exit ${code}）：${trimmedErr}`, {
              exitCode: code,
              signal: closeSignal,
              timedOut,
              cancelled,
              stdout,
              stderr,
              stdoutTruncated,
              stderrTruncated,
              backend: "seatbelt",
              mode,
            }),
          )
          return
        }
        finish({
          ok: true,
          exitCode: code,
          signal: closeSignal,
          timedOut,
          cancelled,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
          backend: "seatbelt",
          mode,
        })
      })

      timer = setTimeout(() => {
        if (settled || terminationReason) return
        timedOut = true
        terminationReason = "timeout"
        terminate()
      }, timeoutMs)
      timer.unref?.()
    })
  } catch (error) {
    if (runDir) {
      try {
        rmSync(runDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    return baseFailure(SANDBOX_SETUP_FAILED_CODE, `沙箱执行初始化失败：${error?.message || error}`, {
      backend: "seatbelt",
      mode,
    })
  }
}
