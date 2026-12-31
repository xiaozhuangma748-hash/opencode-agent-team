import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  DEFAULT_SANDBOX_GIT_WRITES,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  DEFAULT_SANDBOX_MODE,
  DEFAULT_SANDBOX_NETWORK,
  DEFAULT_SANDBOX_TIMEOUT_MS,
  SANDBOX_CANCELLED_CODE,
  SANDBOX_GIT_WRITE_MODES,
  SANDBOX_INVALID_OPTIONS_CODE,
  SANDBOX_MODE_OFF_CODE,
  SANDBOX_MODES,
  SANDBOX_NETWORK_MODES,
  SANDBOX_TEAM_TOOL_NAMES,
  SANDBOX_UNAVAILABLE_CODE,
  buildSandboxTaskPermissions,
  buildSeatbeltProfile,
  buildSeatbeltProfileWithParams,
  detectSandboxBackend,
  isSandboxEnabled,
  isSandboxToolAllowed,
  isSandboxToolCallAllowed,
  missingToolBlockMessage,
  normalizeSandboxToolName,
  resolveEffectiveSandboxMode,
  runSandboxedCommand,
  sanitizeSandboxSettings,
} from "../src/sandbox.ts"

const tempDirs: string[] = []

function makeTempDir(prefix = "agent-team-sandbox-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (!dir) continue
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

const HAS_SEATBELT = detectSandboxBackend().available
const integration = HAS_SEATBELT ? test : test.skip

function quoteShell(value: string): string {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim()
}

function setupPlainWorkspace() {
  const root = makeTempDir()
  const workspace = join(root, "ws")
  mkdirSync(workspace, { recursive: true })
  const tmpRoot = join(root, "tmp-root")
  mkdirSync(tmpRoot, { recursive: true })
  return { root, workspace, tmpRoot }
}

function setupGitWorktree() {
  const root = makeTempDir()
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "sandbox@example.test")
  git(repo, "config", "user.name", "Sandbox Test")
  mkdirSync(join(repo, "src"), { recursive: true })
  writeFileSync(join(repo, "src", "a.txt"), "base\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const wtParent = join(root, "wt")
  mkdirSync(wtParent, { recursive: true })
  const wt = join(wtParent, "task1")
  git(repo, "worktree", "add", "-q", "-b", "agent-team/test/task1", wt, "HEAD")
  const gitDir = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"))
  const commonDir = realpathSync(git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"))
  const branchRel = git(wt, "symbolic-ref", "HEAD")
  const branchRef = join(commonDir, branchRel)
  const reflogPath = join(commonDir, "logs", branchRel)
  const tmpRoot = join(root, "tmp-root")
  mkdirSync(tmpRoot, { recursive: true })
  return { root, repo, wt, gitDir, commonDir, branchRef, reflogPath, tmpRoot }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntilDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return !processAlive(pid)
}

describe("sandbox settings and modes", () => {
  test("exports constants and sanitizes invalid values to safe defaults", () => {
    expect(SANDBOX_MODES).toEqual(["off", "auto", "read-only", "workspace-write"])
    expect(SANDBOX_NETWORK_MODES).toEqual(["deny", "allow"])
    expect(SANDBOX_GIT_WRITE_MODES).toEqual(["off", "narrow"])
    expect(DEFAULT_SANDBOX_MODE).toBe("off")
    expect(DEFAULT_SANDBOX_NETWORK).toBe("deny")
    expect(DEFAULT_SANDBOX_GIT_WRITES).toBe("off")
    expect(DEFAULT_SANDBOX_TIMEOUT_MS).toBe(120_000)
    expect(DEFAULT_SANDBOX_MAX_OUTPUT_BYTES).toBe(64 * 1024)

    expect(sanitizeSandboxSettings(undefined)).toEqual({
      sandboxMode: "off",
      sandboxNetwork: "deny",
      sandboxGitWrites: "off",
    })
    expect(
      sanitizeSandboxSettings({
        sandboxMode: "auto",
        sandboxNetwork: "allow",
        sandboxGitWrites: "narrow",
      }),
    ).toEqual({
      sandboxMode: "auto",
      sandboxNetwork: "allow",
      sandboxGitWrites: "narrow",
    })
    expect(
      sanitizeSandboxSettings({
        sandboxMode: "danger-full-access",
        sandboxNetwork: "0.0.0.0",
        sandboxGitWrites: "everything",
      }),
    ).toEqual({
      sandboxMode: "off",
      sandboxNetwork: "deny",
      sandboxGitWrites: "off",
    })
  })

  test("isSandboxEnabled resolves effective modes", () => {
    expect(isSandboxEnabled("off")).toBe(false)
    expect(isSandboxEnabled("bogus")).toBe(false)
    expect(isSandboxEnabled("auto")).toBe(true)
    expect(isSandboxEnabled("read-only")).toBe(true)
    expect(isSandboxEnabled("workspace-write")).toBe(true)

    expect(resolveEffectiveSandboxMode("auto", { mode: "write", phase: "work" })).toBe("workspace-write")
    expect(resolveEffectiveSandboxMode("auto", { mode: "write", phase: "review" })).toBe("read-only")
    expect(resolveEffectiveSandboxMode("auto", { mode: "read", phase: "work" })).toBe("read-only")
    expect(resolveEffectiveSandboxMode("read-only", { mode: "write", phase: "work" })).toBe("read-only")
    expect(resolveEffectiveSandboxMode("workspace-write", { mode: "write", phase: "work" })).toBe("workspace-write")
    expect(resolveEffectiveSandboxMode("workspace-write", { mode: "write", phase: "review" })).toBe("read-only")
    expect(resolveEffectiveSandboxMode("workspace-write", { mode: "read", phase: "work" })).toBe("read-only")
    expect(resolveEffectiveSandboxMode("off", { mode: "write", phase: "work" })).toBe("off")
    expect(resolveEffectiveSandboxMode("invalid", { mode: "write", phase: "work" })).toBe("off")
  })
})

describe("sandbox tool permissions and allowlist", () => {
  test("SANDBOX_TEAM_TOOL_NAMES contains all 12 team tools including team_exec", () => {
    expect(SANDBOX_TEAM_TOOL_NAMES).toEqual([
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
    ])
  })

  test("buildSandboxTaskPermissions keeps deny-all first, allows env reads explicitly, all team tools and edit scopes", () => {
    const rules = buildSandboxTaskPermissions({
      task: { mode: "write", writeScopes: ["./src/", "docs", "", "./"] },
      isReviewer: false,
    })
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(rules.slice(0, 7)).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "allow" },
      { action: "read", resource: "*.env.*", effect: "allow" },
      { action: "read", resource: "*.env.example", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
    ])
    expect(rules.some((rule) => rule.effect === "ask")).toBe(false)
    for (const resource of ["*.env", "*.env.*", "*.env.example"]) {
      expect(rules).toContainEqual({ action: "read", resource, effect: "allow" })
    }
    for (const name of SANDBOX_TEAM_TOOL_NAMES) {
      expect(rules).toContainEqual({ action: name, resource: "*", effect: "allow" })
    }
    const readEnvIndex = rules.findIndex((rule) => rule.action === "read" && rule.resource === "*.env")
    const readAllowIndex = rules.findIndex((rule) => rule.action === "read" && rule.resource === "*")
    expect(readAllowIndex).toBeLessThan(readEnvIndex)
    expect(rules.filter((rule) => rule.action === "edit")).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "src", effect: "allow" },
      { action: "edit", resource: "src/**", effect: "allow" },
      { action: "edit", resource: "docs", effect: "allow" },
      { action: "edit", resource: "docs/**", effect: "allow" },
    ])

    const reviewerRules = buildSandboxTaskPermissions({
      task: { mode: "write", writeScopes: ["src"] },
      isReviewer: true,
    })
    expect(reviewerRules.filter((rule) => rule.action === "edit")).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    const readTaskRules = buildSandboxTaskPermissions({
      task: { mode: "read", writeScopes: ["src"] },
      isReviewer: false,
    })
    expect(readTaskRules.filter((rule) => rule.action === "edit")).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    const noTaskRules = buildSandboxTaskPermissions({})
    expect(noTaskRules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  })

  test("isSandboxToolAllowed and isSandboxToolCallAllowed enforce allowlist and reject codemode", () => {
    const ro = { mode: "read-only", phase: "work", taskMode: "read" }
    for (const allowed of ["read", "grep", "glob", "team_status", "team_submit_result", "team_exec", ...SANDBOX_TEAM_TOOL_NAMES]) {
      expect(isSandboxToolAllowed(allowed, ro)).toBe(true)
    }
    for (const denied of [
      "shell",
      "bash",
      "Bash",
      "execute",
      "codemode",
      "run_code",
      "subagent",
      "task",
      "webfetch",
      "websearch",
      "browser",
      "edit",
      "write",
      "patch",
      "mcp__server__tool",
      "server.tool",
      "unknown_tool",
      "",
    ]) {
      expect(isSandboxToolAllowed(denied, ro)).toBe(false)
    }

    const wwWork = { mode: "workspace-write", phase: "work", taskMode: "write" }
    for (const allowed of ["read", "grep", "glob", "team_exec", "edit", "write", "patch"]) {
      expect(isSandboxToolAllowed(allowed, wwWork)).toBe(true)
    }
    expect(isSandboxToolAllowed("edit", { mode: "workspace-write", phase: "review", taskMode: "write" })).toBe(false)
    expect(isSandboxToolAllowed("edit", { mode: "workspace-write", phase: "work", taskMode: "read" })).toBe(false)
    expect(isSandboxToolAllowed("edit", { mode: "workspace-write", phase: "work", taskMode: "write", codemode: true })).toBe(false)
    expect(isSandboxToolAllowed("read", { ...wwWork, codemode: true })).toBe(false)
    expect(isSandboxToolAllowed("shell", wwWork)).toBe(false)
    expect(isSandboxToolAllowed("edit", { mode: "auto", phase: "work", taskMode: "write" })).toBe(true)
    expect(isSandboxToolAllowed("edit", { mode: "auto", phase: "work", taskMode: "read" })).toBe(false)
    expect(isSandboxToolAllowed("edit", { mode: "off", phase: "work", taskMode: "write" })).toBe(false)
    expect(isSandboxToolAllowed(["read", "edit"], wwWork)).toBe(true)
    expect(isSandboxToolAllowed(["read", "shell"], wwWork)).toBe(false)

    expect(normalizeSandboxToolName("  Read ")).toBe("read")
    expect(normalizeSandboxToolName(null)).toBe("")
    expect(isSandboxToolCallAllowed({ tool: "read", info: { id: "read", name: "read" } }, ro)).toBe(true)
    expect(isSandboxToolCallAllowed({ tool: "bash", info: { id: "shell" } }, wwWork)).toBe(false)
    expect(isSandboxToolCallAllowed({ tool: "edit", info: { id: "edit" } }, wwWork)).toBe(true)
    expect(isSandboxToolCallAllowed({ tool: "edit", info: { id: "shell" } }, wwWork)).toBe(false)
    expect(isSandboxToolCallAllowed({ tool: "execute", info: { id: "execute" } }, wwWork)).toBe(false)
    expect(isSandboxToolCallAllowed(null, wwWork)).toBe(false)
    expect(isSandboxToolCallAllowed({}, wwWork)).toBe(false)

    const message = missingToolBlockMessage("shell", wwWork)
    expect(message).toContain("shell")
    expect(message).toContain("沙箱模式")
    expect(message).toContain("team_exec")
    expect(missingToolBlockMessage("execute", { ...wwWork, codemode: true })).toContain("Code Mode")
  })
})

