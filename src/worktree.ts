import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat } from "node:fs/promises"
import { existsSync, lstatSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const GIT_TIMEOUT_MS = 90_000
const MAX_OUTPUT = 32 * 1024 * 1024

const BASE_CONFIG = [
  "core.hooksPath=/dev/null",
  "commit.gpgSign=false",
  "tag.gpgSign=false",
  "gc.auto=0",
  "maintenance.auto=0",
  "core.fsmonitor=false",
  "submodule.recurse=false",
  "branch.autoSetupMerge=false",
  "branch.autoSetupRebase=never",
  "worktree.guessRemote=false",
  "user.name=OpenCode Agent Team",
  "user.email=agent-team@opencode.local",
  "core.editor=true",
  "sequence.editor=true",
  "merge.conflictStyle=merge",
  "diff.renames=false",
  "color.ui=false",
]

function baseEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key]
  }
  env.GIT_CONFIG_NOSYSTEM = "1"
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_PAGER = "cat"
  env.PAGER = "cat"
  env.GIT_EDITOR = "true"
  env.GIT_SEQUENCE_EDITOR = "true"
  env.GIT_MERGE_AUTOEDIT = "no"
  env.LC_ALL = "C"
  return env
}

function posixPath(p) {
  return String(p || "").split(sep).join("/")
}

function sha256(text) {
  return createHash("sha256").update(String(text)).digest("hex")
}

function randomId() {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

function parseNul(text) {
  const parts = String(text || "").split("\0")
  while (parts.length && parts[parts.length - 1] === "") parts.pop()
  return parts
}

function errorText(error) {
  return error?.message || String(error)
}

async function execGit(cwd, args, opts = {}) {
  const cfg = [...BASE_CONFIG, ...(opts.config || [])]
  const fullArgs = []
  for (const item of cfg) fullArgs.push("-c", item)
  fullArgs.push("--no-pager", ...args)
  const env = { ...baseEnv(), ...(opts.env || {}) }
  if (opts.readOnly) env.GIT_OPTIONAL_LOCKS = "0"
  const timeout = Number(opts.timeout) || GIT_TIMEOUT_MS
  return await new Promise((resolvePromise) => {
    let child
    try {
      child = spawn("git", fullArgs, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      resolvePromise({ ok: false, code: -1, stdout: "", stderr: errorText(error) })
      return
    }
    const out = []
    const err = []
    let outSize = 0
    let errSize = 0
    let settled = false
    let timedOut = false
    const killGroup = (signal) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        // ignore
      }
    }
    const finish = (code, extra = "") => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resolvePromise({
        ok: code === 0 && !timedOut,
        code: timedOut ? 124 : code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: `${Buffer.concat(err).toString("utf8")}${extra}`,
        timedOut,
      })
    }
    let killTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      killGroup("SIGTERM")
      killTimer = setTimeout(() => killGroup("SIGKILL"), 2000)
      killTimer.unref?.()
    }, timeout)
    timer.unref?.()
    child.stdout.on("data", (chunk) => {
      if (outSize >= MAX_OUTPUT) return
      const buf = Buffer.from(chunk)
      if (outSize + buf.length > MAX_OUTPUT) out.push(buf.subarray(0, MAX_OUTPUT - outSize))
      else out.push(buf)
      outSize += buf.length
    })
    child.stderr.on("data", (chunk) => {
      if (errSize >= MAX_OUTPUT) return
      const buf = Buffer.from(chunk)
      if (errSize + buf.length > MAX_OUTPUT) err.push(buf.subarray(0, MAX_OUTPUT - errSize))
      else err.push(buf)
      errSize += buf.length
    })
    child.on("error", (error) => finish(-1, errorText(error)))
    child.on("close", (code) => finish(code ?? 1))
    if (opts.input !== undefined) {
      child.stdin.end(opts.input)
    } else {
      child.stdin.end()
    }
  })
}

async function gitOk(cwd, args, opts = {}) {
  const result = await execGit(cwd, args, opts)
  if (!result.ok) {
    const message = result.timedOut
      ? `git ${args[0] || ""} 超时`
      : (result.stderr || result.stdout || `git ${args[0] || ""} 失败`).trim()
    throw new Error(message)
  }
  return result.stdout
}

async function gitTrim(cwd, args, opts = {}) {
  return (await gitOk(cwd, args, opts)).trim()
}

export function defaultWorktreeRoot() {
  const base = join(homedir(), ".local", "share", "opencode", "agent-team-worktrees")
  return base
}

export async function resolveWorktreeRoot(override) {
  const base = override || defaultWorktreeRoot()
  await mkdir(base, { recursive: true })
  try {
    return await realpath(base)
  } catch {
    return resolve(base)
  }
}

