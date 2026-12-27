import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TeamEngine } from "../src/engine.ts"
import { buildTools } from "../src/tools.ts"
import { DEFAULT_SETTINGS } from "../src/templates.ts"
import { workerPrompt, reviewerPrompt } from "../src/prompts.ts"
import { evaluateTeamPermission } from "../src/permission.ts"
import {
  SANDBOX_UNAVAILABLE_CODE,
  buildSandboxTaskPermissions,
  detectSandboxBackend,
  evaluateSandboxToolHook,
} from "../src/sandbox.ts"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

const tempDirs: string[] = []

function makeTempDir(prefix = "agent-team-sandbox-int-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function fakeBackendOptions() {
  return {
    platform: "darwin",
    sandboxExecPath: "/fake/sandbox-exec",
    existsSync: () => true,
    isExecutable: () => true,
  }
}

function unavailableBackendOptions() {
  return { platform: "linux" }
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim()
}

function makeRepo(root: string): string {
  const repo = join(root, "repo")
  mkdirSync(join(repo, "src"), { recursive: true })
  runGit(repo, "init", "-q", "-b", "main")
  runGit(repo, "config", "user.email", "sandbox-int@example.test")
  runGit(repo, "config", "user.name", "Sandbox Integration")
  writeFileSync(join(repo, "src", "a.txt"), "base\n")
  runGit(repo, "add", "-A")
  runGit(repo, "commit", "-q", "-m", "init")
  return repo
}

class SandboxEnv {
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
  created: { id: string; input: any }[] = []
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0
  directory: string
  lockPath: string
  worktreeBase: string
  ctxRef: any
  hookReady: boolean
  backendOptions: any