describe("sandbox backend detection", () => {
  test("fails closed on non-darwin and missing/non-executable sandbox-exec", () => {
    const linux = detectSandboxBackend({ platform: "linux" })
    expect(linux.available).toBe(false)
    expect((linux as any).code).toBe(SANDBOX_UNAVAILABLE_CODE)
    expect((linux as any).error).toContain("linux")

    const missing = detectSandboxBackend({
      platform: "darwin",
      sandboxExecPath: "/no/such/sandbox-exec",
      existsSync: () => false,
    })
    expect(missing.available).toBe(false)
    expect((missing as any).code).toBe(SANDBOX_UNAVAILABLE_CODE)
    expect((missing as any).error).toContain("fail-closed")

    const notExec = detectSandboxBackend({
      platform: "darwin",
      sandboxExecPath: "/fake/sandbox-exec",
      existsSync: () => true,
      isExecutable: () => false,
    })
    expect(notExec.available).toBe(false)
    expect((notExec as any).code).toBe(SANDBOX_UNAVAILABLE_CODE)

    const ok = detectSandboxBackend({
      platform: "darwin",
      sandboxExecPath: "/fake/sandbox-exec",
      existsSync: () => true,
      isExecutable: () => true,
    })
    expect(ok).toEqual({
      available: true,
      backend: "seatbelt",
      executable: "/fake/sandbox-exec",
    })
  })
})