export async function teamWorktreeRoot(baseRoot, repoRoot, teamId) {
  const repoKey = sha256(posixPath(await safeRealpath(repoRoot))).slice(0, 16)
  const safeTeam = String(teamId || "team").replace(/[^a-zA-Z0-9_-]/g, "_")
  const dir = join(baseRoot, repoKey, safeTeam)
  await mkdir(dir, { recursive: true })
  return dir
}

async function safeRealpath(p) {
  try {
    return await realpath(p)
  } catch {
    return resolve(p)
  }
}

async function pathExists(p) {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

async function lstatSafe(p) {
  try {
    return await lstat(p)
  } catch {
    return null
  }
}

export async function gitPathAbsolute(cwd, name) {
  const out = await gitTrim(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name], { readOnly: true })
  return out
}

async function gitObjectFormat(cwd) {
  const out = await gitTrim(cwd, ["rev-parse", "--show-object-format"], { readOnly: true }).catch(() => "sha1")
  return out === "sha256" ? "sha256" : "sha1"
}

function oidRegex(format) {
  return format === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/
}

async function inProgressState(cwd) {
  const names = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"]
  const found = []
  for (const name of names) {
    const p = await gitPathAbsolute(cwd, name).catch(() => "")
    if (p && existsSync(p)) found.push(name)
  }
  return found
}

export async function getGitVersion() {
  const result = await execGit(process.cwd(), ["--version"], { readOnly: true })
  if (!result.ok) return null
  const match = result.stdout.match(/(\d+)\.(\d+)/)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), text: result.stdout.trim() }
}

export async function preflightParallelWrites(directory) {
  const version = await getGitVersion()
  if (!version) throw new Error("并行写入不可用：未找到可用的 git 命令")
  if (version.major < 2 || (version.major === 2 && version.minor < 38)) {
    throw new Error(`并行写入需要 Git >= 2.38（当前 ${version.text || `${version.major}.${version.minor}`}）`)
  }
  if (!directory) throw new Error("并行写入需要团队工作目录")
  let realDir
  try {
    realDir = await realpath(directory)
    const st = await stat(realDir)
    if (!st.isDirectory()) throw new Error("not a directory")
  } catch {
    throw new Error(`并行写入不可用：工作目录不存在或不可访问（${directory}）`)
  }
  const inside = await execGit(realDir, ["rev-parse", "--is-inside-work-tree"], { readOnly: true })
  if (!inside.ok || inside.stdout.trim() !== "true") {
    throw new Error("并行写入不可用：团队工作目录不在 git 仓库中")
  }
  const bare = await gitTrim(realDir, ["rev-parse", "--is-bare-repository"], { readOnly: true })
  if (bare === "true") throw new Error("并行写入不可用：不支持 bare 仓库")
  const shallow = await gitTrim(realDir, ["rev-parse", "--is-shallow-repository"], { readOnly: true }).catch(() => "false")
  if (shallow === "true") throw new Error("并行写入不可用：不支持 shallow clone 仓库")
  const top = await gitTrim(realDir, ["rev-parse", "--show-toplevel"], { readOnly: true })
  const repoRoot = await safeRealpath(top)
  if (posixPath(realDir).includes("/.opencode-agent-team") || posixPath(repoRoot).includes("/agent-team-worktrees")) {
    throw new Error("并行写入不可用：不能在插件工作树目录内创建团队")
  }
  const relRaw = relative(repoRoot, realDir)
  if (relRaw.startsWith("..") || isAbsolute(relRaw)) throw new Error("并行写入不可用：团队目录不在仓库内")
  const relativeDir = relRaw ? posixPath(relRaw) : ""
  if (relativeDir) {
    const cat = await execGit(repoRoot, ["cat-file", "-t", `HEAD:${relativeDir}`], { readOnly: true })
    if (!cat.ok || cat.stdout.trim() !== "tree") {
      throw new Error(`并行写入不可用：团队目录 ${relativeDir} 不在当前 HEAD 中（可能为空目录或被 ignore）`)
    }
  }
  const headRef = await execGit(repoRoot, ["symbolic-ref", "-q", "HEAD"], { readOnly: true })
  if (!headRef.ok || !headRef.stdout.trim().startsWith("refs/heads/")) {
    throw new Error("并行写入不可用：主工作区当前必须处于一个分支上（不能是 detached HEAD）")
  }
  const baseRef = headRef.stdout.trim()
  if (baseRef.startsWith("refs/heads/agent-team/")) {
    throw new Error("并行写入不可用：不能在智能体团队创建的工作树分支上再创建并行团队")
  }
  const baseCommit = await gitTrim(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true }).catch(() => "")
  if (!baseCommit) throw new Error("并行写入不可用：仓库还没有任何提交（unborn HEAD）")
  const gitdir = await gitTrim(repoRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], { readOnly: true })
  const commonDir = await gitTrim(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { readOnly: true })
  const inProgress = await inProgressState(repoRoot)
  if (inProgress.length) throw new Error(`并行写入不可用：仓库存在未完成的 git 操作（${inProgress.join(", ")}）`)
  const unmerged = await gitOk(repoRoot, ["ls-files", "-u", "-z"], { readOnly: true })
  if (unmerged.length) throw new Error("并行写入不可用：仓库存在未合并的索引冲突")
  const sub = await gitOk(repoRoot, ["ls-files", "-s", "-z"], { readOnly: true })
  for (const entry of parseNul(sub)) {
    const tab = entry.indexOf("\t")
    if (tab < 0) continue
    const mode = entry.slice(0, tab).split(" ")[0]
    const p = entry.slice(tab + 1)
    if (mode === "160000") throw new Error(`并行写入暂不支持 submodule/gitlink（${p}）`)
    if (p === ".gitmodules") throw new Error("并行写入暂不支持包含 .gitmodules 的仓库")
  }
  const status = await execGit(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    readOnly: true,
    config: ["status.renames=false"],
  })
  if (!status.ok) throw new Error(`并行写入预检失败：${status.stderr || status.stdout}`)
  const dirty = parseNul(status.stdout).filter(Boolean)
  if (dirty.length) {
    const samples = dirty.slice(0, 6).map((line) => line.slice(3)).join("、")
    throw new Error(`并行写入要求团队工作区干净：存在未提交/未跟踪改动（${samples}${dirty.length > 6 ? " 等" : ""}），请先提交或暂存后重试`)
  }
  const objectFormat = await gitObjectFormat(repoRoot)
  return {
    repoRoot,
    relativeDir,
    baseCommit,
    baseRef,
    gitDir: gitdir,
    commonDir,
    objectFormat,
    gitVersion: version.text,
  }
}

