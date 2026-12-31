import { afterEach, describe, expect, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"
import { buildTools } from "../src/tools.ts"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

function git(repo: string, args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim()
}

function makeRepo(withSubdir = false) {
  const dir = mkdtempSync(join(tmpdir(), "agent-team-lifecycle-"))
  git(dir, ["init", "-q", "-b", "main"])
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "a.txt"), "base-a\n")
  writeFileSync(join(dir, "src", "b.txt"), "base-b\n")
  writeFileSync(join(dir, "src", "shared.txt"), "base-shared\n")
  if (withSubdir) {
    mkdirSync(join(dir, "app", "src"), { recursive: true })
    writeFileSync(join(dir, "app", "src", "a.txt"), "app-base-a\n")
    writeFileSync(join(dir, "app", "src", "b.txt"), "app-base-b\n")
  }
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "init"])
  return dir
}

class Env {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/agent-team-lifecycle-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
  failPromptFor = new Set<string>()
  failMoveFor = new Set<string>()
  created: { id: string; input: any }[] = []
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0
  worktreeBase: string
  directory: string

  constructor(directory: string, worktreeBase?: string) {
    this.directory = directory
    this.worktreeBase = worktreeBase || mkdtempSync(join(tmpdir(), "agent-team-lifecycle-wt-"))
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory },
      tokens: tokens(10),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
  }

  pushEvent(event: any) {
    this.queue.push(event)
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }

  close() {
    this.closed = true
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }

  promptsFor(sessionID: string) {
    return this.prompts.filter((item) => item.sessionID === sessionID)
  }

  ctx(): any {
    const env = this
    return {
      __teamLockPath: env.lockPath,
      __teamWorktreeRoot: env.worktreeBase,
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
          let location = input.location
          if (input.parentID) {
            const parent = env.sessions.get(input.parentID)
            location = parent ? { directory: parent.location.directory } : input.location
          }
          const info = {
            id,
            parentID: input.parentID,
            title: input.title,
            agent: input.agent,
            location,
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
          if (env.failMoveFor.has(input.sessionID)) throw new Error("move failed")
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          info.location = { directory: input.directory }
          return {}
        },
        async prompt(input: any) {
          if (env.failPromptFor.has(input.sessionID)) throw new Error("prompt failed")
          if (!env.sessions.has(input.sessionID)) throw new Error("session not found")
          env.prompts.push({ sessionID: input.sessionID, text: input.text })
          return {}
        },
        async interrupt(input: any) {
          env.interrupted.push(input.sessionID)
          return {}
        },
        async remove(input: any) {
          const sid = input.sessionID
          env.sessions.delete(sid)
          for (const [id, info] of [...env.sessions]) {
            if (info.parentID === sid) env.sessions.delete(id)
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
}

const engines: TeamEngine[] = []
const envs: Env[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    try {
      await engine.stop()
    } catch {}
  }
  for (const env of envs.splice(0)) {
    try {
      env.close()
    } catch {}
    try {
      rmSync(env.worktreeBase, { recursive: true, force: true })
    } catch {}
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function setup(kind: "serial" | "parallel" = "serial", opts: { subdir?: boolean } = {}) {
  const dir = kind === "parallel" ? makeRepo(Boolean(opts.subdir)) : mkdtempSync(join(tmpdir(), "agent-team-lifecycle-serial-"))
  dirs.push(dir)
  const directory = kind === "parallel" && opts.subdir ? join(dir, "app") : dir
  const env = new Env(directory)
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  if (kind === "parallel") {
    const res = await engine.setSettings({ parallelWrites: true })
    expect(res.ok).toBe(true)
  }
  return { dir, env, engine }
}

const testEvidence = { kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "tests pass" }
const reviewEvidence = { kind: "review", status: "passed", summary: "reviewed diff and tests" }

const task = (id: string, overrides: any = {}) => ({
  id,
  title: `Task ${id}`,
  description: `Do ${id}`,
  acceptanceCriteria: [`${id} works`],
  role: "backend",
  mode: "write",
  writeScopes: [`src/${id}.txt`],
  requiredEvidence: ["test"],
  ...overrides,
})

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((t: any) => t.id === id)
}

function memberOf(snap: any, sessionID: string) {
  return snap.team.members.find((m: any) => m.sessionID === sessionID)
}

async function createPlan(
  engine: TeamEngine,
  tasks: any[],
  opts: { concurrency?: number; template?: string; autoApprove?: boolean; team?: any } = {},
) {
  await engine.createTeam(ROOT, {
    title: "Lifecycle",
    brief: "lifecycle tests",
    acceptanceCriteria: ["works"],
    template: opts.template || "standard",
    concurrency: opts.concurrency,
    ...(opts.team || {}),
  })
  await engine.proposePlan(ROOT, { summary: "plan", tasks })
  if (opts.autoApprove === false) return
  const snap = await engine.snapshot(ROOT)
  const res = await engine.approvePlan(ROOT, snap.team.revision)
  expect(res.ok).toBe(true)
}

async function submitOwner(engine: TeamEngine, taskID: string, evidence: any[] = [testEvidence]) {
  const snap = await engine.snapshot(ROOT)
  const owner = taskOf(snap, taskID).ownerSessionID
  const res = await engine.submitResult(owner, { taskID, summary: `done ${taskID}`, evidence })
  expect(res.ok).toBe(true)
  return owner
}

async function passReview(engine: TeamEngine, taskID: string) {
  const snap = await engine.snapshot(ROOT)
  const reviewer = taskOf(snap, taskID).reviewerSessionID
  expect(reviewer).toBeTruthy()
  return engine.recordVerdict(reviewer, {
    taskID,
    decision: "pass",
    summary: "looks good",
    findings: [],
    evidence: [reviewEvidence],
  })
}

async function writeAndSubmit(engine: TeamEngine, taskID: string, files: Record<string, string>) {
  const snap = await engine.snapshot(ROOT)
  const t = taskOf(snap, taskID)
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(t.worktreePath, rel), content)
  return engine.submitResult(t.ownerSessionID, {
    taskID,
    summary: `done ${taskID}`,
    evidence: [testEvidence],
  }, 30000)
}

async function waitEventQueue(env: Env) {
  const start = Date.now()
  while (Date.now() - start < 1000) {
    if (env.queue.length === 0 && env.waiter) return
    await tick(10)
  }
}

describe("lifecycle: dispatch pause/resume", () => {
  test("pause blocks new dispatch, keeps in-flight submit/verdict and reconcile does not auto-block; resume dispatches", async () => {
    const { env, engine } = await setup("serial")
    const readTask = (id: string) =>
      task(id, { role: "architect", mode: "read", writeScopes: [], requiredEvidence: ["note"] })
    await createPlan(engine, [task("a"), readTask("b"), readTask("c")], { concurrency: 3 })
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const ownerB = taskOf(snap, "b").ownerSessionID
    const ownerC = taskOf(snap, "c").ownerSessionID
    expect(ownerA && ownerB && ownerC).toBeTruthy()
    await submitOwner(engine, "a")
    snap = await engine.snapshot(ROOT)
    const reviewerA = taskOf(snap, "a").reviewerSessionID
    expect(reviewerA).toBeTruthy()

    const stale = await engine.pauseTeam(ROOT, { reason: "hold", expectedRevision: snap.team.revision - 1 })
    expect(stale.ok).toBe(false)
    expect(stale.conflict).toBe(true)

    const paused = await engine.pauseTeam(ROOT, { reason: "hold all", expectedRevision: snap.team.revision })
    expect(paused.ok).toBe(true)
    expect(paused.team.dispatchPaused).toBe(true)
    expect(paused.team.pauseReason).toBe("hold all")
    expect(paused.team.status).toBe("active")
    expect(env.interrupted.length).toBe(0)
    const pausedAgain = await engine.pauseTeam(ROOT, {})
    expect(pausedAgain.ok).toBe(true)
    const manual = await engine.dispatchNow(ROOT)
    expect(manual.ok).toBe(false)
    expect(manual.error).toContain("已暂停派发")
    const statusTool = buildTools(engine).find((tool: any) => tool.name === "team_status")!
    const status = await statusTool.execute({}, { sessionID: ROOT })
    expect(status.content).toContain("派发已暂停")
    expect(status.content).toContain("paused=是")
    expect(status.content).toContain("hold all")

    // in-flight reviewer can still pass while paused
    const passA = await engine.recordVerdict(reviewerA, {
      taskID: "a",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    expect(passA.next).toBe("done")

    // in-flight implementer can still submit; review waits for resume
    await submitOwner(engine, "b", [{ kind: "note", status: "passed", summary: "notes" }])
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("review")
    expect(taskOf(snap, "b").reviewerSessionID).toBeUndefined()

    // paused reconcile must update status but skip static stall reminder/auto-block
    env.sessions.get(ownerC)!.time = { created: 1, updated: 2, busy: 1, idle: 2 }
    const raw = engine.teams.get(ROOT)!
    const cMember = raw.members.find((m: any) => m.sessionID === ownerC)
    cMember.status = "idle"
    cMember.promptedAt = Date.now() - 20000
    cMember.idleSince = Date.now() - 20000
    cMember.stallReminders = 0
    await engine.saveTeam(raw)
    const promptsBefore = env.promptsFor(ownerC).length
    await engine.reconcileTeam(ROOT)
    const afterReconcile = await engine.snapshot(ROOT)
    expect(taskOf(afterReconcile, "c").status).toBe("in_progress")
    expect(memberOf(afterReconcile, ownerC).status).toBe("idle")
    expect(memberOf(afterReconcile, ownerC).stallReminders).toBe(0)
    expect(env.promptsFor(ownerC).length).toBe(promptsBefore)

    const resumed = await engine.resumeTeam(ROOT, {})
    expect(resumed.ok).toBe(true)
    expect(resumed.team.dispatchPaused).toBe(false)
    snap = await engine.snapshot(ROOT)
    // resume auto-dispatches reviewer for b
    const reviewerB = taskOf(snap, "b").reviewerSessionID
    expect(reviewerB).toBeTruthy()
    expect(memberOf(snap, ownerC).stallReminders).toBe(0)
    await engine.recordVerdict(reviewerB, {
      taskID: "b",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    await submitOwner(engine, "c", [{ kind: "note", status: "passed", summary: "notes" }])
    await passReview(engine, "c")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(taskOf(snap, "b").status).toBe("done")
    expect(taskOf(snap, "c").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")

    // root-only guards
    const owner = taskOf(snap, "a").ownerSessionID
    for (const [method, args] of [
      ["pauseTeam", {}],
      ["resumeTeam", {}],
      ["cancelTask", { taskID: "a" }],
      ["editTask", { taskID: "a", patch: { title: "x" } }],
      ["reassignTask", { taskID: "a", seat: "owner" }],
    ] as const) {
      const memberRes = await (engine as any)[method](owner, args)
      expect(memberRes.ok).toBe(false)
      expect(memberRes.error).toMatch(/根会话|没有团队/)
      const missingRes = await (engine as any)[method]("ses_none", args)
      expect(missingRes.ok).toBe(false)
      expect(missingRes.error).toContain("没有团队")
    }
  })

  test("manual dispatch mode resume only clears pause; dispatchNow starts pending work", async () => {
    const { engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a")])
    expect((await engine.pauseTeam(ROOT, { reason: "manual hold" })).ok).toBe(true)
    const resumed = await engine.resumeTeam(ROOT, {})
    expect(resumed.ok).toBe(true)
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("pending")
    expect(taskOf(snap, "a").ownerSessionID).toBeUndefined()
    const dispatched = await engine.dispatchNow(ROOT)
    expect(dispatched.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBeTruthy()
  })
})

describe("lifecycle: persistence defaults", () => {
  test("legacy stored team without new lifecycle fields gets safe defaults on load", async () => {
    const { env, engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a")], { autoApprove: false })
    await engine.stop()
    const stored = env.store.get(`team:${ROOT}`)
    expect(stored).toBeTruthy()
    delete stored.dispatchPaused
    delete stored.pausedAt
    delete stored.pauseReason
    for (const t of stored.tasks) {
      delete t.assignmentRound
      delete t.assignmentHistory
      delete t.editHistory
      delete t.cancelReason
      delete t.cancelAt
    }
    env.store.set(`team:${ROOT}`, stored)
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const snap = await engine2.snapshot(ROOT)
    expect(snap.team.dispatchPaused).toBe(false)
    expect(snap.team.pausedAt).toBeUndefined()
    const a = taskOf(snap, "a")
    expect(a.assignmentRound).toBe(0)
    expect(a.assignmentHistory).toEqual([])
    expect(a.editHistory).toEqual([])
    expect(a.cancelReason).toBeUndefined()
    expect(a.cancelAt).toBeUndefined()
  })
})

describe("lifecycle: cancelTask", () => {
  test("cascade cancels dependents, blocks team without deliverable, rejects finalize, idempotent and root-only", async () => {
    const { env, engine } = await setup("serial")
    await createPlan(
      engine,
      [task("a"), task("b", { blockedBy: ["a"] }), task("c", { blockedBy: ["b"] })],
      { concurrency: 3 },
    )
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const needsCascade = await engine.cancelTask(ROOT, { taskID: "a" })
    expect(needsCascade.ok).toBe(false)
    expect(needsCascade.affectedTaskIDs).toEqual(["a", "b", "c"])
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")

    const cancelled = await engine.cancelTask(ROOT, { taskID: "a", reason: "descoped", cascade: true })
    expect(cancelled.ok).toBe(true)
    expect(cancelled.cancelledTaskIDs).toEqual(["a", "b", "c"])
    snap = await engine.snapshot(ROOT)
    for (const id of ["a", "b", "c"]) {
      expect(taskOf(snap, id).status).toBe("cancelled")
      expect(taskOf(snap, id).cancelReason).toBe("descoped")
      expect(taskOf(snap, id).cancelAt).toBeGreaterThan(0)
    }
    expect(env.interrupted).toContain(ownerA)
    expect(memberOf(snap, ownerA).status).toBe("cancelled")
    expect(memberOf(snap, ownerA).retiredAt).toBeGreaterThan(0)
    expect(memberOf(snap, ownerA).retiredReason).toBe("任务取消")
    expect(snap.team.status).toBe("blocked")
    expect(snap.team.activity.some((item: any) => item.type === "team.no_deliverable")).toBe(true)
    const again = await engine.cancelTask(ROOT, { taskID: "a" })
    expect(again.ok).toBe(true)

    await expect(
      engine.finalize(ROOT, { summary: "x", acceptance: [{ criterion: "works", met: true, evidence: "e" }] }),
    ).rejects.toThrow(/没有可交付/)
    const statusTool = buildTools(engine).find((tool: any) => tool.name === "team_status")!
    const status = await statusTool.execute({}, { sessionID: ROOT })
    expect(status.content).toContain("取消原因=descoped")
  })

  test("cancelling a pending task rejects new dependencies on it; remaining done work finalizes; cancelled refs rejected", async () => {
    const { env, engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a"), task("b")])
    const cancelled = await engine.cancelTask(ROOT, { taskID: "b", reason: "skip" })
    expect(cancelled.ok).toBe(true)
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("cancelled")
    await expect(
      engine.addTask(ROOT, { task: task("c", { blockedBy: ["b"] }) }),
    ).rejects.toThrow(/已取消任务/)
    await expect(engine.dispatchNow(ROOT)).resolves.toMatchObject({ ok: true })
    await submitOwner(engine, "a")
    snap = await engine.snapshot(ROOT)
    await engine.dispatchNow(ROOT)
    snap = await engine.snapshot(ROOT)
    const reviewerA = taskOf(snap, "a").reviewerSessionID
    expect(reviewerA).toBeTruthy()
    await engine.recordVerdict(reviewerA, {
      taskID: "a",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(taskOf(snap, "b").status).toBe("cancelled")
    expect(snap.team.status).toBe("integration_ready")
    await expect(
      engine.finalize(ROOT, {
        summary: "bad ref",
        acceptance: [{ criterion: "works", met: true, evidence: "e", taskIDs: ["b"] }],
      }),
    ).rejects.toThrow(/不能引用已取消任务/)
    await expect(
      engine.finalize(ROOT, {
        summary: "bad ref",
        acceptance: [{ criterion: "works", met: true, evidence: "e", taskIDs: ["missing"] }],
      }),
    ).rejects.toThrow(/不存在的任务/)
    const fin = await engine.finalize(ROOT, {
      summary: "done",
      acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }],
    })
    expect(fin.ok).toBe(true)
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
  })

  test("cancelling active task retires member, preserves other active task, and late events do not overwrite retirement", async () => {
    const { env, engine } = await setup("serial")
    await createPlan(
      engine,
      [task("a"), task("b", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: ["note"] })],
      { concurrency: 2 },
    )
    let snap = await engine.snapshot(ROOT)
    const ownerB = taskOf(snap, "b").ownerSessionID
    const cancelled = await engine.cancelTask(ROOT, { taskID: "b", reason: "drop b" })
    expect(cancelled.ok).toBe(true)
    expect(env.interrupted).toContain(ownerB)
    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: ownerB } })
    await waitEventQueue(env)
    env.pushEvent({ type: "session.status", properties: { sessionID: ownerB, status: { type: "idle" } } })
    await waitEventQueue(env)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("cancelled")
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(memberOf(snap, ownerB).status).toBe("cancelled")
    expect(snap.team.status).toBe("active")
    await submitOwner(engine, "a")
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
  })

  test("done downstream blocks upstream cancellation", async () => {
    const { engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a"), task("b", { blockedBy: ["a"] })])
    const raw = engine.teams.get(ROOT)!
    raw.tasks.find((t: any) => t.id === "a").status = "in_progress"
    raw.tasks.find((t: any) => t.id === "b").status = "done"
    await engine.saveTeam(raw)
    const res = await engine.cancelTask(ROOT, { taskID: "a", cascade: true })
    expect(res.ok).toBe(false)
    expect(res.error).toContain("已完成的下游任务")
    expect(res.affectedTaskIDs).toEqual(["b"])
  })

  test("parallel cancel keeps worktree until terminal cleanup and cleanup/delete converge", async () => {
    const { dir, env, engine } = await setup("parallel")
    await createPlan(engine, [task("a"), task("b")], { concurrency: 2 })
    let snap = await engine.snapshot(ROOT)
    const bTask = taskOf(snap, "b")
    const bOwner = bTask.ownerSessionID
    const bWorktree = bTask.worktreePath
    const bBranch = bTask.worktreeBranch
    await writeAndSubmit(engine, "a", { "src/a.txt": "A-change\n" })
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")

    const cancelled = await engine.cancelTask(ROOT, { taskID: "b", reason: "leave out" })
    expect(cancelled.ok).toBe(true)
    expect(env.interrupted).toContain(bOwner)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("cancelled")
    expect(existsSync(bWorktree)).toBe(true)
    expect(git(dir, ["branch", "--list", bBranch])).toContain(bBranch)
    // a done + b cancelled => all resolved with deliverable; parallel applied
    expect(snap.team.status).toBe("integration_ready")
    expect(snap.team.integrationState).toBe("applied")
    expect(taskOf(snap, "a").status).toBe("done")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-change\n")

    // retryApply must allow cancelled tasks as long as one done exists
    const raw = engine.teams.get(ROOT)!
    raw.integrationState = "pending"
    raw.appliedHead = raw.baseCommit
    raw.status = "blocked"
    await engine.saveTeam(raw)
    const retry = await engine.retryApply(ROOT)
    expect(retry.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.integrationState).toBe("applied")
    expect(snap.team.status).toBe("integration_ready")

    const fin = await engine.finalize(ROOT, {
      summary: "only a",
      acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }],
    })
    expect(fin.ok).toBe(true)
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    expect(existsSync(bWorktree)).toBe(false)
    expect(git(dir, ["branch", "--list", bBranch])).toBe("")
    expect(accepted.team.retainedWork).toBeUndefined()
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 40000)

  test("parallel cancel of task in review cleans review snapshot and converges at terminal cleanup", async () => {
    const { dir, engine } = await setup("parallel")
    await createPlan(engine, [task("a"), task("b")], { concurrency: 2 })
    await writeAndSubmit(engine, "b", { "src/b.txt": "B-change\n" })
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("review")
    const reviewPathB = taskOf(snap, "b").reviewWorktreePath
    const bWorktree = taskOf(snap, "b").worktreePath
    const bBranch = taskOf(snap, "b").worktreeBranch
    const bReviewer = taskOf(snap, "b").reviewerSessionID
    expect(bReviewer).toBeTruthy()
    const cancelled = await engine.cancelTask(ROOT, { taskID: "b", reason: "cancel review" })
    expect(cancelled.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("cancelled")
    expect(existsSync(reviewPathB)).toBe(false)
    expect(taskOf(snap, "b").reviewWorktreePath).toBeUndefined()
    expect(taskOf(snap, "b").reviewerSessionID).toBe(bReviewer)
    expect(memberOf(snap, bReviewer).status).toBe("cancelled")
    await writeAndSubmit(engine, "a", { "src/a.txt": "A\n" })
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    await engine.finalize(ROOT, { summary: "ok", acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(existsSync(bWorktree)).toBe(false)
    expect(git(dir, ["branch", "--list", bBranch])).toBe("")
    expect(accepted.team.retainedWork).toBeUndefined()
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  }, 40000)
})

describe("lifecycle: supersedes and task management tools", () => {
  test("supersedes atomically cancels blocked/rework/pending tasks, retires seats, records audit and commits once", async () => {
    const { env, engine } = await setup("serial")
    const readTask = (id: string) =>
      task(id, { role: "architect", mode: "read", writeScopes: [], requiredEvidence: ["note"] })
    await createPlan(engine, [readTask("a"), readTask("b"), task("c")], { concurrency: 2 })
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const ownerB = taskOf(snap, "b").ownerSessionID
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("in_progress")
    expect(taskOf(snap, "c").status).toBe("pending")
    await engine.setSettings({ autoDispatch: false })
    await engine.reportBlocker(ownerA, { taskID: "a", reason: "stuck A" })
    await engine.reportBlocker(ownerB, { taskID: "b", reason: "stuck B" })
    const retried = await engine.retryTask(ROOT, "b")
    expect(retried.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "b").status).toBe("rework")
    expect(taskOf(snap, "c").status).toBe("pending")
    const revisionBefore = snap.team.revision
    const emitted: any[] = []
    const prevEmit = engine.emitChanged
    engine.emitChanged = async (payload: any) => {
      emitted.push(payload)
      await prevEmit(payload)
    }
    const added = await engine.addTask(ROOT, { task: task("n"), supersedes: ["a", "b", "c"] })
    engine.emitChanged = prevEmit
    expect(added.ok).toBe(true)
    expect(added.supersededTaskIDs).toEqual(["a", "b", "c"])
    expect(added.message).toContain("替代取消任务 a、b、c")
    expect(emitted.length).toBe(1)
    expect(emitted[0].reason).toBe("task.added")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.revision).toBe(revisionBefore + 1)
    expect(snap.team.status).toBe("active")
    expect(taskOf(snap, "n").status).toBe("pending")
    for (const id of ["a", "b", "c"]) {
      const t = taskOf(snap, id)
      expect(t.status).toBe("cancelled")
      expect(t.cancelReason).toBe("被新任务 n 替代")
      expect(t.cancelAt).toBeGreaterThan(0)
      expect(t.supersededBy).toBe("n")
      expect(t.blockedReason).toBeUndefined()
      expect(t.blockedKind).toBeUndefined()
      expect(t.blockedStage).toBeUndefined()
    }
    expect(env.interrupted).toContain(ownerA)
    expect(env.interrupted).toContain(ownerB)
    expect(memberOf(snap, ownerA).status).toBe("cancelled")
    expect(memberOf(snap, ownerA).retiredReason).toBe("被新任务 n 替代")
    expect(memberOf(snap, ownerB).status).toBe("cancelled")
    expect(snap.team.activity.some((item: any) => item.type === "task.cancelled" && String(item.text).includes("n"))).toBe(true)
    const addedActivity = snap.team.activity.find((item: any) => item.type === "task.added")
    expect(addedActivity.text).toContain("替代并取消任务 a、b、c")
    expect(snap.team.activity.some((item: any) => item.type === "team.integration_ready")).toBe(false)
  })

  test("supersedes rejects disallowed statuses, done downstream, unlisted downstream, self/blockedBy conflicts and missing ids without mutating state", async () => {
    const { engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a"), task("b", { blockedBy: ["a"] }), task("c")])
    const raw = engine.teams.get(ROOT)!
    const byId = Object.fromEntries(raw.tasks.map((t: any) => [t.id, t]))
    byId.a.status = "pending"
    byId.b.status = "pending"
    byId.c.status = "done"
    await engine.saveTeam(raw)

    const reject = async (input: any, pattern: RegExp) => {
      await expect(engine.addTask(ROOT, input)).rejects.toThrow(pattern)
    }
    await reject({ task: task("x1"), supersedes: ["c"] }, /仅允许替代 blocked\/pending\/rework/)
    await expect(engine.addTask(ROOT, { task: task("x1"), supersedes: ["ghost"] })).rejects.toThrow(/不存在的任务/)
    await reject({ task: task("new"), supersedes: ["new"] }, /不能包含本次新增任务自身/)
    await reject({ task: task("x2"), supersedes: ["a"] }, /未列入 supersedes 的下游任务（b）/)
    await reject({ task: task("x3", { blockedBy: ["a"] }), supersedes: ["a", "b"] }, /blockedBy 不能引用被替代的任务/)
    await reject({ task: task("x4"), supersedes: "a" as any }, /supersedes 必须是任务 ID 数组/)

    // done downstream blocks upstream replacement; done itself cannot be superseded
    byId.a.status = "rework"
    byId.b.status = "done"
    await engine.saveTeam(raw)
    await expect(engine.addTask(ROOT, { task: task("x5"), supersedes: ["a"] })).rejects.toThrow(/已完成的下游任务（b）/)
    await expect(engine.addTask(ROOT, { task: task("x6"), supersedes: ["b"] })).rejects.toThrow(/仅允许替代 blocked\/pending\/rework/)

    byId.a.status = "in_progress"
    byId.b.status = "pending"
    byId.c.status = "cancelled"
    await engine.saveTeam(raw)
    await reject({ task: task("x7"), supersedes: ["a"] }, /状态为 in_progress，不能替代/)
    await reject({ task: task("x8"), supersedes: ["c"] }, /状态为 cancelled，不能替代/)

    const snap = await engine.snapshot(ROOT)
    expect(snap.team.tasks.map((t: any) => t.id)).toEqual(["a", "b", "c"])
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")
    expect(taskOf(snap, "c").status).toBe("cancelled")
  })

  test("team_cancel_task / team_retry_task tools enforce root session and team_add_task passes supersedes", async () => {
    const { engine } = await setup("serial")
    await createPlan(engine, [task("a"), task("b", { blockedBy: ["a"] })], { concurrency: 2 })
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const tools = buildTools(engine)
    const byName = Object.fromEntries(tools.map((tool: any) => [tool.name, tool]))
    const context = (sessionID: string) => ({ sessionID, agent: "build", messageID: "msg_1", id: "call_1" })

    const retryMember = await byName.team_retry_task.execute({ taskID: "a" }, context(ownerA))
    expect(retryMember.content).toContain("错误：只有团队根会话可以执行该操作")
    const cancelMember = await byName.team_cancel_task.execute({ taskID: "b" }, context(ownerA))
    expect(cancelMember.content).toContain("错误：只有团队根会话可以执行该操作")
    const retryNotBlocked = await byName.team_retry_task.execute({ taskID: "a" }, context(ROOT))
    expect(retryNotBlocked.content).toContain("错误：只有 blocked 任务可以重试")
    await engine.reportBlocker(ownerA, { taskID: "a", reason: "need help" })
    const retried = await byName.team_retry_task.execute({ taskID: "a" }, context(ROOT))
    expect(retried.content).toContain("已重试任务 a")
    expect(retried.content).toContain(`teamID=${ROOT}`)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").retryCount).toBe(1)
    expect(taskOf(snap, "a").status).not.toBe("blocked")

    // add_task with supersedes via tool replaces pending downstream task b
    const added = await byName.team_add_task.execute(
      {
        task: task("c"),
        supersedes: ["b"],
      },
      context(ROOT),
    )
    expect(added.content).toContain("superseded=b")
    expect(added.content).toContain("b:cancelled")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("cancelled")
    expect(taskOf(snap, "b").supersededBy).toBe("c")

    // add another pending dependent to test cancel cascade hint
    await engine.addTask(ROOT, { task: task("d", { blockedBy: ["a"] }) })
    const cancelNeedsCascade = await byName.team_cancel_task.execute({ taskID: "a" }, context(ROOT))
    expect(cancelNeedsCascade.content).toContain("下游依赖任务")
    expect(cancelNeedsCascade.content).toContain("cascade=true")
    expect(cancelNeedsCascade.content).toContain("d")
    const cancelled = await byName.team_cancel_task.execute({ taskID: "a", reason: "descoped", cascade: true }, context(ROOT))
    expect(cancelled.content).toContain("已取消任务 a、d")
    expect(cancelled.content).toContain("a:cancelled")
    expect(cancelled.content).toContain("d:cancelled")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").cancelReason).toBe("descoped")
    expect(taskOf(snap, "d").status).toBe("cancelled")
  })

  test("parallel supersede cancels blocked task, retires owner, keeps worktree until terminal cleanup and dispatches replacement", async () => {
    const { engine } = await setup("parallel")
    await createPlan(engine, [task("a"), task("b")], { concurrency: 2 })
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const worktreeA = taskOf(snap, "a").worktreePath
    expect(worktreeA).toBeTruthy()
    await engine.reportBlocker(ownerA, { taskID: "a", reason: "stuck" })
    const added = await engine.addTask(ROOT, { task: task("c"), supersedes: ["a"] })
    expect(added.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("cancelled")
    expect(taskOf(snap, "a").supersededBy).toBe("c")
    expect(existsSync(worktreeA)).toBe(true)
    expect(taskOf(snap, "c").ownerSessionID).toBeTruthy()
    expect(memberOf(snap, ownerA).status).toBe("cancelled")
  }, 40000)
})

describe("lifecycle: editTask", () => {
  test("edits pristine pending tasks in parallel relativeDir without double prefix and records history", async () => {
    const { engine } = await setup("parallel", { subdir: true })
    await engine.setSettings({ autoDispatch: false })
    await createPlan(
      engine,
      [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("c", { role: "docs", writeScopes: ["docs/c.md"], requiredEvidence: ["doc"] }),
        task("x"),
        task("y", { blockedBy: ["x"] }),
        task("z", { blockedBy: ["y"] }),
        task("d", { role: "docs", writeScopes: ["docs/d.md"], requiredEvidence: ["doc"] }),
      ],
      { concurrency: 4 },
    )
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").writeScopes).toEqual(["app/src/a.txt"])
    expect(taskOf(snap, "a").evidence).toEqual([])
    expect(taskOf(snap, "a").assignmentHistory).toEqual([])
    expect(taskOf(snap, "a").editHistory).toEqual([])

    const edited = await engine.editTask(ROOT, {
      taskID: "a",
      reason: "retarget",
      patch: {
        title: "New A",
        description: "New description",
        acceptanceCriteria: ["new acceptance"],
        writeScopes: ["src/x.txt"],
        requiredEvidence: ["lint"],
        role: "docs",
        reviewerRole: "review",
        risk: "high",
        requiresApproval: true,
        maxRetries: 5,
        blockedBy: ["c"],
      },
    })
    expect(edited.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    let a = taskOf(snap, "a")
    expect(a.title).toBe("New A")
    expect(a.description).toBe("New description")
    expect(a.acceptanceCriteria).toEqual(["new acceptance"])
    expect(a.writeScopes).toEqual(["app/src/x.txt"])
    expect(a.requiredEvidence).toEqual(["lint", "doc"])
    expect(a.role).toBe("docs")
    expect(a.reviewerRole).toBe("review")
    expect(a.risk).toBe("high")
    expect(a.requiresApproval).toBe(true)
    expect(a.gateApproved).toBe(false)
    expect(a.maxRetries).toBe(5)
    expect(a.blockedBy).toEqual(["c"])
    expect(a.editHistory.length).toBe(1)
    expect(a.editHistory[0].reason).toBe("retarget")
    expect(a.editHistory[0].changedFields).toContain("writeScopes")
    expect(a.ownerSessionID).toBeUndefined()

    // metadata-only edit of a now-gated task still resets approval (must re-gate)
    const gate = await engine.approveTaskGate(ROOT, "a")
    expect(gate.ok).toBe(true)
    expect(taskOf(await engine.snapshot(ROOT), "a").gateApproved).toBe(true)
    const titleEdit = await engine.editTask(ROOT, { taskID: "a", patch: { title: "New A2" } })
    expect(titleEdit.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    a = taskOf(snap, "a")
    expect(a.title).toBe("New A2")
    expect(a.gateApproved).toBe(false)
    expect(a.editHistory.length).toBe(2)

    // lower risk and remove approval requirement -> no gate
    const lower = await engine.editTask(ROOT, { taskID: "a", patch: { risk: "normal", requiresApproval: false } })
    expect(lower.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").gateApproved).toBe(true)

    // unknown/immutable fields
    for (const patch of [{ id: "zzz" }, { mode: "read" }, { ownerSessionID: "x" }, { evidence: [] }]) {
      const res = await engine.editTask(ROOT, { taskID: "a", patch })
      expect(res.ok).toBe(false)
      expect(res.error).toContain("不允许编辑字段")
    }
    // contradictory high risk false
    const contradictory = await engine.editTask(ROOT, { taskID: "a", patch: { risk: "high", requiresApproval: false } })
    expect(contradictory.ok).toBe(false)
    expect(contradictory.error).toContain("requiresApproval=false")
    // invalid scope path
    const badScope = await engine.editTask(ROOT, { taskID: "x", patch: { writeScopes: ["../escape"] } })
    expect(badScope.ok).toBe(false)
    expect(badScope.error).toContain("不合法")
    // role must be in template / independent
    const badRole = await engine.editTask(ROOT, { taskID: "x", patch: { role: "builder" } })
    expect(badRole.ok).toBe(false)
    expect(badRole.error).toContain("不属于模板")
    const badReviewer = await engine.editTask(ROOT, { taskID: "x", patch: { reviewerRole: "backend" } })
    expect(badReviewer.ok).toBe(false)
    expect(badReviewer.error).toContain("不能审查")

    // DAG: existing chain x -> y -> z, edit x to depend on z creates a full-graph cycle
    const cycle = await engine.editTask(ROOT, { taskID: "x", patch: { blockedBy: ["z"] } })
    expect(cycle.ok).toBe(false)
    expect(cycle.error).toContain("依赖存在环")
    // self / missing dependency
    const selfDep = await engine.editTask(ROOT, { taskID: "x", patch: { blockedBy: ["x"] } })
    expect(selfDep.ok).toBe(false)
    expect(selfDep.error).toMatch(/不能 blockedBy 自己|不能依赖自己/)
    const missingDep = await engine.editTask(ROOT, { taskID: "x", patch: { blockedBy: ["nope"] } })
    expect(missingDep.ok).toBe(false)
    expect(missingDep.error).toContain("不存在的任务")

    // cancel d then no task may depend on it
    expect((await engine.cancelTask(ROOT, { taskID: "d", reason: "gone" })).ok).toBe(true)
    const depCancelled = await engine.editTask(ROOT, { taskID: "x", patch: { blockedBy: ["d"] } })
    expect(depCancelled.ok).toBe(false)
    expect(depCancelled.error).toContain("已取消任务")

    // non-pristine rejection: dispatch a ready task then edit
    await engine.editTask(ROOT, { taskID: "c", patch: { blockedBy: [] } })
    await engine.dispatchNow(ROOT)
    snap = await engine.snapshot(ROOT)
    const dispatchedTask = snap.team.tasks.find((t: any) => t.status === "in_progress")
    expect(dispatchedTask).toBeTruthy()
    const nonPristine = await engine.editTask(ROOT, { taskID: dispatchedTask.id, patch: { title: "nope" } })
    expect(nonPristine.ok).toBe(false)
    expect(nonPristine.error).toContain("尚未派发")
  })

  test("read requiredEvidence defaults to note and edit dispatch respects gate, deps and scope conflict", async () => {
    const { engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a"), task("b", { writeScopes: ["src/shared.txt"] }), task("r", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] })])
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "r").requiredEvidence).toEqual(["note"])
    // edit b to overlap a's new scope and block b on a -> dispatch only a, b waits
    expect((await engine.editTask(ROOT, { taskID: "a", patch: { writeScopes: ["src/shared.txt"] } })).ok).toBe(true)
    expect((await engine.editTask(ROOT, { taskID: "b", patch: { blockedBy: ["a"] } })).ok).toBe(true)
    // edit a to high risk -> gate blocks dispatch
    expect((await engine.editTask(ROOT, { taskID: "a", patch: { risk: "high" } })).ok).toBe(true)
    expect((await engine.dispatchNow(ROOT)).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("pending")
    expect(taskOf(snap, "a").gateApproved).toBe(false)
    expect((await engine.approveTaskGate(ROOT, "a")).ok).toBe(true)
    expect((await engine.dispatchNow(ROOT)).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")
    expect((await engine.cancelTask(ROOT, { taskID: "b", reason: "drop overlap" })).ok).toBe(true)
  })

  test("editing pristine pending role updates evidence defaults for docs/architect", async () => {
    const { engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a", { requiredEvidence: [] })])
    // backend write auto-completes diff
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").requiredEvidence).toEqual(["diff"])
    expect((await engine.editTask(ROOT, { taskID: "a", patch: { role: "docs", writeScopes: ["docs/a.md"] } })).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").requiredEvidence).toEqual(["diff", "doc"])
    expect((await engine.editTask(ROOT, { taskID: "a", patch: { role: "architect", writeScopes: ["docs/a.md"] } })).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").requiredEvidence).toContain("doc")
    // maxRetries bounds
    const badMax = await engine.editTask(ROOT, { taskID: "a", patch: { maxRetries: 9 } })
    expect(badMax.ok).toBe(false)
  })
})

describe("lifecycle: reassignTask", () => {
  test("serial owner reassign retires old owner, creates new session/role/model, preserves rework budget, rejects old submit", async () => {
    const { env, engine } = await setup("serial")
    await engine.setSettings({ roleModels: { frontend: { providerID: "acme", id: "front-model" } } })
    await createPlan(engine, [task("a")], { maxRetries: 3 })
    await engine.setSettings({ maxRetries: 3 })
    let snap = await engine.snapshot(ROOT)
    const owner1 = taskOf(snap, "a").ownerSessionID
    await submitOwner(engine, "a")
    snap = await engine.snapshot(ROOT)
    const reviewer1 = taskOf(snap, "a").reviewerSessionID
    await engine.recordVerdict(reviewer1, {
      taskID: "a",
      decision: "fail",
      summary: "missing edge",
      findings: ["fix edge"],
      evidence: [{ kind: "review", status: "passed", summary: "checked" }],
    })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").reworkCount).toBe(1)
    expect(taskOf(snap, "a").verdicts.length).toBe(1)

    const stale = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "owner",
      expectedRevision: snap.team.revision - 1,
    })
    expect(stale.ok).toBe(false)
    expect(stale.conflict).toBe(true)
    const ownerOnly = await engine.reassignTask(owner1, { taskID: "a", seat: "owner" })
    expect(ownerOnly.ok).toBe(false)
    expect(ownerOnly.error).toMatch(/根会话|没有团队/)

    const reassigned = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "owner",
      role: "frontend",
      reason: "handoff",
    })
    expect(reassigned.ok).toBe(true)
    expect(env.interrupted).toContain(owner1)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    expect(a.role).toBe("frontend")
    expect(a.status).toBe("in_progress")
    expect(a.ownerSessionID).toBeTruthy()
    expect(a.ownerSessionID).not.toBe(owner1)
    expect(a.assignmentRound).toBe(1)
    expect(a.assignmentHistory.length).toBe(1)
    expect(a.assignmentHistory[0].reason).toBe("handoff")
    expect(a.assignmentHistory[0].evidence.length).toBe(1)
    expect(a.assignmentHistory[0].submissionSummary).toBe("done a")
    expect(a.reworkCount).toBe(1)
    expect(a.verdicts.length).toBe(1)
    expect(a.evidence).toEqual([])
    expect(a.headCommit).toBeUndefined()
    expect(a.lastReviewFeedback).toEqual(["fix edge"])
    expect(memberOf(snap, owner1).status).toBe("cancelled")
    expect(memberOf(snap, owner1).retiredAt).toBeGreaterThan(0)
    const newMember = memberOf(snap, a.ownerSessionID)
    expect(newMember.role).toBe("frontend")
    expect(newMember.status).toBe("running")
    const created = env.created.at(-1)!
    expect(created.input.agent).toBe("team-frontend")
    expect(created.input.model).toEqual({ providerID: "acme", id: "front-model" })
    // new worker prompt includes previous review feedback
    expect(env.promptsFor(a.ownerSessionID).at(-1)!.text).toContain("fix edge")

    // old owner cannot act; late events must not resurrect cancelled member
    await expect(
      engine.submitResult(owner1, { taskID: "a", summary: "old", evidence: [testEvidence] }),
    ).rejects.toThrow(/只有该任务的实现者|当前状态/)
    await expect(engine.reportBlocker(owner1, { taskID: "a", reason: "old" })).rejects.toThrow(/实现者或审查者/)
    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: owner1 } })
    await waitEventQueue(env)
    env.pushEvent({ type: "session.execution.interrupted", properties: { sessionID: owner1 } })
    await waitEventQueue(env)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBe(a.ownerSessionID)
    expect(memberOf(snap, owner1).status).toBe("cancelled")
    expect(snap.team.metrics.blockedTasks).toBe(0)

    await submitOwner(engine, "a")
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(taskOf(snap, "a").firstPass).toBe(false)
    expect(snap.team.status).toBe("integration_ready")
    const doneReassign = await engine.reassignTask(ROOT, { taskID: "a", seat: "owner" })
    expect(doneReassign.ok).toBe(false)
    expect(doneReassign.error).toContain("不能改派")
  })

  test("serial blocked owner and reviewer reassign; reviewer replacement keeps evidence and clears blocked review", async () => {
    const { env, engine } = await setup("serial")
    await createPlan(engine, [task("a")])
    let snap = await engine.snapshot(ROOT)
    const owner1 = taskOf(snap, "a").ownerSessionID

    // blocked in work -> owner reassign recovers team and dispatches new owner
    expect((await engine.reportBlocker(owner1, { taskID: "a", reason: "stuck" })).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("blocked")
    const pendingReassign = await engine.reassignTask(ROOT, { taskID: "a", seat: "owner", reason: "replace" })
    expect(pendingReassign.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(snap.team.status).toBe("active")
    expect(taskOf(snap, "a").blockedReason).toBeUndefined()
    const owner2 = taskOf(snap, "a").ownerSessionID
    expect(owner2).not.toBe(owner1)
    expect(memberOf(snap, owner1).status).toBe("cancelled")

    // submit -> review; owner evidence stays after reviewer reassign
    await submitOwner(engine, "a")
    snap = await engine.snapshot(ROOT)
    const reviewer1 = taskOf(snap, "a").reviewerSessionID
    const ownerEvidence = JSON.stringify(taskOf(snap, "a").evidence)
    const ownerHead = taskOf(snap, "a").headCommit
    const reviewerReassign = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "reviewer",
      reason: "replace reviewer",
    })
    expect(reviewerReassign.ok).toBe(true)
    expect(env.interrupted).toContain(reviewer1)
    snap = await engine.snapshot(ROOT)
    const afterReviewer = taskOf(snap, "a")
    expect(afterReviewer.status).toBe("review")
    expect(afterReviewer.reviewerSessionID).toBeTruthy()
    expect(afterReviewer.reviewerSessionID).not.toBe(reviewer1)
    expect(JSON.stringify(afterReviewer.evidence)).toBe(ownerEvidence)
    expect(afterReviewer.headCommit).toBe(ownerHead)
    expect(memberOf(snap, reviewer1).status).toBe("cancelled")
    await expect(
      engine.recordVerdict(reviewer1, {
        taskID: "a",
        decision: "pass",
        summary: "stale",
        findings: [],
        evidence: [reviewEvidence],
      }),
    ).rejects.toThrow(/独立审查者|审查者会话|状态/)
    // late reviewer failure event must not block review
    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: reviewer1 } })
    await waitEventQueue(env)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")

    // blocked at review stage -> reviewer reassign restores review and dispatches fresh reviewer
    const reviewer2 = taskOf(snap, "a").reviewerSessionID
    await engine.reportBlocker(reviewer2, { taskID: "a", reason: "need clarity" })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(snap.team.status).toBe("blocked")
    const blockedReviewReassign = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "reviewer",
      reason: "another reviewer",
    })
    expect(blockedReviewReassign.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").blockedReason).toBeUndefined()
    expect(taskOf(snap, "a").reviewerSessionID).toBeTruthy()
    expect(taskOf(snap, "a").reviewerSessionID).not.toBe(reviewer2)
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
  })

  test("pending owner role update and no-reviewer role update record history without spawning extra sessions", async () => {
    const { env, engine } = await setup("serial")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a")])
    const createdBefore = env.created.length
    let snap = await engine.snapshot(ROOT)
    const res = await engine.reassignTask(ROOT, { taskID: "a", seat: "owner", role: "test", reason: "role" })
    expect(res.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").role).toBe("test")
    expect(taskOf(snap, "a").assignmentHistory.length).toBe(1)
    expect(taskOf(snap, "a").status).toBe("pending")
    expect(env.created.length).toBe(createdBefore)
    const rev = await engine.reassignTask(ROOT, { taskID: "a", seat: "reviewer", role: "review", reason: "rev role" })
    expect(rev.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").assignmentHistory.length).toBe(2)
    expect(env.created.length).toBe(createdBefore)
  })

  test("parallel owner reassign rejects dirty WIP unless discardWip, uses new assignment worktree/branch and cleans all assignments", async () => {
    const { dir, env, engine } = await setup("parallel")
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [task("a")])
    await engine.dispatchNow(ROOT)
    let snap = await engine.snapshot(ROOT)
    const owner1 = taskOf(snap, "a").ownerSessionID
    const oldWorktree = taskOf(snap, "a").worktreePath
    const oldBranch = taskOf(snap, "a").worktreeBranch
    expect(oldWorktree).toContain("/tasks/a")
    writeFileSync(join(oldWorktree, "src/a.txt"), "uncommitted wip\n")

    const dirty = await engine.reassignTask(ROOT, { taskID: "a", seat: "owner", reason: "replace" })
    expect(dirty.ok).toBe(false)
    expect(dirty.error).toContain("未提交改动")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBe(owner1)
    expect(env.interrupted.length).toBe(0)

    const reassigned = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "owner",
      reason: "discard and reassign",
      discardWip: true,
    })
    expect(reassigned.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    expect(a.status).toBe("pending")
    expect(a.ownerSessionID).toBeUndefined()
    expect(a.assignmentRound).toBe(1)
    expect(a.assignmentHistory.length).toBe(1)
    expect(a.assignmentHistory[0].worktreePath).toBe(oldWorktree)
    expect(a.assignmentHistory[0].worktreeBranch).toBe(oldBranch)
    expect(a.assignmentHistory[0].worktreeRemoved).toBe(true)
    expect(a.worktreePath).toContain("/tasks/a-a1")
    expect(a.worktreeBranch).toContain("/tasks/a-a1")
    expect(existsSync(oldWorktree)).toBe(false)
    expect(git(dir, ["branch", "--list", oldBranch])).toContain(oldBranch)
    expect(memberOf(snap, owner1).status).toBe("cancelled")
    expect(env.interrupted).toContain(owner1)

    // manual dispatch creates new owner in new worktree
    expect((await engine.dispatchNow(ROOT)).ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    const a2 = taskOf(snap, "a")
    expect(a2.ownerSessionID).toBeTruthy()
    expect(a2.ownerSessionID).not.toBe(owner1)
    expect(a2.status).toBe("in_progress")
    expect(existsSync(a2.worktreePath)).toBe(true)
    expect(env.sessions.get(a2.ownerSessionID).location.directory).toBe(a2.worktreePath)
    await expect(
      engine.submitResult(owner1, { taskID: "a", summary: "old", evidence: [testEvidence] }),
    ).rejects.toThrow(/只有该任务的实现者|当前状态/)

    await writeAndSubmit(engine, "a", { "src/a.txt": "A-new\n" })
    expect((await engine.dispatchNow(ROOT)).ok).toBe(true)
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
    expect(snap.team.integrationState).toBe("applied")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-new\n")
    await engine.finalize(ROOT, { summary: "ok", acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.retainedWork).toBeUndefined()
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(existsSync(a2.worktreePath)).toBe(false)
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  }, 40000)

  test("parallel owner reassign during review archives evidence, clears review snapshot and merges only new assignment", async () => {
    const { dir, env, engine } = await setup("parallel")
    await createPlan(engine, [task("a")])
    let snap = await engine.snapshot(ROOT)
    const owner1 = taskOf(snap, "a").ownerSessionID
    const oldWorktree = taskOf(snap, "a").worktreePath
    const oldBranch = taskOf(snap, "a").worktreeBranch
    await writeAndSubmit(engine, "a", { "src/a.txt": "OLD-submitted\n" })
    snap = await engine.snapshot(ROOT)
    const reviewer1 = taskOf(snap, "a").reviewerSessionID
    const reviewPath = taskOf(snap, "a").reviewWorktreePath
    expect(taskOf(snap, "a").status).toBe("review")
    expect(existsSync(reviewPath)).toBe(true)

    const reassigned = await engine.reassignTask(ROOT, {
      taskID: "a",
      seat: "owner",
      reason: "redo review submission",
    })
    expect(reassigned.ok).toBe(true)
    expect(env.interrupted).toContain(reviewer1)
    snap = await engine.snapshot(ROOT)
    let a = taskOf(snap, "a")
    expect(a.status).toBe("in_progress")
    expect(a.assignmentRound).toBe(1)
    expect(a.assignmentHistory.length).toBe(1)
    expect(a.assignmentHistory[0].evidence.length).toBe(1)
    expect(a.assignmentHistory[0].worktreePath).toBe(oldWorktree)
    expect(a.assignmentHistory[0].worktreeBranch).toBe(oldBranch)
    expect(existsSync(reviewPath)).toBe(false)
    expect(a.reviewWorktreePath).toBeUndefined()
    expect(a.evidence).toEqual([])
    expect(a.headCommit).toBeUndefined()
    expect(a.ownerSessionID).not.toBe(owner1)
    expect(a.worktreePath).toContain("/tasks/a-a1")
    expect(a.worktreeBranch).toContain("/tasks/a-a1")
    expect(a.worktreePath).not.toBe(oldWorktree)
    expect(memberOf(snap, owner1).status).toBe("cancelled")
    expect(memberOf(snap, reviewer1).status).toBe("cancelled")

    await expect(
      engine.recordVerdict(reviewer1, {
        taskID: "a",
        decision: "pass",
        summary: "stale",
        findings: [],
        evidence: [reviewEvidence],
      }),
    ).rejects.toThrow(/独立审查者|审查者会话|状态/)
    await writeAndSubmit(engine, "a", { "src/a.txt": "NEW-only\n" })
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("NEW-only\n")
    // old submission commit was not merged: old branch exists until cleanup
    expect(git(dir, ["branch", "--list", oldBranch])).toContain(oldBranch)
    await engine.finalize(ROOT, { summary: "ok", acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.retainedWork).toBeUndefined()
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(existsSync(oldWorktree)).toBe(false)
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  }, 40000)

  test("parallel reviewer reassign cleans r1 snapshot, creates r2 reviewer, keeps owner evidence, and old reviewer cannot verdict", async () => {
    const { dir, env, engine } = await setup("parallel")
    await createPlan(engine, [task("a")])
    await writeAndSubmit(engine, "a", { "src/a.txt": "A-change\n" })
    let snap = await engine.snapshot(ROOT)
    const first = taskOf(snap, "a")
    const reviewer1 = first.reviewerSessionID
    const r1Path = first.reviewWorktreePath
    const head = first.headCommit
    const evidence = JSON.stringify(first.evidence)
    expect(reviewer1).toBeTruthy()
    expect(r1Path).toContain("-r1")
    expect(existsSync(r1Path)).toBe(true)

    const reassign = await engine.reassignTask(ROOT, { taskID: "a", seat: "reviewer", reason: "fresh eyes" })
    expect(reassign.ok).toBe(true)
    expect(env.interrupted).toContain(reviewer1)
    snap = await engine.snapshot(ROOT)
    const second = taskOf(snap, "a")
    expect(second.status).toBe("review")
    expect(second.reviewerSessionID).toBeTruthy()
    expect(second.reviewerSessionID).not.toBe(reviewer1)
    expect(second.reviewWorktreePath).toContain("-r2")
    expect(existsSync(second.reviewWorktreePath)).toBe(true)
    expect(existsSync(r1Path)).toBe(false)
    expect(second.headCommit).toBe(head)
    expect(JSON.stringify(second.evidence)).toBe(evidence)
    expect(memberOf(snap, reviewer1).status).toBe("cancelled")
    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: reviewer1 } })
    await waitEventQueue(env)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    await expect(
      engine.recordVerdict(reviewer1, {
        taskID: "a",
        decision: "pass",
        summary: "stale",
        findings: [],
        evidence: [reviewEvidence],
      }),
    ).rejects.toThrow(/独立审查者|审查者会话|状态/)

    const pass = await passReview(engine, "a")
    expect(pass.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-change\n")
    await engine.finalize(ROOT, { summary: "ok", acceptance: [{ criterion: "works", met: true, evidence: "a", taskIDs: ["a"] }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.retainedWork).toBeUndefined()
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  }, 40000)
})
