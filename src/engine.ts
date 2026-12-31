import {
  AVATAR_MATERIALS,
  DEFAULT_ROLE_AVATARS,
  DEFAULT_SETTINGS,
  MEMBER_ACTION_CHOICES,
  EVIDENCE_KINDS,
  ROLES,
  SIDEBAR_LAYOUTS,
  SIDEBAR_NEEDS_PLACES,
  SIDEBAR_NEEDS_SIZES,
  SIDEBAR_NEWS_MODES,
  SIDEBAR_SIZES,
  TEMPLATES,
  roleOf,
  templateOf,
} from "./templates.ts"
import { mkdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  DEFAULT_SANDBOX_TIMEOUT_MS,
  MAX_SANDBOX_TIMEOUT_MS,
  MIN_SANDBOX_TIMEOUT_MS,
  SANDBOX_UNAVAILABLE_CODE,
  buildSandboxTaskPermissions,
  detectSandboxBackend,
  isSandboxEnabled,
  normalizeSandboxGitWrites,
  normalizeSandboxNetwork,
  resolveEffectiveSandboxMode,
  runSandboxedCommand,
  sanitizeSandboxSettings,
} from "./sandbox.ts"
import {
  applyIntegrationToWorkspace,
  commitTaskWorktree,
  deleteBranch,
  ensureDetachedWorktree,
  ensureIntegrationWorktree,
  ensureTaskWorktree,
  getIntegrationHead,
  isWorktreeClean,
  listTeamBranches,
  mergeIntoIntegration,
  normalizeScope,
  pathExists,
  pathInScopes,
  precheckMerge,
  preflightParallelWrites,
  readTaskSnapshot,
  removeManagedWorktreeTree,
  removeWorktree,
  resolveWorktreeRoot,
  safeRealpath,
  taskScopesOverlap,
  teamWorktreeRoot,
  moveSessionSafely,
  verifySessionLocation,
  worktreeHead,
} from "./worktree.ts"
import {
  leadIntegrationPrompt,
  leadRejectPrompt,
  reminderPrompt,
  reviewerPrompt,
  workerPrompt,
} from "./prompts.ts"
import { TeamJournal } from "./journal.ts"
import {
  DEFAULT_TEAM_MODE_ENABLED,
  normalizeDirKey,
  readRootTeamMode,
  resolveRootSession,
  setDraftTeamModeRecord,
  teamModeKey,
} from "./team-mode.ts"

const TEAM_PREFIX = "team:"
const SETTINGS_KEY = "settings"
const PROMPT_KINDS = new Set(["test", "typecheck", "lint", "build"])
const WORKER_EVIDENCE_KINDS = EVIDENCE_KINDS.filter((kind) => kind !== "review")
const REVIEW_EVIDENCE_KINDS = ["review", "test", "diff", "note"]
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_ACTIVITY = 100
const MAX_MESSAGES = 200
const MAX_MESSAGE_DELIVERY_ATTEMPTS = 3
const MESSAGE_FLUSH_LIMIT = 5
const GLOBAL_QUEUE_KEY = Symbol.for("opencode.agent-team.global-queue")
const DEFAULT_LOCK_PATH = join(tmpdir(), "opencode-agent-team-state.lock")
const LOCK_WAIT_MS = 60_000
const LOCK_STALE_MS = 120_000
const LOCK_HEARTBEAT_MS = 20_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const execFileAsync = promisify(execFile)

async function canonicalizeForSandbox(target) {
  const abs = resolve(target)
  const suffix = []
  let current = abs
  for (;;) {
    try {
      const real = await realpath(current)
      return suffix.length ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return abs
      suffix.push(basename(current))
      current = parent
    }
  }
}

function sandboxGitEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key]
  }
  env.GIT_CONFIG_NOSYSTEM = "1"
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_OPTIONAL_LOCKS = "0"
  env.LC_ALL = "C"
  return env
}

async function gitForSandbox(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
      env: sandboxGitEnv(),
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    })
    return String(stdout || "").trim()
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim()
    throw new Error(`读取任务工作树 git 信息失败：${detail}`)
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function lockNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function randomLockId() {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

function warnLock(...args) {
  try {
    console.warn("[agent-team]", ...args)
  } catch {
    // ignore
  }
}

async function readLockOwner(lockPath) {
  try {
    const text = await readFile(join(lockPath, "owner"), "utf8")
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object") return null
    return {
      pid: Number(parsed.pid) || 0,
      at: Number(parsed.at) || 0,
      token: typeof parsed.token === "string" ? parsed.token : "",
    }
  } catch {
    return null
  }
}

async function tryAcquireReclaimMutex(mutexPath, staleMs) {
  try {
    await mkdir(mutexPath)
    return true
  } catch (error) {
    if (error?.code !== "EEXIST") return false
  }
  // 互斥残留仅在超过 staleMs 后允许清理；先 stat，过期后用 rename 原子抢占，
  // 抢占后再确认 mtime 仍过期，避免误删其他回收者刚创建的新互斥。
  const info = await stat(mutexPath).catch(() => null)
  if (!info || Date.now() - info.mtimeMs <= staleMs) return false
  const trashPath = `${mutexPath}.stale-${randomLockId().slice(0, 12)}`
  try {
    await rename(mutexPath, trashPath)
  } catch {
    return false
  }
  try {
    const moved = await stat(trashPath).catch(() => null)
    if (!moved || Date.now() - moved.mtimeMs <= staleMs) {
      // 抢到的是别人刚重建的新互斥：尝试还回，不删除
      if (!(await stat(mutexPath).catch(() => null))) {
        await rename(trashPath, mutexPath).catch(() => {})
      } else {
        warnLock("reclaim mutex restore skipped: target exists")
      }
      return false
    }
    await rm(trashPath, { recursive: true, force: true }).catch(() => {})
  } catch (error) {
    warnLock("reclaim mutex cleanup failed", error?.message || error)
    return false
  }
  try {
    await mkdir(mutexPath)
    return true
  } catch {
    return false
  }
}

// ctx.storage 没有 CAS/事务；OpenCode 按 location 多次装载同一插件时，
// 需要跨插件实例（甚至跨进程）串行化“读取-修改-写入”，否则陈旧实例会覆盖新状态。
async function acquireStateLock(lockPath, options = {}) {
  const waitMs = lockNumber(options.waitMs, LOCK_WAIT_MS)
  const staleMs = lockNumber(options.staleMs, LOCK_STALE_MS)
  const heartbeatMs = lockNumber(options.heartbeatMs, LOCK_HEARTBEAT_MS)
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      await mkdir(lockPath)
      const token = randomLockId()
      const owner = { pid: process.pid, at: Date.now(), token }
      try {
        await writeFile(join(lockPath, "owner"), JSON.stringify(owner))
      } catch (error) {
        // 无法记录 owner 就无法校验所有权，放弃本次加锁
        await rm(lockPath, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      let released = false
      let heartbeatBusy = false
      const heartbeat = setInterval(() => {
        if (released || heartbeatBusy) return
        heartbeatBusy = true
        void (async () => {
          try {
            const current = await readLockOwner(lockPath)
            if (released) return
            if (!current || current.token !== token) {
              clearInterval(heartbeat)
              return
            }
            await utimes(lockPath, new Date(), new Date()).catch(() => {})
          } finally {
            heartbeatBusy = false
          }
        })()
      }, heartbeatMs)
      heartbeat.unref?.()
      return async () => {
        if (released) return
        released = true
        clearInterval(heartbeat)
        try {
          // 释放前校验 token，且本进程存活期间心跳会刷新 mtime，回收者不会把活锁判为陈旧；
          // 回收侧持有互斥后的二次校验也保证不会误删新活锁。校验与删除之间若出现新锁，
          // token 不匹配即放弃删除。
          const current = await readLockOwner(lockPath)
          if (!current || current.token !== token) return
          await rm(lockPath, { recursive: true, force: true })
        } catch {
          // ignore
        }
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > staleMs) {
          const observed = await readLockOwner(lockPath)
          const observedPid = observed?.pid || 0
          // 只依据 mtime 与 owner pid 存活判断，owner.at 不参与判定。
          // 若 pid 被复用导致旧锁长期不回收，属于已知风险，不做过度设计。
          if (!observedPid || !isProcessAlive(observedPid)) {
            const mutexPath = `${lockPath}.reclaim-mutex`
            const hasMutex = await tryAcquireReclaimMutex(mutexPath, staleMs)
            if (hasMutex) {
              try {
                // 持有回收互斥后重新 stat 并重新读取 owner，确认仍是陈旧死锁才搬走
                const freshInfo = await stat(lockPath).catch(() => null)
                const fresh = freshInfo ? await readLockOwner(lockPath) : null
                const freshPid = fresh?.pid || 0
                const freshToken = fresh?.token || ""
                const stillReclaimable =
                  Boolean(freshInfo) &&
                  Date.now() - freshInfo.mtimeMs > staleMs &&
                  (!freshPid || !isProcessAlive(freshPid))
                if (stillReclaimable) {
                  const reclaimPath = `${lockPath}.reclaim-${randomLockId().slice(0, 12)}`
                  let claimed = false
                  try {
                    await rename(lockPath, reclaimPath)
                    claimed = true
                  } catch {
                    // 锁刚被释放或发生变化，继续循环等待
                  }
                  if (claimed) {
                    let restoreNeeded = false
                    try {
                      const movedInfo = await stat(reclaimPath).catch(() => null)
                      const moved = await readLockOwner(reclaimPath)
                      const movedPid = moved?.pid || 0
                      const movedToken = moved?.token || ""
                      const confirmed =
                        movedPid === freshPid &&
                        movedToken === freshToken &&
                        (!movedPid || !isProcessAlive(movedPid)) &&
                        Boolean(movedInfo) &&
                        Date.now() - movedInfo.mtimeMs > staleMs
                      if (confirmed) {
                        await rm(reclaimPath, { recursive: true, force: true }).catch((rmError) => {
                          warnLock("reclaimed lock cleanup failed", rmError?.message || rmError)
                        })
                      } else {
                        restoreNeeded = true
                      }
                    } catch (verifyError) {
                      warnLock("reclaimed lock verification failed", verifyError?.message || verifyError)
                      restoreNeeded = true
                    }
                    if (restoreNeeded) {
                      // 与重新读取到的 observed 不一致：尝试原样还回，绝不误删
                      try {
                        await rename(reclaimPath, lockPath)
                      } catch (restoreError) {
                        warnLock("reclaimed lock restore failed", restoreError?.message || restoreError)
                      }
                    }
                  }
                }
              } finally {
                await rm(mutexPath, { recursive: true, force: true }).catch(() => {})
              }
            }
          }
        }
      } catch {
        // 锁刚被释放或正在创建，继续重试
      }
      if (Date.now() > deadline) throw new Error("等待团队状态存储锁超时，请稍后重试")
      await sleep(15 + Math.floor(Math.random() * 20))
    }
  }
}

function now() {
  return Date.now()
}

function uid(prefix) {
  try {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`
  } catch {
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}`
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function unwrap(res) {
  if (res && typeof res === "object" && "data" in res && res.data && typeof res.data === "object" && !("id" in res)) {
    return res.data
  }
  return res
}

function sessionTokens(info) {
  const tokens = info?.tokens || info?.usage
  if (!tokens) return 0
  if (typeof tokens === "number") return tokens
  return (
    (tokens.input || 0) +
    (tokens.output || 0) +
    (tokens.reasoning || 0) +
    (tokens.cache?.read || tokens.cacheRead || 0) +
    (tokens.cache?.write || tokens.cacheWrite || 0)
  )
}

function sessionBusy(info) {
  const busy = info?.time?.busy
  const idle = info?.time?.idle
  if (busy === undefined || busy === null) return false
  if (idle === undefined || idle === null) return true
  return Number(busy) > Number(idle)
}

function sessionParent(info) {
  return info?.parentID ?? info?.parentId
}

function trimText(value, max = 4000) {
  if (typeof value !== "string") return ""
  return value.trim().slice(0, max)
}

function participantLabel(role, taskID, phase) {
  if (role === "lead") return "负责人"
  const taskPart = taskID ? `（任务 ${taskID}）` : ""
  if (phase === "review") return `独立审查者 ${role}${taskPart}`
  return `成员 ${role}${taskPart}`
}

function messagePromptText(team, message) {
  const fromLabel = participantLabel(message.fromRole, message.fromTaskID, message.fromPhase)
  const targetTaskID = message.toTaskID
  return [
    `你收到来自智能体团队「${team.title}」${fromLabel} 的消息${targetTaskID ? `（任务 ${targetTaskID}）` : ""}：`,
    message.text,
    `需要回复时请调用 team_message（to=...；teamID=${team.id}）。`,
  ].join("\n")
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0
}

function uniqueStrings(value, max = 24, maxLen = 400) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== "string") continue
    const text = item.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text.slice(0, maxLen))
    if (out.length >= max) break
  }
  return out
}

const LITERAL_PROSE_MARKERS = [
  "（",
  "）",
  "…",
  "<只读",
  "script over",
  "validation script",
  "ocr on",
  "人工读图核验",
  "静态扫描脚本",
  "只读浏览器验证脚本",
  "文本/图片/页面校验脚本",
  "stdin(heredoc)",
  "(read-only",
  "(v1.3",
  "(fitz/pypdf",
  "(字段覆盖检查)",
  "(断言",
  "(pil/fitz",
  "(playwright 只读加载",
  ".../",
]

const SHELL_COMMAND_PREFIXES = new Set([
  "cd",
  "git",
  "node",
  "bun",
  "bunx",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "python",
  "python3",
  "pip",
  "pip3",
  "pytest",
  "grep",
  "rg",
  "sed",
  "awk",
  "find",
  "test",
  "wc",
  "diff",
  "ls",
  "cat",
  "head",
  "tail",
  "sort",
  "uniq",
  "cut",
  "tr",
  "xargs",
  "jq",
  "curl",
  "wget",
  "sh",
  "bash",
  "zsh",
  "echo",
  "printf",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "sleep",
  "touch",
  "chmod",
  "stat",
  "file",
  "du",
  "df",
  "pwd",
  "which",
  "id",
  "date",
  "uname",
  "realpath",
  "dirname",
  "basename",
  "env",
  "timeout",
  "sqlite3",
  "tesseract",
  "swift",
  "tsc",
  "deno",
  "go",
  "cargo",
  "make",
  "perl",
  "ruby",
  "true",
  "false",
])

function hasUnquotedChineseSeparator(text) {
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === "\"") {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "\"" || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "；" || ch === "，" || ch === "。") return true
  }
  return false
}

function heredocDelimiter(line) {
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\" && quote === "\"") {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "\"" || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "<" && line[i - 1] !== "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      const match = line.slice(i + 2).match(/^-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/)
      if (match) return match[2]
    }
  }
  return ""
}

function firstCommandToken(text) {
  let head = text.split(/\r?\n/)[0].trim()
  while (true) {
    const match = head.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)(?:\s+|$)/)
    if (!match) break
    head = head.slice(match[0].length)
  }
  if (!head) return ""
  return head.match(/^\S+/)[0]
}

function isLiteralCommand(command) {
  const text = String(command || "").trim()
  if (!text) return "command 不能为空"
  const lower = text.toLowerCase()
  for (const marker of LITERAL_PROSE_MARKERS) {
    if (lower.includes(marker)) return "含描述性文字或占位标记"
  }
  if (/python3\s+<(?!<)/.test(text)) return "含描述性文字或占位标记"
  if (hasUnquotedChineseSeparator(text)) return "含中文标点作为命令分隔符"
  const firstLine = text.split(/\r?\n/)[0]
  const delimiter = heredocDelimiter(firstLine)
  if (delimiter) {
    const lines = text.split(/\r?\n/)
    if (lines.length < 2) return "heredoc 缺少脚本正文"
    if (lines[lines.length - 1].trim() !== delimiter) return "heredoc 末行缺少结束定界符"
    const body = lines.slice(1, -1)
    const codeLines = body.filter((item) => {
      const trimmed = item.trim()
      return trimmed && !trimmed.startsWith("#")
    })
    if (codeLines.length < 3) return "heredoc 正文缺少足够的真实代码"
  } else if (text.includes("\n")) {
    return "多行命令必须是完整 heredoc 脚本"
  }
  const token = firstCommandToken(text)
  const tokenName = token.startsWith("/") ? token.split("/").pop() : token
  if (!SHELL_COMMAND_PREFIXES.has(tokenName)) return "未以常见 shell 可执行命令开头"
  return ""
}

function sanitizeEvidence(raw, allowedKinds, opts = {}) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "至少需要一条结构化证据" }
  if (raw.length > 24) return { error: "证据最多 24 条" }
  const evidence = []
  const allowed = new Set(allowedKinds)
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== "object") return { error: `第 ${i + 1} 条证据不是对象` }
    const kind = String(item.kind || "")
    if (!allowed.has(kind)) return { error: `第 ${i + 1} 条证据 kind 无效：${kind || "(空)"}` }
    const status = item.status === undefined && opts.defaultPassed ? "passed" : String(item.status || "")
    if (status !== "passed" && status !== "failed") return { error: `第 ${i + 1} 条证据 status 必须是 passed 或 failed` }
    const summary = trimText(item.summary, 1200)
    if (!summary) return { error: `第 ${i + 1} 条证据缺少 summary` }
    const command = nonEmptyString(item.command) ? trimText(item.command, 1200) : undefined
    if (command) {
      const commandError = isLiteralCommand(command)
      if (commandError) {
        return { error: `第 ${i + 1} 条证据 command 必须是可原样执行的字面命令（${commandError}）；请改为字面命令后重新提交` }
      }
    }
    let exitCode = item.exitCode
    if (exitCode !== undefined && exitCode !== null) {
      if (typeof exitCode !== "number" || !Number.isFinite(exitCode) || !Number.isInteger(exitCode)) {
        return { error: `第 ${i + 1} 条证据 exitCode 必须是整数` }
      }
    } else {
      exitCode = undefined
    }
    if (PROMPT_KINDS.has(kind)) {
      if (status === "passed" && exitCode !== 0) {
        return { error: `第 ${i + 1} 条 ${kind} 证据为 passed 时必须提供真实 command 与 exitCode=0` }
      }
      if (status === "failed" && (exitCode === undefined || exitCode === 0)) {
        return { error: `第 ${i + 1} 条 ${kind} 证据为 failed 时 exitCode 不能为 0` }
      }
      if (!command) return { error: `第 ${i + 1} 条 ${kind} 证据必须提供 command` }
    }
    const entry = { id: uid("ev"), kind, status, summary, at: now() }
    if (command) entry.command = command
    if (exitCode !== undefined) entry.exitCode = exitCode
    if (Array.isArray(item.paths)) entry.paths = uniqueStrings(item.paths, 30, 300)
    if (nonEmptyString(item.commit)) entry.commit = trimText(item.commit, 120)
    if (nonEmptyString(item.url)) entry.url = trimText(item.url, 500)
    if (nonEmptyString(item.by)) entry.by = trimText(item.by, 120)
    evidence.push(entry)
  }
  return { evidence }
}

function completeRequiredEvidence(kinds, role, mode) {
  const requiredEvidence = [...kinds]
  if (mode === "write") {
    if (role === "docs") {
      if (!requiredEvidence.includes("doc")) requiredEvidence.push("doc")
    } else if (role === "architect") {
      if (!requiredEvidence.some((kind) => ["design", "diff", "typecheck", "lint", "build"].includes(kind))) {
        requiredEvidence.push("diff")
      }
    } else if (!requiredEvidence.some((kind) => ["test", "typecheck", "lint", "build", "diff"].includes(kind))) {
      requiredEvidence.push("diff")
    }
  } else if (!requiredEvidence.length) {
    requiredEvidence.push("note")
  }
  return [...new Set(requiredEvidence)]
}

function isTaskResolved(task) {
  return task?.status === "done" || task?.status === "cancelled"
}

function allTasksResolved(team) {
  const tasks = team?.tasks || []
  return tasks.length > 0 && tasks.every(isTaskResolved)
}

function hasDeliverable(team) {
  return (team?.tasks || []).some((task) => task.status === "done")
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
      !task.reviewWorktreePath &&
      !task.headCommit &&
      (task.evidence?.length || 0) === 0 &&
      (task.verdicts?.length || 0) === 0 &&
      (task.attempts || 0) === 0 &&
      !task.startedAt &&
      !task.submittedAt,
  )
}