export function normalizeScope(scope) {
  return String(scope || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

export function pathInScopes(repoPath, scopes) {
  const p = normalizeScope(repoPath)
  if (!p || p.startsWith("/") || p.split("/").includes("..")) return false
  for (const raw of scopes || []) {
    const s = normalizeScope(raw)
    if (!s) continue
    if (p === s || p.startsWith(`${s}/`)) return true
  }
  return false
}

export function scopesOverlap(a, b) {
  const left = normalizeScope(a).toLowerCase()
  const right = normalizeScope(b).toLowerCase()
  if (!left || !right) return false
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

export function taskScopesOverlap(taskA, taskB) {
  for (const a of taskA?.writeScopes || []) {
    for (const b of taskB?.writeScopes || []) {
      if (scopesOverlap(a, b)) return true
    }
  }
  return false
}

function pathForbidden(p) {
  const segs = String(p || "").split("/").filter(Boolean)
  if (!segs.length) return true
  if (segs.some((seg) => seg.toLowerCase() === ".git")) return true
  const base = segs[segs.length - 1]
  if (base === ".gitmodules" || base === ".gitattributes") return true
  return false
}

async function pathInside(root, candidate) {
  const realRoot = await safeRealpath(root)
  const realTarget = await safeRealpath(candidate)
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`)
}

async function symlinkEscape(worktree, relPath) {
  const root = await safeRealpath(worktree)
  let current = worktree
  const parts = String(relPath).split("/").filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    let info
    try {
      info = await lstat(current)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) {
      const real = await safeRealpath(current)
      if (!(real === root || real.startsWith(`${root}${sep}`))) return true
    }
  }
  const finalInfo = await lstatSafe(join(worktree, relPath))
  if (finalInfo?.isSymbolicLink()) {
    const real = await safeRealpath(join(worktree, relPath))
    if (!(real === root || real.startsWith(`${root}${sep}`))) return true
  }
  return false
}

async function checkPathsSafe(worktree, paths, scopes, opts = {}) {
  const bad = []
  for (const p of paths) {
    const norm = normalizeScope(p)
    if (pathForbidden(norm)) {
      bad.push(norm)
      continue
    }
    if (!pathInScopes(norm, scopes)) {
      bad.push(norm)
      continue
    }
    if (opts.checkSymlinks !== false && (await symlinkEscape(worktree, norm))) {
      bad.push(norm)
    }
  }
  if (bad.length) {
    throw new Error(`任务改动超出 writeScopes 或包含不允许的路径/符号链接：${bad.slice(0, 6).join("、")}${bad.length > 6 ? " 等" : ""}`)
  }
}

async function checkMergeAttrs(cwd, paths) {
  const checked = [...new Set((paths || []).map(normalizeScope).filter(Boolean))]
  for (let index = 0; index < checked.length; index += 150) {
    const batch = checked.slice(index, index + 150)
    const result = await execGit(cwd, ["check-attr", "-z", "merge", "filter", "--", ...batch], { readOnly: true })
    if (!result.ok) throw new Error(`无法检查 git 属性：${(result.stderr || result.stdout).trim()}`)
    const tokens = parseNul(result.stdout)
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const attr = tokens[i + 1]
      const value = tokens[i + 2]
      if (attr === "merge" && !["unspecified", "unset", "set", "text", "binary", "union"].includes(value)) {
        throw new Error(`任务涉及自定义 merge driver（${value}），并行写入暂不支持，请改人工合并`)
      }
      if (attr === "filter" && !["unspecified", "unset"].includes(value)) {
        throw new Error(`任务涉及 clean/smudge filter（${value} / LFS），并行写入暂不支持，请改串行写入或人工合并`)
      }
    }
  }
}

async function listWorktrees(repoRoot) {
  const out = await gitOk(repoRoot, ["worktree", "list", "--porcelain"], { readOnly: true }).catch(() => "")
  const blocks = out.split(/\n\n+/)
  const list = []
  for (const block of blocks) {
    if (!block.trim()) continue
    const item = { path: "", branch: "", detached: false, locked: false, prunable: false }
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) item.path = line.slice("worktree ".length)
      else if (line.startsWith("branch ")) item.branch = line.slice("branch ".length)
      else if (line === "detached") item.detached = true
      else if (line.startsWith("locked")) item.locked = true
      else if (line.startsWith("prunable")) item.prunable = true
    }
    if (item.path) list.push(item)
  }
  return list
}

async function branchExists(repoRoot, branch) {
  const res = await execGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { readOnly: true })
  return res.ok
}

async function removeManagedDir(path, managedRoot) {
  if (!path || path === managedRoot) return
  const realParent = await safeRealpath(dirname(path))
  const realRoot = await safeRealpath(managedRoot)
  if (!(realParent === realRoot || realParent.startsWith(`${realRoot}${sep}`))) {
    throw new Error(`拒绝清理托管目录之外的路径：${path}`)
  }
  const info = await lstatSafe(path)
  if (!info) return
  await rm(path, { recursive: true, force: true })
}

export async function removeWorktree(repoRoot, path, managedRoot) {
  if (!path) return
  const list = await listWorktrees(repoRoot)
  const found = list.find((item) => resolve(item.path) === resolve(path))
  if (found) {
    await execGit(repoRoot, ["worktree", "unlock", path], { readOnly: false }).catch(() => {})
    let res = await execGit(repoRoot, ["worktree", "remove", "--force", path], { timeout: 60_000 })
    if (!res.ok) {
      const stillExists = await pathExists(path)
      if (!stillExists) await execGit(repoRoot, ["worktree", "prune"]).catch(() => {})
      else if (managedRoot) {
        await execGit(repoRoot, ["worktree", "remove", "--force", "--force", path], { timeout: 60_000 }).catch(() => {})
      }
    }
  }
  if (managedRoot && (await pathExists(path))) {
    await removeManagedDir(path, managedRoot).catch(() => {})
  }
  const after = await listWorktrees(repoRoot)
  if (after.some((item) => resolve(item.path) === resolve(path))) {
    await execGit(repoRoot, ["worktree", "prune"]).catch(() => {})
  }
}

export async function deleteBranch(repoRoot, branch, expectedTip) {
  const full = `refs/heads/${branch}`
  const exists = await branchExists(repoRoot, branch)
  if (!exists) return true
  let tip = expectedTip
  if (!tip) tip = await gitTrim(repoRoot, ["rev-parse", `refs/heads/${branch}`], { readOnly: true }).catch(() => "")
  if (!tip) return false
  const res = await execGit(repoRoot, ["update-ref", "-d", full, tip])
  return res.ok
}

async function clearIntegrationMergeState(integrationPath) {
  const has = await inProgressState(integrationPath)
  if (!has.length) return
  await execGit(integrationPath, ["merge", "--abort"]).catch(() => {})
  const still = await inProgressState(integrationPath)
  if (still.length) {
    // 集成工作区是插件独占目录，可以安全复位到当前 HEAD
    await execGit(integrationPath, ["reset", "--hard", "HEAD"]).catch(() => {})
    await execGit(integrationPath, ["clean", "-fd"]).catch(() => {})
  }
}

export async function ensureIntegrationWorktree({ repoRoot, teamRoot, integrationBranch, baseCommit, managedRoot }) {
  const path = join(teamRoot, "integration")
  const list = await listWorktrees(repoRoot)
  const existing = list.find((item) => resolve(item.path) === resolve(path))
  if (existing) {
    if (await pathExists(path)) {
      const actualBranch = (await execGit(path, ["rev-parse", "--abbrev-ref", "HEAD"], { readOnly: true })).stdout.trim()
      if (actualBranch === integrationBranch) {
        await clearIntegrationMergeState(path)
        return path
      }
    }
    await removeWorktree(repoRoot, path, managedRoot)
  } else if (await pathExists(path)) {
    await removeManagedDir(path, managedRoot)
  }
  if (!(await branchExists(repoRoot, integrationBranch))) {
    await gitOk(repoRoot, ["branch", integrationBranch, baseCommit])
  }
  await gitOk(repoRoot, ["worktree", "add", path, integrationBranch], { timeout: 120_000 })
  await clearIntegrationMergeState(path)
  return path
}

export async function ensureTaskWorktree({ repoRoot, path, branch, startCommit, managedRoot }) {
  const list = await listWorktrees(repoRoot)
  const existing = list.find((item) => resolve(item.path) === resolve(path))
  if (existing) {
    if (await pathExists(path)) {
      const actualBranch = (await execGit(path, ["rev-parse", "--abbrev-ref", "HEAD"], { readOnly: true })).stdout.trim()
      if (actualBranch === branch) return path
    }
    await removeWorktree(repoRoot, path, managedRoot)
  } else if (await pathExists(path)) {
    await removeManagedDir(path, managedRoot)
  }
  await mkdir(dirname(path), { recursive: true })
  if (await branchExists(repoRoot, branch)) {
    await gitOk(repoRoot, ["worktree", "add", path, branch], { timeout: 120_000 })
  } else {
    await gitOk(repoRoot, ["worktree", "add", "-b", branch, path, startCommit], { timeout: 120_000 })
  }
  return path
}

export async function ensureDetachedWorktree({ repoRoot, path, commit, managedRoot }) {
  const list = await listWorktrees(repoRoot)
  const existing = list.find((item) => resolve(item.path) === resolve(path))
  if (existing) {
    if (await pathExists(path)) {
      const head = (await execGit(path, ["rev-parse", "HEAD"], { readOnly: true })).stdout.trim()
      const dirty = await execGit(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
        readOnly: true,
        config: ["status.renames=false"],
      })
      if (head === commit && dirty.ok && !dirty.stdout) return path
    }
    await removeWorktree(repoRoot, path, managedRoot)
  } else if (await pathExists(path)) {
    await removeManagedDir(path, managedRoot)
  }
  await mkdir(dirname(path), { recursive: true })
  await gitOk(repoRoot, ["worktree", "add", "--detach", path, commit], { timeout: 120_000 })
  return path
}

function parseStatusEntries(statusText) {
  const tokens = parseNul(statusText)
  const entries = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const code = token.slice(0, 2)
    const path = token.slice(3)
    if (!path) continue
    entries.push({ code, path })
    if (code[0] === "R" || code[0] === "C") i++
  }
  return entries
}

async function currentBranchRef(cwd) {
  const res = await execGit(cwd, ["symbolic-ref", "-q", "HEAD"], { readOnly: true })
  return res.ok ? res.stdout.trim() : ""
}

async function collectUnsafePaths(worktree, paths, scopes) {
  await checkPathsSafe(worktree, paths, scopes)
}

export async function commitTaskWorktree({ repoRoot, worktreePath, branch, baseCommit, integrationHead, scopes, message }) {
  if ((await inProgressState(worktreePath)).length) {
    throw new Error("当前工作树存在未完成的 merge/rebase/cherry-pick，请先完成或中止后再提交")
  }
  const unmerged = await gitOk(worktreePath, ["ls-files", "-u", "-z"], { readOnly: true })
  if (unmerged) throw new Error("当前工作树存在未解决的合并冲突，请先解决并提交自身改动后再调用 team_submit_result")
  const ref = await currentBranchRef(worktreePath)
  if (ref !== `refs/heads/${branch}`) {
    throw new Error(`当前会话不在任务分支 ${branch} 上（当前：${ref || "detached HEAD"}），请切回任务分支后重试`)
  }
  const ancestor = await execGit(worktreePath, ["merge-base", "--is-ancestor", baseCommit, "HEAD"], { readOnly: true })
  if (!ancestor.ok) throw new Error("任务分支已偏离基线提交（可能被 rebase/reset），无法安全并行集成，请调用 team_report_blocker")
  const statusRes = await execGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    readOnly: true,
    config: ["status.renames=false"],
  })
  if (!statusRes.ok) throw new Error(`读取工作树状态失败：${statusRes.stderr || statusRes.stdout}`)
  const entries = parseStatusEntries(statusRes.stdout)
  const dirtyPaths = entries.map((entry) => normalizeScope(entry.path))
  if (dirtyPaths.length) {
    await collectUnsafePaths(worktreePath, dirtyPaths, scopes)
    await checkMergeAttrs(worktreePath, dirtyPaths)
    await gitOk(worktreePath, ["add", "-A", "--", ...dirtyPaths], { timeout: 60_000 })
    const staged = await execGit(worktreePath, ["diff", "--cached", "--name-only", "-z", "--no-renames"], { readOnly: true })
    if (!staged.ok) throw new Error(`暂存改动失败：${staged.stderr || staged.stdout}`)
    const stagedPaths = parseNul(staged.stdout).map(normalizeScope)
    await collectUnsafePaths(worktreePath, stagedPaths, scopes)
    try {
      await gitOk(worktreePath, ["commit", "--no-verify", "-m", message || "agent-team task changes"], { timeout: 60_000 })
    } catch (error) {
      throw new Error(`自动提交任务改动失败：${errorText(error)}`)
    }
  }
  const head = await gitTrim(worktreePath, ["rev-parse", "HEAD"], { readOnly: true })
  let scopeBase = baseCommit
  if (integrationHead) {
    const mb = await execGit(worktreePath, ["merge-base", integrationHead, head], { readOnly: true })
    if (mb.ok && mb.stdout.trim()) scopeBase = mb.stdout.trim()
  }
  if (head === scopeBase) throw new Error("写任务没有产生任何文件改动；请确认已完成 writeScopes 内的修改后再提交")
  const diff = await gitOk(worktreePath, ["diff", "--name-only", "-z", "--no-renames", scopeBase, head], { readOnly: true })
  const diffPaths = parseNul(diff).map(normalizeScope)
  if (!diffPaths.length) throw new Error("写任务的净改动为空；请确认修改已提交")
  await collectUnsafePaths(worktreePath, diffPaths, scopes)
  await checkMergeAttrs(worktreePath, diffPaths)
  return { headCommit: head, changedFiles: diffPaths }
}

export async function readTaskSnapshot(worktreePath) {
  const statusRes = await execGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    readOnly: true,
    config: ["status.renames=false"],
  })
  if (!statusRes.ok) throw new Error(`读取只读工作树状态失败：${statusRes.stderr || statusRes.stdout}`)
  if (statusRes.stdout) {
    const entries = parseStatusEntries(statusRes.stdout)
    throw new Error(`只读任务不能修改工作树（发现改动：${entries.slice(0, 3).map((e) => e.path).join("、")}）`)
  }
  const head = await gitTrim(worktreePath, ["rev-parse", "HEAD"], { readOnly: true })
  return { headCommit: head }
}

async function mergeBaseCommit(repoRoot, a, b) {
  const res = await execGit(repoRoot, ["merge-base", a, b], { readOnly: true })
  return res.ok ? res.stdout.trim() : ""
}

export async function precheckMerge({ repoRoot, integrationHead, taskHead }) {
  const base = await mergeBaseCommit(repoRoot, integrationHead, taskHead)
  if (!base) throw new Error("任务提交与集成分支没有共同祖先，无法合并")
  const leftPaths = parseNul(await gitOk(repoRoot, ["diff", "--name-only", "-z", "--no-renames", base, integrationHead], { readOnly: true }))
  const rightPaths = parseNul(await gitOk(repoRoot, ["diff", "--name-only", "-z", "--no-renames", base, taskHead], { readOnly: true }))
  await checkMergeAttrs(repoRoot, [...leftPaths, ...rightPaths])
  const format = await gitObjectFormat(repoRoot)
  const res = await execGit(
    repoRoot,
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", integrationHead, taskHead],
    { readOnly: true },
  )
  const tokens = parseNul(res.stdout)
  const isOid = (value) => oidRegex(format).test(value || "")
  if (isOid(tokens[0]) && res.code === 0) return { clean: true, mergedTree: tokens[0], conflictFiles: [] }
  if (isOid(tokens[0]) && res.code === 1) return { clean: false, mergedTree: tokens[0], conflictFiles: tokens.slice(1) }
  throw new Error(`合并预检失败：${(res.stderr || res.stdout || `exit ${res.code}`).trim()}`)
}

export async function mergeIntoIntegration({ repoRoot, integrationPath, integrationBranch, taskHead, message }) {
  if ((await inProgressState(integrationPath)).length) {
    await clearIntegrationMergeState(integrationPath)
  }
  const status = await execGit(integrationPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    readOnly: true,
    config: ["status.renames=false"],
  })
  if (!status.ok) throw new Error(`集成分支工作树状态不可读：${status.stderr || status.stdout}`)
  if (status.stdout) throw new Error("集成分支工作树不干净，已停止自动合并")
  const currentHead = await gitTrim(integrationPath, ["rev-parse", "HEAD"], { readOnly: true })
  const isAncestor = await execGit(integrationPath, ["merge-base", "--is-ancestor", taskHead, currentHead], { readOnly: true })
  if (isAncestor.ok) return { merged: true, already: true, head: currentHead, conflictFiles: [] }
  const precheck = await precheckMerge({ repoRoot, integrationHead: currentHead, taskHead })
  if (!precheck.clean) return { merged: false, conflict: true, conflictFiles: precheck.conflictFiles, head: currentHead }
  const shortBranch = String(integrationBranch).replace(/^refs\/heads\//, "")
  const cfg = [
    `branch.${shortBranch}.mergeoptions=`,
    "merge.ff=false",
    "merge.renames=false",
    "merge.renameLimit=0",
  ]
  const res = await execGit(
    integrationPath,
    ["merge", "-s", "ort", "--no-ff", "--commit", "--no-edit", "--no-verify", "-m", message || `merge ${taskHead.slice(0, 12)}`, taskHead],
    { config: cfg, timeout: 120_000 },
  )
  if (!res.ok) {
    const hasMergeHead = existsSync(await gitPathAbsolute(integrationPath, "MERGE_HEAD"))
    let conflictFiles = []
    if (hasMergeHead) {
      const conflicts = await execGit(integrationPath, ["diff", "--name-only", "-z", "--diff-filter=U"], { readOnly: true })
      conflictFiles = parseNul(conflicts.stdout)
      await execGit(integrationPath, ["merge", "--abort"]).catch(() => {})
      if (conflictFiles.length) return { merged: false, conflict: true, conflictFiles, head: currentHead }
    }
    await clearIntegrationMergeState(integrationPath)
    return { merged: false, conflict: false, error: (res.stderr || res.stdout || "merge failed").trim(), head: currentHead }
  }
  const newHead = await gitTrim(integrationPath, ["rev-parse", "HEAD"], { readOnly: true })
  return { merged: true, already: false, head: newHead, conflictFiles: [] }
}

export async function resolveWorktreePathSafe(baseRoot, repoRoot, teamId, subPath) {
  const teamRoot = await teamWorktreeRoot(baseRoot, repoRoot, teamId)
  const finalPath = resolve(teamRoot, subPath)
  const realTeam = await safeRealpath(teamRoot)
  if (!(finalPath === realTeam || finalPath.startsWith(`${realTeam}${sep}`))) {
    throw new Error("非法的 worktree 子路径")
  }
  return finalPath
}

export async function cleanupReviewWorktree(repoRoot, path, managedRoot) {
  if (!path) return
  await removeWorktree(repoRoot, path, managedRoot).catch(() => {})
}

export async function applyIntegrationToWorkspace({ repoRoot, baseCommit, baseRef, appliedHead, targetHead }) {
  if (appliedHead === targetHead) return { ok: true, noop: true, mergedTree: "" }
  const head = await gitTrim(repoRoot, ["rev-parse", "HEAD"], { readOnly: true })
  if (head !== baseCommit) {
    return { ok: false, error: "主工作区 HEAD 已变化（团队运行期间主工作区被 commit/checkout），请恢复主工作区后重试" }
  }
  if (baseRef) {
    const ref = await currentBranchRef(repoRoot)
    if (ref !== baseRef) return { ok: false, error: "主工作区当前分支已变化，无法安全回写" }
  }
  const progress = await inProgressState(repoRoot)
  if (progress.length) return { ok: false, error: `主工作区存在未完成的 git 操作（${progress.join(", ")}）` }
  const unmerged = await gitOk(repoRoot, ["ls-files", "-u", "-z"], { readOnly: true })
  if (unmerged) return { ok: false, error: "主工作区存在未合并的索引冲突" }
  const realIndex = await gitPathAbsolute(repoRoot, "index")
  const format = await gitObjectFormat(repoRoot)
  const isOid = (value) => oidRegex(format).test(value || "")
  const tmpDir = await mkdtemp(join(tmpdir(), "opencode-agent-team-apply-"))
  const tmpIndex = join(tmpDir, "index")
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    if (existsSync(realIndex)) await copyFile(realIndex, tmpIndex)
    else await gitOk(repoRoot, ["read-tree", "HEAD"], { env })
    await gitOk(repoRoot, ["add", "-A"], { env, timeout: 60_000 })
    const oursTree = await gitTrim(repoRoot, ["write-tree"], { env, readOnly: true })
    const baseTree = await gitTrim(repoRoot, ["rev-parse", `${appliedHead}^{tree}`], { readOnly: true })
    const targetTree = await gitTrim(repoRoot, ["rev-parse", `${targetHead}^{tree}`], { readOnly: true })
    const merge = await execGit(
      repoRoot,
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${baseTree}`, oursTree, targetTree],
      { readOnly: true },
    )
    const tokens = parseNul(merge.stdout)
    if (!isOid(tokens[0])) {
      return { ok: false, error: `主工作区三方合并失败：${(merge.stderr || merge.stdout || `exit ${merge.code}`).trim()}` }
    }
    if (merge.code === 1) {
      return { ok: false, conflictFiles: tokens.slice(1), error: `主工作区存在冲突（${tokens.slice(1).slice(0, 5).join("、")}）` }
    }
    const mergedTree = tokens[0]
    // 检查变更条目与禁止类型
    const raw = await gitOk(repoRoot, ["diff", "--raw", "-z", "--no-renames", oursTree, mergedTree], { readOnly: true })
    const rawTokens = parseNul(raw)
    for (let i = 0; i < rawTokens.length; i++) {
      const meta = rawTokens[i]
      if (!meta.startsWith(":")) continue
      const path = rawTokens[i + 1]
      i++
      const fields = meta.slice(1).split(" ")
      const [oldMode, newMode] = fields
      if (oldMode === "160000" || newMode === "160000") return { ok: false, error: `回写包含 submodule/gitlink：${path}` }
      if (pathForbidden(path)) return { ok: false, error: `回写包含禁止路径：${path}` }
    }
    const ns = await gitOk(repoRoot, ["diff", "--name-status", "-z", "--no-renames", oursTree, mergedTree], { readOnly: true })
    const nsTokens = parseNul(ns)
    const writes = []
    const deletes = []
    const oursFilesRaw = await gitOk(repoRoot, ["ls-tree", "-r", "-z", "--name-only", oursTree], { readOnly: true })
    const oursFiles = new Set(parseNul(oursFilesRaw))
    for (let i = 0; i + 1 < nsTokens.length; i += 2) {
      const status = nsTokens[i]
      const path = nsTokens[i + 1]
      if (pathForbidden(path)) return { ok: false, error: `回写包含禁止路径：${path}` }
      if (status === "D") deletes.push(path)
      else {
        if (status === "A" && !oursFiles.has(path)) {
          const info = await lstatSafe(join(repoRoot, path))
          if (info) return { ok: false, error: `回写目标已存在未跟踪/忽略文件：${path}`, conflictFiles: [path] }
        }
        if (await symlinkEscape(repoRoot, path)) return { ok: false, error: `回写路径经过符号链接：${path}` }
        writes.push(path)
      }
    }
    for (const p of deletes) {
      const full = join(repoRoot, p)
      const info = await lstatSafe(full)
      if (!info) continue
      if (info.isDirectory()) return { ok: false, error: `回写删除目标不是文件：${p}` }
      await rm(full, { force: true })
    }
    for (let i = 0; i < writes.length; i += 150) {
      const batch = writes.slice(i, i + 150)
      await gitOk(repoRoot, ["restore", `--source=${mergedTree}`, "--worktree", "--", ...batch], { timeout: 120_000 })
    }
    return { ok: true, mergedTree, changedCount: writes.length + deletes.length }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function isWorktreeClean(cwd) {
  const res = await execGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    readOnly: true,
    config: ["status.renames=false"],
  })
  return res.ok && !res.stdout
}