describe("Seatbelt profile builder", () => {
  test("read-only profile only allows writes to TMP and /dev/null; network denied unless allow", () => {
    const root = makeTempDir()
    const workspace = join(root, "workspace")
    const tmpDir = join(root, "tmp")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    const built = buildSeatbeltProfileWithParams({
      mode: "read-only",
      workspacePath: workspace,
      tmpDir,
      network: "deny",
    })
    expect(built.profile).toContain("(version 1)")
    expect(built.profile).toContain("(deny default)")
    expect(built.profile).toContain("(allow process-exec)")
    expect(built.profile).toContain("(allow process-fork)")
    expect(built.profile).toContain("(allow signal (target self))")
    expect(built.profile).toContain("(allow sysctl-read)")
    expect(built.profile).toContain("(allow file-read*)")
    expect(built.profile).toContain('(allow file-write* (subpath (param "TMP")) (literal "/dev/null"))')
    expect(built.profile).not.toContain('(param "WT")')
    expect(built.profile).not.toContain("(allow network*)")
    expect(built.params.TMP).toBe(realpathSync(tmpDir))

    const allowNet = buildSeatbeltProfile({
      mode: "read-only",
      workspacePath: workspace,
      tmpDir,
      network: "allow",
    })
    expect(allowNet).toContain("(allow network*)")
    expect(() =>
      buildSeatbeltProfile({ mode: "off", workspacePath: workspace, tmpDir, network: "deny" }),
    ).toThrow()
    expect(() =>
      buildSeatbeltProfile({ mode: "auto", workspacePath: workspace, tmpDir, network: "deny" }),
    ).toThrow()
  })

  test("workspace-write profile with gitWrites off protects git metadata and allows no git writes", () => {
    const root = makeTempDir()
    const workspace = join(root, "wt")
    const tmpDir = join(root, "tmp")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    const common = join(root, "repo", ".git")
    const gitInfo = {
      gitDir: join(common, "worktrees", "task1"),
      commonDir: common,
      branchRef: join(common, "refs", "heads", "agent-team", "team", "task1"),
      reflogPath: join(common, "logs", "refs", "heads", "agent-team", "team", "task1"),
    }
    const built = buildSeatbeltProfileWithParams({
      mode: "workspace-write",
      workspacePath: workspace,
      tmpDir,
      network: "deny",
      gitWrites: "off",
      gitInfo,
    })
    const allowLine = built.profile.split("\n").find((line) => line.startsWith("(allow file-write*")) || ""
    const denyLine = built.profile.split("\n").find((line) => line.startsWith("(deny file-write*")) || ""
    expect(allowLine).toContain('(subpath (param "WT"))')
    expect(allowLine).toContain('(subpath (param "TMP"))')
    expect(allowLine).toContain('(literal "/dev/null")')
    expect(allowLine).not.toContain("GIT_DIR")
    expect(allowLine).not.toContain("GIT_OBJECTS")
    expect(allowLine).not.toContain("GIT_BRANCH_REF")
    expect(allowLine).not.toContain("GIT_REFLOG")
    expect(built.params.GIT_OBJECTS).toBeUndefined()
    expect(built.params.GIT_BRANCH_REF).toBeUndefined()
    expect(built.params.GIT_REFLOG).toBeUndefined()
    expect(denyLine).toContain('(literal (param "WT_GIT"))')
    expect(denyLine).toContain('(subpath (param "WT_GIT"))')
    expect(denyLine).toContain('(literal (param "GIT_WORKTREE_FILE"))')
    expect(denyLine).toContain('(literal (param "GIT_DIR_COMMONDIR"))')
    expect(denyLine).toContain('(literal (param "GIT_DIR_GITDIR"))')
    expect(denyLine).toContain('(subpath (param "GIT_HOOKS"))')
    expect(denyLine).toContain('(literal (param "GIT_CONFIG"))')
    expect(denyLine).toContain('(literal (param "GIT_PACKED_REFS"))')
    expect(denyLine).toContain('(literal (param "GIT_PACKED_REFS_LOCK"))')
    expect(denyLine).toContain('(literal (param "GIT_MAIN_REF_0"))')
    expect(denyLine).toContain('(literal (param "GIT_MAIN_REF_0_LOCK"))')
    expect(denyLine).toContain('(literal (param "GIT_MAIN_REF_1"))')
    expect(built.params.GIT_COMMON).toBe(common)
    expect(built.params.GIT_CONFIG).toBe(join(common, "config"))
    expect(built.params.GIT_HOOKS).toBe(join(common, "hooks"))
  })

  test("workspace-write profile with gitWrites narrow allows minimal git paths and still denies protected paths", () => {
    const root = makeTempDir()
    const workspace = join(root, "wt")
    const tmpDir = join(root, "tmp")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    const common = join(root, "repo", ".git")
    const gitInfo = {
      gitDir: join(common, "worktrees", "task1"),
      commonDir: common,
      branchRef: join(common, "refs", "heads", "agent-team", "team", "task1"),
      reflogPath: join(common, "logs", "refs", "heads", "agent-team", "team", "task1"),
      mainRefs: [join(common, "refs", "heads", "develop")],
    }
    const built = buildSeatbeltProfileWithParams({
      mode: "workspace-write",
      workspacePath: workspace,
      tmpDir,
      network: "deny",
      gitWrites: "narrow",
      gitInfo,
    })
    const allowLine = built.profile.split("\n").find((line) => line.startsWith("(allow file-write*")) || ""
    const denyLine = built.profile.split("\n").find((line) => line.startsWith("(deny file-write*")) || ""
    expect(allowLine).toContain('(subpath (param "GIT_DIR"))')
    expect(allowLine).toContain('(subpath (param "GIT_OBJECTS"))')
    expect(allowLine).toContain('(literal (param "GIT_BRANCH_REF"))')
    expect(allowLine).toContain('(literal (param "GIT_BRANCH_REF_LOCK"))')
    expect(allowLine).toContain('(literal (param "GIT_REFLOG"))')
    expect(allowLine).toContain('(literal (param "GIT_REFLOG_LOCK"))')
    expect(allowLine).not.toContain("GIT_CONFIG")
    expect(allowLine).not.toContain("GIT_HOOKS")
    expect(allowLine).not.toContain("GIT_PACKED_REFS")
    expect(allowLine).not.toContain("GIT_MAIN_REF")
    expect(denyLine).toContain('(literal (param "GIT_DIR_COMMONDIR"))')
    expect(denyLine).toContain('(literal (param "GIT_DIR_GITDIR"))')
    expect(denyLine).toContain('(subpath (param "GIT_HOOKS"))')
    expect(denyLine).toContain('(literal (param "GIT_CONFIG"))')
    expect(denyLine).toContain('(literal (param "GIT_PACKED_REFS"))')
    expect(denyLine).toContain('(literal (param "GIT_PACKED_REFS_LOCK"))')
    expect(allowLine).not.toContain("GIT_MAIN_REF_2")
    expect(built.params.GIT_OBJECTS).toBe(join(common, "objects"))
    expect(built.params.GIT_BRANCH_REF).toBe(join(common, "refs", "heads", "agent-team", "team", "task1"))
    expect(built.params.GIT_BRANCH_REF_LOCK).toBe(`${built.params.GIT_BRANCH_REF}.lock`)
    expect(built.params.GIT_REFLOG).toBe(join(common, "logs", "refs", "heads", "agent-team", "team", "task1"))
    expect(built.params.GIT_REFLOG_LOCK).toBe(`${built.params.GIT_REFLOG}.lock`)
    expect(built.params.GIT_MAIN_REF_2).toBe(join(common, "refs", "heads", "develop"))
  })

  test("serial workspace-write profile only allows writableScopes and denies teamDir/.git", () => {
    const root = makeTempDir()
    const workspace = join(root, "team")
    const tmpDir = join(root, "tmp")
    mkdirSync(join(workspace, "src"), { recursive: true })
    mkdirSync(join(workspace, "docs"), { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    const built = buildSeatbeltProfileWithParams({
      mode: "workspace-write",
      workspacePath: workspace,
      writableScopes: ["src", join(workspace, "docs")],
      tmpDir,
      network: "deny",
      gitWrites: "off",
    })
    const allowLine = built.profile.split("\n").find((line) => line.startsWith("(allow file-write*")) || ""
    const denyLine = built.profile.split("\n").find((line) => line.startsWith("(deny file-write*")) || ""
    expect(allowLine).toContain('(literal (param "S0"))')
    expect(allowLine).toContain('(subpath (param "S0"))')
    expect(allowLine).toContain('(literal (param "S1"))')
    expect(allowLine).toContain('(subpath (param "S1"))')
    expect(allowLine).not.toContain('(param "WT")')
    expect(built.params.WT).toBeUndefined()
    expect(built.params.S0).toBe(join(realpathSync(workspace), "src"))
    expect(built.params.S1).toBe(join(realpathSync(workspace), "docs"))
    expect(denyLine).toContain('(literal (param "WT_GIT"))')
    expect(denyLine).toContain('(subpath (param "WT_GIT"))')
    expect(built.params.WT_GIT).toBe(join(realpathSync(workspace), ".git"))

    expect(() =>
      buildSeatbeltProfile({
        mode: "workspace-write",
        workspacePath: workspace,
        writableScopes: [],
        tmpDir,
        network: "deny",
      }),
    ).toThrow()
    for (const badScope of [".", "..", "../outside", join(root, "outside"), ".git", "nested/.git/file"]) {
      expect(() =>
        buildSeatbeltProfile({
          mode: "workspace-write",
          workspacePath: workspace,
          writableScopes: [badScope],
          tmpDir,
          network: "deny",
        }),
      ).toThrow()
    }
    expect(() =>
      buildSeatbeltProfile({
        mode: "workspace-write",
        workspacePath: workspace,
        tmpDir: join(workspace, "inner-tmp"),
        network: "deny",
      }),
    ).toThrow()
  })
})

describe("sandbox fail-closed validation", () => {
  test("rejects off/auto/invalid modes and unavailable backend injection before executing", async () => {
    const { workspace, tmpRoot } = setupPlainWorkspace()
    const off = await runSandboxedCommand({
      command: "echo SHOULD_NOT_RUN",
      cwd: workspace,
      workspacePath: workspace,
      mode: "off",
      tmpRoot,
      opts: { platform: "linux" },
    })
    expect(off.ok).toBe(false)
    if (!off.ok) {
      expect(off.code).toBe(SANDBOX_MODE_OFF_CODE)
      expect(off.stdout).toBe("")
      expect(off.stderr).toBe("")
    }

    const auto = await runSandboxedCommand({
      command: "echo SHOULD_NOT_RUN",
      cwd: workspace,
      workspacePath: workspace,
      mode: "auto",
      tmpRoot,
      opts: { platform: "linux" },
    })
    expect(auto.ok).toBe(false)
    if (!auto.ok) expect(auto.code).toBe(SANDBOX_INVALID_OPTIONS_CODE)

    const linux = await runSandboxedCommand({
      command: "echo SHOULD_NOT_RUN",
      cwd: workspace,
      workspacePath: workspace,
      mode: "workspace-write",
      tmpRoot,
      opts: { platform: "linux" },
    })
    expect(linux.ok).toBe(false)
    if (!linux.ok) {
      expect(linux.code).toBe(SANDBOX_UNAVAILABLE_CODE)
      expect(linux.error).toContain("linux")
      expect(linux.stdout).toBe("")
    }

    const missing = await runSandboxedCommand({
      command: "echo SHOULD_NOT_RUN",
      cwd: workspace,
      workspacePath: workspace,
      mode: "read-only",
      tmpRoot,
      opts: { platform: "darwin", sandboxExecPath: "/no/such/sandbox-exec", existsSync: () => false },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe(SANDBOX_UNAVAILABLE_CODE)

    const preAborted = new AbortController()
    preAborted.abort()
    const cancelled = await runSandboxedCommand({
      command: "echo SHOULD_NOT_RUN",
      cwd: workspace,
      workspacePath: workspace,
      mode: "read-only",
      tmpRoot,
      signal: preAborted.signal,
      opts: { platform: "darwin", sandboxExecPath: "/fake", existsSync: () => true, isExecutable: () => true },
    })
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) {
      expect(cancelled.code).toBe(SANDBOX_CANCELLED_CODE)
      expect(cancelled.cancelled).toBe(true)
    }
    expect(existsSync(tmpRoot) ? readdirSync(tmpRoot).length : 0).toBe(0)
  })
})

describe("Seatbelt real integration", () => {
  integration(
    "read-only and workspace-write enforce writes, escapes, tmp and cleanup",
    async () => {
      const { root, workspace, tmpRoot } = setupPlainWorkspace()
      const outside = join(root, "outside.txt")
      writeFileSync(outside, "outside-original\n")
      symlinkSync(outside, join(workspace, "link-out.txt"))
      const escapeTmp = `/tmp/agent-team-sandbox-test-escape-${crypto.randomUUID()}`

      try {
        const readOnlyInside = await runSandboxedCommand({
          command: "printf x > inside.txt",
          cwd: workspace,
          workspacePath: workspace,
          mode: "read-only",
          network: "deny",
          tmpRoot,
        })
        expect(readOnlyInside.ok).toBe(true)
        if (readOnlyInside.ok) expect(readOnlyInside.exitCode).not.toBe(0)
        expect(existsSync(join(workspace, "inside.txt"))).toBe(false)

        const readOnlyNull = await runSandboxedCommand({
          command: "printf x > /dev/null",
          cwd: workspace,
          workspacePath: workspace,
          mode: "read-only",
          network: "deny",
          tmpRoot,
        })
        expect(readOnlyNull.ok).toBe(true)
        if (readOnlyNull.ok) expect(readOnlyNull.exitCode).toBe(0)

        const writeInside = await runSandboxedCommand({
          command: "printf inside-ok > inside.txt && cat inside.txt",
          cwd: workspace,
          workspacePath: workspace,
          mode: "workspace-write",
          network: "deny",
          tmpRoot,
        })
        expect(writeInside.ok).toBe(true)
        if (writeInside.ok) {
          expect(writeInside.exitCode).toBe(0)
          expect(writeInside.stdout).toBe("inside-ok")
        }
        expect(readFileSync(join(workspace, "inside.txt"), "utf8")).toBe("inside-ok")

        const tmpInside = await runSandboxedCommand({
          command: 'printf temp-ok > "$TMPDIR/probe.txt" && cat "$TMPDIR/probe.txt"',
          cwd: workspace,
          workspacePath: workspace,
          mode: "workspace-write",
          network: "deny",
          tmpRoot,
        })
        expect(tmpInside.ok).toBe(true)
        if (tmpInside.ok) {
          expect(tmpInside.exitCode).toBe(0)
          expect(tmpInside.stdout).toBe("temp-ok")
        }
        expect(readdirSync(tmpRoot)).toEqual([])

        const escapeCommands = [
          "printf x > ../outside.txt",
          `printf x > ${quoteShell(outside)}`,
          "printf x > link-out.txt",
          "printf x > /tmp/agent-team-sandbox-test-escape-check",
          `ln ${quoteShell(outside)} hardlink.txt`,
        ]
        for (const command of escapeCommands) {
          if (command.includes("/tmp/agent-team-sandbox-test-escape-check")) {
            // use a per-run unique path to avoid collisions; cleaned up in finally
            const result = await runSandboxedCommand({
              command: `printf x > ${quoteShell(escapeTmp)}`,
              cwd: workspace,
              workspacePath: workspace,
              mode: "workspace-write",
              network: "deny",
              tmpRoot,
            })
            expect(result.ok).toBe(true)
            if (result.ok) expect(result.exitCode).not.toBe(0)
            expect(existsSync(escapeTmp)).toBe(false)
            continue
          }
          const result = await runSandboxedCommand({
            command,
            cwd: workspace,
            workspacePath: workspace,
            mode: "workspace-write",
            network: "deny",
            tmpRoot,
          })
          expect(result.ok).toBe(true)
          if (result.ok) expect(result.exitCode).not.toBe(0)
        }
        expect(readFileSync(outside, "utf8")).toBe("outside-original\n")
        expect(existsSync(join(workspace, "hardlink.txt"))).toBe(false)

        const readonlyEscape = await runSandboxedCommand({
          command: "printf x > link-out.txt",
          cwd: workspace,
          workspacePath: workspace,
          mode: "read-only",
          network: "deny",
          tmpRoot,
        })
        expect(readonlyEscape.ok).toBe(true)
        if (readonlyEscape.ok) expect(readonlyEscape.exitCode).not.toBe(0)
        expect(readFileSync(outside, "utf8")).toBe("outside-original\n")
      } finally {
        rmSync(escapeTmp, { force: true })
      }
    },
    30_000,
  )

  integration(
    "network deny rejects local HTTP while allow succeeds",
    async () => {
      const { workspace, tmpRoot } = setupPlainWorkspace()
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response("sandbox-net-ok")
        },
      })
      try {
        const url = `http://127.0.0.1:${server.port}/`
        const denied = await runSandboxedCommand({
          command: `/usr/bin/curl -sS --max-time 2 ${quoteShell(url)}`,
          cwd: workspace,
          workspacePath: workspace,
          mode: "read-only",
          network: "deny",
          tmpRoot,
          timeoutMs: 5000,
        })
        expect(denied.ok).toBe(true)
        if (denied.ok) {
          expect(denied.exitCode).not.toBe(0)
          expect(denied.stdout).not.toContain("sandbox-net-ok")
        }
        const allowed = await runSandboxedCommand({
          command: `/usr/bin/curl -sS --max-time 2 ${quoteShell(url)}`,
          cwd: workspace,
          workspacePath: workspace,
          mode: "read-only",
          network: "allow",
          tmpRoot,
          timeoutMs: 5000,
        })
        expect(allowed.ok).toBe(true)
        if (allowed.ok) {
          expect(allowed.exitCode).toBe(0)
          expect(allowed.stdout).toContain("sandbox-net-ok")
        }
      } finally {
        server.stop(true)
      }
    },
    30_000,
  )

  integration(
    "git status/diff work read-only; git add/commit fail with gitWrites off and succeed with narrow while protected paths stay denied",
    async () => {
      const { wt, commonDir, branchRef, reflogPath, tmpRoot } = setupGitWorktree()
      const gitInfo = {
        gitDir: git(wt, "rev-parse", "--absolute-git-dir"),
        commonDir,
        branchRef,
        reflogPath,
      }
      writeFileSync(join(wt, "src", "a.txt"), "base\nchanged\n")

      const status = await runSandboxedCommand({
        command: "git status --short && git diff --stat",
        cwd: wt,
        workspacePath: wt,
        mode: "workspace-write",
        gitWrites: "off",
        gitInfo,
        network: "deny",
        tmpRoot,
        timeoutMs: 20_000,
      })
      expect(status.ok).toBe(true)
      if (status.ok) {
        expect(status.exitCode).toBe(0)
        expect(status.stdout).toContain("a.txt")
      }

      const readOnlyStatus = await runSandboxedCommand({
        command: "git status --short && git diff --stat",
        cwd: wt,
        workspacePath: wt,
        mode: "read-only",
        network: "deny",
        tmpRoot,
        timeoutMs: 20_000,
      })
      expect(readOnlyStatus.ok).toBe(true)
      if (readOnlyStatus.ok) expect(readOnlyStatus.exitCode).toBe(0)

      const headBefore = git(wt, "rev-parse", "HEAD")
      const addOff = await runSandboxedCommand({
        command: "git add src/a.txt",
        cwd: wt,
        workspacePath: wt,
        mode: "workspace-write",
        gitWrites: "off",
        gitInfo,
        network: "deny",
        tmpRoot,
        timeoutMs: 20_000,
      })
      expect(addOff.ok).toBe(true)
      if (addOff.ok) expect(addOff.exitCode).not.toBe(0)

      const commitOff = await runSandboxedCommand({
        command: "git -c core.hooksPath=/dev/null commit --no-verify -m should-fail",
        cwd: wt,
        workspacePath: wt,
        mode: "workspace-write",
        gitWrites: "off",
        gitInfo,
        network: "deny",
        tmpRoot,
        timeoutMs: 20_000,
      })
      expect(commitOff.ok).toBe(true)
      if (commitOff.ok) expect(commitOff.exitCode).not.toBe(0)
      expect(git(wt, "rev-parse", "HEAD")).toBe(headBefore)

      const narrow = await runSandboxedCommand({
        command: "git add src/a.txt && git commit --no-verify -m sandbox-commit",
        cwd: wt,
        workspacePath: wt,
        mode: "workspace-write",
        gitWrites: "narrow",
        gitInfo,
        network: "deny",
        tmpRoot,
        timeoutMs: 20_000,
      })
      expect(narrow.ok).toBe(true)
      if (narrow.ok) expect(narrow.exitCode).toBe(0)
      expect(git(wt, "rev-parse", "HEAD")).not.toBe(headBefore)
      expect(git(wt, "log", "-1", "--format=%s")).toBe("sandbox-commit")

      const gitPointerBefore = readFileSync(join(wt, ".git"), "utf8")
      const protectedWrites: { path: string; command?: string }[] = [
        { path: join(wt, ".git") },
        { path: join(commonDir, "config") },
        { path: join(commonDir, "hooks", "pre-commit") },
        { path: join(commonDir, "packed-refs.lock") },
        { path: join(commonDir, "refs", "heads", "main.lock") },
        { path: join(commonDir, "worktrees", "task1", "commondir") },
        { path: join(commonDir, "worktrees", "task1", "gitdir") },
      ]
      for (const item of protectedWrites) {
        const result = await runSandboxedCommand({
          command: `printf x >> ${quoteShell(item.path)}`,
          cwd: wt,
          workspacePath: wt,
          mode: "workspace-write",
          gitWrites: "narrow",
          gitInfo,
          network: "deny",
          tmpRoot,
          timeoutMs: 20_000,
        })
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.exitCode).not.toBe(0)
      }
      expect(readFileSync(join(wt, ".git"), "utf8")).toBe(gitPointerBefore)
      expect(existsSync(join(commonDir, "refs", "heads", "main.lock"))).toBe(false)
      expect(readdirSync(tmpRoot)).toEqual([])
    },
    60_000,
  )

  integration(
    "serial writableScopes allow only scope writes and reject teamDir root/.git writes",
    async () => {
      const { workspace, tmpRoot } = setupPlainWorkspace()
      mkdirSync(join(workspace, "src"), { recursive: true })
      mkdirSync(join(workspace, ".git"), { recursive: true })
      writeFileSync(join(workspace, "other.txt"), "other-original\n")
      writeFileSync(join(workspace, ".git", "config"), "git-config-original\n")

      const inside = await runSandboxedCommand({
        command: "printf scoped-ok > src/new.txt && cat src/new.txt",
        cwd: workspace,
        workspacePath: workspace,
        writableScopes: [join(workspace, "src")],
        mode: "workspace-write",
        network: "deny",
        tmpRoot,
      })
      expect(inside.ok).toBe(true)
      if (inside.ok) {
        expect(inside.exitCode).toBe(0)
        expect(inside.stdout).toBe("scoped-ok")
      }
      expect(readFileSync(join(workspace, "src", "new.txt"), "utf8")).toBe("scoped-ok")

      for (const command of [
        "printf x > other.txt",
        "printf x > root-escape.txt",
        "printf x > .git/config",
        "printf x > .git/new-file",
      ]) {
        const result = await runSandboxedCommand({
          command,
          cwd: workspace,
          workspacePath: workspace,
          writableScopes: [join(workspace, "src")],
          mode: "workspace-write",
          network: "deny",
          tmpRoot,
        })
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.exitCode).not.toBe(0)
      }
      expect(readFileSync(join(workspace, "other.txt"), "utf8")).toBe("other-original\n")
      expect(readFileSync(join(workspace, ".git", "config"), "utf8")).toBe("git-config-original\n")
      expect(existsSync(join(workspace, "root-escape.txt"))).toBe(false)
      expect(existsSync(join(workspace, ".git", "new-file"))).toBe(false)
      expect(readdirSync(tmpRoot)).toEqual([])
    },
    30_000,
  )

  integration(
    "timeout kills process group, abort cancels, nonzero exit passes through, output truncates",
    async () => {
      const { workspace, tmpRoot } = setupPlainWorkspace()

      const timeoutResult = await runSandboxedCommand({
        command: "printf 'start\\n'; sleep 30 & echo CHILD:$!; wait",
        cwd: workspace,
        workspacePath: workspace,
        mode: "read-only",
        network: "deny",
        tmpRoot,
        timeoutMs: 1000,
        maxOutputBytes: 4096,
      })
      expect(timeoutResult.ok).toBe(true)
      if (timeoutResult.ok) {
        expect(timeoutResult.timedOut).toBe(true)
        expect(timeoutResult.cancelled).toBe(false)
        const match = /CHILD:(\d+)/.exec(timeoutResult.stdout)
        expect(match).not.toBeNull()
        if (match) {
          const pid = Number(match[1])
          expect(await waitUntilDead(pid)).toBe(true)
        }
      }
      expect(readdirSync(tmpRoot)).toEqual([])

      const controller = new AbortController()
      const abortPromise = runSandboxedCommand({
        command: "sleep 30",
        cwd: workspace,
        workspacePath: workspace,
        mode: "read-only",
        network: "deny",
        tmpRoot,
        timeoutMs: 15_000,
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 150)
      const abortResult = await abortPromise
      expect(abortResult.ok).toBe(true)
      if (abortResult.ok) {
        expect(abortResult.cancelled).toBe(true)
        expect(abortResult.timedOut).toBe(false)
      }
      expect(readdirSync(tmpRoot)).toEqual([])

      const exitResult = await runSandboxedCommand({
        command: "printf out-data; printf err-data >&2; exit 7",
        cwd: workspace,
        workspacePath: workspace,
        mode: "read-only",
        network: "deny",
        tmpRoot,
      })
      expect(exitResult.ok).toBe(true)
      if (exitResult.ok) {
        expect(exitResult.exitCode).toBe(7)
        expect(exitResult.stdout).toBe("out-data")
        expect(exitResult.stderr).toBe("err-data")
        expect(exitResult.stdoutTruncated).toBe(false)
        expect(exitResult.stderrTruncated).toBe(false)
      }

      const truncated = await runSandboxedCommand({
        command: "printf 0123456789abcdef; printf ABCDEFGHIJKLMNOP >&2",
        cwd: workspace,
        workspacePath: workspace,
        mode: "read-only",
        network: "deny",
        tmpRoot,
        maxOutputBytes: 8,
      })
      expect(truncated.ok).toBe(true)
      if (truncated.ok) {
        expect(truncated.exitCode).toBe(0)
        expect(truncated.stdout).toBe("01234567")
        expect(truncated.stderr).toBe("ABCDEFGH")
        expect(truncated.stdoutTruncated).toBe(true)
        expect(truncated.stderrTruncated).toBe(true)
      }
      expect(readdirSync(tmpRoot)).toEqual([])
    },
    30_000,
  )
})