function normalizeTaskDraft(raw, template, settings, index) {
  if (!raw || typeof raw !== "object") throw new Error(`tasks[${index}] 不是对象`)
  const id = String(raw.id || "").trim()
  if (!TASK_ID.test(id)) throw new Error(`tasks[${index}].id 必须是 1-32 位小写字母/数字/下划线/连字符`)
  const title = trimText(raw.title, 160)
  if (!title) throw new Error(`任务 ${id} 缺少 title`)
  const description = trimText(raw.description, 4000)
  if (!description) throw new Error(`任务 ${id} 缺少 description`)
  const acceptanceCriteria = uniqueStrings(raw.acceptanceCriteria, 12, 500)
  if (!acceptanceCriteria.length) throw new Error(`任务 ${id} 至少需要一条 acceptanceCriteria（DoR）`)
  const role = String(raw.role || "").trim()
  const roleDef = roleOf(role)
  if (!roleDef) throw new Error(`任务 ${id} 的 role 无效：${role || "(空)"}`)
  if (!template.roles.includes(role)) throw new Error(`任务 ${id} 的 role「${role}」不属于模板 ${template.id}`)
  if (!roleDef.canImplement) throw new Error(`任务 ${id} 的 role「${role}」不能作为实现者；审查角色由独立审查席执行`)
  let reviewerRole = String(raw.reviewerRole || "review").trim()
  const reviewerDef = roleOf(reviewerRole)
  if (!reviewerDef || !reviewerDef.canReview) throw new Error(`任务 ${id} 的 reviewerRole「${reviewerRole}」无效或不能审查`)
  if (!template.roles.includes(reviewerRole)) throw new Error(`任务 ${id} 的 reviewerRole「${reviewerRole}」不属于模板 ${template.id}`)
  if (reviewerRole === role) throw new Error(`任务 ${id} 违反独立性：实现者与审查者不能是同一角色`)
  const mode = raw.mode === "read" ? "read" : "write"
  const writeScopes = uniqueStrings(raw.writeScopes, 24, 300).map((scope) => scope.replace(/^\.\//, ""))
  for (const scope of writeScopes) {
    const segments = scope.replace(/\/+$/, "").split("/")
    const unsafe =
      /^([\\/]|[a-zA-Z]:|~)/.test(scope) ||
      scope.includes("\\") ||
      /[*?\[\]{}:]/.test(scope) ||
      /[\u0000-\u001f\u007f-\u009f]/.test(scope) ||
      segments.some((seg) => seg === ".." || seg === "." || seg === "" || seg.toLowerCase() === ".git")
    if (unsafe) throw new Error(`任务 ${id} 的 writeScopes「${scope}」不合法：只允许工作区内的普通相对路径，不能以 ~ 开头、包含通配符/控制字符、绝对路径、..、.、.git 或空段`)
  }
  if (mode === "write" && writeScopes.length === 0) {
    throw new Error(`任务 ${id} 是写入任务，必须声明 writeScopes`)
  }
  const requiredEvidence = uniqueStrings(raw.requiredEvidence, 8, 40)
  for (const kind of requiredEvidence) {
    if (!WORKER_EVIDENCE_KINDS.includes(kind)) {
      throw new Error(`任务 ${id} 的 requiredEvidence 包含无效类型「${kind}」；review 由独立审查自动产生`)
    }
  }
  const completedEvidence = completeRequiredEvidence(requiredEvidence, role, mode)
  const risk = raw.risk === "high" ? "high" : "normal"
  const requiresApproval =
    raw.requiresApproval === true || (raw.risk === "high" && raw.requiresApproval !== false)
  const blockedBy = uniqueStrings(raw.blockedBy, 32, 40)
  if (blockedBy.includes(id)) throw new Error(`任务 ${id} 不能 blockedBy 自己`)
  return {
    raw: {
      id,
      title,
      description,
      acceptanceCriteria,
      role,
      reviewerRole,
      mode,
      writeScopes,
      requiredEvidence: completedEvidence,
      risk,
      requiresApproval,
      blockedBy,
      maxRetries: Number.isInteger(raw.maxRetries) && raw.maxRetries >= 0 && raw.maxRetries <= 5 ? raw.maxRetries : settings.maxRetries,
    },
    blockedBy,
  }
}

function validateDependencyGraph(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  for (const task of tasks) {
    if (task.status === "cancelled") continue
    for (const dep of task.blockedBy || []) {
      const target = byId.get(dep)
      if (!target) throw new Error(`任务 ${task.id} 的 blockedBy 引用了不存在的任务「${dep}」`)
      if (dep === task.id) throw new Error(`任务 ${task.id} 不能依赖自己`)
      if (target.status === "cancelled") {
        throw new Error(`任务 ${task.id} 的 blockedBy 不能引用已取消任务「${dep}」`)
      }
    }
  }
  // 全图环检测：编辑已有任务时，环可能只经过既有节点。
  const state = new Map()
  const visit = (id, trail) => {
    const mark = state.get(id)
    if (mark === 1) throw new Error(`任务依赖存在环：${[...trail, id].join(" → ")}`)
    if (mark === 2) return
    state.set(id, 1)
    for (const dep of byId.get(id)?.blockedBy || []) {
      if (byId.has(dep)) visit(dep, [...trail, id])
    }
    state.set(id, 2)
  }
  for (const task of tasks) {
    if (task.status === "cancelled") continue
    visit(task.id, [])
  }
}

function validateTaskGraph(drafts, template, settings, existing = []) {
  const normalized = drafts.map((raw, index) => normalizeTaskDraft(raw, template, settings, index))
  const allIds = new Set(existing.map((task) => task.id))
  for (const item of normalized) {
    if (allIds.has(item.raw.id)) throw new Error(`任务 ID 重复：${item.raw.id}`)
    allIds.add(item.raw.id)
  }
  const combined = [
    ...existing.map((task) => ({ id: task.id, blockedBy: task.blockedBy || [], status: task.status })),
    ...normalized.map((item) => ({ ...item.raw, status: "pending" })),
  ]
  validateDependencyGraph(combined)
  return normalized.map((item) => item.raw)
}

function createTask(draft) {
  return {
    ...draft,
    status: "pending",
    ownerSessionID: undefined,
    reviewerSessionID: undefined,
    authorMemberID: undefined,
    reviewerMemberID: undefined,
    gateApproved: draft.requiresApproval ? false : true,
    attempts: 0,
    reworkCount: 0,
    evidence: [],
    verdicts: [],
    submissionSummary: "",
    lastReviewFeedback: [],
    lastReviewSummary: "",
    blockedReason: undefined,
    blockedKind: undefined,
    blockedStage: undefined,
    conflictFiles: undefined,
    worktreePath: undefined,
    worktreeBranch: undefined,
    worktreeBaseHead: undefined,
    reviewWorktreePath: undefined,
    headCommit: undefined,
    changedFiles: undefined,
    createdAt: now(),
    startedAt: undefined,
    submittedAt: undefined,
    completedAt: undefined,
    cycleTimeMs: undefined,
    firstPass: undefined,
    assignmentRound: 0,
    assignmentHistory: [],
    editHistory: [],
    cancelReason: undefined,
    cancelAt: undefined,
    supersededBy: undefined,
    revision: 1,
  }
}

function emptyMetrics(createdAt = now()) {
  return {
    tasksTotal: 0,
    tasksCompleted: 0,
    firstPassAccepted: 0,
    reworkRounds: 0,
    blockedTasks: 0,
    humanInterventions: 0,
    recoverySuccess: 0,
    createdAt,
    completedAt: undefined,
  }
}

function memberTokens(member) {
  return Math.max(0, Number(member.tokens) || 0)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function sanitizeLayoutFlags(input) {
  const out = {}
  if (!isPlainObject(input)) return out
  for (const layout of SIDEBAR_LAYOUTS) {
    if (typeof input[layout] === "boolean") out[layout] = input[layout]
  }
  return out
}

function sanitizeSidebarSettings(input) {
  const raw = isPlainObject(input) ? input : {}
  const defaults = DEFAULT_SETTINGS.sidebar
  const savedLayout = typeof raw.layout === "string" ? raw.layout.trim() : ""
  const mappedLayout = savedLayout === "cards" ? "grid" : savedLayout
  return {
    layout: SIDEBAR_LAYOUTS.includes(mappedLayout) ? mappedLayout : defaults.layout,
    names: sanitizeLayoutFlags(raw.names),
    fill: sanitizeLayoutFlags(raw.fill),
    needsPlace: SIDEBAR_NEEDS_PLACES.includes(raw.needsPlace) ? raw.needsPlace : defaults.needsPlace,
    needsSize: SIDEBAR_NEEDS_SIZES.includes(raw.needsSize) ? raw.needsSize : defaults.needsSize,
    news: SIDEBAR_NEWS_MODES.includes(raw.news) ? raw.news : defaults.news,
    size: SIDEBAR_SIZES.includes(raw.size) ? raw.size : defaults.size,
  }
}

function sanitizeMemberActions(input) {
  const raw = isPlainObject(input) ? input : {}
  const out = {}
  for (const role of Object.keys(ROLES)) {
    const value = raw[role]
    out[role] = typeof value === "string" && MEMBER_ACTION_CHOICES.includes(value) ? value : "auto"
  }
  return out
}

function sanitizeMemberAvatars(input) {
  const raw = isPlainObject(input) ? input : {}
  const out = {}
  for (const role of Object.keys(ROLES)) {
    const fallback = DEFAULT_ROLE_AVATARS[role]
    const item = isPlainObject(raw[role]) ? raw[role] : {}
    const rawAvatar = typeof item.avatarId === "string" ? item.avatarId.trim() : ""
    const avatarId =
      rawAvatar && rawAvatar.length <= 64 && !/[\u0000-\u001f\u007f]/.test(rawAvatar) ? rawAvatar : fallback.avatarId
    const material = typeof item.material === "string" && AVATAR_MATERIALS.includes(item.material) ? item.material : fallback.material
    const color = typeof item.color === "string" && /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : fallback.color
    out[role] = { avatarId, material, color }
  }
  return out
}

export class TeamEngine {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.options = options
    this.teams = new Map()
    this.settings = this.sanitizeSettings(DEFAULT_SETTINGS)
    this.chain = Promise.resolve()
    this.disposed = false
    this.abort = new AbortController()
    this.emitChanged = options.emitChanged || (async () => {})
    this.lockPath = options.lockPath || ctx.__teamLockPath || DEFAULT_LOCK_PATH
    this.timer = null
    this.eventLoop = null
    this.journalDiagnostics = new Map()
    this.journalDegraded = new Set()
    this.journalLegacy = new Set()
    this.journalWarned = new Set()

    const injectedJournal = ctx.__teamJournalOptions && typeof ctx.__teamJournalOptions === "object"
      ? { ...ctx.__teamJournalOptions }
      : {}
    if (ctx.__teamJournalCheckpointEvery !== undefined && injectedJournal.checkpointEvery === undefined) {
      injectedJournal.checkpointEvery = ctx.__teamJournalCheckpointEvery
    }
    const injectedOnWarning = injectedJournal.onWarning
    this.journal = new TeamJournal({
      ...injectedJournal,
      storage: ctx.storage,
      onWarning: (message, detail) => {
        if (typeof injectedOnWarning === "function") {
          try {
            injectedOnWarning(message, detail)
          } catch {
            // ignore injected warning callback failure
          }
        }
        this.warnJournalOnce(`journal-warning:${message}`, `journal warning: ${message}`)
      },
    })
  }

  warnJournalOnce(key, message) {
    if (!this.journalWarned || this.journalWarned.has(key)) return false
    this.journalWarned.add(key)
    this.warn(message)
    return true
  }

  shouldWarnJournalDiagnostic(diagnostic) {
    if (!diagnostic) return false
    const quiet = new Set(["legacy_unmigrated", "legacy_migrated", "team_baseline_created"])
    return !quiet.has(diagnostic.code)
  }

  recordJournalWarnings(diagnostics) {
    for (const diagnostic of diagnostics || []) {
      if (!this.shouldWarnJournalDiagnostic(diagnostic)) continue
      const key = `journal-diag:${diagnostic.teamID}:${diagnostic.code}`
      this.warnJournalOnce(key, `journal ${diagnostic.code} for ${diagnostic.teamID}: ${diagnostic.message}`)
    }
  }

  normalizeStoredTeam(input) {
    if (!input || typeof input !== "object" || !input.id) return null
    const team = clone(input)
    if (!Array.isArray(team.tasks)) team.tasks = []
    if (!Array.isArray(team.members)) team.members = []
    if (!Array.isArray(team.activity)) team.activity = []
    if (!team.metrics) team.metrics = emptyMetrics(Number.isFinite(team.createdAt) ? team.createdAt : 0)
    if (!team.notified || typeof team.notified !== "object") team.notified = {}
    if (!Array.isArray(team.leadOutbox)) team.leadOutbox = []
    if (!Array.isArray(team.messages)) team.messages = []
    else if (team.messages.length > MAX_MESSAGES) team.messages = team.messages.slice(-MAX_MESSAGES)
    if (!Array.isArray(team.finalReports)) team.finalReports = []
    else if (team.finalReports.length > 10) team.finalReports = team.finalReports.slice(-10)
    if (typeof team.parallelWrites !== "boolean") team.parallelWrites = false
    const teamSandbox = sanitizeSandboxSettings(team)
    team.sandboxMode = teamSandbox.sandboxMode
    team.sandboxNetwork = teamSandbox.sandboxNetwork
    team.sandboxGitWrites = teamSandbox.sandboxGitWrites
    // 旧存量串行团队不支持 narrow git 写：读取时归一化为 off（新团队由 createTeam 直接拒绝该组合）。
    if (!team.parallelWrites && isSandboxEnabled(team.sandboxMode) && team.sandboxGitWrites === "narrow") {
      team.sandboxGitWrites = "off"
    }
    if (team.parallelWrites && !team.integrationState) team.integrationState = "pending"
    if (typeof team.dispatchPaused !== "boolean") team.dispatchPaused = false
    for (const task of team.tasks) {
      if (!task || typeof task !== "object") continue
      if (!Number.isInteger(task.assignmentRound) || task.assignmentRound < 0) task.assignmentRound = 0
      if (!Array.isArray(task.assignmentHistory)) task.assignmentHistory = []
      if (!Array.isArray(task.editHistory)) task.editHistory = []
    }
    return team
  }

  normalizeLoadedTeam(team) {
    const normalized = this.normalizeStoredTeam(team)
    return normalized || team
  }

  // 测试/旧版本可能直接用 saveTeam 写入，必须经过 journal 投影/事件流程。
  async persistTeamSnapshot(team, opts = {}) {
    const telemetryOnly = opts.telemetryOnly === true || opts.projectionOnly === true
    let result
    if (telemetryOnly) {
      result = await this.journal.persistProjection(team)
    } else {
      const reason = opts.reason || opts.eventType || "team.snapshot"
      result = await this.journal.persistTeam(team, {
        reason,
        eventType: opts.eventType || reason,
        recordTelemetry: opts.recordTelemetry === true,
        forceCheckpoint: opts.forceCheckpoint === true,
      })
    }
    return result
  }

  sandboxBackendDetectOptions() {
    return this.options?.sandboxBackendOptions ?? this.ctx?.__sandboxBackendOptions
  }

  sandboxReadinessError(team) {
    if (!team || !isSandboxEnabled(team.sandboxMode)) return ""
    if (this.ctx?.__teamSandboxHookReady !== true) {
      return `${SANDBOX_UNAVAILABLE_CODE}: 沙箱 hook 未就绪（permission / execute.before hook 注册失败或缺失），fail-closed`
    }
    const backend = detectSandboxBackend(this.sandboxBackendDetectOptions())
    if (!backend.available) return `${backend.code}: ${backend.error}`
    return ""
  }

  sandboxPromptOptions(team, task, phase) {
    if (!isSandboxEnabled(team?.sandboxMode)) return undefined
    const effectiveMode = resolveEffectiveSandboxMode(team.sandboxMode, { mode: task?.mode, phase })
    return {
      teamMode: team.sandboxMode,
      network: normalizeSandboxNetwork(team.sandboxNetwork),
      gitWrites: effectiveMode === "workspace-write" ? normalizeSandboxGitWrites(team.sandboxGitWrites) : "off",
      effectiveMode,
    }
  }

  log(...args) {
    try {
      console.log("[agent-team]", ...args)
    } catch {
      // ignore
    }
  }

  warn(...args) {
    try {
      console.warn("[agent-team]", ...args)
    } catch {
      // ignore
    }
  }

  isParallel(team) {
    return Boolean(team && team.parallelWrites === true)
  }

  async worktreeBase() {
    return await resolveWorktreeRoot(this.ctx.__teamWorktreeRoot)
  }

  async teamRootDir(team) {
    const base = await this.worktreeBase()
    return await teamWorktreeRoot(base, team.repoRoot, team.id)
  }

  taskBranchName(team, taskId) {
    return `agent-team/${team.id}/tasks/${taskId}`
  }

  integrationBranchName(team) {
    return `agent-team/${team.id}/integration`
  }

  holdsWriteScopeLock(task) {
    if (!task || task.mode !== "write") return false
    if (["in_progress", "review", "rework"].includes(task.status)) return true
    return task.status === "blocked" && task.blockedKind === "merge_conflict"
  }

  scopeConflict(team, task) {
    if (task.mode !== "write") return null
    for (const other of team.tasks || []) {
      if (other.id === task.id) continue
      if (!this.holdsWriteScopeLock(other)) continue
      if (taskScopesOverlap(task, other)) return other
    }
    return null
  }

  canDispatchTask(team, task) {
    if (task.gateApproved === false) return false
    if (task.blockedBy.some((dep) => team.tasks.find((t) => t.id === dep)?.status !== "done")) return false
    if (!this.isParallel(team) && task.mode === "write") {
      const activeWrite = this.activeWriteTask(team)
      if (activeWrite && activeWrite.id !== task.id) return false
    }
    if (task.mode === "write" && this.scopeConflict(team, task)) return false
    return true
  }

  normalizeScopesForTeam(team, task) {
    if (!this.isParallel(team) || !task?.writeScopes?.length) return task
    const rel = team.relativeDir || ""
    if (!rel) return task
    task.writeScopes = [...new Set(task.writeScopes.map((scope) => normalizeScope(`${rel}/${scope}`)))]
    return task
  }

  async validateParallelRepo(directory, teamId) {
    const info = await preflightParallelWrites(directory)
    for (const other of this.teams.values()) {
      if (!this.isParallel(other) || other.id === teamId) continue
      if (["completed", "cancelled"].includes(other.status)) continue
      if (other.repoRoot && other.repoRoot === info.repoRoot) {
        throw new Error(`同一仓库同时只允许一个并行写入团队：已有团队「${other.title}」（${other.id}，状态 ${other.status}）正在使用该仓库`)
      }
    }
    return info
  }

  async ensureParallelIntegration(team) {
    if (!this.isParallel(team)) return
    if (team.integrationWorktreePath) {
      const head = await getIntegrationHead(team.integrationWorktreePath).catch(() => team.integrationHead)
      if (head) team.integrationHead = head
      return
    }
    const info = await preflightParallelWrites(team.directory)
    if (team.repoRoot && info.repoRoot !== team.repoRoot) throw new Error("团队仓库根目录发生变化，无法继续并行写入")
    team.repoRoot = info.repoRoot
    team.relativeDir = info.relativeDir
    team.baseCommit = team.baseCommit || info.baseCommit
    team.baseRef = team.baseRef || info.baseRef
    team.integrationBranch = team.integrationBranch || this.integrationBranchName(team)
    team.integrationHead = team.integrationHead || team.baseCommit
    team.appliedHead = team.appliedHead || team.baseCommit
    team.integrationState = team.integrationState || "pending"
    const base = await this.worktreeBase()
    const teamRoot = await teamWorktreeRoot(base, team.repoRoot, team.id)
    team.integrationWorktreePath = await ensureIntegrationWorktree({
      repoRoot: team.repoRoot,
      teamRoot,
      integrationBranch: team.integrationBranch,
      baseCommit: team.baseCommit,
      managedRoot: base,
    })
    team.integrationHead = await getIntegrationHead(team.integrationWorktreePath)
  }

  async ensureTaskWorktreeFor(team, task) {
    if (!this.isParallel(team)) return null
    if (task.worktreePath && task.mode === "read") {
      // 只读任务每次重新使用当前集成快照
      const base = await this.worktreeBase()
      await ensureDetachedWorktree({
        repoRoot: team.repoRoot,
        path: task.worktreePath,
        commit: team.integrationHead || team.baseCommit,
        managedRoot: base,
      })
      task.worktreeBaseHead = team.integrationHead || team.baseCommit
      return task.worktreePath
    }
    const base = await this.worktreeBase()
    const teamRoot = await teamWorktreeRoot(base, team.repoRoot, team.id)
    const path = join(teamRoot, "tasks", task.id)
    if (task.mode === "write") {
      if (!task.worktreePath) task.worktreePath = path
      if (!task.worktreeBranch) task.worktreeBranch = this.taskBranchName(team, task.id)
      if (!task.worktreeBaseHead) task.worktreeBaseHead = team.integrationHead || team.baseCommit
      // 若任务处于 blocked/rework 且尚未开始（分支不存在），以当前集成分支为准
      await ensureTaskWorktree({
        repoRoot: team.repoRoot,
        path: task.worktreePath,
        branch: task.worktreeBranch,
        startCommit: task.worktreeBaseHead,
        managedRoot: base,
      })
      return task.worktreePath
    }
    task.worktreePath = path
    task.worktreeBaseHead = team.integrationHead || team.baseCommit
    await ensureDetachedWorktree({
      repoRoot: team.repoRoot,
      path: task.worktreePath,
      commit: task.worktreeBaseHead,
      managedRoot: base,
    })
    return task.worktreePath
  }

  async ensureReviewWorktreeFor(team, task) {
    if (!this.isParallel(team)) return null
    if (!task.headCommit) throw new Error("任务缺少已冻结的 headCommit，无法创建审查快照")
    const base = await this.worktreeBase()
    const teamRoot = await teamWorktreeRoot(base, team.repoRoot, team.id)
    task.reviewRound = (task.reviewRound || 0) + 1
    const path = join(teamRoot, "reviews", `${task.id}-r${task.reviewRound}`)
    await ensureDetachedWorktree({
      repoRoot: team.repoRoot,
      path,
      commit: task.headCommit,
      managedRoot: base,
    })
    task.reviewWorktreePath = path
    return path
  }

  async cleanupReviewWorktree(team, task) {
    if (!this.isParallel(team) || !task.reviewWorktreePath) return
    const base = await this.worktreeBase()
    const path = task.reviewWorktreePath
    await removeWorktree(team.repoRoot, path, base).catch(() => {})
    if (!(await pathExists(path))) task.reviewWorktreePath = undefined
  }

  async markTaskBlocked(team, task, details) {
    const wasBlocked = task.status === "blocked"
    task.status = "blocked"
    task.blockedReason = details.reason
    task.blockedKind = details.kind || undefined
    task.blockedStage = details.stage || undefined
    task.conflictFiles = details.conflictFiles && details.conflictFiles.length ? details.conflictFiles : undefined
    if (!wasBlocked) team.metrics.blockedTasks = (team.metrics.blockedTasks || 0) + 1
    this.bumpTask(team, task)
  }

  async applyTeamIntegration(team) {
    if (!this.isParallel(team)) return true
    if (team.integrationState === "applied" && team.appliedHead === team.integrationHead) return true
    await this.ensureParallelIntegration(team)
    const target = team.integrationHead || team.baseCommit
    const result = await applyIntegrationToWorkspace({
      repoRoot: team.repoRoot,
      baseCommit: team.baseCommit,
      baseRef: team.baseRef,
      appliedHead: team.appliedHead || team.baseCommit,
      targetHead: target,
    })
    if (result.ok) {
      team.appliedHead = target
      team.integrationState = "applied"
      team.applyError = undefined
      return true
    }
    team.integrationState = "apply_failed"
    team.applyError = result.error || "回写主工作区失败"
    return false
  }

  async classifySessionForCleanup(sessionID) {
    if (!sessionID) return { state: "missing" }
    try {
      const info = unwrap(await this.ctx.session.get({ sessionID }))
      if (!info) return { state: "missing" }
      return { state: "exists", info }
    } catch (error) {
      const code = String(error?.code ?? "").toUpperCase()
      const status = Number(error?.status ?? error?.statusCode)
      const name = String(error?.name || "")
      const message = String(error?.message || error || "")
      const missing =
        ["ENOENT", "NOT_FOUND", "SESSION_NOT_FOUND", "404"].includes(code) ||
        status === 404 ||
        /notfound/i.test(name) ||
        /not\s*found|不存在|找不到|无此会话|missing/i.test(message)
      if (missing) return { state: "missing" }
      return { state: "unknown" }
    }
  }

  async evaluateMemberCleanup(team, member) {
    const classified = await this.classifySessionForCleanup(member.sessionID)
    const wt = member.worktreePath || member.reviewWorktreePath
    const hasWorktree = Boolean(wt && (await pathExists(wt)))
    if (classified.state === "missing") {
      member.cleanup = "session_missing"
      return { cleanup: "session_missing", wt: wt || undefined, kept: false }
    }
    if (classified.state === "unknown") {
      member.cleanup = "session_unknown"
      if (hasWorktree) return { cleanup: "session_unknown", wt, kept: true }
      return { cleanup: "session_unknown", wt: wt || undefined, kept: false }
    }
    const moved = await moveSessionSafely(this.ctx, member.sessionID, team.directory)
    if (moved) {
      member.cleanup = "session_moved"
      return { cleanup: "session_moved", wt: wt || undefined, kept: false }
    }
    if (hasWorktree) {
      member.cleanup = "session_kept"
      return { cleanup: "session_kept", wt, kept: true }
    }
    member.cleanup = "session_no_worktree"
    return { cleanup: "session_no_worktree", wt: wt || undefined, kept: false }
  }

  async prepareMemberCleanup(team) {
    const keptPaths = new Set()
    for (const member of team.members || []) {
      const result = await this.evaluateMemberCleanup(team, member)
      if (result.kept && result.wt) keptPaths.add(result.wt)
    }
    return keptPaths
  }

  async existingWorktreePaths(team, opts = {}) {
    const candidates = new Set()
    const add = (path) => {
      if (path) candidates.add(path)
    }
    for (const path of this.retainedWorktreePaths(team)) add(path)
    for (const path of opts.keptPaths || []) add(path)
    for (const member of team.members || []) {
      const wt = member.worktreePath || member.reviewWorktreePath
      if (!wt) continue
      if (opts.allMembers || member.cleanup === "session_kept") add(wt)
    }
    const existing = []
    for (const path of candidates) {
      if (await pathExists(path)) existing.push(path)
    }
    return existing
  }

  collectRetainedWork(team) {
    const worktrees = []
    const branches = []
    const add = (list, value) => {
      if (value && !list.includes(value)) list.push(value)
    }
    for (const task of team.tasks || []) {
      add(worktrees, task.worktreePath)
      add(worktrees, task.reviewWorktreePath)
      add(branches, task.worktreeBranch)
      for (const entry of task.assignmentHistory || []) {
        if (entry?.worktreePath && entry.worktreeRemoved !== true) add(worktrees, entry.worktreePath)
        if (entry?.reviewWorktreePath && entry.reviewWorktreeRemoved !== true) add(worktrees, entry.reviewWorktreePath)
        add(branches, entry?.worktreeBranch)
      }
    }
    add(worktrees, team.integrationWorktreePath)
    add(branches, team.integrationBranch)
    for (const path of team.retainedWork?.worktrees || []) add(worktrees, path)
    for (const branch of team.retainedWork?.branches || []) add(branches, branch)
    return { worktrees, branches }
  }

  async cleanupParallelTeam(team) {
    if (!this.isParallel(team) || !team.repoRoot) return
    try {
      const base = await this.worktreeBase()
      const keptPaths = await this.prepareMemberCleanup(team)
      const isKept = (path) => Boolean(path && keptPaths.has(path))
      for (const task of team.tasks || []) {
        if (task.reviewWorktreePath && !isKept(task.reviewWorktreePath)) {
          await removeWorktree(team.repoRoot, task.reviewWorktreePath, base).catch(() => {})
          if (!(await pathExists(task.reviewWorktreePath))) task.reviewWorktreePath = undefined
        }
        if (task.worktreePath && !isKept(task.worktreePath)) {
          await removeWorktree(team.repoRoot, task.worktreePath, base).catch(() => {})
        }
        if (task.worktreeBranch && !isKept(task.worktreePath)) {
          const stillThere = task.worktreePath ? await pathExists(task.worktreePath) : false
          if (!stillThere) await deleteBranch(team.repoRoot, task.worktreeBranch, task.headCommit).catch(() => {})
        }
        for (const entry of task.assignmentHistory || []) {
          if (!entry) continue
          if (entry.reviewWorktreePath && entry.reviewWorktreeRemoved !== true && !isKept(entry.reviewWorktreePath)) {
            await removeWorktree(team.repoRoot, entry.reviewWorktreePath, base).catch(() => {})
          }
          if (entry.worktreePath && entry.worktreeRemoved !== true && !isKept(entry.worktreePath)) {
            await removeWorktree(team.repoRoot, entry.worktreePath, base).catch(() => {})
          }
          if (entry.worktreeBranch && !isKept(entry.worktreePath)) {
            const stillThere = entry.worktreePath ? await pathExists(entry.worktreePath) : false
            if (!stillThere) await deleteBranch(team.repoRoot, entry.worktreeBranch).catch(() => {})
          }
        }
      }
      const legacyPaths = new Set()
      for (const path of team.retainedWork?.worktrees || []) if (path) legacyPaths.add(path)
      for (const member of team.members || []) {
        const wt = member.worktreePath || member.reviewWorktreePath
        if (wt) legacyPaths.add(wt)
      }
      for (const path of legacyPaths) {
        if (isKept(path)) continue
        if (await pathExists(path)) await removeWorktree(team.repoRoot, path, base).catch(() => {})
      }
      if (team.integrationWorktreePath && !isKept(team.integrationWorktreePath)) {
        await removeWorktree(team.repoRoot, team.integrationWorktreePath, base).catch(() => {})
        if (!(await pathExists(team.integrationWorktreePath))) team.integrationWorktreePath = undefined
      }
      if (team.integrationBranch) {
        await deleteBranch(team.repoRoot, team.integrationBranch, team.integrationHead).catch(() => {})
      }
      const residualWorktrees = await this.existingWorktreePaths(team, { keptPaths, allMembers: true })
      const residualBranches = await listTeamBranches(team.repoRoot, team.id)
      if (residualWorktrees.length === 0 && residualBranches.length === 0) {
        team.retainedWork = undefined
      } else {
        team.retainedWork = {
          worktrees: residualWorktrees,
          branches: residualBranches,
          lastCleanupAt: now(),
        }
      }
    } catch (error) {
      this.warn("parallel cleanup failed", team.id, error?.message || error)
    }
  }

  exclusive(fn) {
    // OpenCode 会按 location/工作区多次装载同一个插件，所有实例共享同一份 kv 存储。
    // 进程内用全局队列，跨进程用文件锁；拿到锁后先从存储同步最新状态，再执行读改写，
    // 避免陈旧实例覆盖新状态（例如成员提交结果被其他实例的 reconcile 覆盖）。
    const g = globalThis
    const key = GLOBAL_QUEUE_KEY
    if (!g[key]) g[key] = Promise.resolve()
    const runWithSync = async () => {
      const release = await acquireStateLock(this.lockPath, {
        staleMs: this.ctx.__teamLockStaleMs,
        heartbeatMs: this.ctx.__teamLockHeartbeatMs,
        waitMs: this.ctx.__teamLockWaitMs,
      })
      try {
        await this.syncState()
        return await fn()
      } finally {
        await release()
      }
    }
    const run = g[key].then(runWithSync, runWithSync)
    g[key] = run.catch(() => {})
    this.chain = run.catch(() => {})
    return run
  }

  async start() {
    await this.load()
    this.eventLoop = this.consumeEvents()
    this.timer = setInterval(() => {
      if (this.disposed) return
      void this.reconcileAll().catch((error) => this.warn("reconcile failed", error?.message || error))
    }, 6000)
    try {
      this.timer.unref?.()
    } catch {
      // ignore
    }
    await this.reconcileAll().catch((error) => this.warn("initial reconcile failed", error?.message || error))
  }

  async stop() {
    this.disposed = true
    this.abort.abort()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try {
      await this.chain
    } catch {
      // ignore
    }
  }

  async syncState() {
    // 读失败必须中止本次操作，不能拿陈旧内存继续写回覆盖存储。
    const stored = await this.ctx.storage.get(SETTINGS_KEY)
    if (stored && typeof stored === "object") {
      this.settings = this.sanitizeSettings({ ...DEFAULT_SETTINGS, ...stored, roleModels: stored.roleModels || {} })
    } else {
      this.settings = this.sanitizeSettings(DEFAULT_SETTINGS)
    }

    const loaded = await this.journal.loadTeams()
    const diagnosticsByTeam = new Map()
    for (const diagnostic of loaded.diagnostics || []) {
      if (!diagnostic?.teamID) continue
      const list = diagnosticsByTeam.get(diagnostic.teamID) || []
      list.push(diagnostic)
      diagnosticsByTeam.set(diagnostic.teamID, list)
    }
    const degraded = new Set(loaded.degradedTeamIDs || [])
    const legacy = new Set(loaded.legacyTeamIDs || [])
    const teams = new Map()

    for (const raw of loaded.teams || []) {
      if (!raw || !raw.id || degraded.has(raw.id)) continue
      const wasLegacy = legacy.has(raw.id)
      const rawSandbox = sanitizeSandboxSettings(raw)
      const serialNarrowNeedsNormalize =
        raw.parallelWrites !== true && isSandboxEnabled(rawSandbox.sandboxMode) && raw.sandboxGitWrites === "narrow"
      let normalized = this.normalizeStoredTeam(raw)
      if (!normalized) continue
      if (wasLegacy) {
        try {
          // 将归一化后的快照作为 baseline 同步写入日志/投影，避免内存补全字段与投影 hash 不一致。
          const migrated = await this.journal.ensureLegacyTeam(normalized, { useProvided: true })
          if (migrated.ok) {
            legacy.delete(raw.id)
            const previous = diagnosticsByTeam.get(raw.id) || []
            const kept = previous.filter((item) => item.code !== "legacy_unmigrated")
            if (migrated.diagnostic) kept.push(migrated.diagnostic)
            for (const issue of migrated.issues || []) kept.push(issue)
            diagnosticsByTeam.set(raw.id, kept)
            const remigrated = this.normalizeStoredTeam(migrated.team || normalized)
            if (remigrated) normalized = remigrated
          } else {
            const list = diagnosticsByTeam.get(raw.id) || []
            if (migrated.diagnostic) list.push(migrated.diagnostic)
            else list.push({ teamID: raw.id, code: "legacy_migration_failed", severity: "warning", message: migrated.error || "legacy migration failed", at: now() })
            diagnosticsByTeam.set(raw.id, list)
            this.recordJournalWarnings(list)
          }
        } catch (error) {
          const list = diagnosticsByTeam.get(raw.id) || []
          list.push({ teamID: raw.id, code: "legacy_migration_failed", severity: "warning", message: error?.message || String(error), at: now() })
          diagnosticsByTeam.set(raw.id, list)
          this.recordJournalWarnings(list)
        }
      } else if (serialNarrowNeedsNormalize) {
        // 已入库的旧串行团队：把归一化后的 snapshot 同步写回事件/投影，避免后续 telemetry-only 写入 hash 不一致。
        try {
          await this.journal.persistTeam(normalized, {
            reason: "team.sandbox.normalized",
            eventType: "team.snapshot",
          })
        } catch (error) {
          const list = diagnosticsByTeam.get(raw.id) || []
          list.push({
            teamID: raw.id,
            code: "sandbox_git_writes_normalized",
            severity: "warning",
            message: error?.message || String(error),
            at: now(),
          })
          diagnosticsByTeam.set(raw.id, list)
          this.recordJournalWarnings(list)
        }
      }
      teams.set(normalized.id, normalized)
    }

    this.teams = teams
    this.journalDiagnostics = diagnosticsByTeam
    this.journalDegraded = degraded
    this.journalLegacy = legacy
    for (const diagnostic of loaded.diagnostics || []) {
      if (!diagnostic) continue
      if (degraded.has(diagnostic.teamID) || diagnostic.severity === "error") {
        // 隔离/降级团队：保留诊断状态，并把告警与控制台输出限制为每个 code 一次。
        this.recordJournalWarnings([diagnostic])
      }
    }
    for (const [teamID, list] of diagnosticsByTeam) {
      if (degraded.has(teamID)) this.recordJournalWarnings(list)
    }
  }

  async load() {
    try {
      // 必须在锁内加载/迁移，避免在锁外读写 manifest 与投影；exclusive 内部会调用 syncState。
      await this.exclusive(async () => {})
      this.log(`loaded ${this.teams.size} team(s)`)
    } catch (error) {
      this.warn("load failed", error?.message || error)
    }
  }

  sanitizeSettings(input) {
    const source = isPlainObject(input) ? input : {}
    const sandbox = sanitizeSandboxSettings(source)
    const out = {
      defaultTemplate: TEMPLATES[source.defaultTemplate] ? source.defaultTemplate : DEFAULT_SETTINGS.defaultTemplate,
      maxConcurrency: Math.max(1, Math.min(8, Number.isInteger(source.maxConcurrency) ? source.maxConcurrency : DEFAULT_SETTINGS.maxConcurrency)),
      maxRetries: Math.max(0, Math.min(5, Number.isInteger(source.maxRetries) ? source.maxRetries : DEFAULT_SETTINGS.maxRetries)),
      autoDispatch: source.autoDispatch !== false,
      parallelWrites: source.parallelWrites === true,
      sandboxMode: sandbox.sandboxMode,
      sandboxNetwork: sandbox.sandboxNetwork,
      sandboxGitWrites: sandbox.sandboxGitWrites,
      roleModels: {},
      sidebar: sanitizeSidebarSettings(source.sidebar),
      memberAvatars: sanitizeMemberAvatars(source.memberAvatars),
      memberActions: sanitizeMemberActions(source.memberActions),
    }
    if (isPlainObject(source.roleModels)) {
      for (const role of Object.keys(ROLES)) {
        const model = source.roleModels[role]
        if (!isPlainObject(model)) continue
        const providerID = trimText(model.providerID, 120)
        const id = trimText(model.id, 160)
        if (!providerID || !id) continue
        const entry = { providerID, id }
        if (nonEmptyString(model.variant)) entry.variant = trimText(model.variant, 80)
        out.roleModels[role] = entry
      }
    }
    return out
  }

  async saveTeam(team, opts = {}) {
    // 先完成 journal 持久化（事件/投影/manifest/checkpoint），成功后再更新内存 Map。
    // 失败时抛错；现有 team 对象可能已被调用方原地修改，下一次 exclusive 的 syncState 会从存储恢复。
    const result = await this.persistTeamSnapshot(team, opts)
    this.teams.set(team.id, team)
    return result
  }

  touch(team, reason, activity) {
    const at = now()
    team.updatedAt = at
    team.revision = (team.revision || 0) + 1
    if (activity) this.addActivity(team, activity)
    return at
  }

  addActivity(team, activity) {
    if (!activity) return
    team.activity = team.activity || []
    team.activity.push({
      id: uid("act"),
      at: activity.at || now(),
      type: activity.type || "info",
      text: activity.text || "",
      taskID: activity.taskID,
      role: activity.role,
      sessionID: activity.sessionID,
      tone: activity.tone,
      fromRole: activity.fromRole,
      toRole: activity.toRole,
      toSessionID: activity.toSessionID,
      toTaskID: activity.toTaskID,
    })
    if (team.activity.length > MAX_ACTIVITY) team.activity.splice(0, team.activity.length - MAX_ACTIVITY)
  }

  bumpTask(team, task) {
    task.revision = (task.revision || 0) + 1
    team.boardRevision = (team.boardRevision || 0) + 1
    team.updatedAt = now()
  }

  async commit(team, reason, activity) {
    this.touch(team, reason, activity)
    await this.saveTeam(team, { reason })
    await this.emit(team, reason, activity)
  }

  async emit(team, reason, detail) {
    try {
      const payload = {
        rootSessionID: team.id,
        revision: team.revision,
        reason: reason || "changed",
      }
      if (detail && detail.type) {
        // 供 GUI 触发成员头像流转（派发/提交/返工/通过）：只带成员/任务标识，不含大字段。
        const detailTask = detail.taskID && Array.isArray(team.tasks)
          ? team.tasks.find((item) => item && item.id === detail.taskID)
          : null
        const authorMemberID = detail.authorMemberID || detailTask?.authorMemberID || null
        const reviewerMemberID = detail.reviewerMemberID || detailTask?.reviewerMemberID || null
        const reviewerRole = detail.reviewerRole || detailTask?.reviewerRole || null
        const reworkCount = detail.reworkCount ?? detailTask?.reworkCount
        const evidenceCount = Array.isArray(detail.evidence)
          ? detail.evidence.length
          : typeof detail.evidenceCount === "number"
            ? detail.evidenceCount
            : null
        payload.detail = {
          type: detail.type,
          taskID: detail.taskID,
          role: detail.role,
          sessionID: detail.sessionID,
          fromRole: detail.fromRole,
          toRole: detail.toRole,
          toSessionID: detail.toSessionID,
          toTaskID: detail.toTaskID,
          ...(detail.fromSessionID ? { fromSessionID: detail.fromSessionID } : {}),
          ...(authorMemberID ? { authorMemberID } : {}),
          ...(reviewerMemberID ? { reviewerMemberID } : {}),
          ...(reviewerRole ? { reviewerRole } : {}),
          ...(evidenceCount !== null ? { evidenceCount } : {}),
          ...(typeof reworkCount === "number" ? { reworkCount } : {}),
        }
      }
      await this.emitChanged(payload)
    } catch (error) {
      this.warn("emit changed failed", error?.message || error)
    }
  }

  async getSession(sessionID) {
    if (!sessionID) return null
    try {
      return unwrap(await this.ctx.session.get({ sessionID }))
    } catch {
      return null
    }
  }

  // 无锁读取根会话团队模式；子会话继承根会话，不写显式记录。
  async readTeamMode(sessionID, info = undefined) {
    const sessionInfo = info === undefined ? await this.getSession(sessionID) : info
    const mode = await readRootTeamMode(this.ctx, sessionID, { info: sessionInfo })
    return {
      enabled: mode.enabled,
      explicit: mode.explicit,
      rootSessionID: mode.rootSessionID,
      isRoot: mode.isRoot,
      defaultEnabled: mode.defaultEnabled,
    }
  }

  async assertTeamModeEnabled(sessionID) {
    const info = await this.getSession(sessionID)
    const mode = await this.readTeamMode(sessionID, info)
    if (!mode.enabled) {
      throw new Error("当前根会话已关闭「团队」模式，团队工具不可用；请在根会话打开「团队」开关后重试")
    }
    return mode
  }

  async setTeamMode(sessionID, enabled) {
    return this.exclusive(async () => {
      const info = await this.getSession(sessionID)
      if (!info) throw new Error("无法读取当前会话")
      const resolved = await resolveRootSession(sessionID, (id) =>
        id === sessionID ? Promise.resolve(info) : this.getSession(id),
      )
      if (!resolved?.isRoot) throw new Error("只有顶层根会话可以切换团队模式，子会话继承根会话设置")
      const desired = enabled !== false
      if (!desired) {
        const team = this.findTeamBySession(sessionID)
        if (team && ["planning", "active", "blocked", "integration_ready", "awaiting_acceptance"].includes(team.status)) {
          throw new Error(`当前根会话有未结束的团队「${team.title}」（status=${team.status}），不能关闭团队模式；请先完成最终验收、取消或删除团队`)
        }
      }
      await this.ctx.storage.set(teamModeKey(sessionID), {
        version: 1,
        enabled: desired,
        updatedAt: now(),
      })
      await this.emitChanged({
        rootSessionID: sessionID,
        revision: 0,
        reason: "team.mode",
        enabled: desired,
        explicit: true,
      }).catch((error) => {
        this.warn("emit team.mode failed", error?.message || error)
      })
      return {
        ok: true,
        teamMode: {
          enabled: desired,
          explicit: true,
          rootSessionID: sessionID,
          isRoot: true,
          defaultEnabled: DEFAULT_TEAM_MODE_ENABLED,
        },
        message: desired ? "已开启会话团队模式" : "已关闭会话团队模式",
      }
    })
  }

  async setDraftTeamMode(input = {}) {
    return this.exclusive(async () => {
      const directory = typeof input?.directory === "string" && input.directory.trim()
        ? input.directory
        : this.ctx.location?.directory
      const result = await setDraftTeamModeRecord(this.ctx.storage, {
        directory,
        enabled: input?.enabled !== false,
        token: typeof input?.token === "string" ? input.token : undefined,
        at: now(),
      })
      return { ok: true, ...result, directory: normalizeDirKey(directory) }
    })
  }

  async safePrompt(sessionID, text) {
    try {
      await this.ctx.session.prompt({ sessionID, text })
      return true
    } catch (error) {
      this.warn("prompt failed", sessionID, error?.message || error)
      return false
    }
  }

  async verifyMemberLocation(sessionID, expected) {
    try {
      const info = unwrap(await this.ctx.session.get({ sessionID }))
      const actual = info?.location?.directory
      if (!actual) return false
      return (await safeRealpath(actual)) === (await safeRealpath(expected))
    } catch {
      return false
    }
  }

  findTeamBySession(sessionID) {
    if (!sessionID) return null
    if (this.teams.has(sessionID)) return this.teams.get(sessionID)
    for (const team of this.teams.values()) {
      if (team.members?.some((member) => member.sessionID === sessionID)) return team
    }
    return null
  }

  findTeamStrict(teamID) {
    const team = this.teams.get(teamID)
    if (!team) throw new Error(`未找到团队「${teamID}」`)
    return team
  }

  findMemberBySession(team, sessionID) {
    return team.members?.find((member) => member.sessionID === sessionID)
  }

  async flushLeadOutbox(team) {
    team.leadOutbox = Array.isArray(team.leadOutbox) ? team.leadOutbox : []
    team.notified = team.notified || {}
    let changed = false
    while (team.leadOutbox.length) {
      const item = team.leadOutbox[0]
      const ok = await this.safePrompt(team.rootSessionID, item.text)
      if (!ok) break
      team.leadOutbox.shift()
      changed = true
      if (item.key) {
        team.notified[item.key] = now()
        const keys = Object.keys(team.notified)
        if (keys.length > 60) {
          for (const old of keys.slice(0, keys.length - 60)) delete team.notified[old]
        }
      }
    }
    if (changed) await this.saveTeam(team, { reason: "lead.outbox.flushed" })
    return changed
  }

  messageRecipientError(team, target) {
    const toSessionID = target?.toSessionID
    if (!toSessionID) return "收件人会话不存在"
    if (toSessionID === team.rootSessionID) return ""
    const member = (team.members || []).find((item) => item.sessionID === toSessionID)
    if (!member) return "收件人已不是当前团队成员"
    if (member.status === "cancelled" || member.retiredAt) return "收件人已退休或已取消，不能接收消息"
    const task = (team.tasks || []).find((item) => item.id === member.taskID)
    if (!task) return "收件人对应任务不存在"
    if (task.status === "cancelled") return "收件人任务已取消，不能接收消息"
    if (task.status === "done") return "收件人任务已完成，不能接收消息"
    if (member.phase === "review") {
      if (task.reviewerSessionID !== toSessionID) {
        return "收件人不再是该任务的当前审查者，不能接收消息"
      }
      const reviewActive =
        task.status === "review" ||
        (task.status === "blocked" && task.blockedStage === "review" && task.reviewerSessionID === toSessionID)
      if (!reviewActive) return "收件人任务已不在审查阶段，不能接收消息"
      return ""
    }
    if (task.ownerSessionID !== toSessionID) return "收件人不再是该任务的当前实现者，不能接收消息"
    if (task.status === "done" || task.status === "cancelled") {
      return "收件人任务已结束，不能接收消息"
    }
    return ""
  }

  stopPendingMessagesForSession(team, sessionID, reason = "收件人已退休") {
    if (!team || !sessionID) return 0
    let stopped = 0
    for (const message of Array.isArray(team.messages) ? team.messages : []) {
      if (message.deliveredAt || message.stoppedAt) continue
      if (message.toSessionID !== sessionID) continue
      message.stoppedAt = now()
      message.stoppedReason = trimText(reason, 200) || "收件人已退休"
      stopped += 1
    }
    return stopped
  }

  async flushTeamMessages(team) {
    if (!team || team.status === "cancelled" || team.status === "completed") return false
    team.messages = Array.isArray(team.messages) ? team.messages : []
    let changed = false
    let attempted = 0
    for (const message of team.messages) {
      if (attempted >= MESSAGE_FLUSH_LIMIT) break
      if (message.deliveredAt || message.stoppedAt) continue
      if ((message.attempts || 0) >= MAX_MESSAGE_DELIVERY_ATTEMPTS) continue
      const recipientError = this.messageRecipientError(team, message)
      if (recipientError) {
        message.stoppedAt = now()
        message.stoppedReason = "收件人已退休或不再负责该任务"
        changed = true
        continue
      }
      attempted += 1
      const ok = await this.safePrompt(message.toSessionID, messagePromptText(team, message))
      message.attempts = (message.attempts || 0) + 1
      changed = true
      if (ok) message.deliveredAt = now()
    }
    if (changed) await this.saveTeam(team, { reason: "team.message.delivery" })
    return changed
  }

  async notifyLeadOnce(team, key, text) {
    team.notified = team.notified || {}
    if (key && team.notified[key]) return false
    team.leadOutbox = Array.isArray(team.leadOutbox) ? team.leadOutbox : []
    if (key && team.leadOutbox.some((item) => item.key === key)) {
      await this.flushLeadOutbox(team)
      return Boolean(team.notified[key])
    }
    const id = uid("lead")
    team.leadOutbox.push({ id, key: key || undefined, text, createdAt: now() })
    if (team.leadOutbox.length > 30) {
      team.leadOutbox.splice(0, team.leadOutbox.length - 30)
    }
    await this.saveTeam(team, { reason: "lead.outbox.enqueued" })
    await this.flushLeadOutbox(team)
    if (key) return Boolean(team.notified[key])
    return !team.leadOutbox.some((item) => item.id === id)
  }

  // ---------- creation & planning (lead tools) ----------

  async createTeam(sessionID, input) {
    return this.exclusive(async () => {
      const existing = this.findTeamBySession(sessionID)
      if (existing) {
        if (existing.rootSessionID === sessionID) throw new Error("当前会话已存在智能体团队；每个顶层会话只能绑定一个团队")
        throw new Error("子智能体会话不能嵌套创建团队")
      }
      const info = await this.getSession(sessionID)
      if (!info) throw new Error("无法读取当前会话")
      if (sessionParent(info)) throw new Error("智能体团队只能绑定顶层会话；子智能体会话不能创建团队")
      await this.assertTeamModeEnabled(sessionID)
      const title = trimText(input.title, 120)
      if (!title) throw new Error("团队 title 不能为空")
      const brief = trimText(input.brief, 8000)
      if (!brief) throw new Error("团队 brief（目标与背景）不能为空")
      const acceptanceCriteria = uniqueStrings(input.acceptanceCriteria, 16, 600)
      if (!acceptanceCriteria.length) throw new Error("至少需要一条团队验收标准")
      const templateId = TEMPLATES[input.template] ? input.template : this.settings.defaultTemplate
      const template = templateOf(templateId)
      const requestedConcurrency = Number.isInteger(input.concurrency) ? input.concurrency : template.defaultConcurrency
      const concurrency = Math.max(1, Math.min(8, Math.min(requestedConcurrency, this.settings.maxConcurrency)))
      const directory = info.location?.directory || this.ctx.location.directory
      const parallelWrites = this.settings.parallelWrites === true
      const sandbox = sanitizeSandboxSettings(this.settings)
      if (isSandboxEnabled(sandbox.sandboxMode) && !parallelWrites && sandbox.sandboxGitWrites === "narrow") {
        throw new Error("narrow Git 写沙箱仅支持并行写入团队（parallelWrites=true）；请改用 off 或开启并行写入")
      }
      if (isSandboxEnabled(sandbox.sandboxMode)) {
        const sandboxError = this.sandboxReadinessError({ sandboxMode: sandbox.sandboxMode })
        if (sandboxError) throw new Error(`无法创建启用沙箱的团队：${sandboxError}（fail-closed，未创建团队）`)
      }
      let parallelInfo = null
      if (parallelWrites) {
        parallelInfo = await this.validateParallelRepo(directory, sessionID)
      }
      const at = now()
      const team = {
        schemaVersion: 1,
        id: sessionID,
        rootSessionID: sessionID,
        directory,
        title,
        brief,
        acceptanceCriteria,
        template: template.id,
        risk: input.risk === "high" ? "high" : "normal",
        concurrency,
        maxRetries: Math.max(0, Math.min(5, Number.isInteger(input.maxRetries) ? input.maxRetries : this.settings.maxRetries)),
        parallelWrites,
        sandboxMode: sandbox.sandboxMode,
        sandboxNetwork: sandbox.sandboxNetwork,
        sandboxGitWrites: sandbox.sandboxGitWrites,
        repoRoot: parallelInfo?.repoRoot,
        relativeDir: parallelInfo?.relativeDir,
        baseCommit: parallelInfo?.baseCommit,
        baseRef: parallelInfo?.baseRef,
        integrationState: parallelWrites ? "pending" : undefined,
        integrationHead: parallelInfo?.baseCommit,
        appliedHead: parallelInfo?.baseCommit,
        applyError: undefined,
        integrationBranch: parallelWrites ? this.integrationBranchName({ id: sessionID }) : undefined,
        integrationWorktreePath: undefined,
        dispatchPaused: false,
        pausedAt: undefined,
        pauseReason: undefined,
        planStatus: "draft",
        status: "planning",
        planSummary: "",
        planRevision: 0,
        planRejectedReason: "",
        approvals: {},
        tasks: [],
        members: [],
        activity: [],
        metrics: emptyMetrics(),
        notified: {},
        leadOutbox: [],
        messages: [],
        finalReport: undefined,
        leadBaseline: { tokens: sessionTokens(info), cost: Number(info.cost) || 0 },
        revision: 1,
        boardRevision: 1,
        createdAt: at,
        updatedAt: at,
      }
      team.metrics.tasksTotal = 0
      this.addActivity(team, {
        type: "team.created",
        text: `创建团队「${title}」· ${template.label} · 并发 ${concurrency}${parallelWrites ? " · 并行写入（Git worktree）" : ""}${sandbox.sandboxMode !== "off" ? ` · 成员沙箱 ${sandbox.sandboxMode}/${sandbox.sandboxNetwork}` : ""}`,
      })
      await this.saveTeam(team, { reason: "team.created" })
      await this.emit(team, "team.created")
      return { ok: true, team: this.publicTeam(team), message: "团队已创建，请调用 team_propose_plan 提交计划并等待人类批准。" }
    })
  }

  async proposePlan(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.teams.get(sessionID)
      if (!team) throw new Error("当前会话没有团队；请先调用 team_create")
      if (team.status !== "planning") throw new Error("计划已批准或团队已进入执行阶段，不能整体替换计划；如需追加任务请用 team_add_task")
      const planSummary = trimText(input.summary, 8000)
      if (!planSummary) throw new Error("计划 summary 不能为空")
      if (!Array.isArray(input.tasks) || input.tasks.length === 0) throw new Error("计划至少需要 1 个任务")
      if (input.tasks.length > 80) throw new Error("计划任务不能超过 80 个")
      const template = templateOf(team.template)
      const drafts = validateTaskGraph(input.tasks, template, team)
      const tasks = drafts.map((draft) => this.normalizeScopesForTeam(team, createTask(draft)))
      team.planSummary = planSummary
      team.planStatus = "awaiting_approval"
      team.planRevision = (team.planRevision || 0) + 1
      team.planRejectedReason = ""
      team.tasks = tasks
      team.metrics.tasksTotal = tasks.length
      team.boardRevision = (team.boardRevision || 0) + 1
      team.updatedAt = now()
      await this.commit(team, "plan.proposed", {
        type: "plan.proposed",
        tone: "warning",
        text: `提交计划 r${team.planRevision}：${tasks.length} 个任务，等待人类批准`,
      })
      return { ok: true, team: this.publicTeam(team), message: "计划已提交，等待人类在团队面板或看板中批准后才会派发任务。" }
    })
  }

  // 最终报告归档至多保留 10 份；验收状态清空，历史任务/证据/审查结论全部保留。
  prepareTeamReopen(team) {
    if (!Array.isArray(team.finalReports)) team.finalReports = []
    if (team.finalReport) {
      team.finalReports.push({ ...clone(team.finalReport), archivedAt: now() })
      if (team.finalReports.length > 10) team.finalReports = team.finalReports.slice(-10)
    }
    team.finalReport = undefined
    if (team.approvals) delete team.approvals.final
    team.completedAt = undefined
    if (team.metrics) team.metrics.completedAt = undefined
    team.status = "active"
    team.dispatchPaused = false
    team.pausedAt = undefined
    team.pauseReason = undefined
    this.addActivity(team, {
      type: "team.reopened",
      tone: "warning",
      text: "在同一团队追加任务，重新激活团队并归档上一份最终报告",
    })
  }

  // 并行团队重开前清理旧工作树与分支；任何残留都直接报错，不破坏现有团队状态。
  async purgeParallelArtifacts(team, repoRoot) {
    const base = await this.worktreeBase()
    const paths = new Set([
      ...this.retainedWorktreePaths(team),
      ...(await this.existingWorktreePaths(team, { allMembers: true })),
    ])
    for (const path of paths) {
      await removeWorktree(repoRoot, path, base).catch(() => {})
    }
    for (const branch of await listTeamBranches(repoRoot, team.id)) {
      await deleteBranch(repoRoot, branch).catch(() => {})
    }
    const remainingPaths = []
    for (const path of paths) {
      if (await pathExists(path)) remainingPaths.push(path)
    }
    const remainingBranches = await listTeamBranches(repoRoot, team.id)
    if (remainingPaths.length || remainingBranches.length) {
      throw new Error(
        `重新激活并行团队前清理旧工作树/分支失败：残留 ${remainingPaths.length} 个工作树、${remainingBranches.length} 个分支；请先处理工作区占用或手动清理后重试`,
      )
    }
  }

  async addTask(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.teams.get(sessionID)
      if (!team) throw new Error("当前会话没有团队")
      if (team.planStatus !== "approved") throw new Error("只有已批准计划的团队可以追加任务")
      if (team.status === "cancelled") throw new Error("团队已取消，取消是终态，不能追加任务")
      const reopening = team.status === "completed" || team.status === "awaiting_acceptance"
      if (!reopening && this.isParallel(team) && ["apply_failed", "pending_apply"].includes(team.integrationState)) {
        throw new Error("主工作区回写尚未成功，请先处理回写失败并重试回写后再追加任务")
      }
      const template = templateOf(team.template)
      const options = input && typeof input === "object" ? input : {}
      const rawTask = options.task && typeof options.task === "object" ? options.task : options
      if (options.supersedes !== undefined && !Array.isArray(options.supersedes)) {
        throw new Error("supersedes 必须是任务 ID 数组")
      }
      const supersedes = uniqueStrings(options.supersedes, 32, 40)
      const drafts = validateTaskGraph([rawTask], template, { ...this.settings, maxRetries: team.maxRetries }, team.tasks)
      const draft = drafts[0]
      const supersededTasks = []
      if (supersedes.length) {
        for (const id of supersedes) {
          if (id === draft.id) throw new Error(`supersedes 不能包含本次新增任务自身「${id}」`)
          const existing = team.tasks.find((item) => item.id === id)
          if (!existing) throw new Error(`supersedes 引用了不存在的任务「${id}」`)
          if (!["blocked", "pending", "rework"].includes(existing.status)) {
            throw new Error(`任务 ${id} 状态为 ${existing.status}，不能替代（仅允许替代 blocked/pending/rework 任务）`)
          }
          supersededTasks.push(existing)
        }
        const supersededSet = new Set(supersedes)
        const badDeps = (draft.blockedBy || []).filter((dep) => supersededSet.has(dep))
        if (badDeps.length) {
          throw new Error(`新任务 ${draft.id} 的 blockedBy 不能引用被替代的任务（${badDeps.join("、")}）`)
        }
        const descendants = []
        const seen = new Set(supersedes)
        const queue = [...supersedes]
        while (queue.length) {
          const current = queue.shift()
          for (const candidate of team.tasks) {
            if (seen.has(candidate.id)) continue
            if ((candidate.blockedBy || []).includes(current)) {
              seen.add(candidate.id)
              descendants.push(candidate)
              queue.push(candidate.id)
            }
          }
        }
        const doneDownstream = descendants.filter((item) => item.status === "done")
        if (doneDownstream.length) {
          throw new Error(`被替代任务存在已完成的下游任务（${doneDownstream.map((item) => item.id).join("、")}），不能替代`)
        }
        const missingDownstream = descendants.filter((item) => item.status !== "cancelled")
        if (missingDownstream.length) {
          throw new Error(
            `被替代任务存在未列入 supersedes 的下游任务（${missingDownstream.map((item) => item.id).join("、")}）；请将这些下游任务一并列入 supersedes`,
          )
        }
      }
      const task = this.normalizeScopesForTeam(team, createTask(draft))
      if (reopening) {
        if (this.isParallel(team)) {
          const info = await this.validateParallelRepo(team.directory, team.id)
          if (team.repoRoot && info.repoRoot !== team.repoRoot) throw new Error("团队仓库根目录发生变化，不能在同一团队继续追加任务")
          if (team.relativeDir !== info.relativeDir) throw new Error("团队工作目录相对仓库路径已变化，不能在同一团队继续追加任务")
          await this.purgeParallelArtifacts(team, info.repoRoot)
          team.repoRoot = info.repoRoot
          team.relativeDir = info.relativeDir
          team.baseCommit = info.baseCommit
          team.baseRef = info.baseRef
          team.integrationBranch = this.integrationBranchName(team)
          team.integrationHead = info.baseCommit
          team.appliedHead = info.baseCommit
          team.applyError = undefined
          team.integrationState = "pending"
          team.integrationWorktreePath = undefined
          team.retainedWork = undefined
          for (const old of team.tasks) {
            old.worktreePath = undefined
            old.worktreeBranch = undefined
            old.worktreeBaseHead = undefined
            old.reviewWorktreePath = undefined
          }
          await this.ensureParallelIntegration(team)
        }
        this.prepareTeamReopen(team)
      }
      team.tasks.push(task)
      const supersededIDs = []
      if (supersededTasks.length) {
        const reasonText = `被新任务 ${task.id} 替代`
        for (const current of supersededTasks) {
          await this.retireSeat(team, current, "owner", reasonText, false)
          await this.retireSeat(team, current, "reviewer", reasonText, false)
          if (this.isParallel(team) && current.reviewWorktreePath) {
            await this.cleanupReviewWorktree(team, current)
          }
          current.status = "cancelled"
          current.cancelReason = reasonText
          current.cancelAt = now()
          current.supersededBy = task.id
          current.mergeConflict = undefined
          this.clearTaskBlockedFields(current)
          supersededIDs.push(current.id)
          this.bumpTask(team, current)
        }
      }
      team.metrics.tasksTotal = team.tasks.length
      team.status = "active"
      if (this.isParallel(team)) team.integrationState = "pending"
      this.bumpTask(team, task)
      if (supersededIDs.length) {
        this.addActivity(team, {
          type: "task.cancelled",
          tone: "warning",
          taskID: task.id,
          text: `被新任务 ${task.id} 替代并取消任务 ${supersededIDs.join("、")}`,
        })
      }
      await this.commit(team, "task.added", {
        type: "task.added",
        taskID: task.id,
        role: task.role,
        text: `追加任务 ${task.id}：${task.title}${reopening ? "（复用同一团队重新激活）" : ""}${supersededIDs.length ? `（替代并取消任务 ${supersededIDs.join("、")}）` : ""}`,
      })
      if (this.settings.autoDispatch) await this.dispatch(team)
      else await this.afterAllDone(team)
      return {
        ok: true,
        team: this.publicTeam(team),
        reopened: reopening,
        supersededTaskIDs: supersededIDs,
        message: supersededIDs.length
          ? `任务 ${task.id} 已追加并替代取消任务 ${supersededIDs.join("、")}，等待派发。`
          : `任务 ${task.id} 已追加并等待派发。`,
      }
    })
  }

  // ---------- approval & human RPCs ----------

  async approvePlan(sessionID, expectedRevision) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status === "cancelled" || team.status === "completed") {
        return { ok: false, error: team.status === "cancelled" ? "团队已取消，不能审批计划" : "团队已完成最终验收，不能审批计划", team: this.publicTeam(team) }
      }
      if (expectedRevision !== undefined && Number(expectedRevision) !== team.revision) {
        return { ok: false, error: "状态已更新，请刷新后再审批", conflict: true, team: this.publicTeam(team) }
      }
      if (team.planStatus !== "awaiting_approval") return { ok: false, error: "当前计划不在待审批状态", team: this.publicTeam(team) }
      if (this.isParallel(team)) {
        const info = await this.validateParallelRepo(team.directory, team.id)
        if (team.repoRoot && info.repoRoot !== team.repoRoot) throw new Error("团队仓库根目录已变化，请重新创建团队")
        if (team.relativeDir !== info.relativeDir) throw new Error("团队工作目录相对仓库路径已变化，请重新创建团队")
        team.repoRoot = info.repoRoot
        team.relativeDir = info.relativeDir
        team.baseCommit = info.baseCommit
        team.baseRef = info.baseRef
        const fresh = !team.integrationWorktreePath
        team.integrationBranch = team.integrationBranch || this.integrationBranchName(team)
        team.integrationHead = fresh ? info.baseCommit : team.integrationHead
        team.appliedHead = fresh ? info.baseCommit : team.appliedHead
        team.integrationState = "pending"
        await this.ensureParallelIntegration(team)
      }
      team.planStatus = "approved"
      team.status = "active"
      team.approvals.plan = { at: now(), reviewer: "human" }
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      this.addActivity(team, { type: "plan.approved", tone: "success", text: "人类批准了计划，团队开始执行" })
      await this.commit(team, "plan.approved")
      if (this.settings.autoDispatch) await this.dispatch(team)
      if (team.tasks.length > 0 && allTasksResolved(team)) await this.afterAllDone(team)
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async rejectPlan(sessionID, reason) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status === "cancelled" || team.status === "completed") {
        return { ok: false, error: team.status === "cancelled" ? "团队已取消，不能退回计划" : "团队已完成最终验收，不能退回计划", team: this.publicTeam(team) }
      }
      if (team.planStatus !== "awaiting_approval") return { ok: false, error: "当前计划不在待审批状态", team: this.publicTeam(team) }
      const text = trimText(reason, 1000) || "需要调整计划"
      team.planStatus = "rejected"
      team.status = "planning"
      team.planRejectedReason = text
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      await this.commit(team, "plan.rejected", { type: "plan.rejected", tone: "warning", text: `人类退回了计划：${text}` })
      await this.notifyLeadOnce(
        team,
        `reject-plan:${team.revision}`,
        `人类退回了智能体团队「${team.title}」的计划，原因：${text}\n请根据反馈修订计划后重新调用 team_propose_plan（teamID=${team.id}）。`,
      )
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async approveTaskGate(sessionID, taskID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      const task = team.tasks.find((item) => item.id === taskID)
      if (!task) return { ok: false, error: `未找到任务 ${taskID}` }
      if (team.status === "cancelled" || team.status === "completed") return { ok: false, error: "团队已结束" }
      if (task.gateApproved) return { ok: true, team: this.publicTeam(team) }
      task.gateApproved = true
      task.gateApprovedAt = now()
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      if (team.status === "blocked" && !(this.isParallel(team) && team.integrationState === "apply_failed")) {
        // 团队可能因为只剩待确认的高风险任务而进入 blocked；人工确认后恢复为 active
        team.status = "active"
      }
      this.bumpTask(team, task)
      await this.commit(team, "task.gate.approved", { type: "task.gate", tone: "warning", taskID, text: `人类批准高风险任务 ${taskID} 开始执行` })
      if (team.status === "active" && this.settings.autoDispatch) {
        await this.dispatch(team)
        await this.afterAllDone(team)
      }
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async acceptFinal(sessionID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status !== "awaiting_acceptance") return { ok: false, error: "当前不在等待最终验收状态" }
      if (this.isParallel(team) && (team.integrationState !== "applied" || team.appliedHead !== team.integrationHead)) {
        return { ok: false, error: "主工作区回写尚未成功，请先完成回写后再接受交付" }
      }
      team.status = "completed"
      team.approvals.final = { at: now(), reviewer: "human" }
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      team.metrics.completedAt = now()
      team.completedAt = now()
      for (const member of team.members) {
        if (member.status !== "error" && member.status !== "blocked") member.status = "done"
      }
      await this.commit(team, "final.accepted", { type: "final.accepted", tone: "success", text: "人类接受最终交付，团队完成" })
      if (this.isParallel(team)) {
        await this.cleanupParallelTeam(team)
        await this.saveTeam(team, { reason: "team.cleanup.recorded" }).catch(() => {})
      }
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async rejectFinal(sessionID, reason) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status !== "awaiting_acceptance") return { ok: false, error: "当前不在等待最终验收状态" }
      const text = trimText(reason, 1000) || "交付未满足验收标准"
      team.finalReport = undefined
      team.status = "active"
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      await this.commit(team, "final.rejected", { type: "final.rejected", tone: "warning", text: `人类退回了最终交付：${text}` })
      await this.notifyLeadOnce(team, `reject-final:${team.revision}`, leadRejectPrompt(team, text))
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async cancelTeam(sessionID, reason) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status === "completed") return { ok: false, error: "团队已完成，不能取消" }
      if (team.status === "cancelled") return { ok: true, team: this.publicTeam(team) }
      const text = trimText(reason, 1000) || "人类取消了团队"
      team.status = "cancelled"
      team.cancelledAt = now()
      team.cancelledReason = text
      for (const task of team.tasks) {
        if (["pending", "rework", "review", "in_progress"].includes(task.status)) {
          task.status = "cancelled"
          task.blockedReason = text
          task.revision = (task.revision || 0) + 1
        }
      }
      team.boardRevision = (team.boardRevision || 0) + 1
      for (const member of team.members) {
        const shouldInterrupt = this.isParallel(team)
          ? member.sessionID && !["done", "cancelled"].includes(member.status)
          : member.sessionID && !["done", "error", "blocked", "cancelled"].includes(member.status)
        if (shouldInterrupt) {
          if (this.isParallel(team)) member.status = "cancelled"
          else member.status = "cancelled"
          try {
            await this.ctx.session.interrupt({ sessionID: member.sessionID })
          } catch {
            // best effort
          }
        }
      }
      if (this.isParallel(team)) {
        team.retainedWork = this.collectRetainedWork(team)
        this.addActivity(team, {
          type: "team.cancelled.retained",
          tone: "warning",
          text: `并行工作树与分支已保留（${team.retainedWork.worktrees.length} 个工作树，${team.retainedWork.branches.length} 个分支）`,
        })
      }
      team.metrics.humanInterventions = (team.metrics.humanInterventions || 0) + 1
      await this.commit(team, "team.cancelled", { type: "team.cancelled", tone: "danger", text })
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  retainedWorktreePaths(team) {
    const paths = []
    const add = (path) => {
      if (path && !paths.includes(path)) paths.push(path)
    }
    for (const task of team.tasks || []) {
      add(task.worktreePath)
      add(task.reviewWorktreePath)
      for (const entry of task.assignmentHistory || []) {
        if (entry?.worktreePath && entry.worktreeRemoved !== true) add(entry.worktreePath)
        if (entry?.reviewWorktreePath && entry.reviewWorktreeRemoved !== true) add(entry.reviewWorktreePath)
      }
    }
    add(team.integrationWorktreePath)
    for (const path of team.retainedWork?.worktrees || []) add(path)
    return paths
  }

  async cleanupRetained(sessionID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (sessionID !== team.rootSessionID) {
        return { ok: false, error: "只有团队根会话可以清理保留的工作区" }
      }
      if (!this.isParallel(team)) {
        return { ok: false, error: "当前团队不是并行写入模式，没有保留的工作树" }
      }
      if (team.status !== "cancelled" && team.status !== "completed") {
        return { ok: false, error: "只有已取消或已完成的团队可以清理保留的工作树与分支" }
      }
      const base = await this.worktreeBase()
      const repoRoot = team.repoRoot
      const keptPaths = await this.prepareMemberCleanup(team)
      const isKept = (path) => Boolean(path && keptPaths.has(path))
      const beforeWorktrees = await this.existingWorktreePaths(team, { keptPaths, allMembers: true })
      const beforeBranches = repoRoot ? await listTeamBranches(repoRoot, team.id) : []
      if (repoRoot) {
        for (const task of team.tasks || []) {
          if (task.reviewWorktreePath && !isKept(task.reviewWorktreePath)) {
            await removeWorktree(repoRoot, task.reviewWorktreePath, base).catch(() => {})
            if (!(await pathExists(task.reviewWorktreePath))) task.reviewWorktreePath = undefined
          }
          if (task.worktreePath && !isKept(task.worktreePath)) {
            await removeWorktree(repoRoot, task.worktreePath, base).catch(() => {})
          }
          if (task.worktreeBranch && !isKept(task.worktreePath)) {
            const stillThere = task.worktreePath ? await pathExists(task.worktreePath) : false
            if (!stillThere) await deleteBranch(repoRoot, task.worktreeBranch, task.headCommit).catch(() => {})
          }
          for (const entry of task.assignmentHistory || []) {
            if (!entry) continue
            if (entry.reviewWorktreePath && entry.reviewWorktreeRemoved !== true && !isKept(entry.reviewWorktreePath)) {
              await removeWorktree(repoRoot, entry.reviewWorktreePath, base).catch(() => {})
            }
            if (entry.worktreePath && entry.worktreeRemoved !== true && !isKept(entry.worktreePath)) {
              await removeWorktree(repoRoot, entry.worktreePath, base).catch(() => {})
            }
            if (entry.worktreeBranch && !isKept(entry.worktreePath)) {
              const stillThere = entry.worktreePath ? await pathExists(entry.worktreePath) : false
              if (!stillThere) await deleteBranch(repoRoot, entry.worktreeBranch).catch(() => {})
            }
          }
        }
        const legacyPaths = new Set()
        for (const path of team.retainedWork?.worktrees || []) if (path) legacyPaths.add(path)
        for (const member of team.members || []) {
          const wt = member.worktreePath || member.reviewWorktreePath
          if (wt) legacyPaths.add(wt)
        }
        for (const path of legacyPaths) {
          if (isKept(path)) continue
          if (await pathExists(path)) await removeWorktree(repoRoot, path, base).catch(() => {})
        }
        if (team.integrationWorktreePath && !isKept(team.integrationWorktreePath)) {
          await removeWorktree(repoRoot, team.integrationWorktreePath, base).catch(() => {})
          if (!(await pathExists(team.integrationWorktreePath))) team.integrationWorktreePath = undefined
        }
        if (team.integrationBranch) {
          await deleteBranch(repoRoot, team.integrationBranch, team.integrationHead).catch(() => {})
        }
      }
      const hasKeptSessions =
        keptPaths.size > 0 ||
        (team.members || []).some((member) => member.cleanup === "session_kept")
      if (!hasKeptSessions && repoRoot) {
        await removeManagedWorktreeTree(base, repoRoot, team.id).catch(() => {})
      }
      if (repoRoot) {
        const preservedBranches = new Set()
        for (const task of team.tasks || []) {
          if (task.worktreeBranch) {
            if (isKept(task.worktreePath)) {
              preservedBranches.add(task.worktreeBranch)
            } else if (task.worktreePath && (await pathExists(task.worktreePath))) {
              preservedBranches.add(task.worktreeBranch)
            }
          }
          for (const entry of task.assignmentHistory || []) {
            if (!entry?.worktreeBranch) continue
            if (isKept(entry.worktreePath) || (entry.worktreePath && (await pathExists(entry.worktreePath)))) {
              preservedBranches.add(entry.worktreeBranch)
            }
          }
        }
        for (const member of team.members || []) {
          if (member.cleanup !== "session_kept") continue
          const wt = member.worktreePath || member.reviewWorktreePath
          if (!wt || !(await pathExists(wt))) continue
          const task = (team.tasks || []).find((item) => item.id === member.taskID)
          if (task?.worktreeBranch && task.worktreePath === wt) preservedBranches.add(task.worktreeBranch)
        }
        const remaining = await listTeamBranches(repoRoot, team.id)
        for (const branch of remaining) {
          if (preservedBranches.has(branch)) continue
          await deleteBranch(repoRoot, branch).catch(() => {})
        }
      }
      const residualWorktrees = await this.existingWorktreePaths(team, { keptPaths, allMembers: true })
      const residualBranches = repoRoot ? await listTeamBranches(repoRoot, team.id) : []
      const residualWorktreeSet = new Set(residualWorktrees)
      const residualBranchSet = new Set(residualBranches)
      const cleaned = {
        worktrees: beforeWorktrees.filter((path) => !residualWorktreeSet.has(path)).length,
        branches: beforeBranches.filter((branch) => !residualBranchSet.has(branch)).length,
      }
      const retained = residualWorktrees.length > 0 || residualBranches.length > 0
      if (retained) {
        team.retainedWork = {
          worktrees: residualWorktrees,
          branches: residualBranches,
          lastCleanupAt: now(),
        }
      } else {
        team.retainedWork = undefined
      }
      await this.commit(team, "team.retained.cleaned", {
        type: "team.retained.cleaned",
        tone: retained ? "warning" : "success",
        text: retained
          ? `清理保留的工作树与分支：移除 ${cleaned.worktrees} 个工作树、${cleaned.branches} 个分支；仍残留 ${residualWorktrees.length} 个工作树、${residualBranches.length} 个分支`
          : `已清理保留的工作树与分支：移除 ${cleaned.worktrees} 个工作树、${cleaned.branches} 个分支`,
      })
      return {
        ok: true,
        team: this.publicTeam(team),
        cleaned,
        retained,
        message: retained ? "清理完成，但仍有保留的工作树或分支残留，请处理后重试" : "保留的工作树与分支已清理",
      }
    })
  }

  async deleteTeam(sessionID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (sessionID !== team.rootSessionID) {
        return { ok: false, error: "只有团队根会话可以删除团队记录" }
      }
      if (team.status !== "completed" && team.status !== "cancelled") {
        return { ok: false, error: "只有已完成或已取消的团队可以删除；运行中的团队请先取消" }
      }
      if (this.isParallel(team)) {
        const residualWorktrees = await this.existingWorktreePaths(team, { allMembers: true })
        const residualBranches = team.repoRoot ? await listTeamBranches(team.repoRoot, team.id) : []
        if (residualWorktrees.length > 0 || residualBranches.length > 0) {
          return { ok: false, error: "请先清理保留的工作树与分支，再删除团队记录" }
        }
      }
      let cleanupPending = false
      let cleanupWarning = ""
      try {
        await this.journal.deleteTeam(team.id)
      } catch (error) {
        const committedDelete = error?.code === "delete_cleanup_failed" || error?.details?.cleanupPending === true
        if (!committedDelete) {
          return { ok: false, error: error?.message || String(error) }
        }
        cleanupPending = true
        cleanupWarning = error?.message || String(error)
      }
      this.teams.delete(team.id)
      this.journalDiagnostics?.delete?.(team.id)
      this.journalDegraded?.delete?.(team.id)
      this.journalLegacy?.delete?.(team.id)
      try {
        await this.emitChanged({ rootSessionID: team.id, revision: 0, reason: "team.deleted" })
      } catch (error) {
        this.warn("emit team.deleted failed", error?.message || error)
      }
      if (cleanupPending) {
        return {
          ok: true,
          deleted: true,
          cleanupPending: true,
          teamID: team.id,
          rootSessionID: team.id,
          message: "团队已标记删除，清理将在后续自动重试",
          warning: cleanupWarning,
        }
      }
      return {
        ok: true,
        deleted: true,
        teamID: team.id,
        rootSessionID: team.id,
        message: "团队记录已删除",
      }
    })
  }

  async retryTask(sessionID, taskID) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      if (team.status === "cancelled" || team.status === "completed") return { ok: false, error: "团队已结束" }
      const task = team.tasks.find((item) => item.id === taskID)
      if (!task) return { ok: false, error: `未找到任务 ${taskID}` }
      if (task.status !== "blocked") return { ok: false, error: "只有 blocked 任务可以重试" }
      if (task.blockedKind === "merge_conflict") {
        const conflicts = task.conflictFiles || []
        const outside = conflicts.filter((p) => !pathInScopes(p, task.writeScopes))
        if (outside.length) {
          return {
            ok: false,
            error: `合并冲突文件超出任务 writeScopes（${outside.slice(0, 5).join("、")}）；请由负责人/人类人工处理后再重试`,
            team: this.publicTeam(team),
          }
        }
        task.status = task.ownerSessionID ? "rework" : "pending"
        task.retriedFromBlocked = true
        task.retryCount = (task.retryCount || 0) + 1
        task.blockedReason = undefined
        task.blockedKind = undefined
        task.blockedStage = undefined
        task.conflictFiles = undefined
        task.mergeConflict = { files: conflicts, integrationHead: team.integrationHead || team.baseCommit }
        task.reviewerSessionID = undefined
        task.reviewerMemberID = undefined
        if (task.ownerSessionID) {
          const member = team.members.find((item) => item.sessionID === task.ownerSessionID)
          if (member) {
            member.status = "idle"
            member.currentAction = "等待解决合并冲突"
            member.stallReminders = 0
            member.idleSince = undefined
          }
        }
        team.status = "active"
        this.bumpTask(team, task)
        await this.commit(team, "task.retried", { type: "task.retried", taskID, tone: "warning", text: `人类要求重试合并冲突任务 ${taskID}` })
        if (this.settings.autoDispatch) await this.dispatch(team)
        else await this.afterAllDone(team)
        return { ok: true, team: this.publicTeam(team), message: "已进入合并冲突返工；请按提示同步集成分支并解决冲突后重新提交" }
      }
      if (task.blockedStage === "review" && this.isParallel(team)) {
        await this.cleanupReviewWorktree(team, task)
        task.status = "review"
        task.retriedFromBlocked = true
        task.retryCount = (task.retryCount || 0) + 1
        task.blockedReason = undefined
        task.blockedKind = undefined
        task.blockedStage = undefined
        task.conflictFiles = undefined
        task.reviewerSessionID = undefined
        task.reviewerMemberID = undefined
        team.status = "active"
        this.bumpTask(team, task)
        await this.commit(team, "task.retried", { type: "task.retried", taskID, tone: "warning", text: `人类要求重新派发任务 ${taskID} 的独立审查` })
        if (this.settings.autoDispatch) await this.dispatch(team)
        else await this.afterAllDone(team)
        return { ok: true, team: this.publicTeam(team), message: "已重新派发独立审查" }
      }
      task.status = task.ownerSessionID ? "rework" : "pending"
      task.retriedFromBlocked = true
      task.retryCount = (task.retryCount || 0) + 1
      task.blockedReason = undefined
      task.blockedKind = undefined
      task.blockedStage = undefined
      task.conflictFiles = undefined
      task.reworkCount = 0
      task.lastReviewFeedback = []
      task.lastReviewSummary = ""
      task.reviewerSessionID = undefined
      if (task.ownerSessionID) {
        const member = team.members.find((item) => item.sessionID === task.ownerSessionID)
        if (member) {
          member.status = "idle"
          member.currentAction = "等待重试"
          member.stallReminders = 0
          member.idleSince = undefined
        }
      }
      team.status = "active"
      this.bumpTask(team, task)
      await this.commit(team, "task.retried", { type: "task.retried", taskID, tone: "warning", text: `人类要求重试任务 ${taskID}` })
      if (this.settings.autoDispatch) await this.dispatch(team)
      else await this.afterAllDone(team)
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  // ---------- Phase 1 task lifecycle (root-session human RPCs) ----------

  rootTeam(sessionID) {
    const team = this.teams.get(sessionID)
    if (team && team.rootSessionID === sessionID) return { team }
    const memberTeam = this.findTeamBySession(sessionID)
    return { error: memberTeam ? "只有团队根会话可以执行该操作" : "当前会话没有团队" }
  }

  revisionGuard(team, expectedRevision) {
    if (expectedRevision === undefined) return null
    if (Number(expectedRevision) !== team.revision) {
      return { ok: false, error: "状态已更新，请刷新后再试", conflict: true, team: this.publicTeam(team) }
    }
    return null
  }

  async resolveJournalRoot(sessionID, inputTeamID) {
    if (!nonEmptyString(sessionID)) return { ok: false, error: "sessionID 不能为空" }
    const requested = nonEmptyString(inputTeamID) ? String(inputTeamID).trim() : sessionID
    const loadedByTeamID = this.teams.get(requested)
    if (loadedByTeamID) {
      if (loadedByTeamID.rootSessionID !== sessionID) {
        return { ok: false, error: "只有团队根会话可以访问团队日志" }
      }
      return { ok: true, teamID: loadedByTeamID.id, team: loadedByTeamID }
    }
    const memberTeam = this.findTeamBySession(sessionID)
    if (memberTeam && memberTeam.rootSessionID !== sessionID) {
      return { ok: false, error: "只有团队根会话可以访问团队日志" }
    }
    if (requested !== sessionID) {
      // 团队 id 即根会话 id；未加载/隔离中的团队只允许用根会话自身访问。
      return { ok: false, error: "只有团队根会话可以访问团队日志" }
    }
    const info = await this.getSession(sessionID)
    if (!info) return { ok: false, error: "无法读取当前会话" }
    if (sessionParent(info)) return { ok: false, error: "只有团队根会话可以访问团队日志" }
    return { ok: true, teamID: sessionID, team: null }
  }

  async getTeamJournalStatus(sessionID, input = {}) {
    return this.exclusive(async () => {
      const target = await this.resolveJournalRoot(sessionID, input?.teamID)
      if (!target.ok) return target
      const status = await this.journal.getStatus(target.teamID)
      if (!status.exists) return { ok: false, error: `未找到团队「${target.teamID}」的日志` }
      const diagnostics = this.journalDiagnostics?.get(target.teamID) || []
      return {
        ok: true,
        status,
        degraded: Boolean(status.degraded || this.journalDegraded?.has(target.teamID)),
        diagnostics,
      }
    })
  }

  async rebuildTeamProjection(sessionID, input = {}) {
    return this.exclusive(async () => {
      const target = await this.resolveJournalRoot(sessionID, input?.teamID)
      if (!target.ok) return target
      let preStatus = null
      try {
        preStatus = await this.journal.getStatus(target.teamID)
      } catch {
        // status 读取失败交给 rebuildTeam 返回明确错误
      }
      if (preStatus && !preStatus.exists) {
        return { ok: false, error: `未找到团队「${target.teamID}」的日志`, status: preStatus }
      }
      let rebuilt
      try {
        rebuilt = await this.journal.rebuildTeam(target.teamID, { allowDataLoss: input?.allowDataLoss === true })
      } catch (error) {
        return { ok: false, error: error?.message || String(error) }
      }
      if (!rebuilt.ok) {
        let status = null
        try {
          status = await this.journal.getStatus(target.teamID)
        } catch {
          // ignore status read error
        }
        const diagnostics = [rebuilt.diagnostic, ...(rebuilt.issues || [])].filter(Boolean)
        return {
          ok: false,
          error: rebuilt.error || rebuilt.diagnostic?.message || "重建团队投影失败",
          degraded: rebuilt.degraded,
          dataLoss: rebuilt.dataLoss,
          seq: rebuilt.seq,
          status: status || undefined,
          diagnostics,
        }
      }
      if (rebuilt.deleted) {
        await this.syncState()
        return { ok: true, recovered: false, deleted: true, dataLoss: false, team: null, diagnostics: this.journalDiagnostics?.get(target.teamID) || [] }
      }
      // 已在 exclusive 内：直接 syncState（不会再次加锁/递归）。
      await this.syncState()
      let team = this.teams.get(target.teamID) || this.findTeamBySession(target.teamID) || null
      if (!team && rebuilt.team) {
        const normalized = this.normalizeStoredTeam(rebuilt.team)
        if (normalized) {
          this.teams.set(normalized.id, normalized)
          team = normalized
        }
      }
      const diagnostics = this.journalDiagnostics?.get(target.teamID) || []
      if (team) {
        try {
          await this.emitChanged({
            rootSessionID: team.id,
            revision: team.revision,
            reason: rebuilt.dataLoss ? "team.projection.rebuilt.data_loss" : "team.projection.rebuilt",
          })
        } catch (error) {
          this.warn("emit team.projection.rebuilt failed", error?.message || error)
        }
      }
      let status = null
      try {
        status = await this.journal.getStatus(target.teamID)
      } catch {
        // ignore status read error after successful rebuild
      }
      return {
        ok: true,
        recovered: rebuilt.rebuilt !== false,
        dataLoss: rebuilt.dataLoss === true,
        seq: rebuilt.seq,
        revision: team?.revision ?? rebuilt.revision,
        status: status || undefined,
        team: team ? this.publicTeam(team) : null,
        diagnostics,
      }
    })
  }

  prepareTeamForRetry(team) {
    if (team.status === "blocked" && !(this.isParallel(team) && team.integrationState === "apply_failed")) {
      team.status = "active"
    }
  }

  memberForSeat(team, task, seat) {
    const memberID = seat === "owner" ? task.authorMemberID : task.reviewerMemberID
    const sessionID = seat === "owner" ? task.ownerSessionID : task.reviewerSessionID
    return (
      (memberID && (team.members || []).find((member) => member.id === memberID)) ||
      (sessionID && (team.members || []).find((member) => member.sessionID === sessionID)) ||
      null
    )
  }

  async retireMember(member, reason, seat, team = null) {
    if (!member) return null
    if (team && member.sessionID) this.stopPendingMessagesForSession(team, member.sessionID, "收件人已退休")
    if (member.status === "done" || member.status === "cancelled") return member
    if (member.sessionID) {
      try {
        await this.ctx.session.interrupt({ sessionID: member.sessionID })
      } catch {
        // best effort
      }
    }
    member.status = "cancelled"
    member.retiredAt = now()
    member.retiredReason = trimText(reason, 500) || "成员已退休"
    if (seat) member.retiredSeat = seat
    member.currentAction = "已退休"
    return member
  }

  async retireSeat(team, task, seat, reason, moveHome = false) {
    const member = this.memberForSeat(team, task, seat)
    if (!member) return null
    const wasActive = member.status !== "done" && member.status !== "cancelled"
    await this.retireMember(member, reason, seat, team)
    if (moveHome && wasActive && member.sessionID && this.isParallel(team)) {
      await moveSessionSafely(this.ctx, member.sessionID, team.directory).catch(() => {})
    }
    return member
  }

  pushTaskHistory(task, field, entry, max = 50) {
    if (!Array.isArray(task[field])) task[field] = []
    task[field].push(entry)
    if (task[field].length > max) task[field].splice(0, task[field].length - max)
  }

  clearTaskBlockedFields(task) {
    task.blockedReason = undefined
    task.blockedKind = undefined
    task.blockedStage = undefined
    task.conflictFiles = undefined
  }

  auditPreview(value) {
    let text
    try {
      text = typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      text = String(value)
    }
    text = String(text ?? "")
    return text.length > 300 ? `${text.slice(0, 300)}…` : text
  }

  roleForOwner(team, role, reviewerRole) {
    const roleDef = roleOf(role)
    if (!roleDef) return `role 无效：${role || "(空)"}`
    if (!templateOf(team.template).roles.includes(role)) return `role「${role}」不属于模板 ${team.template}`
    if (!roleDef.canImplement) return `role「${role}」不能作为实现者`
    if (role === reviewerRole) return `违反独立性：实现者与审查者不能是同一角色（${role}）`
    return null
  }

  roleForReviewer(team, role, ownerRole) {
    const roleDef = roleOf(role)
    if (!roleDef) return `reviewerRole 无效：${role || "(空)"}`
    if (!templateOf(team.template).roles.includes(role)) return `reviewerRole「${role}」不属于模板 ${team.template}`
    if (!roleDef.canReview) return `reviewerRole「${role}」不能审查`
    if (role === ownerRole) return `违反独立性：实现者与审查者不能是同一角色（${role}）`
    return null
  }

  async pauseTeam(sessionID, input = {}) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      const conflict = this.revisionGuard(team, input.expectedRevision)
      if (conflict) return conflict
      if (team.status === "completed" || team.status === "cancelled") {
        return { ok: false, error: "团队已结束，不能暂停派发", team: this.publicTeam(team) }
      }
      if (team.dispatchPaused) {
        return { ok: true, team: this.publicTeam(team), message: "团队已处于暂停派发状态" }
      }
      team.dispatchPaused = true
      team.pausedAt = now()
      team.pauseReason = trimText(input.reason, 1000) || "人类暂停派发"
      await this.commit(team, "team.paused", {
        type: "team.paused",
        tone: "warning",
        text: `已暂停派发：${team.pauseReason}（在途成员继续工作，不启动新阶段）`,
      })
      return { ok: true, team: this.publicTeam(team), message: "团队已暂停派发；在途成员可继续提交，新阶段需恢复后派发。" }
    })
  }

  async resumeTeam(sessionID, input = {}) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      const conflict = this.revisionGuard(team, input.expectedRevision)
      if (conflict) return conflict
      if (team.status === "completed" || team.status === "cancelled") {
        return { ok: false, error: "团队已结束，不能恢复派发", team: this.publicTeam(team) }
      }
      if (!team.dispatchPaused) {
        return { ok: true, team: this.publicTeam(team), message: "团队当前没有暂停派发" }
      }
      team.dispatchPaused = false
      team.pausedAt = undefined
      team.pauseReason = undefined
      const resumeAt = now()
      for (const task of team.tasks || []) {
        if (task.status === "in_progress" || task.status === "rework") {
          const member = team.members.find((item) => item.sessionID === task.ownerSessionID)
          if (member && !member.retiredAt && member.status !== "cancelled") {
            member.idleSince = undefined
            member.promptedAt = resumeAt
            member.stallReminders = 0
          }
        } else if (task.status === "review") {
          const member = team.members.find((item) => item.sessionID === task.reviewerSessionID)
          if (member && !member.retiredAt && member.status !== "cancelled") {
            member.idleSince = undefined
            member.promptedAt = resumeAt
            member.stallReminders = 0
          }
        }
      }
      await this.commit(team, "team.resumed", {
        type: "team.resumed",
        tone: "success",
        text: "已恢复派发",
      })
      if (this.settings.autoDispatch && team.status === "active") {
        await this.dispatch(team)
        await this.afterAllDone(team)
      }
      return { ok: true, team: this.publicTeam(team), message: "团队已恢复派发" }
    })
  }

  async cancelTask(sessionID, input = {}) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      const conflict = this.revisionGuard(team, input.expectedRevision)
      if (conflict) return conflict
      if (team.status === "completed" || team.status === "cancelled") {
        return { ok: false, error: "团队已结束，不能取消任务", team: this.publicTeam(team) }
      }
      const task = (team.tasks || []).find((item) => item.id === input.taskID)
      if (!task) return { ok: false, error: `未找到任务 ${input.taskID}`, team: this.publicTeam(team) }
      if (task.status === "cancelled") {
        return { ok: true, team: this.publicTeam(team), message: `任务 ${task.id} 已取消` }
      }
      if (task.status === "done") {
        return {
          ok: false,
          error: "已完成任务不能取消；Phase 1 不支持重开已完成任务",
          team: this.publicTeam(team),
        }
      }
      const descendants = []
      const seen = new Set()
      const queue = [task.id]
      while (queue.length) {
        const current = queue.shift()
        for (const candidate of team.tasks) {
          if (seen.has(candidate.id) || candidate.id === task.id) continue
          if ((candidate.blockedBy || []).includes(current)) {
            seen.add(candidate.id)
            descendants.push(candidate)
            queue.push(candidate.id)
          }
        }
      }
      const doneDownstream = descendants.filter((item) => item.status === "done")
      if (doneDownstream.length) {
        return {
          ok: false,
          error: `任务 ${task.id} 存在已完成的下游任务（${doneDownstream.map((item) => item.id).join("、")}），不能取消上游任务`,
          team: this.publicTeam(team),
          affectedTaskIDs: doneDownstream.map((item) => item.id),
        }
      }
      const pendingDownstream = descendants.filter((item) => item.status !== "cancelled")
      if (pendingDownstream.length && input.cascade !== true) {
        return {
          ok: false,
          error: `任务 ${task.id} 存在下游依赖任务（${pendingDownstream.map((item) => item.id).join("、")}）；请传 cascade=true 一并取消`,
          team: this.publicTeam(team),
          affectedTaskIDs: [task.id, ...pendingDownstream.map((item) => item.id)],
        }
      }
      const toCancel = [task, ...pendingDownstream]
      const reasonText = trimText(input.reason, 1000) || "人类取消任务"
      const cancelledIDs = []
      for (const current of toCancel) {
        if (current.status === "done" || current.status === "cancelled") continue
        await this.retireSeat(team, current, "owner", "任务取消", false)
        await this.retireSeat(team, current, "reviewer", "任务取消", false)
        if (this.isParallel(team) && current.reviewWorktreePath) {
          await this.cleanupReviewWorktree(team, current)
        }
        current.status = "cancelled"
        current.cancelReason = reasonText
        current.cancelAt = now()
        current.mergeConflict = undefined
        this.clearTaskBlockedFields(current)
        cancelledIDs.push(current.id)
        this.bumpTask(team, current)
      }
      this.prepareTeamForRetry(team)
      await this.commit(team, "task.cancelled", {
        type: "task.cancelled",
        tone: "warning",
        taskID: task.id,
        text: `已取消任务 ${cancelledIDs.join("、")}：${reasonText}`,
      })
      if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
      await this.afterAllDone(team)
      return {
        ok: true,
        team: this.publicTeam(team),
        cancelledTaskIDs: cancelledIDs,
        message: `已取消任务 ${cancelledIDs.join("、")}`,
      }
    })
  }

  taskPatchValue(task, field, team) {
    if (field === "writeScopes") {
      const scopes = Array.isArray(task.writeScopes) ? task.writeScopes : []
      if (!this.isParallel(team) || !team.relativeDir) return [...scopes]
      const rel = normalizeScope(team.relativeDir)
      return scopes
        .map((scope) => {
          const normalized = normalizeScope(scope)
          if (normalized === rel) return ""
          return normalized.startsWith(`${rel}/`) ? normalized.slice(rel.length + 1) : normalized
        })
        .filter(Boolean)
    }
    if (field === "acceptanceCriteria" || field === "requiredEvidence" || field === "blockedBy") {
      return Array.isArray(task[field]) ? [...task[field]] : []
    }
    return task[field]
  }

  async editTask(sessionID, input = {}) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      const conflict = this.revisionGuard(team, input.expectedRevision)
      if (conflict) return conflict
      if (team.status === "completed" || team.status === "cancelled") {
        return { ok: false, error: "团队已结束，不能编辑任务", team: this.publicTeam(team) }
      }
      const task = (team.tasks || []).find((item) => item.id === input.taskID)
      if (!task) return { ok: false, error: `未找到任务 ${input.taskID}`, team: this.publicTeam(team) }
      const patch = input.patch
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, error: "patch 必须是对象", team: this.publicTeam(team) }
      }
      const allowed = new Set([
        "title",
        "description",
        "acceptanceCriteria",
        "requiredEvidence",
        "writeScopes",
        "role",
        "reviewerRole",
        "risk",
        "requiresApproval",
        "maxRetries",
        "blockedBy",
      ])
      const unknown = Object.keys(patch).filter((key) => !allowed.has(key))
      if (unknown.length) {
        return { ok: false, error: `不允许编辑字段：${unknown.join("、")}`, team: this.publicTeam(team) }
      }
      if (!isPristinePendingTask(task)) {
        return {
          ok: false,
          error: "只有尚未派发且无执行历史的 pending 任务可以编辑（请改派或取消后新建任务）",
          team: this.publicTeam(team),
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, "requiresApproval") && patch.requiresApproval === false) {
        const effectiveRisk = Object.prototype.hasOwnProperty.call(patch, "risk") ? patch.risk : task.risk
        if (effectiveRisk === "high") {
          return { ok: false, error: "高风险任务不能同时设置 requiresApproval=false", team: this.publicTeam(team) }
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, "maxRetries")) {
        if (!Number.isInteger(patch.maxRetries) || patch.maxRetries < 0 || patch.maxRetries > 5) {
          return { ok: false, error: "maxRetries 必须是 0-5 的整数", team: this.publicTeam(team) }
        }
      }
      try {
        const raw = { id: task.id, mode: task.mode }
        const effectiveRisk = Object.prototype.hasOwnProperty.call(patch, "risk") ? patch.risk : task.risk
        for (const field of allowed) {
          if (Object.prototype.hasOwnProperty.call(patch, field)) {
            raw[field] = patch[field]
          } else if (field === "requiresApproval" && effectiveRisk === "high") {
            // 既有 requiresApproval=false 不应在把 risk 调高时变成显式豁免。
            raw[field] = undefined
          } else {
            raw[field] = this.taskPatchValue(task, field, team)
          }
        }
        const template = templateOf(team.template)
        const draft = normalizeTaskDraft(raw, template, { ...this.settings, maxRetries: team.maxRetries }, 0).raw
        const scoped = this.normalizeScopesForTeam(team, { writeScopes: [...draft.writeScopes] }).writeScopes
        const candidateTasks = team.tasks.map((item) =>
          item.id === task.id
            ? { ...item, ...draft, writeScopes: scoped, status: item.status }
            : item,
        )
        validateDependencyGraph(candidateTasks)
        const before = {
          title: task.title,
          description: task.description,
          acceptanceCriteria: task.acceptanceCriteria,
          role: task.role,
          reviewerRole: task.reviewerRole,
          writeScopes: task.writeScopes,
          requiredEvidence: task.requiredEvidence,
          risk: task.risk,
          requiresApproval: task.requiresApproval,
          blockedBy: task.blockedBy,
          maxRetries: task.maxRetries,
        }
        const after = {
          title: draft.title,
          description: draft.description,
          acceptanceCriteria: draft.acceptanceCriteria,
          role: draft.role,
          reviewerRole: draft.reviewerRole,
          writeScopes: scoped,
          requiredEvidence: draft.requiredEvidence,
          risk: draft.risk,
          requiresApproval: draft.requiresApproval,
          blockedBy: draft.blockedBy,
          maxRetries: draft.maxRetries,
        }
        const changed = Object.keys(after).filter(
          (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
        )
        if (!changed.length) {
          return { ok: true, team: this.publicTeam(team), message: `任务 ${task.id} 没有变化` }
        }
        task.title = draft.title
        task.description = draft.description
        task.acceptanceCriteria = draft.acceptanceCriteria
        task.role = draft.role
        task.reviewerRole = draft.reviewerRole
        task.writeScopes = scoped
        task.requiredEvidence = draft.requiredEvidence
        task.risk = draft.risk
        task.requiresApproval = draft.requiresApproval
        task.maxRetries = draft.maxRetries
        task.blockedBy = draft.blockedBy
        if (draft.requiresApproval) {
          task.gateApproved = false
          task.gateApprovedAt = undefined
        } else {
          task.gateApproved = true
          task.gateApprovedAt = undefined
        }
        task.ownerRole = task.role
        this.pushTaskHistory(task, "editHistory", {
          id: uid("edt"),
          at: now(),
          reason: trimText(input.reason, 500) || undefined,
          changedFields: changed,
          changes: changed.map((field) => ({
            field,
            before: this.auditPreview(before[field]),
            after: this.auditPreview(after[field]),
          })),
        })
        this.bumpTask(team, task)
        await this.commit(team, "task.edited", {
          type: "task.edited",
          tone: "warning",
          taskID: task.id,
          role: task.role,
          text: `已编辑任务 ${task.id} 的字段：${changed.join("、")}`,
        })
        if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
        else await this.afterAllDone(team)
        return { ok: true, team: this.publicTeam(team), message: `任务 ${task.id} 已更新（${changed.join("、")}）` }
      } catch (error) {
        return { ok: false, error: error?.message || String(error), team: this.publicTeam(team) }
      }
    })
  }

  async reassignTask(sessionID, input = {}) {
    return this.exclusive(async () => {
      const found = this.rootTeam(sessionID)
      if (!found.team) return { ok: false, error: found.error }
      const team = found.team
      const conflict = this.revisionGuard(team, input.expectedRevision)
      if (conflict) return conflict
      if (team.status === "completed" || team.status === "cancelled") {
        return { ok: false, error: "团队已结束，不能改派任务", team: this.publicTeam(team) }
      }
      const task = (team.tasks || []).find((item) => item.id === input.taskID)
      if (!task) return { ok: false, error: `未找到任务 ${input.taskID}`, team: this.publicTeam(team) }
      const seat = input.seat
      if (seat !== "owner" && seat !== "reviewer") {
        return { ok: false, error: 'seat 必须是 "owner" 或 "reviewer"', team: this.publicTeam(team) }
      }
      if (task.status === "done" || task.status === "cancelled") {
        return {
          ok: false,
          error: "已完成或已取消任务不能改派；Phase 1 不支持重开",
          team: this.publicTeam(team),
        }
      }
      const roleProvided = input.role !== undefined && input.role !== null
      const requestedRole = roleProvided ? String(input.role).trim() : undefined
      const reasonText = trimText(input.reason, 500) || "任务改派"
      if (seat === "owner") {
        const newRole = roleProvided ? requestedRole : task.role
        if (roleProvided) {
          const roleError = this.roleForOwner(team, newRole, task.reviewerRole)
          if (roleError) return { ok: false, error: roleError, team: this.publicTeam(team) }
        }
        const newRequiredEvidence = roleProvided
          ? completeRequiredEvidence(task.requiredEvidence || [], newRole, task.mode)
          : task.requiredEvidence
        const noLiveOwner = task.status === "pending" && !task.ownerSessionID && !task.reviewerSessionID
        if (noLiveOwner) {
          const oldRole = task.role
          const newRound = (task.assignmentRound || 0) + 1
          task.role = newRole
          task.requiredEvidence = newRequiredEvidence
          task.ownerRole = newRole
          task.assignmentRound = newRound
          this.pushTaskHistory(task, "assignmentHistory", {
            id: uid("asg"),
            at: now(),
            seat: "owner",
            action: "role_updated",
            reason: reasonText,
            round: newRound,
            fromRole: oldRole,
            toRole: newRole,
            status: task.status,
          })
          this.prepareTeamForRetry(team)
          this.bumpTask(team, task)
          await this.commit(team, "task.reassigned", {
            type: "task.reassigned",
            tone: "warning",
            taskID: task.id,
            role: task.role,
            text: `改派任务 ${task.id} 的角色：${oldRole} → ${newRole}`,
          })
          if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
          else await this.afterAllDone(team)
          return { ok: true, team: this.publicTeam(team), message: `任务 ${task.id} 已更新为角色 ${newRole}` }
        }

        const parallel = this.isParallel(team)
        const oldWorktreePath = task.worktreePath
        const oldWorktreeExists = Boolean(oldWorktreePath && (await pathExists(oldWorktreePath)))
        let worktreeRemoved = !oldWorktreeExists
        if (parallel && oldWorktreeExists) {
          if (input.discardWip === true) {
            await removeWorktree(team.repoRoot, oldWorktreePath, await this.worktreeBase()).catch(() => {})
            worktreeRemoved = !(await pathExists(oldWorktreePath))
            if (!worktreeRemoved) {
              return {
                ok: false,
                error: `旧任务工作树清理失败：${oldWorktreePath}`,
                team: this.publicTeam(team),
              }
            }
          } else if (task.mode === "write" && !(await isWorktreeClean(oldWorktreePath))) {
            return {
              ok: false,
              error: "旧任务工作树存在未提交改动，请先提交/报告阻塞，或显式传 discardWip=true 丢弃未提交 WIP",
              team: this.publicTeam(team),
            }
          }
        }
        const newRound = (task.assignmentRound || 0) + 1
        let newWorktreePath
        let newWorktreeBranch
        let newWorktreeBaseHead
        if (parallel && task.mode === "write") {
          const teamRoot = await teamWorktreeRoot(await this.worktreeBase(), team.repoRoot, team.id)
          newWorktreePath = join(teamRoot, "tasks", `${task.id}-a${newRound}`)
          newWorktreeBranch = `agent-team/${team.id}/tasks/${task.id}-a${newRound}`
          newWorktreeBaseHead = team.integrationHead || team.baseCommit
        }
        const historyEntry = {
          id: uid("asg"),
          at: now(),
          seat: "owner",
          action: "reassigned",
          reason: reasonText,
          round: task.assignmentRound || 0,
          toRound: newRound,
          fromRole: task.role,
          toRole: newRole,
          fromSessionID: task.ownerSessionID,
          fromMemberID: task.authorMemberID,
          status: task.status,
          evidence: clone(task.evidence || []),
          submissionSummary: task.submissionSummary || "",
          submittedAt: task.submittedAt,
          headCommit: task.headCommit,
          changedFiles: Array.isArray(task.changedFiles) ? [...task.changedFiles] : undefined,
          worktreePath: oldWorktreePath,
          worktreeBranch: task.worktreeBranch,
          worktreeBaseHead: task.worktreeBaseHead,
          worktreeRemoved,
          reviewWorktreePath: task.reviewWorktreePath,
          discardedWip: input.discardWip === true,
        }
        await this.retireSeat(team, task, "owner", reasonText, true)
        await this.retireSeat(team, task, "reviewer", reasonText, true)
        if (parallel && task.reviewWorktreePath) await this.cleanupReviewWorktree(team, task)
        if (historyEntry.reviewWorktreePath) {
          historyEntry.reviewWorktreeRemoved = !(await pathExists(historyEntry.reviewWorktreePath))
        }

        task.assignmentRound = newRound
        task.role = newRole
        task.requiredEvidence = newRequiredEvidence
        task.evidence = []
        task.submissionSummary = ""
        task.submittedAt = undefined
        task.headCommit = undefined
        task.changedFiles = undefined
        task.mergeConflict = undefined
        this.clearTaskBlockedFields(task)
        task.reviewRound = 0
        task.startedAt = undefined
        task.completedAt = undefined
        task.cycleTimeMs = undefined
        task.firstPass = undefined
        task.ownerSessionID = undefined
        task.authorMemberID = undefined
        task.ownerRole = newRole
        task.reviewerSessionID = undefined
        task.reviewerMemberID = undefined
        task.status = "pending"
        task.attempts = 0
        if (parallel && task.mode === "write") {
          task.worktreePath = newWorktreePath
          task.worktreeBranch = newWorktreeBranch
          task.worktreeBaseHead = newWorktreeBaseHead
        } else {
          task.worktreePath = undefined
          task.worktreeBranch = undefined
          task.worktreeBaseHead = undefined
        }
        this.pushTaskHistory(task, "assignmentHistory", historyEntry)
        this.prepareTeamForRetry(team)
        this.bumpTask(team, task)
        await this.commit(team, "task.reassigned", {
          type: "task.reassigned",
          tone: "warning",
          taskID: task.id,
          role: task.role,
          text: `改派任务 ${task.id} 实现者：${historyEntry.fromRole} → ${newRole}（第 ${newRound} 轮）`,
        })
        if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
        else await this.afterAllDone(team)
        return {
          ok: true,
          team: this.publicTeam(team),
          message: `已改派任务 ${task.id} 的实现者，等待新会话派发（第 ${newRound} 轮）`,
        }
      }

      // reviewer
      const newReviewerRole = roleProvided ? requestedRole : task.reviewerRole
      if (roleProvided) {
        const roleError = this.roleForReviewer(team, newReviewerRole, task.role)
        if (roleError) return { ok: false, error: roleError, team: this.publicTeam(team) }
      }
      const inReview = task.status === "review"
      const blockedReview = task.status === "blocked" && task.blockedStage === "review"
      const historyEntry = {
        id: uid("asg"),
        at: now(),
        seat: "reviewer",
        action: "reassigned",
        reason: reasonText,
        fromRole: task.reviewerRole,
        toRole: newReviewerRole,
        fromSessionID: task.reviewerSessionID,
        fromMemberID: task.reviewerMemberID,
        status: task.status,
      }
      if (inReview || blockedReview) {
        await this.retireSeat(team, task, "reviewer", reasonText, true)
        if (this.isParallel(team) && task.reviewWorktreePath) await this.cleanupReviewWorktree(team, task)
        task.reviewerSessionID = undefined
        task.reviewerMemberID = undefined
        if (roleProvided) task.reviewerRole = newReviewerRole
        if (blockedReview) {
          task.status = "review"
          task.mergeConflict = undefined
          this.clearTaskBlockedFields(task)
        }
        this.pushTaskHistory(task, "assignmentHistory", historyEntry)
        this.prepareTeamForRetry(team)
        this.bumpTask(team, task)
        await this.commit(team, "task.reassigned", {
          type: "task.reassigned",
          tone: "warning",
          taskID: task.id,
          role: task.role,
          text: `改派任务 ${task.id} 审查者：${historyEntry.fromRole} → ${newReviewerRole}`,
        })
        if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
        else await this.afterAllDone(team)
        return { ok: true, team: this.publicTeam(team), message: `已改派任务 ${task.id} 的独立审查者` }
      }
      if (roleProvided) task.reviewerRole = newReviewerRole
      this.pushTaskHistory(task, "assignmentHistory", historyEntry)
      this.bumpTask(team, task)
      await this.commit(team, "task.reassigned", {
        type: "task.reassigned",
        tone: "warning",
        taskID: task.id,
        role: task.role,
        text: `任务 ${task.id} 更新审查角色：${historyEntry.fromRole} → ${newReviewerRole}`,
      })
      if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
      else await this.afterAllDone(team)
      return { ok: true, team: this.publicTeam(team), message: `任务 ${task.id} 审查角色已更新` }
    })
  }

  async dispatchNow(sessionID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.dispatchPaused) return { ok: false, error: "团队已暂停派发，请先恢复", team: this.publicTeam(team) }
      if (team.status !== "active") return { ok: false, error: "团队当前不需要派发" }
      await this.dispatch(team)
      await this.afterAllDone(team)
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async retryApply(sessionID, expectedRevision) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (expectedRevision !== undefined && Number(expectedRevision) !== team.revision) {
        return { ok: false, error: "状态已更新，请刷新后再重试", conflict: true, team: this.publicTeam(team) }
      }
      if (!this.isParallel(team)) return { ok: true, team: this.publicTeam(team), message: "当前团队不是并行写入模式，无需回写" }
      if (team.status === "cancelled" || team.status === "completed") return { ok: false, error: "团队已结束" }
      if (!team.tasks.length || !allTasksResolved(team)) {
        return { ok: false, error: "尚有任务未完成，不能回写主工作区" }
      }
      if (!hasDeliverable(team)) {
        return { ok: false, error: "没有可交付的已完成任务，不能回写主工作区" }
      }
      if (team.integrationState === "applied" && team.appliedHead === team.integrationHead) {
        return { ok: true, team: this.publicTeam(team), message: "主工作区已是回写后的状态" }
      }
      try {
        await this.ensureParallelIntegration(team)
      } catch (error) {
        team.integrationState = "apply_failed"
        team.applyError = error?.message || String(error)
        team.status = "blocked"
        await this.commit(team, "team.apply_failed")
        return { ok: false, error: team.applyError, team: this.publicTeam(team) }
      }
      const applied = await this.applyTeamIntegration(team)
      if (!applied) {
        team.status = "blocked"
        this.addActivity(team, { type: "team.apply_failed", tone: "danger", text: `回写主工作区失败：${team.applyError || "未知错误"}` })
        await this.commit(team, "team.apply_failed")
        return { ok: false, error: team.applyError || "回写主工作区失败", team: this.publicTeam(team) }
      }
      team.status = "integration_ready"
      this.addActivity(team, { type: "team.integration_ready", tone: "success", text: "主工作区回写成功，等待负责人集成并提交最终报告" })
      await this.commit(team, "team.integration_ready")
      await this.notifyLeadOnce(team, `integration:${team.integrationHead || "serial"}`, leadIntegrationPrompt(team))
      return { ok: true, team: this.publicTeam(team), message: "主工作区回写成功" }
    })
  }

  async nudgeLead(sessionID, reason) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话没有团队" }
      if (team.status === "integration_ready") {
        await this.safePrompt(team.rootSessionID, leadIntegrationPrompt(team))
        await this.commit(team, "lead.nudged", { type: "lead.nudged", text: "提醒负责人进行集成与最终汇总" })
      } else if (team.status === "blocked") {
        await this.safePrompt(team.rootSessionID, `智能体团队「${team.title}」当前有阻塞任务，请查看团队看板并处理：\n${team.tasks.filter((t) => t.status === "blocked").map((t) => `- ${t.id} ${t.title}：${t.blockedReason || "阻塞"}`).join("\n")}\nteamID=${team.id}`)
        await this.commit(team, "lead.nudged", { type: "lead.nudged", text: "提醒负责人处理阻塞任务" })
      } else {
        return { ok: false, error: "团队当前不需要提醒负责人" }
      }
      return { ok: true, team: this.publicTeam(team) }
    })
  }

  async getSettings() {
    return this.exclusive(async () => ({ ok: true, settings: clone(this.settings) }))
  }

  async setSettings(input) {
    return this.exclusive(async () => {
      const merged = { ...this.settings, ...(input || {}) }
      const wasAuto = this.settings.autoDispatch
      this.settings = this.sanitizeSettings(merged)
      await this.ctx.storage.set(SETTINGS_KEY, clone(this.settings))
      if (!wasAuto && this.settings.autoDispatch) {
        // 从手动派发切回自动派发时，把已批准且仍在执行的团队继续推进
        for (const team of this.teams.values()) {
          if (team.status !== "active" || team.planStatus !== "approved") continue
          try {
            await this.dispatch(team)
            await this.afterAllDone(team)
          } catch (error) {
            this.warn("settings auto dispatch failed", team.id, error?.message || error)
          }
        }
      }
      try {
        await this.emitChanged({ rootSessionID: "", revision: 0, reason: "settings" })
      } catch (error) {
        this.warn("emit settings changed failed", error?.message || error)
      }
      return { ok: true, settings: clone(this.settings) }
    })
  }

  async listTeams() {
    return this.exclusive(async () => {
      const list = []
      for (const team of this.teams.values()) {
        const terminal = team.status === "completed" || team.status === "cancelled"
        const tasks = Array.isArray(team.tasks) ? team.tasks : []
        const members = (Array.isArray(team.members) ? team.members : []).map((member) => {
          const entry = {
            id: member.id,
            role: member.role,
            phase: member.phase,
            status: member.status,
            taskID: member.taskID,
            sessionID: member.sessionID,
            createdAt: member.createdAt,
          }
          if (member.retiredAt !== undefined) entry.retiredAt = member.retiredAt
          if (member.retiredReason !== undefined) entry.retiredReason = member.retiredReason
          if (member.retiredSeat !== undefined) entry.retiredSeat = member.retiredSeat
          return entry
        })
        const pendingGates = tasks
          .filter(
            (task) =>
              task &&
              task.requiresApproval &&
              !task.gateApproved &&
              task.status !== "done" &&
              task.status !== "cancelled",
          )
          .map((task) => {
            const gate = { taskID: task.id, title: task.title }
            if (task.role) gate.role = task.role
            return gate
          })
        list.push({
          id: team.id,
          rootSessionID: team.rootSessionID,
          title: team.title,
          status: team.status,
          planStatus: team.planStatus,
          revision: team.revision,
          boardRevision: team.boardRevision,
          updatedAt: team.updatedAt,
          tasksTotal: team.tasks.length,
          tasksDone: team.tasks.filter((t) => t.status === "done").length,
          running: team.members.filter((m) => m.status === "running" || m.status === "waiting").length,
          members,
          needs: {
            awaitingPlan: !terminal && team.planStatus === "awaiting_approval",
            pendingGates,
            awaitingAcceptance: team.status === "awaiting_acceptance",
            blocked: !terminal && (team.status === "blocked" || tasks.some((task) => task?.status === "blocked")),
            dispatchPaused: team.dispatchPaused === true && !terminal,
          },
        })
      }
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      return { ok: true, teams: list, settings: clone(this.settings) }
    })
  }

  publicTeam(team) {
    const out = clone(team)
    const leadTotal = Number(team._liveLeadTokens) || 0
    const leadCost = Number(team._liveLeadCost) || 0
    delete out._liveLeadTokens
    delete out._liveLeadCost
    out.totalMemberTokens = out.members.reduce((sum, m) => sum + memberTokens(m), 0)
    out.leadTokenDelta = leadTotal
    out.leadCostDelta = leadCost
    out.totalTokens = out.totalMemberTokens + leadTotal
    out.leadTokens = (out.leadBaseline?.tokens || 0) + leadTotal
    out.leadCost = (out.leadBaseline?.cost || 0) + leadCost
    out.runningCount = out.members.filter((m) => m.status === "running" || m.status === "waiting").length
    out.activeTaskCount = out.tasks.filter((t) => ["in_progress", "review", "rework"].includes(t.status)).length
    return out
  }

  async snapshot(sessionID) {
    return this.exclusive(async () => {
      const teamMode = await this.readTeamMode(sessionID)
      const team = this.findTeamBySession(sessionID)
      if (!team) {
        return {
          ok: true,
          team: null,
          teamMode,
          settings: clone(this.settings),
          now: now(),
          templates: Object.values(TEMPLATES),
          roles: Object.values(ROLES).map((r) => ({ id: r.id, label: r.label, hat: r.hat, agent: r.agent, color: r.color })),
        }
      }
      try {
        const root = await this.getSession(team.rootSessionID)
        if (root) {
          team._liveLeadTokens = Math.max(0, sessionTokens(root) - (team.leadBaseline?.tokens || 0))
          team._liveLeadCost = Math.max(0, (Number(root.cost) || 0) - (team.leadBaseline?.cost || 0))
        }
      } catch {
        // ignore
      }
      const pub = this.publicTeam(team)
      return {
        ok: true,
        team: pub,
        teamMode,
        settings: clone(this.settings),
        now: now(),
        templates: Object.values(TEMPLATES),
        roles: Object.values(ROLES).map((r) => ({ id: r.id, label: r.label, hat: r.hat, agent: r.agent, color: r.color })),
      }
    })
  }

  // ---------- worker & reviewer tools ----------

  async sendMessage(sessionID, input = {}) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) throw new Error("当前会话不属于任何智能体团队")
      if (input?.teamID && input.teamID !== team.id) throw new Error("teamID 与当前会话所属团队不一致")
      if (team.status === "cancelled" || team.status === "completed") throw new Error("团队已结束，不能再发送消息")
      const isLead = sessionID === team.rootSessionID
      const senderMember = isLead ? null : this.findMemberBySession(team, sessionID)
      if (!isLead && !senderMember) throw new Error("当前会话不是该团队的负责人或成员")
      if (senderMember && (senderMember.status === "cancelled" || senderMember.retiredAt)) {
        throw new Error("当前成员会话已退休，不能再发送团队消息")
      }
      const rawTo = nonEmptyString(input?.to) ? String(input.to).trim() : "lead"
      let target
      if (rawTo === "lead") {
        target = { toSessionID: team.rootSessionID, toRole: "lead", toTaskID: undefined, toPhase: "lead", toSpec: "lead" }
      } else {
        const match = /^(owner|reviewer):([^:\s]+)$/.exec(rawTo)
        if (!match) throw new Error(`无效的 to 目标「${rawTo}」；只允许 lead、owner:<任务ID>、reviewer:<任务ID>`)
        const kind = match[1]
        const taskID = match[2]
        const task = team.tasks.find((item) => item.id === taskID)
        if (!task) throw new Error(`未找到任务 ${taskID}`)
        if (kind === "owner") {
          if (!task.ownerSessionID) throw new Error(`任务 ${taskID} 当前没有实现者`)
          target = {
            toSessionID: task.ownerSessionID,
            toRole: task.role,
            toTaskID: task.id,
            toPhase: "work",
            toSpec: rawTo,
          }
        } else {
          if (!task.reviewerSessionID) throw new Error(`任务 ${taskID} 当前没有独立审查者`)
          target = {
            toSessionID: task.reviewerSessionID,
            toRole: task.reviewerRole || "review",
            toTaskID: task.id,
            toPhase: "review",
            toSpec: rawTo,
          }
        }
      }
      if (target.toSessionID === sessionID) throw new Error("不能给自己发送消息")
      if (target.toSessionID !== team.rootSessionID) {
        const recipientError = this.messageRecipientError(team, target)
        if (recipientError) throw new Error(recipientError)
      }
      if (!isLead) {
        const sameTask = Boolean(target.toTaskID && senderMember.taskID === target.toTaskID)
        const toLead = target.toRole === "lead"
        if (!toLead && !sameTask) throw new Error("成员只能给负责人或同一任务的成员发送消息")
      }
      const text = typeof input?.text === "string" ? input.text.trim() : ""
      if (!text) throw new Error("消息内容 text 不能为空")
      if (text.length > 2000) throw new Error("消息内容最多 2000 字")
      const message = {
        id: uid("msg"),
        fromSessionID: sessionID,
        fromRole: isLead ? "lead" : senderMember.role,
        fromTaskID: isLead ? undefined : senderMember.taskID,
        fromPhase: isLead ? "lead" : senderMember.phase,
        toSessionID: target.toSessionID,
        toRole: target.toRole,
        toTaskID: target.toTaskID,
        toPhase: target.toPhase,
        text,
        createdAt: now(),
        attempts: 0,
        deliveredAt: undefined,
      }
      team.messages = Array.isArray(team.messages) ? team.messages : []
      team.messages.push(message)
      if (team.messages.length > MAX_MESSAGES) team.messages.splice(0, team.messages.length - MAX_MESSAGES)
      const fromLabel = participantLabel(message.fromRole, message.fromTaskID, message.fromPhase)
      const toLabel = participantLabel(message.toRole, message.toTaskID, message.toPhase)
      await this.commit(team, "team.message", {
        type: "team.message",
        tone: "info",
        taskID: message.toTaskID || message.fromTaskID,
        role: message.fromRole,
        sessionID,
        fromRole: message.fromRole,
        toRole: message.toRole,
        toSessionID: message.toSessionID,
        toTaskID: message.toTaskID,
        text: `${fromLabel} → ${toLabel}：${message.text.slice(0, 80)}`,
      })
      const delivered = await this.safePrompt(message.toSessionID, messagePromptText(team, message))
      message.attempts = (message.attempts || 0) + 1
      if (delivered) message.deliveredAt = now()
      await this.saveTeam(team, { reason: "team.message.delivery" })
      return {
        ok: true,
        messageID: message.id,
        delivered,
        to: target.toSpec,
        toSessionID: message.toSessionID,
        toRole: message.toRole,
        toTaskID: message.toTaskID,
        message: delivered ? "消息已发送并投递" : "消息已入队，稍后重试投递",
      }
    })
  }

  async submitResult(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) throw new Error("当前会话不属于任何智能体团队")
      const task = team.tasks.find((item) => item.id === input.taskID)
      if (!task) throw new Error(`未找到任务 ${input.taskID}`)
      if (input.teamID && input.teamID !== team.id) throw new Error("teamID 与当前会话所属团队不一致")
      if (task.ownerSessionID !== sessionID) throw new Error("只有该任务的实现者会话可以提交结果")
      if (!["in_progress", "rework"].includes(task.status)) throw new Error(`任务当前状态为 ${task.status}，不能提交结果`)
      const summary = trimText(input.summary, 6000)
      if (!summary) throw new Error("summary 不能为空")
      const sanitized = sanitizeEvidence(input.evidence, WORKER_EVIDENCE_KINDS, { defaultPassed: false })
      if (sanitized.error) throw new Error(sanitized.error)
      const evidence = sanitized.evidence
      const failed = evidence.filter((item) => item.status !== "passed")
      if (failed.length) {
        throw new Error(`有 ${failed.length} 条证据 status=failed；请修复后重新运行验证并只提交通过证据（或调用 team_report_blocker）`)
      }
      for (const kind of task.requiredEvidence) {
        if (!evidence.some((item) => item.kind === kind && item.status === "passed")) {
          throw new Error(`缺少必需证据类型「${kind}」；requiredEvidence=${task.requiredEvidence.join(",")}`)
        }
      }
      if (!evidence.some((item) => item.kind === "diff" || item.kind === "doc" || item.kind === "design" || item.paths?.length || item.commit)) {
        // 非强制；仅作为信息提示，不拒绝
      }
      if (this.isParallel(team)) {
        await this.ensureParallelIntegration(team)
        if (task.mode === "write") {
          if (!task.worktreePath || !task.worktreeBranch) throw new Error("任务工作树不存在，请调用 team_report_blocker")
          const committed = await commitTaskWorktree({
            repoRoot: team.repoRoot,
            worktreePath: task.worktreePath,
            branch: task.worktreeBranch,
            baseCommit: task.worktreeBaseHead,
            integrationHead: team.integrationHead,
            scopes: task.writeScopes,
            message: `agent-team ${team.id} task ${task.id}`,
          })
          const pre = await precheckMerge({
            repoRoot: team.repoRoot,
            integrationHead: team.integrationHead || team.baseCommit,
            taskHead: committed.headCommit,
          })
          if (!pre.clean) {
            throw new Error(
              `当前任务改动与团队集成分支冲突（${pre.conflictFiles.slice(0, 5).join("、")}）；请在任务工作树中把集成分支 ${team.integrationBranch}（${(team.integrationHead || team.baseCommit).slice(0, 12)}）合并进来、解决冲突并提交后再重新调用 team_submit_result`,
            )
          }
          task.headCommit = committed.headCommit
          task.changedFiles = committed.changedFiles
        } else {
          if (!task.worktreePath) await this.ensureTaskWorktreeFor(team, task)
          const snap = await readTaskSnapshot(task.worktreePath)
          task.headCommit = snap.headCommit
          task.changedFiles = []
        }
      }
      task.evidence = evidence
      task.submissionSummary = summary
      task.submittedAt = now()
      task.mergeConflict = undefined
      task.status = "review"
      task.reviewerSessionID = undefined
      task.reviewerMemberID = undefined
      const member = team.members.find((item) => item.sessionID === sessionID)
      if (member) {
        member.status = "idle"
        member.currentAction = "已提交结果，等待独立审查"
        member.idleSince = undefined
        member.stallReminders = 0
      }
      this.bumpTask(team, task)
      await this.commit(team, "task.submitted", {
        type: "task.submitted",
        taskID: task.id,
        role: task.role,
        text: `任务 ${task.id} 提交结果（${evidence.length} 条证据），进入独立审查`,
      })
      if (this.settings.autoDispatch) await this.dispatch(team)
      return { ok: true, accepted: true, taskID: task.id, next: "review", message: "结果与证据已接收，任务进入独立审查阶段。请结束本轮，不要重复提交。" }
    }).catch((error) => {
      throw error
    })
  }

  async reportBlocker(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) throw new Error("当前会话不属于任何智能体团队")
      const task = team.tasks.find((item) => item.id === input.taskID)
      if (!task) throw new Error(`未找到任务 ${input.taskID}`)
      if (input.teamID && input.teamID !== team.id) throw new Error("teamID 与当前会话所属团队不一致")
      const isOwner = task.ownerSessionID === sessionID
      const isReviewer = task.reviewerSessionID === sessionID
      if (!isOwner && !isReviewer) throw new Error("只有该任务的实现者或审查者可以报告阻塞")
      if (!["in_progress", "rework", "review"].includes(task.status)) throw new Error(`任务当前状态为 ${task.status}，不能报告阻塞`)
      const reason = trimText(input.reason, 2000)
      if (!reason) throw new Error("阻塞原因 reason 不能为空")
      const previousStage = task.status === "review" ? "review" : "work"
      task.status = "blocked"
      task.blockedReason = reason
      task.blockedKind = undefined
      task.blockedStage = previousStage
      task.conflictFiles = undefined
      const member = team.members.find((item) => item.sessionID === sessionID)
      if (member) {
        member.status = "blocked"
        member.currentAction = `阻塞：${reason.slice(0, 60)}`
      }
      team.metrics.blockedTasks = (team.metrics.blockedTasks || 0) + 1
      this.bumpTask(team, task)
      await this.commit(team, "task.blocked", {
        type: "task.blocked",
        tone: "danger",
        taskID: task.id,
        role: task.role,
        text: `任务 ${task.id} 阻塞：${reason}`,
      })
      await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id}（${task.title}）被报告阻塞：${reason}\n请查看团队看板；可让人类重试或追加任务。teamID=${team.id}`)
      if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
      await this.afterAllDone(team)
      return { ok: true, blocked: true, taskID: task.id, message: "阻塞已记录，负责人和人类可在团队面板处理。" }
    })
  }

  async recordVerdict(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) throw new Error("当前会话不属于任何智能体团队")
      const task = team.tasks.find((item) => item.id === input.taskID)
      if (!task) throw new Error(`未找到任务 ${input.taskID}`)
      if (input.teamID && input.teamID !== team.id) throw new Error("teamID 与当前会话所属团队不一致")
      if (task.status !== "review") throw new Error(`任务当前状态为 ${task.status}，不能记录审查结论`)
      if (!task.reviewerSessionID || task.reviewerSessionID !== sessionID) throw new Error("只有任务指定的独立审查者会话可以记录审查结论")
      const reviewerMember = this.findMemberBySession(team, sessionID)
      if (!reviewerMember || reviewerMember.role !== task.reviewerRole) throw new Error("审查者角色与任务要求不一致")
      if (reviewerMember.role === task.role) throw new Error("独立性约束：实现者不能审查自己的任务")
      const decision = input.decision
      if (decision !== "pass" && decision !== "fail") throw new Error("decision 必须是 pass 或 fail")
      const summary = trimText(input.summary, 6000)
      if (!summary) throw new Error("审查 summary 不能为空")
      const findings = uniqueStrings(input.findings, 30, 700)
      if (decision === "fail" && findings.length === 0) throw new Error("判 fail 时必须至少给出一条可执行的 findings")
      const sanitized = sanitizeEvidence(input.evidence, REVIEW_EVIDENCE_KINDS, { defaultPassed: false })
      if (sanitized.error) throw new Error(sanitized.error)
      const evidence = sanitized.evidence
      if (evidence.some((item) => item.status !== "passed")) throw new Error("审查证据不能包含 failed；发现问题请写在 findings 并判 fail")
      if (decision === "pass") {
        if (!evidence.some((item) => item.kind === "review")) throw new Error("判 pass 时必须至少提供一条 kind=review 的审查证据")
        for (const kind of task.requiredEvidence) {
          if (!task.evidence.some((item) => item.kind === kind && item.status === "passed")) {
            throw new Error(`实现者证据缺少必需类型「${kind}」，不能判 pass`)
          }
        }
      }
      if (this.isParallel(team) && task.reviewWorktreePath) {
        const head = await worktreeHead(task.reviewWorktreePath).catch(() => "")
        if (!head || head !== task.headCommit) {
          throw new Error("审查工作树已偏离冻结的审查提交（可能被修改或切换），请恢复后重新审查")
        }
        const clean = await isWorktreeClean(task.reviewWorktreePath).catch(() => false)
        if (!clean) {
          throw new Error("审查工作树已被修改，只读审查快照必须保持干净；请恢复或重新审查后再记录结论")
        }
      }
      const verdict = {
        id: uid("vd"),
        decision,
        summary,
        findings,
        evidence,
        at: now(),
        reviewerSessionID: sessionID,
        reviewerRole: task.reviewerRole,
      }
      task.verdicts = task.verdicts || []
      task.verdicts.push(verdict)
      if (reviewerMember) {
        reviewerMember.status = "done"
        reviewerMember.currentAction = decision === "pass" ? "审查通过" : "审查不通过，等待返工"
        reviewerMember.idleSince = undefined
      }
      const ownerMember = team.members.find((item) => item.sessionID === task.ownerSessionID)
      if (decision === "pass") {
        if (this.isParallel(team) && task.mode === "write") {
          await this.ensureParallelIntegration(team)
          const merged = await mergeIntoIntegration({
            repoRoot: team.repoRoot,
            integrationPath: team.integrationWorktreePath,
            integrationBranch: team.integrationBranch,
            taskHead: task.headCommit,
            message: `agent-team ${team.id}: merge task ${task.id} (${task.headCommit.slice(0, 12)})`,
          })
          await this.cleanupReviewWorktree(team, task)
          if (!merged.merged) {
            const conflict = Boolean(merged.conflict)
            const files = merged.conflictFiles || []
            task.reviewerSessionID = undefined
            task.reviewerMemberID = undefined
            await this.markTaskBlocked(team, task, {
              kind: conflict ? "merge_conflict" : "integration_error",
              stage: "merge",
              conflictFiles: files,
              reason: conflict
                ? `合并冲突：与集成分支在 ${files.slice(0, 5).join("、") || "未知文件"} 冲突`
                : `合并到集成分支失败：${merged.error || "未知错误"}`,
            })
            if (ownerMember) {
              ownerMember.status = "blocked"
              ownerMember.currentAction = conflict ? "合并冲突等待处理" : "集成分支合并失败"
            }
            await this.commit(team, "task.merge-blocked", {
              type: "task.blocked",
              tone: "danger",
              taskID: task.id,
              role: task.role,
              text: `任务 ${task.id} 审查通过但${conflict ? "合并冲突" : "合并失败"}：${task.blockedReason}`,
            })
            await this.notifyLeadOnce(team, `merge:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 审查通过，但${task.blockedReason}。teamID=${team.id}`)
            if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
            await this.afterAllDone(team)
            return {
              ok: true,
              taskID: task.id,
              decision,
              next: conflict ? "merge_conflict" : "integration_error",
              taskStatus: "blocked",
              message: conflict
                ? "审查结论已记录，但与集成分支合并冲突，任务已阻塞并通知负责人；请勿重复提交 verdict。"
                : "审查结论已记录，但合并到集成分支失败，任务已阻塞并通知负责人；请勿重复提交 verdict。",
            }
          }
          team.integrationHead = merged.head
        } else if (this.isParallel(team)) {
          await this.cleanupReviewWorktree(team, task)
        }
        const hadFail = task.verdicts.some((item) => item.decision === "fail") || task.reworkCount > 0
        task.status = "done"
        task.blockedKind = undefined
        task.blockedStage = undefined
        task.conflictFiles = undefined
        task.mergeConflict = undefined
        task.completedAt = now()
        task.cycleTimeMs = task.startedAt ? Math.max(0, task.completedAt - task.startedAt) : undefined
        task.firstPass = !hadFail && task.reworkCount === 0
        task.blockedReason = undefined
        if (ownerMember) {
          ownerMember.status = "done"
          ownerMember.currentAction = "任务完成"
          ownerMember.idleSince = undefined
        }
        team.metrics.tasksCompleted = team.tasks.filter((t) => t.status === "done").length
        if (task.firstPass) team.metrics.firstPassAccepted = (team.metrics.firstPassAccepted || 0) + 1
        if (task.retriedFromBlocked) {
          team.metrics.recoverySuccess = (team.metrics.recoverySuccess || 0) + 1
          task.retriedFromBlocked = false
        }
        this.bumpTask(team, task)
        await this.commit(team, "task.passed", {
          type: "task.passed",
          tone: "success",
          taskID: task.id,
          role: task.role,
          text: `任务 ${task.id} 独立审查通过${task.firstPass ? "（首次通过）" : ""}`,
        })
        if (this.settings.autoDispatch) await this.dispatch(team)
        await this.afterAllDone(team)
        return { ok: true, taskID: task.id, decision, next: "done", message: "审查通过，任务已完成。请结束本轮。" }
      }
      // fail
      task.reworkCount = (task.reworkCount || 0) + 1
      team.metrics.reworkRounds = (team.metrics.reworkRounds || 0) + 1
      task.lastReviewFeedback = findings
      task.lastReviewSummary = summary
      task.reviewerSessionID = undefined
      task.reviewerMemberID = undefined
      task.blockedKind = undefined
      task.blockedStage = undefined
      task.conflictFiles = undefined
      if (this.isParallel(team)) await this.cleanupReviewWorktree(team, task)
      const maxRetries = task.maxRetries ?? team.maxRetries
      const exhausted = task.reworkCount > maxRetries
      if (ownerMember) {
        ownerMember.status = exhausted ? "blocked" : "idle"
        ownerMember.currentAction = exhausted ? "返工次数耗尽" : "等待返工"
        ownerMember.idleSince = undefined
        ownerMember.stallReminders = 0
      }
      if (exhausted) {
        task.status = "blocked"
        task.blockedReason = `独立审查连续未通过，已达最大返工次数 ${maxRetries}`
        task.blockedKind = undefined
        task.blockedStage = "work"
        team.metrics.blockedTasks = (team.metrics.blockedTasks || 0) + 1
      } else {
        task.status = "rework"
        task.blockedReason = undefined
      }
      this.bumpTask(team, task)
      await this.commit(team, "task.failed-review", {
        type: "task.failed_review",
        tone: exhausted ? "danger" : "warning",
        taskID: task.id,
        role: task.role,
        text: exhausted
          ? `任务 ${task.id} 返工次数耗尽并阻塞：${summary}`
          : `任务 ${task.id} 审查未通过（第 ${task.reworkCount} 次返工）：${summary}`,
      })
      const nextStatus = task.status
      if (exhausted) {
        await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 连续审查未通过并阻塞：${summary}\n请查看看板并决定是否重试/追加任务。teamID=${team.id}`)
      }
      if (this.settings.autoDispatch && team.status === "active") await this.dispatch(team)
      await this.afterAllDone(team)
      return {
        ok: true,
        taskID: task.id,
        decision,
        next: nextStatus,
        message: exhausted ? "审查未通过，返工次数已耗尽，任务阻塞。" : "审查未通过，已退回实现者返工。",
      }
    })
  }

  async finalize(sessionID, input) {
    return this.exclusive(async () => {
      const team = this.teams.get(sessionID)
      if (!team) throw new Error("只有团队绑定的顶层负责人会话可以提交最终报告")
      if (team.planStatus !== "approved") throw new Error("计划尚未批准")
      if (team.status === "cancelled") throw new Error("团队已取消")
      if (team.status === "completed") throw new Error("团队已完成最终验收")
      if (!team.tasks.length || !allTasksResolved(team)) {
        throw new Error("尚有任务未完成，不能提交最终报告")
      }
      if (!hasDeliverable(team)) {
        throw new Error("没有可交付的已完成任务，不能提交最终报告")
      }
      if (this.isParallel(team) && (team.integrationState !== "applied" || team.appliedHead !== team.integrationHead)) {
        throw new Error("主工作区尚未成功回写团队改动，不能提交最终报告；请先处理回写失败并重试回写")
      }
      const summary = trimText(input.summary, 12000)
      if (!summary) throw new Error("最终报告 summary 不能为空")
      const acceptanceRaw = Array.isArray(input.acceptance) ? input.acceptance : []
      if (!acceptanceRaw.length) throw new Error("acceptance 至少需要一条验收标准映射")
      const acceptance = acceptanceRaw.map((item, index) => {
        if (!item || typeof item !== "object") throw new Error(`acceptance[${index}] 不是对象`)
        const criterion = trimText(item.criterion, 600)
        if (!criterion) throw new Error(`acceptance[${index}].criterion 不能为空`)
        const status = item.met === false || item.status === "not_met" ? "not_met" : "met"
        const taskIDs = uniqueStrings(item.taskIDs, 12, 40)
        for (const ref of taskIDs) {
          const referenced = team.tasks.find((task) => task.id === ref)
          if (!referenced) throw new Error(`acceptance[${index}].taskIDs 引用了不存在的任务「${ref}」`)
          if (referenced.status === "cancelled") {
            throw new Error(`acceptance[${index}].taskIDs 不能引用已取消任务「${ref}」`)
          }
        }
        return {
          criterion,
          status,
          evidence: trimText(item.evidence, 1600),
          taskIDs,
        }
      })
      if (acceptance.some((item) => item.status !== "met")) {
        throw new Error("存在未满足的验收标准（not_met）；请先修复并追加任务，不能提交最终验收")
      }
      team.finalReport = {
        summary,
        acceptance,
        residualRisks: uniqueStrings(input.residualRisks, 20, 700),
        changedFiles: uniqueStrings(input.changedFiles, 80, 300),
        submittedAt: now(),
        bySessionID: sessionID,
      }
      team.status = "awaiting_acceptance"
      await this.commit(team, "final.submitted", {
        type: "final.submitted",
        tone: "warning",
        text: "负责人提交最终报告，等待人类最终验收",
      })
      return { ok: true, team: this.publicTeam(team), message: "最终报告已提交，等待人类在团队面板/看板点击「接受交付」。" }
    })
  }

  async getStatus(sessionID) {
    return this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) return { ok: false, error: "当前会话不属于任何智能体团队" }
      return { ok: true, team: this.publicTeam(team), settings: clone(this.settings) }
    })
  }

  // ---------- orchestration ----------

  activeTaskCount(team) {
    return team.tasks.filter((task) => task.status === "in_progress" || task.status === "review").length
  }

  activeWriteTask(team) {
    return team.tasks.find((task) => task.status === "in_progress" && task.mode === "write")
  }

  handleForRole(role) {
    return roleOf(role) || ROLES.builder
  }

  modelForRole(roleId) {
    const role = roleOf(roleId)
    const configured = (role && this.settings.roleModels[roleId]) || (role && this.settings.roleModels[role.agent])
    return configured || undefined
  }

  permissionsForTask(task, isReviewer = false, team = null) {
    if (team && isSandboxEnabled(team.sandboxMode)) {
      return buildSandboxTaskPermissions({ task, isReviewer })
    }
    const rules = [{ action: "edit", resource: "*", effect: "deny" }]
    if (!isReviewer && task.mode === "write") {
      for (const scopeRaw of task.writeScopes || []) {
        const scope = String(scopeRaw).replace(/^\.\//, "").replace(/\/+$/, "")
        if (!scope) continue
        rules.push({ action: "edit", resource: scope, effect: "allow" })
        rules.push({ action: "edit", resource: `${scope}/**`, effect: "allow" })
      }
    }
    return rules
  }

  async resolveSandboxWritableScopes(task, workspacePath) {
    const rawScopes = Array.isArray(task?.writeScopes) ? task.writeScopes : []
    if (!rawScopes.length) throw new Error("写任务缺少 writeScopes，无法在沙箱内执行 team_exec")
    const root = await safeRealpath(workspacePath)
    const out = []
    const seen = new Set()
    for (const raw of rawScopes) {
      const text = String(raw ?? "").trim()
      if (!text) continue
      const abs = await canonicalizeForSandbox(isAbsolute(text) ? text : resolve(root, text))
      const rel = relative(root, abs)
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`writeScope 必须位于团队工作目录内且不能是根目录：${raw}`)
      }
      if (rel.split(/[\\/]+/).some((segment) => segment.toLowerCase() === ".git")) {
        throw new Error(`writeScope 不能包含 .git：${raw}`)
      }
      if (!seen.has(abs)) {
        seen.add(abs)
        out.push(abs)
      }
    }
    if (!out.length) throw new Error("写任务缺少有效 writeScopes，无法在沙箱内执行 team_exec")
    return out
  }

  async resolveSandboxGitInfo(team, task, cwd) {
    if (!this.isParallel(team)) throw new Error("sandboxGitWrites=narrow 目前仅支持并行写任务工作树；串行团队请设为 off")
    if (!task?.worktreeBranch) throw new Error("并行写任务缺少任务分支，无法启用 narrow git 写入")
    const expectedRef = `refs/heads/${task.worktreeBranch}`
    const gitDirRaw = await gitForSandbox(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"])
    const commonDirRaw = await gitForSandbox(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    let branchRaw = ""
    try {
      branchRaw = await gitForSandbox(cwd, ["symbolic-ref", "-q", "HEAD"])
    } catch {
      throw new Error(`任务工作树不在任务分支 ${task.worktreeBranch} 上（detached HEAD），无法启用 narrow git 写入`)
    }
    if (branchRaw !== expectedRef) {
      throw new Error(`任务工作树当前不在任务分支 ${task.worktreeBranch} 上（当前：${branchRaw || "detached HEAD"}），无法启用 narrow git 写入`)
    }
    const gitDir = await safeRealpath(gitDirRaw)
    const commonDir = await safeRealpath(commonDirRaw)
    const branchRef = join(commonDir, branchRaw)
    const reflogPath = join(commonDir, "logs", branchRaw)
    return {
      gitDir,
      commonDir,
      objectsDir: join(commonDir, "objects"),
      branchRef,
      reflogPath,
    }
  }

  async execTeamCommand(sessionID, input = {}, signal) {
    const plan = await this.exclusive(async () => {
      const team = this.findTeamBySession(sessionID)
      if (!team) throw new Error("当前会话不属于任何智能体团队")
      const member = this.findMemberBySession(team, sessionID)
      if (!member) throw new Error("只有团队成员会话可以调用 team_exec")
      if (team.status === "completed" || team.status === "cancelled") throw new Error("团队已结束，不能执行 team_exec")
      if (member.status === "cancelled" || member.retiredAt) throw new Error("成员已取消或退休，不能执行 team_exec")
      const task = (team.tasks || []).find((item) => item.id === member.taskID)
      if (!task) throw new Error("未找到成员绑定的任务")
      if (task.status === "cancelled") throw new Error("任务已取消，不能执行 team_exec")
      const phaseActive =
        member.phase === "review"
          ? task.status === "review" && task.reviewerSessionID === sessionID
          : ["in_progress", "rework"].includes(task.status) && task.ownerSessionID === sessionID
      if (!phaseActive) throw new Error("成员当前不在任务执行阶段，不能执行 team_exec")
      if (!isSandboxEnabled(team.sandboxMode)) throw new Error("当前团队未启用成员命令沙箱，team_exec 不可用")
      const readinessError = this.sandboxReadinessError(team)
      if (readinessError) throw new Error(readinessError)

      const command = typeof input?.command === "string" ? input.command : ""
      if (!command.trim()) throw new Error("command 不能为空")
      if (command.length > 20000) throw new Error("command 过长（最多 20000 字符）")
      const timeoutMs = Number.isInteger(input?.timeoutMs)
        ? Math.max(MIN_SANDBOX_TIMEOUT_MS, Math.min(MAX_SANDBOX_TIMEOUT_MS, input.timeoutMs))
        : DEFAULT_SANDBOX_TIMEOUT_MS
      const effectiveMode = resolveEffectiveSandboxMode(team.sandboxMode, { mode: task.mode, phase: member.phase })
      if (effectiveMode === "off") throw new Error("当前团队未启用成员命令沙箱，team_exec 不可用")
      const network = normalizeSandboxNetwork(team.sandboxNetwork)
      const gitWrites = normalizeSandboxGitWrites(team.sandboxGitWrites)

      let workspacePath = ""
      let cwd = ""
      let writableScopes
      let gitInfo
      if (this.isParallel(team)) {
        const candidate = member.phase === "review" ? task.reviewWorktreePath : task.worktreePath
        if (!candidate) {
          throw new Error(member.phase === "review" ? "审查工作树不存在，无法执行 team_exec" : "任务工作树不存在，无法执行 team_exec")
        }
        const st = await stat(candidate).catch(() => null)
        if (!st || !st.isDirectory()) throw new Error(`工作树目录不存在：${candidate}`)
        workspacePath = await safeRealpath(candidate)
        cwd = workspacePath
        if (gitWrites === "narrow" && effectiveMode === "workspace-write") {
          gitInfo = await this.resolveSandboxGitInfo(team, task, cwd)
        }
      } else {
        if (gitWrites === "narrow" && effectiveMode === "workspace-write") {
          throw new Error("sandboxGitWrites=narrow 目前仅支持并行写任务工作树；串行团队请将 sandboxGitWrites 设为 off")
        }
        const dir = team.directory
        if (!dir) throw new Error("团队工作目录不存在，无法执行 team_exec")
        const st = await stat(dir).catch(() => null)
        if (!st || !st.isDirectory()) throw new Error(`团队工作目录不存在：${dir}`)
        workspacePath = await safeRealpath(dir)
        cwd = workspacePath
        if (effectiveMode === "workspace-write") {
          writableScopes = await this.resolveSandboxWritableScopes(task, workspacePath)
        }
      }

      return {
        command,
        cwd,
        mode: effectiveMode,
        workspacePath,
        writableScopes,
        network,
        gitWrites,
        gitInfo,
        timeoutMs,
      }
    })

    const result = await runSandboxedCommand({
      command: plan.command,
      cwd: plan.cwd,
      mode: plan.mode,
      workspacePath: plan.workspacePath,
      writableScopes: plan.writableScopes,
      network: plan.network,
      gitWrites: plan.gitWrites,
      gitInfo: plan.gitInfo,
      timeoutMs: plan.timeoutMs,
      signal,
      opts: this.sandboxBackendDetectOptions(),
    })
    if (!result.ok) {
      const error = new Error(`${result.code}: ${result.error}`)
      error.code = result.code
      throw error
    }
    return {
      ok: true,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      backend: result.backend,
      mode: result.mode,
    }
  }

  async createMemberSession(team, task, roleId, isReviewer) {
    if (isSandboxEnabled(team.sandboxMode)) {
      const sandboxError = this.sandboxReadinessError(team)
      if (sandboxError) throw new Error(sandboxError)
    }
    const role = this.handleForRole(roleId)
    let model = this.modelForRole(roleId) || (role ? this.modelForRole(role.agent) : undefined)
    if (!model) {
      // 未配置角色模型时继承负责人会话的模型；否则新建成员会话可能没有可用模型而一直挂起。
      const rootInfo = await this.getSession(team.rootSessionID)
      if (rootInfo?.model) model = rootInfo.model
    }
    const members = team.members
    const existingCount = members.filter((m) => m.role === roleId).length
    const titlePrefix = isReviewer ? "审查" : "任务"
    const title = `[${team.title}] ${titlePrefix} ${task.id} · ${role?.label || roleId}${existingCount ? ` #${existingCount + 1}` : ""}`
    const targetDirectory = this.isParallel(team)
      ? (isReviewer ? task.reviewWorktreePath : task.worktreePath) || team.directory
      : team.directory
    const input = {
      parentID: team.rootSessionID,
      title: title.slice(0, 120),
      agent: role?.agent || "team-backend",
      location: { directory: targetDirectory },
      metadata: {
        agentTeam: {
          teamID: team.id,
          taskID: task.id,
          role: roleId,
          phase: isReviewer ? "review" : "work",
        },
      },
      permissions: this.permissionsForTask(task, isReviewer, team),
    }
    if (model) input.model = model
    let info = unwrap(await this.ctx.session.create(input))
    if (!info?.id) throw new Error("创建成员会话失败：未返回会话 ID")
    if (this.isParallel(team)) {
      const realTarget = await safeRealpath(targetDirectory)
      if (!this.ctx.session.move) throw new Error("当前 OpenCode 版本不支持 session.move，无法把成员会话迁移到工作树")
      await this.ctx.session.move({ sessionID: info.id, directory: realTarget, delivery: "queue" })
      const moved = await this.verifyMemberLocation(info.id, realTarget)
      if (!moved) throw new Error("成员会话迁移到工作树失败：location 校验不一致")
      info = (await this.getSession(info.id)) || info
    }
    return { info, role }
  }

  addMemberFromInfo(team, info, task, roleId, isReviewer) {
    const member = {
      id: uid("mem"),
      role: roleId,
      agent: this.handleForRole(roleId)?.agent,
      sessionID: info.id,
      taskID: task.id,
      phase: isReviewer ? "review" : "work",
      status: "running",
      currentAction: isReviewer ? `审查 ${task.id}` : `执行 ${task.id}`,
      tokens: sessionTokens(info),
      cost: Number(info.cost) || 0,
      createdAt: now(),
      lastSeenAt: now(),
      idleSince: undefined,
      stallReminders: 0,
      promptAttempts: 0,
    }
    if (isReviewer) {
      task.reviewerMemberID = member.id
      task.reviewerSessionID = info.id
      task.reviewerRole = roleId
    } else {
      task.authorMemberID = member.id
      task.ownerSessionID = info.id
      task.ownerRole = roleId
    }
    team.members.push(member)
    return member
  }

  async dispatch(team) {
    if (team.status !== "active" || team.planStatus !== "approved") return
    if (team.dispatchPaused) return
    const sandboxError = this.sandboxReadinessError(team)
    if (sandboxError) {
      let changed = false
      for (const task of team.tasks || []) {
        const needsSeat =
          task.status === "pending" ||
          task.status === "rework" ||
          (task.status === "review" && !task.reviewerSessionID)
        if (!needsSeat) continue
        await this.markTaskBlocked(team, task, {
          kind: "sandbox_unavailable",
          stage: task.status === "review" ? "review" : "work",
          reason: `沙箱不可用：${sandboxError}`,
        })
        changed = true
      }
      if (changed) {
        await this.commit(team, "task.blocked", {
          type: "task.blocked",
          tone: "danger",
          text: `沙箱不可用，相关任务已阻塞（fail-closed）：${sandboxError}`,
        })
        for (const task of team.tasks || []) {
          if (task.blockedKind !== "sandbox_unavailable") continue
          await this.notifyLeadOnce(
            team,
            `sandbox-unavailable:${task.id}:${task.revision}`,
            `智能体团队「${team.title}」的任务 ${task.id} 无法派发：${sandboxError}\n请检查 macOS sandbox-exec 与沙箱 hook 就绪状态后重试。teamID=${team.id}`,
          )
        }
      }
      await this.afterAllDone(team)
      return
    }
    if (this.isParallel(team)) {
      try {
        await this.ensureParallelIntegration(team)
      } catch (error) {
        team.status = "blocked"
        this.addActivity(team, { type: "team.blocked", tone: "danger", text: `并行写入准备失败：${error?.message || error}` })
        await this.commit(team, "team.blocked")
        return
      }
    }
    let changed = false
    let guard = 0
    const maxGuard = Math.max(100, team.tasks.length * 3 + 20)
    while (guard++ < maxGuard) {
      let picked = null
      const atCap = this.activeTaskCount(team) >= team.concurrency
      // 执行槽位（in_progress / review）达到并发上限后，不再启动新任务；
      // 但 review 任务本身已经占用槽位，必须允许把独立审查者派发出去，否则审查会互相饿死甚至死锁。
      if (!atCap) {
        // 1) rework first
        for (const task of team.tasks) {
          if (task.status !== "rework" || !task.ownerSessionID) continue
          if (!this.canDispatchTask(team, task)) continue
          picked = { task, kind: "rework" }
          break
        }
        // 2) pending
        if (!picked) {
          for (const task of team.tasks) {
            if (task.status !== "pending") continue
            if (!this.canDispatchTask(team, task)) continue
            picked = { task, kind: "start" }
            break
          }
        }
      }
      // 3) review（无论是否达到并发上限都要派发；review 任务已在 activeTaskCount 中占位，不会突破并发上限）
      if (!picked) {
        for (const task of team.tasks) {
          if (task.status !== "review" || task.reviewerSessionID) continue
          picked = { task, kind: "review" }
          break
        }
      }
      if (!picked) break
      const { task, kind } = picked
      const worktreeInfo = this.isParallel(team)
        ? {
            path: task.worktreePath,
            branch: task.worktreeBranch,
            baseHead: task.worktreeBaseHead,
            integrationBranch: team.integrationBranch,
            integrationHead: team.integrationHead,
          }
        : undefined
      if (kind === "rework") {
        if (this.isParallel(team)) {
          try {
            await this.ensureTaskWorktreeFor(team, task)
          } catch (error) {
            await this.markTaskBlocked(team, task, {
              kind: "worktree_error",
              stage: "work",
              reason: `准备工作树失败：${error?.message || error}`,
            })
            await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, role: task.role, text: `任务 ${task.id} 返工准备工作树失败：${task.blockedReason}` })
            await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 返工准备工作树失败：${task.blockedReason}。teamID=${team.id}`)
            changed = true
            continue
          }
        }
        task.startedAt = task.startedAt || now()
        task.status = "in_progress"
        task.reviewerSessionID = undefined
        task.reviewerMemberID = undefined
        const member = team.members.find((item) => item.sessionID === task.ownerSessionID)
        if (!member) {
          await this.markTaskBlocked(team, task, { stage: "work", reason: "找不到原实现者成员记录" })
          await this.saveTeam(team, { reason: "task.blocked" })
          changed = true
          continue
        }
        this.bumpTask(team, task)
        await this.saveTeam(team, { reason: "task.rework.prepared" })
        const text = workerPrompt(team, task, {
          reviewFeedback: task.lastReviewFeedback || [],
          reviewSummary: task.lastReviewSummary || "",
          mergeConflict: task.mergeConflict,
          worktree: worktreeInfo,
          sandbox: this.sandboxPromptOptions(team, task, "work"),
        })
        member.status = "running"
        member.currentAction = `返工 ${task.id}`
        member.promptedAt = now()
        member.idleSince = undefined
        member.stallReminders = 0
        member.promptAttempts = (member.promptAttempts || 0) + 1
        const ok = await this.safePrompt(member.sessionID, text)
        if (!ok) {
          await this.markTaskBlocked(team, task, { stage: "work", reason: "返工提示发送失败" })
          task.reviewerSessionID = undefined
          member.status = "error"
          member.currentAction = "返工提示发送失败"
        }
        await this.commit(team, "task.rework", {
          type: "task.rework",
          tone: "warning",
          taskID: task.id,
          role: task.role,
          text: `任务 ${task.id} 退回返工（第 ${task.reworkCount} 次）`,
        })
        changed = true
        continue
      }
      if (kind === "start") {
        const roleDef = roleOf(task.role)
        if (!roleDef) {
          await this.markTaskBlocked(team, task, { stage: "work", reason: `角色 ${task.role} 不存在` })
          await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, text: `任务 ${task.id} 派发失败：${task.blockedReason}` })
          changed = true
          continue
        }
        if (this.isParallel(team)) {
          try {
            await this.ensureTaskWorktreeFor(team, task)
          } catch (error) {
            await this.markTaskBlocked(team, task, {
              kind: "worktree_error",
              stage: "work",
              reason: `准备工作树失败：${error?.message || error}`,
            })
            await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, role: task.role, text: `任务 ${task.id} 派发失败：${task.blockedReason}` })
            await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 派发失败：${task.blockedReason}\n请查看团队看板。teamID=${team.id}`)
            changed = true
            continue
          }
        }
        let created
        try {
          created = await this.createMemberSession(team, task, task.role, false)
        } catch (error) {
          const sandboxFailure = String(error?.message || error).includes(SANDBOX_UNAVAILABLE_CODE)
          await this.markTaskBlocked(team, task, {
            kind: sandboxFailure ? "sandbox_unavailable" : "dispatch_error",
            stage: "work",
            reason: `创建成员会话失败：${error?.message || error}`,
          })
          await this.commit(team, "task.blocked", {
            type: "task.blocked",
            tone: "danger",
            taskID: task.id,
            role: task.role,
            text: `任务 ${task.id} 派发失败：${task.blockedReason}`,
          })
          await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 派发失败：${task.blockedReason}\n请查看团队看板。teamID=${team.id}`)
          changed = true
          continue
        }
        task.status = "in_progress"
        task.startedAt = now()
        task.attempts = (task.attempts || 0) + 1
        task.blockedReason = undefined
        task.blockedKind = undefined
        task.blockedStage = undefined
        task.conflictFiles = undefined
        const member = this.addMemberFromInfo(team, created.info, task, task.role, false)
        if (this.isParallel(team)) member.worktreePath = task.worktreePath
        member.startedAt = task.startedAt
        this.bumpTask(team, task)
        await this.commit(team, "task.dispatched", {
          type: "task.dispatched",
          taskID: task.id,
          role: task.role,
          sessionID: member.sessionID,
          text: `派发任务 ${task.id} 给${roleDef.label}（${task.title}）`,
        })
        const ok = await this.safePrompt(
          member.sessionID,
          workerPrompt(team, task, {
            worktree: this.isParallel(team)
              ? {
                  path: task.worktreePath,
                  branch: task.worktreeBranch,
                  baseHead: task.worktreeBaseHead,
                  integrationBranch: team.integrationBranch,
                  integrationHead: team.integrationHead,
                }
              : undefined,
            reviewFeedback: task.lastReviewFeedback || [],
            reviewSummary: task.lastReviewSummary || "",
            mergeConflict: task.mergeConflict,
            sandbox: this.sandboxPromptOptions(team, task, "work"),
          }),
        )
        member.promptedAt = now()
        member.promptAttempts = (member.promptAttempts || 0) + 1
        if (!ok) {
          await this.markTaskBlocked(team, task, { stage: "work", reason: "任务提示发送失败" })
          member.status = "error"
          member.currentAction = "提示发送失败"
          await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, text: `任务 ${task.id} 派发后提示失败` })
          await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 提示发送失败并阻塞。teamID=${team.id}`)
        }
        changed = true
        continue
      }
      if (kind === "review") {
        const reviewerRole = task.reviewerRole || "review"
        const reviewerDef = roleOf(reviewerRole)
        if (!reviewerDef || !reviewerDef.canReview || reviewerRole === task.role) {
          await this.markTaskBlocked(team, task, { kind: "review_error", stage: "review", reason: "缺少合法独立审查者角色" })
          await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, text: `任务 ${task.id} 审查派发失败：${task.blockedReason}` })
          changed = true
          continue
        }
        if (this.isParallel(team)) {
          try {
            await this.ensureReviewWorktreeFor(team, task)
          } catch (error) {
            await this.markTaskBlocked(team, task, {
              kind: "review_error",
              stage: "review",
              reason: `准备审查工作树失败：${error?.message || error}`,
            })
            await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, role: task.role, text: `任务 ${task.id} 审查派发失败：${task.blockedReason}` })
            await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 审查派发失败：${task.blockedReason}。teamID=${team.id}`)
            changed = true
            continue
          }
        }
        let created
        try {
          created = await this.createMemberSession(team, task, reviewerRole, true)
        } catch (error) {
          if (this.isParallel(team)) await this.cleanupReviewWorktree(team, task)
          const sandboxFailure = String(error?.message || error).includes(SANDBOX_UNAVAILABLE_CODE)
          await this.markTaskBlocked(team, task, {
            kind: sandboxFailure ? "sandbox_unavailable" : "review_error",
            stage: "review",
            reason: `创建审查会话失败：${error?.message || error}`,
          })
          await this.commit(team, "task.blocked", {
            type: "task.blocked",
            tone: "danger",
            taskID: task.id,
            role: task.role,
            text: `任务 ${task.id} 审查派发失败：${task.blockedReason}`,
          })
          await this.notifyLeadOnce(team, `block:${task.id}:${task.revision}`, `智能体团队「${team.title}」的任务 ${task.id} 审查派发失败：${task.blockedReason}。teamID=${team.id}`)
          changed = true
          continue
        }
        const member = this.addMemberFromInfo(team, created.info, task, reviewerRole, true)
        if (this.isParallel(team)) member.worktreePath = task.reviewWorktreePath
        this.bumpTask(team, task)
        await this.commit(team, "review.dispatched", {
          type: "review.dispatched",
          taskID: task.id,
          role: reviewerRole,
          sessionID: member.sessionID,
          text: `派发独立审查 ${task.id} 给${reviewerDef.label}`,
        })
        const ok = await this.safePrompt(
          member.sessionID,
          reviewerPrompt(team, task, { sandbox: this.sandboxPromptOptions(team, task, "review") }),
        )
        member.promptedAt = now()
        member.promptAttempts = (member.promptAttempts || 0) + 1
        if (!ok) {
          if (this.isParallel(team)) await this.cleanupReviewWorktree(team, task)
          await this.markTaskBlocked(team, task, { kind: "review_error", stage: "review", reason: "审查提示发送失败" })
          member.status = "error"
          member.currentAction = "提示发送失败"
          await this.commit(team, "task.blocked", { type: "task.blocked", tone: "danger", taskID: task.id, text: `任务 ${task.id} 审查提示失败` })
        }
        changed = true
        continue
      }
    }
    if (changed) {
      // 状态已在各分支提交；这里只确保最终派发后的整体状态一致
      await this.afterAllDone(team)
    }
  }

  async afterAllDone(team) {
    if (team.status === "cancelled" || team.status === "completed") return
    if (!team.tasks.length) return
    const resolved = allTasksResolved(team)
    const deliverable = hasDeliverable(team)
    if (resolved) {
      if (!deliverable) {
        if (team.status === "active") {
          const notifyKey = `no-deliverable:${team.revision}`
          team.status = "blocked"
          this.addActivity(team, {
            type: "team.no_deliverable",
            tone: "danger",
            text: "全部任务均已取消，没有可交付的已完成任务；团队进入阻塞，不能提交最终报告",
          })
          await this.commit(team, "team.no_deliverable")
          await this.notifyLeadOnce(
            team,
            notifyKey,
            `智能体团队「${team.title}」的全部任务均已取消，没有可交付的已完成任务（teamID=${team.id}）。`,
          )
        }
        return
      }
      if (team.status === "active" || team.status === "blocked") {
        if (this.isParallel(team)) {
          const applied = await this.applyTeamIntegration(team)
          if (!applied) {
            team.status = "blocked"
            this.addActivity(team, {
              type: "team.apply_failed",
              tone: "danger",
              text: `回写主工作区失败：${team.applyError || "未知错误"}`,
            })
            await this.commit(team, "team.apply_failed")
            await this.notifyLeadOnce(
              team,
              `apply_failed:${team.integrationHead || team.baseCommit}`,
              `智能体团队「${team.title}」的全部任务已通过审查，但回写主工作区失败：${team.applyError}\n请清理主工作区后重试回写（teamID=${team.id}）。`,
            )
            return
          }
        }
        team.status = "integration_ready"
        this.addActivity(team, { type: "team.integration_ready", tone: "success", text: "全部任务通过独立审查，等待负责人集成并提交最终报告" })
        await this.commit(team, "team.integration_ready")
        await this.notifyLeadOnce(team, `integration:${team.integrationHead || "serial"}`, leadIntegrationPrompt(team))
      }
      return
    }
    if (team.status !== "active" && !(this.isParallel(team) && team.status === "blocked" && team.integrationState === "apply_failed")) return
    if (team.status === "blocked" && this.isParallel(team) && team.integrationState === "apply_failed") return
    const blocked =
      team.tasks.some((task) => task.status === "blocked") ||
      team.tasks.some(
        (task) =>
          (task.status === "pending" || task.status === "rework") &&
          (task.blockedBy || []).some((dep) => {
            const dependency = team.tasks.find((item) => item.id === dep)
            return !dependency || dependency.status === "cancelled"
          }),
      )
    const active = team.tasks.some((task) => ["in_progress", "review"].includes(task.status))
    const runnable = team.tasks.some((task) => {
      if (task.status !== "pending" && task.status !== "rework") return false
      return this.canDispatchTask(team, task)
    })
    // 没有任何在途任务、也没有可继续派发的任务，但仍有阻塞任务/失效依赖时，团队进入 blocked
    if (blocked && !active && !runnable) {
      team.status = "blocked"
      this.addActivity(team, { type: "team.blocked", tone: "danger", text: "团队没有可继续派发的任务，等待负责人/人类处理阻塞" })
      await this.commit(team, "team.blocked")
    }
  }

  // ---------- events & reconciliation ----------

  extractEvent(event) {
    const data = event?.data ?? event?.properties ?? {}
    const type = event?.type || ""
    const sessionID =
      data.sessionID ||
      data.info?.sessionID ||
      data.info?.id ||
      data.session?.id ||
      data.session?.sessionID ||
      undefined
    return { type, data, sessionID }
  }

  async consumeEvents() {
    try {
      const iterable = this.ctx.event.subscribe({ signal: this.abort.signal })
      for await (const event of iterable) {
        if (this.disposed) break
        try {
          const { type, data, sessionID } = this.extractEvent(event)
          if (!sessionID) continue
          if (type === "session.deleted") {
            await this.handleSessionDeleted(sessionID)
            continue
          }
          await this.exclusive(async () => {
            const fresh = this.findTeamBySession(sessionID)
            if (!fresh) return
            const freshMember = fresh.members.find((m) => m.sessionID === sessionID)
            if (!freshMember) return
            if (freshMember.status === "cancelled" || freshMember.retiredAt) return
            if (fresh.status === "cancelled" || fresh.status === "completed") return
            const setStatus = async (status, reason) => {
              if (freshMember.status === status && freshMember.currentAction === reason) return
              freshMember.status = status
              if (reason) freshMember.currentAction = reason
              if (status === "running" || status === "waiting") freshMember.idleSince = undefined
              if (status === "idle") freshMember.idleSince = now()
              await this.saveTeam(fresh, { reason: "member.status" })
              await this.emit(fresh, "member.status")
            }
            if (type === "session.execution.started" || type === "session.execution.retry" || type === "session.retry.scheduled") {
              await setStatus("running")
            } else if (type === "session.status") {
              const status = data.status?.type || data.status
              if (status === "busy") await setStatus("running")
              else if (status === "retry") await setStatus("waiting")
              else if (status === "idle") await setStatus("idle")
            } else if (type === "session.idle" || type === "session.execution.succeeded") {
              if (freshMember.status === "running" || freshMember.status === "waiting") await setStatus("idle")
            } else if (type === "session.execution.failed" || type === "session.execution.interrupted") {
              const task = fresh.tasks.find((t) => t.id === freshMember.taskID)
              if (task) {
                const active = ["in_progress", "rework", "review"].includes(task.status)
                if (!active) return
                const isCurrentExecutor =
                  (task.status === "review" && task.reviewerSessionID === sessionID) ||
                  ((task.status === "in_progress" || task.status === "rework") && task.ownerSessionID === sessionID)
                if (!isCurrentExecutor) return
                const reason = type === "session.execution.interrupted" ? "成员会话被中断" : "成员会话执行失败"
                const failedStage = task.status === "review" ? "review" : "work"
                task.status = "blocked"
                task.blockedReason = reason
                task.blockedKind = undefined
                task.blockedStage = failedStage
                task.conflictFiles = undefined
                fresh.metrics.blockedTasks = (fresh.metrics.blockedTasks || 0) + 1
                freshMember.status = "error"
                freshMember.currentAction = reason
                this.bumpTask(fresh, task)
                this.addActivity(fresh, { type: "task.blocked", tone: "danger", taskID: task.id, role: task.role, text: `任务 ${task.id} ${reason}` })
                await this.commit(fresh, "task.blocked")
                await this.notifyLeadOnce(fresh, `block:${task.id}:${task.revision}`, `智能体团队「${fresh.title}」的任务 ${task.id} 已阻塞：${reason}。teamID=${fresh.id}`)
                if (this.settings.autoDispatch && fresh.status === "active") await this.dispatch(fresh)
                await this.afterAllDone(fresh)
              } else {
                await setStatus("error", type === "session.execution.interrupted" ? "已中断" : "执行失败")
              }
            }
          })
        } catch (error) {
          this.warn("event handling failed", error?.message || error)
        }
      }
    } catch (error) {
      if (!this.abort.signal.aborted) this.warn("event consumer stopped", error?.message || error)
    }
  }

  async handleSessionDeleted(sessionID) {
    await this.exclusive(async () => {
      const team = this.teams.get(sessionID)
      if (team) {
        if (team.status !== "cancelled" && team.status !== "completed") {
          team.status = "cancelled"
          team.cancelledReason = "根会话已删除"
          team.cancelledAt = now()
          for (const task of team.tasks) {
            if (["pending", "rework", "review", "in_progress"].includes(task.status)) {
              task.status = "cancelled"
              task.blockedReason = "根会话已删除"
              task.revision = (task.revision || 0) + 1
            }
          }
          team.boardRevision = (team.boardRevision || 0) + 1
          for (const member of team.members || []) {
            if (member.sessionID && !["done", "cancelled"].includes(member.status)) {
              member.status = "cancelled"
              try {
                await this.ctx.session.interrupt({ sessionID: member.sessionID })
              } catch {
                // best effort
              }
            }
          }
          if (this.isParallel(team)) {
            team.retainedWork = this.collectRetainedWork(team)
            this.addActivity(team, {
              type: "team.cancelled.retained",
              tone: "warning",
              text: `并行工作树与分支已保留（${team.retainedWork.worktrees.length} 个工作树，${team.retainedWork.branches.length} 个分支）`,
            })
          }
          await this.commit(team, "team.cancelled", { type: "team.cancelled", tone: "danger", text: "根会话已删除，团队取消" })
        }
        return
      }
      for (const candidate of this.teams.values()) {
        const member = candidate.members.find((m) => m.sessionID === sessionID)
        if (!member) continue
        if (member.status === "cancelled" || member.retiredAt) return
        if (candidate.status === "cancelled" || candidate.status === "completed") continue
        const task = candidate.tasks.find((t) => t.id === member.taskID)
        if (task) {
          const active = ["in_progress", "rework", "review"].includes(task.status)
          if (!active) return
          const isCurrentExecutor =
            (task.status === "review" && task.reviewerSessionID === sessionID) ||
            ((task.status === "in_progress" || task.status === "rework") && task.ownerSessionID === sessionID)
          if (!isCurrentExecutor) return
          member.status = "error"
          member.currentAction = "成员会话已删除"
          const deletedStage = task.status === "review" ? "review" : "work"
          task.status = "blocked"
          task.blockedReason = "成员会话已删除"
          task.blockedKind = undefined
          task.blockedStage = deletedStage
          task.conflictFiles = undefined
          candidate.metrics.blockedTasks = (candidate.metrics.blockedTasks || 0) + 1
          this.bumpTask(candidate, task)
          this.addActivity(candidate, { type: "task.blocked", tone: "danger", taskID: task.id, text: `任务 ${task.id} 阻塞：成员会话已删除` })
          await this.commit(candidate, "task.blocked")
          if (this.settings.autoDispatch && candidate.status === "active") await this.dispatch(candidate)
          await this.afterAllDone(candidate)
          return
        }
        member.status = "error"
        member.currentAction = "成员会话已删除"
        await this.commit(candidate, "member.deleted")
        return
      }
    })
  }

  async reconcileAll() {
    if (this.disposed) return
    const ids = await this.exclusive(async () => [...this.teams.keys()])
    for (const id of ids) {
      if (this.disposed) return
      try {
        await this.reconcileTeam(id)
      } catch (error) {
        this.warn("reconcile team failed", id, error?.message || error)
      }
    }
  }

  async reconcileTeam(teamID) {
    // 读取状态在锁内完成；网络请求尽量短
    const activeSessionIDs = await this.exclusive(async () => {
      const team = this.teams.get(teamID)
      if (!team) return null
      if (team.status === "cancelled" || team.status === "completed") {
        if (Array.isArray(team.leadOutbox) && team.leadOutbox.length) {
          team.leadOutbox = []
          await this.saveTeam(team, { reason: "lead.outbox.cleared" })
        }
        return []
      }
      await this.flushLeadOutbox(team)
      await this.flushTeamMessages(team)
      if (team.tasks.length && allTasksResolved(team)) {
        const needsCompletion =
          hasDeliverable(team)
            ? team.integrationState !== "applied" || team.status === "active" || team.status === "blocked"
            : team.status === "active"
        if (needsCompletion) await this.afterAllDone(team)
      }
      return team.members
        .filter((m) => m.sessionID && !m.retiredAt && !["done", "error", "blocked", "cancelled"].includes(m.status))
        .map((m) => m.sessionID)
    })
    if (!activeSessionIDs || !activeSessionIDs.length) return
    const snapshots = new Map()
    for (const sessionID of activeSessionIDs) {
      const info = await this.getSession(sessionID)
      if (info) snapshots.set(sessionID, info)
    }
    if (!snapshots.size) return
    await this.exclusive(async () => {
      const fresh = this.teams.get(teamID)
      if (!fresh) return
      let dirty = false
      let telemetryDirty = false
      for (const [sessionID, info] of snapshots) {
        const member = fresh.members.find((m) => m.sessionID === sessionID)
        if (!member) continue
        const tokens = sessionTokens(info)
        const cost = Number(info.cost) || 0
        if (tokens !== member.tokens || cost !== member.cost) {
          member.tokens = tokens
          member.cost = cost
          telemetryDirty = true
        }
        member.lastSeenAt = now()
        if (member.retiredAt || ["done", "error", "blocked", "cancelled"].includes(member.status)) continue
        const task = fresh.tasks.find((t) => t.id === member.taskID)
        if (!task) continue
        const phaseActive =
          (member.phase === "review" && task.status === "review" && task.reviewerSessionID === sessionID) ||
          (member.phase !== "review" && ["in_progress", "rework"].includes(task.status) && task.ownerSessionID === sessionID)
        if (!phaseActive) {
          if (task.status === "done" && member.status !== "done") {
            member.status = "done"
            dirty = true
          }
          continue
        }
        const busy = sessionBusy(info)
        const nowTs = now()
        if (fresh.dispatchPaused) {
          // 暂停只阻止派发新阶段：仍保留成员状态更新，但跳过静置提醒和静置自动阻塞。
          if (busy) {
            if (member.status !== "running") {
              member.status = "running"
              dirty = true
            }
            member.idleSince = undefined
          } else if (member.status === "running" || member.status === "waiting") {
            member.status = "idle"
            member.idleSince = nowTs
            dirty = true
          } else if (!member.idleSince) {
            member.idleSince = nowTs
            dirty = true
          }
          continue
        }
        if (busy) {
          if (member.status !== "running") {
            member.status = "running"
            dirty = true
          }
          member.idleSince = undefined
          continue
        }
        // 非 busy：利用事件之外的兜底策略处理“会话结束但未提交”的成员
        if (member.status === "running" || member.status === "waiting") {
          member.status = "idle"
          member.idleSince = nowTs
          dirty = true
        }
        const since = member.idleSince || member.promptedAt || nowTs
        if (nowTs - since < 9000) continue
        if ((member.stallReminders || 0) === 0) {
          member.stallReminders = 1
          member.idleSince = nowTs
          member.status = "running"
          member.promptedAt = nowTs
          member.promptAttempts = (member.promptAttempts || 0) + 1
          const text = reminderPrompt(fresh, task, member.phase === "review" ? "review" : "work")
          this.addActivity(fresh, {
            type: "member.reminder",
            tone: "warning",
            taskID: task.id,
            role: member.role,
            text: `任务 ${task.id} 的${member.phase === "review" ? "审查者" : "实现者"}会话结束但未提交，发送一次提醒`,
          })
          await this.saveTeam(fresh, { reason: "member.reminder" })
          await this.emit(fresh, "member.reminder")
          await this.safePrompt(sessionID, text)
          dirty = false
          telemetryDirty = false
        } else {
          task.status = "blocked"
          task.blockedReason = member.phase === "review" ? "审查者会话结束但未给出审查结论" : "实现者会话结束但未提交结果"
          task.blockedKind = undefined
          task.blockedStage = member.phase === "review" ? "review" : "work"
          task.conflictFiles = undefined
          member.status = "blocked"
          member.currentAction = task.blockedReason
          fresh.metrics.blockedTasks = (fresh.metrics.blockedTasks || 0) + 1
          this.bumpTask(fresh, task)
          this.addActivity(fresh, { type: "task.blocked", tone: "danger", taskID: task.id, role: task.role, text: `任务 ${task.id} 阻塞：${task.blockedReason}` })
          await this.saveTeam(fresh, { reason: "task.blocked" })
          await this.emit(fresh, "task.blocked")
          await this.notifyLeadOnce(fresh, `block:${task.id}:${task.revision}`, `智能体团队「${fresh.title}」的任务 ${task.id} 已阻塞：${task.blockedReason}。teamID=${fresh.id}`)
          await this.afterAllDone(fresh)
          dirty = false
          telemetryDirty = false
        }
      }
      if (dirty) {
        fresh.updatedAt = now()
        fresh.revision = (fresh.revision || 0) + 1
        await this.saveTeam(fresh, { reason: "member.updated" })
        await this.emit(fresh, "member.updated")
      } else if (telemetryDirty) {
        // 仅 member.tokens/cost/lastSeenAt 等遥测变化：只刷新投影缓存，不追加事件、不递增 revision。
        await this.saveTeam(fresh, { telemetryOnly: true })
      }
    })
  }
}