export async function worktreeHead(cwd) {
  return await gitTrim(cwd, ["rev-parse", "HEAD"], { readOnly: true })
}

export async function removeManagedWorktreeTree(baseRoot, repoRoot, teamId) {
  const teamRoot = await teamWorktreeRoot(baseRoot, repoRoot, teamId)
  const entries = await listWorktrees(repoRoot)
  for (const item of entries) {
    const p = resolve(item.path)
    const realTeam = await safeRealpath(teamRoot)
    if (p === realTeam || p.startsWith(`${realTeam}${sep}`)) {
      await removeWorktree(repoRoot, p, baseRoot).catch(() => {})
    }
  }
  if (await pathExists(teamRoot)) {
    const realBase = await safeRealpath(baseRoot)
    const parent = await safeRealpath(dirname(teamRoot))
    if (parent === realBase || parent.startsWith(`${realBase}${sep}`)) {
      await rm(teamRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export async function readTaskChangedPaths(repoRoot, baseCommit, headCommit) {
  const out = await gitOk(repoRoot, ["diff", "--name-only", "-z", "--no-renames", baseCommit, headCommit], { readOnly: true })
  return parseNul(out).map(normalizeScope)
}

export async function getIntegrationHead(integrationPath) {
  return await gitTrim(integrationPath, ["rev-parse", "HEAD"], { readOnly: true })
}

export async function listTeamBranches(repoRoot, teamId) {
  const out = await gitOk(repoRoot, ["for-each-ref", "--format=%(refname:short)", `refs/heads/agent-team/${teamId}/`], { readOnly: true }).catch(() => "")
  return out.split("\n").map((line) => line.trim()).filter(Boolean)
}

export async function moveSessionSafely(ctx, sessionID, directory) {
  if (!sessionID || !ctx?.session?.move) return false
  try {
    await ctx.session.move({ sessionID, directory, delivery: "queue" })
    return true
  } catch {
    return false
  }
}

export async function verifySessionLocation(ctx, sessionID, expectedDirectory) {
  try {
    const info = unwrapSession(await ctx.session.get({ sessionID }))
    const actual = info?.location?.directory
    if (!actual) return false
    return (await safeRealpath(actual)) === (await safeRealpath(expectedDirectory))
  } catch {
    return false
  }
}

function unwrapSession(value) {
  if (value && typeof value === "object" && "data" in value) return value.data
  return value
}

export async function removeSessionSafe(ctx, sessionID) {
  if (!sessionID || !ctx?.session?.remove) return false
  try {
    await ctx.session.remove({ sessionID })
    return true
  } catch {
    return false
  }
}

export { randomId, safeRealpath, pathExists }