  constructor(opts: {
    directory: string
    lockDir: string
    worktreeBase?: string
    hookReady?: boolean
    backendOptions?: any
    realBackend?: boolean
  } = {} as any) {
    this.directory = opts.directory
    this.worktreeBase = opts.worktreeBase || makeTempDir()
    this.lockPath = join(opts.lockDir, `lock-${crypto.randomUUID()}.lock`)
    this.hookReady = opts.hookReady !== false
    this.backendOptions = opts.realBackend ? undefined : opts.backendOptions === undefined ? fakeBackendOptions() : opts.backendOptions
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory: this.directory },
      tokens: tokens(10),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
    this.ctxRef = this.makeCtx()
  }

  makeCtx() {
    const env = this
    return {
      __teamLockPath: env.lockPath,
      __teamWorktreeRoot: env.worktreeBase,
      __teamSandboxHookReady: env.hookReady,
      __sandboxBackendOptions: env.backendOptions,
      location: { directory: env.directory },
      storage: {
        async get(key: string) {
          return env.store.has(key) ? JSON.parse(JSON.stringify(env.store.get(key))) : undefined
        },
        async set(key: string, value: any) {
          env.store.set(key, JSON.parse(JSON.stringify(value)))
        },
        async remove(key: string) {
          env.store.delete(key)
        },
        async scan(options: any) {
          const keys = [...env.store.keys()].filter((key) => key.startsWith(options?.prefix || "")).sort()
          let start = 0
          if (options?.after) start = keys.indexOf(options.after) + 1
          const limit = options?.limit || 100
          const page = keys.slice(start, start + limit)
          const entries = page.map((key) => ({ key, value: JSON.parse(JSON.stringify(env.store.get(key))) }))
          const next = start + limit < keys.length ? page[page.length - 1] : undefined
          return { entries, next }
        },
      },
      session: {
        async create(input: any) {
          const id = `ses_mem_${++env.counter}`
          const info = {
            id,
            parentID: input.parentID,
            title: input.title,
            agent: input.agent,
            location: input.location || { directory: env.directory },
            permissions: input.permissions,
            metadata: input.metadata,
            model: input.model,
            tokens: tokens(),
            cost: 0,
            time: { created: Date.now(), updated: Date.now() },
          }
          env.sessions.set(id, info)
          env.created.push({ id, input: JSON.parse(JSON.stringify(input)) })
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async get(input: any) {
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async move(input: any) {
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          info.location = { directory: input.directory }
          return {}
        },
        async prompt(input: any) {
          if (!env.sessions.has(input.sessionID)) throw new Error("session not found")
          env.prompts.push({ sessionID: input.sessionID, text: input.text })
          return {}
        },
        async interrupt(input: any) {
          env.interrupted.push(input.sessionID)
          return {}
        },
        async remove(input: any) {
          env.sessions.delete(input.sessionID)
          for (const [id, info] of [...env.sessions]) {
            if (info.parentID === input.sessionID) env.sessions.delete(id)
          }
          return {}
        },
      },
      event: {
        subscribe(options: any) {
          return {
            async *[Symbol.asyncIterator]() {
              while (!env.closed && !options?.signal?.aborted) {
                if (env.queue.length) {
                  yield env.queue.shift()
                  continue
                }
                await new Promise<void>((resolve) => {
                  env.waiter = resolve
                  options?.signal?.addEventListener("abort", () => resolve(), { once: true })
                })
              }
            },
          }
        },
      },
    }
  }

  ctx() {
    return this.ctxRef
  }

  promptsFor(sessionID: string) {
    return this.prompts.filter((item) => item.sessionID === sessionID)
  }

  close() {
    this.closed = true
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }
}

const engines: TeamEngine[] = []
const envs: SandboxEnv[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    try {
      await engine.stop()
    } catch {
      // ignore
    }
  }
  for (const env of envs.splice(0)) {
    try {
      env.close()
    } catch {
      // ignore
    }
    try {
      rmSync(env.worktreeBase, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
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

const testEvidence = { kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "tests pass" }

function makeTask(id: string, overrides: any = {}) {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    acceptanceCriteria: [`${id} works`],
    role: "backend",
    mode: "write",
    writeScopes: ["src"],
    requiredEvidence: ["test"],
    ...overrides,
  }
}

function makeReadTask(id: string) {
  return makeTask(id, { role: "architect", mode: "read", writeScopes: [], requiredEvidence: ["note"] })
}

async function setupEngine(opts: {
  hookReady?: boolean
  backendOptions?: any
  realBackend?: boolean
  settings?: Record<string, any>
  directory?: string
  worktreeBase?: string
} = {}) {
  const root = makeTempDir()
  const directory = opts.directory || join(root, "work")
  mkdirSync(directory, { recursive: true })
  const env = new SandboxEnv({
    directory,
    lockDir: root,
    worktreeBase: opts.worktreeBase || join(root, "worktrees"),
    hookReady: opts.hookReady,
    backendOptions: opts.backendOptions,
    realBackend: opts.realBackend,
  })
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  if (opts.settings) await engine.setSettings(opts.settings)
  return { root, env, engine, directory }
}

async function createTeamWithTasks(
  engine: TeamEngine,
  tasks: any[],
  opts: { autoApprove?: boolean } = {},
) {
  await engine.createTeam(ROOT, {
    title: "Sandbox Team",
    brief: "sandbox integration",
    acceptanceCriteria: ["works"],
    template: "standard",
    concurrency: 4,
  })
  await engine.proposePlan(ROOT, { summary: "plan", tasks })
  if (opts.autoApprove === false) return
  const snap = await engine.snapshot(ROOT)
  const res = await engine.approvePlan(ROOT, snap.team.revision)
  expect(res.ok).toBe(true)
}

describe("sandbox settings and fail-closed", () => {
  test("settings sanitize defaults, persist valid values, and legacy teams get safe sandbox defaults", async () => {
    const { env, engine } = await setupEngine()
    const initial = await engine.getSettings()
    expect(initial.settings.sandboxMode).toBe("off")
    expect(initial.settings.sandboxNetwork).toBe("deny")
    expect(initial.settings.sandboxGitWrites).toBe("off")

    const normalized = await engine.setSettings({
      sandboxMode: "workspace-write",
      sandboxNetwork: "allow",
      sandboxGitWrites: "narrow",
      roleModels: { backend: { providerID: "acme", id: "m1" } },
    })
    expect(normalized.ok).toBe(true)
    expect(normalized.settings.sandboxMode).toBe("workspace-write")
    expect(normalized.settings.sandboxNetwork).toBe("allow")
    expect(normalized.settings.sandboxGitWrites).toBe("narrow")
    expect(normalized.settings.roleModels.backend.id).toBe("m1")

    const invalid = await engine.setSettings({
      sandboxMode: "danger-full-access",
      sandboxNetwork: "broadcast",
      sandboxGitWrites: "full",
    })
    expect(invalid.settings.sandboxMode).toBe("off")
    expect(invalid.settings.sandboxNetwork).toBe("deny")
    expect(invalid.settings.sandboxGitWrites).toBe("off")
    expect(invalid.settings.roleModels.backend.id).toBe("m1")

    // legacy stored team without sandbox fields
    env.store.set("team:legacy_team", {
      id: "legacy_team",
      rootSessionID: "legacy_team",
      directory: env.directory,
      status: "completed",
      tasks: [],
      members: [],
    })
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const legacy = await env.ctx().storage.get("team:legacy_team")
    const snap = await engine2.snapshot("legacy_team")
    expect(snap.team.sandboxMode).toBe("off")
    expect(snap.team.sandboxNetwork).toBe("deny")
    expect(snap.team.sandboxGitWrites).toBe("off")
    expect(legacy).toBeTruthy()
  })

  test("legacy serial stored team with narrow git writes is normalized to off and team_exec no longer rejects as narrow", async () => {
    const root = makeTempDir()
    const directory = join(root, "legacy-work")
    mkdirSync(join(directory, "src"), { recursive: true })
    const env = new SandboxEnv({
      directory,
      lockDir: root,
      worktreeBase: join(root, "worktrees"),
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    envs.push(env)
    const legacyId = "ses_legacy_serial"
    const ownerSession = "ses_legacy_owner"
    const nowTs = Date.now()
    env.sessions.set(legacyId, {
      id: legacyId,
      title: "Legacy Root",
      location: { directory },
      tokens: tokens(1),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
    env.sessions.set(ownerSession, {
      id: ownerSession,
      parentID: legacyId,
      title: "Legacy Owner",
      agent: "team-backend",
      location: { directory },
      metadata: { agentTeam: { teamID: legacyId, taskID: "a", role: "backend", phase: "work" } },
      tokens: tokens(),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
    env.store.set(`team:${legacyId}`, {
      schemaVersion: 1,
      id: legacyId,
      rootSessionID: legacyId,
      directory,
      title: "Legacy Serial",
      brief: "legacy serial narrow",
      acceptanceCriteria: ["works"],
      template: "standard",
      risk: "normal",
      concurrency: 1,
      maxRetries: 0,
      parallelWrites: false,
      sandboxMode: "auto",
      sandboxNetwork: "deny",
      sandboxGitWrites: "narrow",
      planStatus: "approved",
      status: "active",
      planSummary: "legacy plan",
      planRevision: 1,
      planRejectedReason: "",
      approvals: { plan: { at: nowTs, reviewer: "human" } },
      tasks: [
        {
          id: "a",
          title: "Task a",
          description: "legacy task",
          acceptanceCriteria: ["a works"],
          role: "backend",
          reviewerRole: "review",
          mode: "write",
          writeScopes: ["src"],
          requiredEvidence: ["test"],
          risk: "normal",
          requiresApproval: false,
          gateApproved: true,
          blockedBy: [],
          attempts: 1,
          reworkCount: 0,
          evidence: [],
          verdicts: [],
          submissionSummary: "",
          lastReviewFeedback: [],
          lastReviewSummary: "",
          status: "in_progress",
          ownerSessionID: ownerSession,
          ownerRole: "backend",
          startedAt: nowTs,
          createdAt: nowTs,
          revision: 1,
          assignmentRound: 0,
          assignmentHistory: [],
          editHistory: [],
        },
      ],
      members: [
        {
          id: "mem_legacy",
          role: "backend",
          agent: "team-backend",
          sessionID: ownerSession,
          taskID: "a",
          phase: "work",
          status: "running",
          tokens: tokens(),
          cost: 0,
          createdAt: nowTs,
        },
      ],
      activity: [],
      metrics: {
        tasksTotal: 1,
        tasksCompleted: 0,
        firstPassAccepted: 0,
        reworkRounds: 0,
        blockedTasks: 0,
        humanInterventions: 0,
        recoverySuccess: 0,
        createdAt: nowTs,
      },
      notified: {},
      leadOutbox: [],
      messages: [],
      leadBaseline: { tokens: 0, cost: 0 },
      revision: 1,
      boardRevision: 1,
      createdAt: nowTs,
      updatedAt: nowTs,
    })
    // legacy parallel team with narrow must keep narrow
    env.store.set("team:legacy_parallel", {
      id: "legacy_parallel",
      rootSessionID: "legacy_parallel",
      directory,
      status: "completed",
      parallelWrites: true,
      sandboxMode: "auto",
      sandboxNetwork: "deny",
      sandboxGitWrites: "narrow",
      tasks: [],
      members: [],
    })

    const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine)
    await engine.start()
    const snap = await engine.snapshot(legacyId)
    expect(snap.team.sandboxMode).toBe("auto")
    expect(snap.team.sandboxGitWrites).toBe("off")
    expect(snap.team.parallelWrites).toBe(false)
    const parallelSnap = await engine.snapshot("legacy_parallel")
    expect(parallelSnap.team.parallelWrites).toBe(true)
    expect(parallelSnap.team.sandboxGitWrites).toBe("narrow")

    // normalization is persisted once; syncing again does not append more events
    const eventCount = () => [...env.store.keys()].filter((key) => key.startsWith("team-event:")).length
    const eventsAfterStart = eventCount()
    await engine.snapshot(legacyId)
    expect(eventCount()).toBe(eventsAfterStart)

    // team_exec no longer fails with the serial+narrow error; it reaches the backend failure stage
    let execError: any = null
    try {
      await engine.execTeamCommand(ownerSession, { command: "echo ok" })
    } catch (error) {
      execError = error
    }
    expect(execError).toBeTruthy()
    expect(String(execError?.message || "")).toContain("SANDBOX_SPAWN_FAILED")
    expect(String(execError?.message || "")).not.toMatch(/narrow|串行/)
  })

  test("journaled serial sandbox team with narrow is normalized once on load and stays off after restart", async () => {
    const { env, engine } = await setupEngine({
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    await createTeamWithTasks(engine, [makeTask("a")], { autoApprove: false })
    const raw = JSON.parse(JSON.stringify(engine.teams.get(ROOT)))
    raw.sandboxMode = "auto"
    raw.sandboxNetwork = "deny"
    raw.sandboxGitWrites = "narrow"
    raw.parallelWrites = false
    raw.revision = (raw.revision || 0) + 1
    await engine.journal.persistTeam(raw, { reason: "test.legacy_serial_narrow" })
    await engine.stop()

    const countEvents = () => [...env.store.keys()].filter((key) => key.startsWith("team-event:")).length
    const before = countEvents()
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const loaded = await engine2.snapshot(ROOT)
    expect(loaded.team.sandboxGitWrites).toBe("off")
    expect(countEvents()).toBe(before + 1)
    await engine2.stop()

    const countAfterNormalize = countEvents()
    const engine3 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine3)
    await engine3.start()
    const reloaded = await engine3.snapshot(ROOT)
    expect(reloaded.team.sandboxGitWrites).toBe("off")
    expect(countEvents()).toBe(countAfterNormalize)
  })

  test("createTeam rejects when sandbox hooks are not ready or backend is unavailable", async () => {
    const root = makeTempDir()
    const dirA = join(root, "a")
    mkdirSync(dirA, { recursive: true })
    const envA = new SandboxEnv({ directory: dirA, lockDir: root, hookReady: false, backendOptions: fakeBackendOptions() })
    envs.push(envA)
    const engineA = new TeamEngine(envA.ctx(), { emitChanged: async () => {} })
    engines.push(engineA)
    await engineA.start()
    await engineA.setSettings({ sandboxMode: "auto" })
    await expect(
      engineA.createTeam(ROOT, { title: "NoHook", brief: "b", acceptanceCriteria: ["x"] }),
    ).rejects.toThrow(/SANDBOX_UNAVAILABLE|fail-closed/)
    expect(envA.store.has(`team:${ROOT}`)).toBe(false)
    expect(envA.created.length).toBe(0)

    const dirB = join(root, "b")
    mkdirSync(dirB, { recursive: true })
    const envB = new SandboxEnv({ directory: dirB, lockDir: root, hookReady: true, backendOptions: unavailableBackendOptions() })
    envs.push(envB)
    const engineB = new TeamEngine(envB.ctx(), { emitChanged: async () => {} })
    engines.push(engineB)
    await engineB.start()
    await engineB.setSettings({ sandboxMode: "auto" })
    await expect(
      engineB.createTeam(ROOT, { title: "NoBackend", brief: "b", acceptanceCriteria: ["x"] }),
    ).rejects.toThrow(/SANDBOX_UNAVAILABLE|fail-closed|darwin/)
    expect(envB.store.has(`team:${ROOT}`)).toBe(false)
    expect(envB.created.length).toBe(0)
  })

  test("existing sandboxed team fails closed at dispatch and blocks tasks as sandbox_unavailable", async () => {
    const { env, engine } = await setupEngine({
      settings: { sandboxMode: "auto", autoDispatch: false },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    await createTeamWithTasks(engine, [makeTask("a")], { autoApprove: false })
    await engine.stop()
    // load the stored sandboxed team with hooks unavailable
    env.hookReady = false
    env.ctxRef.__teamSandboxHookReady = false
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const snapBefore = await engine2.snapshot(ROOT)
    const approved = await engine2.approvePlan(ROOT, snapBefore.team.revision)
    expect(approved.ok).toBe(true)
    const dispatched = await engine2.dispatchNow(ROOT)
    expect(dispatched.ok).toBe(true)
    const snap = await engine2.snapshot(ROOT)
    const taskA = snap.team.tasks.find((t: any) => t.id === "a")
    expect(taskA.status).toBe("blocked")
    expect(taskA.blockedKind).toBe("sandbox_unavailable")
    expect(snap.team.status).toBe("blocked")
    expect(env.created.length).toBe(0)
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("无法派发") || p.text.includes("沙箱不可用"))).toBe(true)
  })

  test("team_exec rejects non-sandbox team, serial narrow mode, and unavailable backend", async () => {
    const { env, engine, directory } = await setupEngine({
      settings: { sandboxMode: "off" },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    await createTeamWithTasks(engine, [makeTask("a")])
    let snap = await engine.snapshot(ROOT)
    const ownerOff = snap.team.tasks.find((t: any) => t.id === "a").ownerSessionID
    await expect(engine.execTeamCommand(ownerOff, { command: "echo hi" })).rejects.toThrow(/未启用.*沙箱/)
    const teamExec = buildTools(engine).find((tool: any) => tool.name === "team_exec")
    const toolResult = await teamExec.execute({ command: "echo hi" }, { sessionID: ownerOff })
    expect(toolResult.content).toContain("错误：")
    expect(toolResult.content).toContain("未启用")

    // serial narrow git writes is rejected at createTeam (before any team/session is created)
    const { env: env2, engine: engine2, directory: dir2 } = await setupEngine({
      settings: { sandboxMode: "auto", sandboxGitWrites: "narrow" },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    mkdirSync(join(dir2, "src"), { recursive: true })
    await expect(
      engine2.createTeam(ROOT, { title: "Serial Narrow", brief: "b", acceptanceCriteria: ["works"], template: "standard" }),
    ).rejects.toThrow(/narrow.*并行|parallelWrites/)
    expect(env2.created.length).toBe(0)
    expect(env2.store.has(`team:${ROOT}`)).toBe(false)
    expect((await engine2.snapshot(ROOT)).team).toBeNull()

    // off 时不拒绝（narrow 被忽略，无沙箱）
    const { engine: engineOffNarrow } = await setupEngine({
      settings: { sandboxMode: "off", sandboxGitWrites: "narrow" },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    await expect(
      engineOffNarrow.createTeam(ROOT, { title: "Off Narrow", brief: "b", acceptanceCriteria: ["works"], template: "standard" }),
    ).resolves.toMatchObject({ ok: true })

    // backend disappears after team was created: fail-closed with SANDBOX_UNAVAILABLE
    const { env: env3, engine: engine3, directory: dir3 } = await setupEngine({
      settings: { sandboxMode: "auto" },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    mkdirSync(join(dir3, "src"), { recursive: true })
    await createTeamWithTasks(engine3, [makeTask("a")])
    snap = await engine3.snapshot(ROOT)
    const owner3 = snap.team.tasks.find((t: any) => t.id === "a").ownerSessionID
    env3.ctxRef.__sandboxBackendOptions = unavailableBackendOptions()
    await expect(engine3.execTeamCommand(owner3, { command: "echo should-not-run" })).rejects.toThrow(
      new RegExp(SANDBOX_UNAVAILABLE_CODE),
    )
    expect(env3.created.length).toBe(1)
    void directory
    void env2
    void env
  })
})

describe("sandbox permissions, tool hook and prompts", () => {
  test("sandbox team member sessions use deny-all allowlist permissions; non-sandbox permissions stay unchanged", async () => {
    const { env, engine } = await setupEngine({
      settings: { sandboxMode: "auto" },
      hookReady: true,
      backendOptions: fakeBackendOptions(),
    })
    await createTeamWithTasks(engine, [makeTask("a", { writeScopes: ["src"] }), makeReadTask("r")])
    const writeTask = makeTask("a", { writeScopes: ["src"] })
    const readTask = makeReadTask("r")
    const workerInput = env.created.find((item) => item.input.metadata?.agentTeam?.taskID === "a" && item.input.metadata?.agentTeam?.phase === "work")
    const readerInput = env.created.find((item) => item.input.metadata?.agentTeam?.taskID === "r")
    expect(workerInput).toBeTruthy()
    expect(readerInput).toBeTruthy()
    expect(workerInput!.input.permissions).toEqual(buildSandboxTaskPermissions({ task: writeTask, isReviewer: false }))
    expect(workerInput!.input.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(workerInput!.input.permissions).toContainEqual({ action: "team_exec", resource: "*", effect: "allow" })
    expect(workerInput!.input.permissions).toContainEqual({ action: "edit", resource: "src", effect: "allow" })
    expect(workerInput!.input.permissions).toContainEqual({ action: "read", resource: "*.env", effect: "allow" })
    expect(workerInput!.input.permissions).toContainEqual({ action: "read", resource: "*.env.*", effect: "allow" })
    expect(workerInput!.input.permissions).toContainEqual({ action: "read", resource: "*.env.example", effect: "allow" })
    expect(workerInput!.input.permissions.some((rule: any) => rule.effect === "ask")).toBe(false)
    expect(readerInput!.input.permissions).toEqual(buildSandboxTaskPermissions({ task: readTask, isReviewer: false }))
    expect(readerInput!.input.permissions.filter((rule: any) => rule.action === "edit")).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
    ])

    const snap = await engine.snapshot(ROOT)
    const ownerA = snap.team.tasks.find((t: any) => t.id === "a").ownerSessionID
    await engine.submitResult(ownerA, { taskID: "a", summary: "done", evidence: [testEvidence] })
    const afterSubmit = await engine.snapshot(ROOT)
    const reviewerID = afterSubmit.team.tasks.find((t: any) => t.id === "a").reviewerSessionID
    const reviewerInput = env.created.find((item) => item.id === reviewerID)
    expect(reviewerInput).toBeTruthy()
    expect(reviewerInput!.input.permissions).toEqual(buildSandboxTaskPermissions({ task: writeTask, isReviewer: true }))
    expect(reviewerInput!.input.permissions.filter((rule: any) => rule.action === "edit")).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
    ])

    // non-sandbox path is byte-for-byte the old edit-only rules
    const { engine: offEngine } = await setupEngine({ settings: { sandboxMode: "off" }, hookReady: true, backendOptions: fakeBackendOptions() })
    await offEngine.createTeam(ROOT, { title: "Off", brief: "b", acceptanceCriteria: ["x"], template: "standard" })
    await offEngine.proposePlan(ROOT, { summary: "p", tasks: [makeTask("a", { writeScopes: ["src/a.txt"] })] })
    await offEngine.approvePlan(ROOT, (await offEngine.snapshot(ROOT)).team.revision)
    const firstMember = envs[envs.length - 1].created[0]
    expect(firstMember.input.permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/a.txt", effect: "allow" },
      { action: "edit", resource: "src/a.txt/**", effect: "allow" },
    ])
  })

  test("team prompts include sandbox instructions and conflict guidance conditionally", () => {
    const baseTeam: any = {
      id: "team",
      title: "Prompt Team",
      brief: "brief",
      parallelWrites: true,
      tasks: [],
      sandboxMode: "auto",
      sandboxNetwork: "deny",
      sandboxGitWrites: "off",
    }
    const task: any = makeTask("a", { requiredEvidence: ["test"] })
    const worktree = { path: "/tmp/wt", branch: "agent-team/team/tasks/a", baseHead: "abc", integrationBranch: "agent-team/team/integration", integrationHead: "def" }
    const offPrompt = workerPrompt({ ...baseTeam, sandboxMode: "off" }, task, { worktree })
    expect(offPrompt).not.toContain("成员命令沙箱")
    expect(offPrompt).toContain("请在当前工作树执行 git merge")

    const offSandbox = workerPrompt(baseTeam, task, { worktree })
    expect(offSandbox).toContain("成员命令沙箱已启用")
    expect(offSandbox).toContain("team_exec")
    expect(offSandbox).toContain("默认禁止网络")
    expect(offSandbox).toContain("sandboxGitWrites=off")
    expect(offSandbox).toContain("不能在沙箱内执行 git merge/commit")
    expect(offSandbox).toContain("调用 team_report_blocker 说明合并冲突")

    const narrowTeam = { ...baseTeam, sandboxGitWrites: "narrow" }
    const narrowPrompt = workerPrompt(narrowTeam, task, {
      worktree,
      mergeConflict: { integrationHead: "def", files: ["src/a.txt"] },
    })
    expect(narrowPrompt).toContain("sandboxGitWrites=narrow")
    expect(narrowPrompt).toContain("通过 team_exec")
    expect(narrowPrompt).toContain("git merge")

    const readOnlyPrompt = workerPrompt({ ...baseTeam, sandboxMode: "read-only", sandboxGitWrites: "narrow" }, task, { worktree })
    expect(readOnlyPrompt).toContain("只读沙箱")
    expect(readOnlyPrompt).toContain("team_report_blocker")
    expect(readOnlyPrompt).toContain("git 写：off")
    expect(readOnlyPrompt).not.toContain("git 写：narrow")
    expect(readOnlyPrompt).not.toContain("sandboxGitWrites=narrow")
    expect(readOnlyPrompt).toContain("沙箱读策略为放开")

    const reviewPrompt = reviewerPrompt(baseTeam, { ...task, reviewerRole: "review" })
    expect(reviewPrompt).toContain("成员命令沙箱已启用")
    expect(reviewPrompt).toContain("只读沙箱")
    expect(reviewPrompt).toContain("team_exec")
    expect(reviewPrompt).toContain("git 写：off")
    const reviewNarrowPrompt = reviewerPrompt({ ...baseTeam, sandboxGitWrites: "narrow" }, { ...task, reviewerRole: "review" })
    expect(reviewNarrowPrompt).toContain("git 写：off")
    expect(reviewNarrowPrompt).not.toContain("git 写：narrow")
    const readTaskPrompt = workerPrompt({ ...baseTeam, sandboxGitWrites: "narrow" }, { ...task, mode: "read" }, { worktree })
    expect(readTaskPrompt).toContain("git 写：off")
    expect(readTaskPrompt).not.toContain("git 写：narrow")
    const reviewOff = reviewerPrompt({ ...baseTeam, sandboxMode: "off" }, { ...task, reviewerRole: "review" })
    expect(reviewOff).not.toContain("成员命令沙箱")
  })

  test("evaluateSandboxToolHook allows safe tools and blocks shell/execute/codemode/MCP for active sandbox members only", async () => {
    const session = (sessionID: string, teamID: string) => ({
      id: sessionID,
      metadata: { agentTeam: { teamID, taskID: "t1", role: "backend", phase: "work" } },
    })
    const makeTeam = (overrides: any = {}) => ({
      id: "team_s",
      status: "active",
      sandboxMode: "auto",
      sandboxNetwork: "deny",
      sandboxGitWrites: "off",
      tasks: [{ id: "t1", mode: "write", status: "in_progress", ownerSessionID: "ses_owner" }],
      members: [{ sessionID: "ses_owner", taskID: "t1", phase: "work", status: "running" }],
      ...overrides,
    })
    const makeCtx = (teams: Record<string, any>, sessions: Record<string, any>) => ({
      session: {
        get: async ({ sessionID }: any) => {
          if (!sessions[sessionID]) throw new Error("not found")
          return { data: sessions[sessionID] }
        },
      },
      storage: {
        get: async (key: string) => teams[key.replace(/^team:/, "")],
      },
    })
    const teams = { team_s: makeTeam(), team_off: makeTeam({ id: "team_off", sandboxMode: "off" }), team_done: makeTeam({ id: "team_done", status: "completed" }) }
    const sessions = {
      ses_owner: session("ses_owner", "team_s"),
      ses_off: session("ses_off", "team_off"),
      ses_done: session("ses_done", "team_done"),
      ses_reviewer: session("ses_reviewer", "team_s"),
    }
    const ctx = makeCtx(teams, sessions)
    const ownerEvent = (tool: string, extra: any = {}) => ({ sessionID: "ses_owner", tool, codemode: false, ...extra })

    for (const tool of ["read", "grep", "glob", "edit", "write", "patch", "team_status", "team_exec", "team_submit_result"]) {
      await expect(evaluateSandboxToolHook(ctx, ownerEvent(tool))).resolves.toBeUndefined()
    }
    await expect(evaluateSandboxToolHook(ctx, ownerEvent("team_exec", { info: { id: "team_exec" } }))).resolves.toBeUndefined()
    for (const tool of ["shell", "execute", "subagent", "webfetch", "websearch", "browser", "mcp_server_tool", "unknown"]) {
      await expect(evaluateSandboxToolHook(ctx, ownerEvent(tool))).rejects.toThrow(/沙箱模式/)
    }
    await expect(evaluateSandboxToolHook(ctx, ownerEvent("team_exec", { codemode: true }))).rejects.toThrow(/Code Mode/)
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_owner", tool: "read", info: { id: "shell" } })).rejects.toThrow(
      /shell/,
    )

    // reviewer/read-only: edit tools blocked, read/team_exec allowed
    teams.team_s.tasks.push({ id: "t2", mode: "write", status: "review", reviewerSessionID: "ses_reviewer" })
    teams.team_s.members.push({ sessionID: "ses_reviewer", taskID: "t2", phase: "review", status: "running" })
    for (const tool of ["edit", "write", "patch", "shell"]) {
      await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_reviewer", tool, codemode: false })).rejects.toThrow(/沙箱模式/)
    }
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_reviewer", tool: "read", codemode: false })).resolves.toBeUndefined()
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_reviewer", tool: "team_exec", codemode: false })).resolves.toBeUndefined()

    // non-sandbox, terminal, unknown sessions are allowed/no-op
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_off", tool: "shell", codemode: false })).resolves.toBeUndefined()
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_done", tool: "shell", codemode: false })).resolves.toBeUndefined()
    await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_unknown", tool: "shell", codemode: false })).resolves.toBeUndefined()

    // active sandbox team: retired/cancelled member or cancelled task blocks every tool
    teams.team_s.members.push({ sessionID: "ses_retired", taskID: "t1", phase: "work", status: "cancelled", retiredAt: 123 })
    sessions.ses_retired = session("ses_retired", "team_s")
    for (const tool of ["shell", "read", "team_exec", "team_status"]) {
      await expect(evaluateSandboxToolHook(ctx, { sessionID: "ses_retired", tool, codemode: false })).rejects.toThrow(
        /成员已退休或任务已取消，禁止调用任何工具/,
      )
    }
    teams.team_s.tasks.push({ id: "t3", mode: "write", status: "cancelled", ownerSessionID: "ses_cancelled_task" })
    teams.team_s.members.push({ sessionID: "ses_cancelled_task", taskID: "t3", phase: "work", status: "running" })
    sessions.ses_cancelled_task = session("ses_cancelled_task", "team_s")
    for (const tool of ["read", "team_exec", "edit"]) {
      await expect(
        evaluateSandboxToolHook(ctx, { sessionID: "ses_cancelled_task", tool, codemode: false }),
      ).rejects.toThrow(/成员已退休或任务已取消，禁止调用任何工具/)
    }
  })

  test("permission hook denies shell/execute for active sandbox team members without changing non-sandbox behavior", async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, "src"), { recursive: true })
    writeFileSync(join(dir, "src", "a.txt"), "x\n")
    const team = {
      id: "team_p",
      status: "active",
      parallelWrites: true,
      directory: dir,
      sandboxMode: "auto",
      tasks: [{ id: "t1", status: "in_progress", mode: "write", writeScopes: ["src"], worktreePath: join(dir, "src"), ownerSessionID: "ses_p" }],
      members: [{ sessionID: "ses_p", taskID: "t1", phase: "work", status: "running" }],
    }
    const ctx = {
      session: { get: async () => ({ data: { id: "ses_p", location: { directory: dir }, metadata: { agentTeam: { teamID: "team_p", taskID: "t1" } } } }) },
      storage: { get: async (key: string) => (key === "team:team_p" ? team : undefined) },
    }
    for (const action of ["shell", "execute", "webfetch", "websearch", "subagent"]) {
      const event: any = { sessionID: "ses_p", action, resources: ["echo hi"], effect: "allow", message: "" }
      await evaluateTeamPermission(ctx, event)
      expect(event.effect).toBe("deny")
    }
    const readEnvEvent: any = { sessionID: "ses_p", action: "read", resources: [join(dir, ".env")], effect: "allow", message: "" }
    await evaluateTeamPermission(ctx, readEnvEvent)
    expect(readEnvEvent.effect).toBe("allow")
    const offCtx = {
      ...ctx,
      storage: { get: async (key: string) => (key === "team:team_p" ? { ...team, sandboxMode: "off" } : undefined) },
    }
    const offEvent: any = { sessionID: "ses_p", action: "shell", resources: ["echo hi"], effect: "allow", message: "" }
    await evaluateTeamPermission(offCtx, offEvent)
    expect(offEvent.effect).toBe("allow")
  })
})

const HAS_SEATBELT = detectSandboxBackend().available
const integration = HAS_SEATBELT ? test : test.skip

describe("engine team_exec real Seatbelt integration", () => {
  integration(
    "serial sandboxed team: scoped write allowed, outside/.git denied, network denied, read-only reviewer blocked, tool returns structured exit",
    async () => {
      const { env, engine, directory } = await setupEngine({
        settings: { sandboxMode: "auto", sandboxNetwork: "deny", sandboxGitWrites: "off" },
        hookReady: true,
        realBackend: true,
      })
      mkdirSync(join(directory, "src"), { recursive: true })
      writeFileSync(join(directory, "src", "a.txt"), "base\n")
      writeFileSync(join(directory, ".env"), "SANDBOX_ENV_VISIBLE=1\n")
      mkdirSync(join(directory, ".git"), { recursive: true })
      writeFileSync(join(directory, ".git", "config"), "git-config-original\n")

      await createTeamWithTasks(engine, [makeTask("a", { writeScopes: ["src"] })])
      let snap = await engine.snapshot(ROOT)
      const taskA = snap.team.tasks.find((t: any) => t.id === "a")
      const owner = taskA.ownerSessionID
      expect(owner).toBeTruthy()
      expect(snap.team.sandboxMode).toBe("auto")
      expect(snap.team.sandboxNetwork).toBe("deny")
      expect(snap.team.sandboxGitWrites).toBe("off")

      const inside = await engine.execTeamCommand(owner, { command: "printf sandbox-ok > src/inside.txt && cat src/inside.txt", timeoutMs: 10_000 })
      expect(inside.ok).toBe(true)
      expect(inside.exitCode).toBe(0)
      expect(inside.stdout).toBe("sandbox-ok")
      expect(inside.mode).toBe("workspace-write")
      expect(inside.backend).toBe("seatbelt")
      expect(readFileSync(join(directory, "src", "inside.txt"), "utf8")).toBe("sandbox-ok")

      // MVP read policy is open: .env is readable (only write/network are restricted)
      const envRead = await engine.execTeamCommand(owner, { command: "cat .env", timeoutMs: 10_000 })
      expect(envRead.ok).toBe(true)
      expect(envRead.exitCode).toBe(0)
      expect(envRead.stdout).toContain("SANDBOX_ENV_VISIBLE=1")

      const outside = await engine.execTeamCommand(owner, { command: "printf x > other.txt", timeoutMs: 10_000 })
      expect(outside.ok).toBe(true)
      expect(outside.exitCode).not.toBe(0)
      expect(existsSync(join(directory, "other.txt"))).toBe(false)

      const gitWrite = await engine.execTeamCommand(owner, { command: "printf x > .git/config", timeoutMs: 10_000 })
      expect(gitWrite.ok).toBe(true)
      expect(gitWrite.exitCode).not.toBe(0)
      expect(readFileSync(join(directory, ".git", "config"), "utf8")).toBe("git-config-original\n")

      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response("engine-net-ok")
        },
      })
      try {
        const denied = await engine.execTeamCommand(owner, {
          command: `/usr/bin/curl -sS --max-time 2 ${JSON.stringify(`http://127.0.0.1:${server.port}/`)}`,
          timeoutMs: 8_000,
        })
        expect(denied.ok).toBe(true)
        expect(denied.exitCode).not.toBe(0)
        expect(denied.stdout).not.toContain("engine-net-ok")
      } finally {
        server.stop(true)
      }

      const teamExec = buildTools(engine).find((tool: any) => tool.name === "team_exec")!
      const toolResult = await teamExec.execute(
        { command: "printf tool-out; printf tool-err >&2; exit 5" },
        { sessionID: owner, signal: new AbortController().signal },
      )
      expect(typeof toolResult.content).toBe("string")
      expect(toolResult.content).toContain("exitCode=5")
      expect(toolResult.content).toContain("timedOut=false")
      expect(toolResult.content).toContain("tool-out")
      expect(toolResult.content).toContain("tool-err")
      expect(toolResult.metadata.exitCode).toBe(5)
      expect(toolResult.metadata.mode).toBe("workspace-write")

      // timeout/tool return shape via engine while owner is active
      const timeout = await engine.execTeamCommand(owner, { command: "sleep 30 & wait", timeoutMs: 1_000 })
      expect(timeout.ok).toBe(true)
      expect(timeout.timedOut).toBe(true)
      expect(timeout.cancelled).toBe(false)

      // lead cannot call team_exec
      await expect(engine.execTeamCommand(ROOT, { command: "echo nope" })).rejects.toThrow(/只有团队成员/)

      // submit → independent reviewer runs read-only
      await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })
      snap = await engine.snapshot(ROOT)
      const reviewer = snap.team.tasks.find((t: any) => t.id === "a").reviewerSessionID
      expect(reviewer).toBeTruthy()
      const reviewWrite = await engine.execTeamCommand(reviewer, { command: "printf x > reviewer-write.txt", timeoutMs: 10_000 })
      expect(reviewWrite.ok).toBe(true)
      expect(reviewWrite.exitCode).not.toBe(0)
      expect(reviewWrite.mode).toBe("read-only")
      expect(existsSync(join(directory, "reviewer-write.txt"))).toBe(false)
      const reviewRead = await engine.execTeamCommand(reviewer, { command: "cat src/inside.txt", timeoutMs: 10_000 })
      expect(reviewRead.ok).toBe(true)
      expect(reviewRead.exitCode).toBe(0)
      expect(reviewRead.stdout).toBe("sandbox-ok")
      expect(env.created.length).toBeGreaterThanOrEqual(2)
    },
    60_000,
  )

  integration(
    "parallel narrow git writes: team_exec can add/commit on task branch while common config remains protected",
    async () => {
      const root = makeTempDir()
      const repo = makeRepo(root)
      const worktreeBase = join(root, "worktrees")
      mkdirSync(worktreeBase, { recursive: true })
      const env = new SandboxEnv({
        directory: repo,
        lockDir: root,
        worktreeBase,
        hookReady: true,
        realBackend: true,
      })
      envs.push(env)
      const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
      engines.push(engine)
      await engine.start()
      await engine.setSettings({
        parallelWrites: true,
        sandboxMode: "auto",
        sandboxNetwork: "deny",
        sandboxGitWrites: "narrow",
      })
      await createTeamWithTasks(engine, [makeTask("a", { writeScopes: ["src"] })])
      const snap = await engine.snapshot(ROOT)
      const taskA = snap.team.tasks.find((t: any) => t.id === "a")
      const owner = taskA.ownerSessionID
      const wt = taskA.worktreePath
      expect(owner).toBeTruthy()
      expect(wt).toBeTruthy()

      const commit = await engine.execTeamCommand(owner, {
        command: "printf change >> src/a.txt && git add src/a.txt && git commit --no-verify -m narrow-commit",
        timeoutMs: 20_000,
      })
      expect(commit.ok).toBe(true)
      expect(commit.exitCode).toBe(0)
      expect(runGit(wt, "log", "-1", "--format=%s")).toBe("narrow-commit")

      const commonDir = realpathSync(runGit(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"))
      const configPath = join(commonDir, "config")
      const configBefore = readFileSync(configPath, "utf8")
      const protectedWrite = await engine.execTeamCommand(owner, {
        command: `printf pwn >> ${JSON.stringify(configPath)}`,
        timeoutMs: 10_000,
      })
      expect(protectedWrite.ok).toBe(true)
      expect(protectedWrite.exitCode).not.toBe(0)
      expect(readFileSync(configPath, "utf8")).toBe(configBefore)

      // detached/wrong branch must fail clearly when narrow git writes are requested
      runGit(wt, "checkout", "--detach", "-q")
      await expect(engine.execTeamCommand(owner, { command: "echo hi" })).rejects.toThrow(/任务分支|detached HEAD/)
      expect(env.created.length).toBe(1)
    },
    60_000,
  )
})
