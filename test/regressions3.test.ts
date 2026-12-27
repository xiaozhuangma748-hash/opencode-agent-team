import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TeamEngine } from "../src/engine.ts"

const ROOT = "ses_root"
const APPROVED_TMP = "/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode"
const TMP_BASE = existsSync(APPROVED_TMP) ? APPROVED_TMP : process.env.TMPDIR || "/tmp"

type LockOptions = {
  staleMs?: number
  heartbeatMs?: number
  waitMs?: number
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 1000, label = "condition") {
  const started = Date.now()
  let lastError: any
  while (Date.now() - started < timeoutMs) {
    try {
      if (await check()) return
    } catch (error) {
      lastError = error
    }
    await tick(10)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`)
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: any
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function tokens() {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

class MockEnv {
  tempDir: string
  lockPath: string
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0

  constructor() {
    mkdirSync(TMP_BASE, { recursive: true })
    this.tempDir = mkdtempSync(join(TMP_BASE, "agent-team-regress3-"))
    this.lockPath = join(this.tempDir, "state.lock")
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory: "/work" },
      tokens: tokens(),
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

  ctx(lockOptions: LockOptions = {}): any {
    const env = this
    const ctx: any = {
      __teamLockPath: env.lockPath,
      location: { directory: "/work" },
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
          const keys = [...env.store.keys()].filter((k) => k.startsWith(options?.prefix || "")).sort()
          const start = options?.after ? keys.indexOf(options.after) + 1 : 0
          const page = keys.slice(start, start + (options?.limit || 100))
          return {
            entries: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(env.store.get(key))) })),
            next: start + page.length < keys.length ? page[page.length - 1] : undefined,
          }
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
            location: input.location,
            permissions: input.permissions,
            metadata: input.metadata,
            model: input.model,
            tokens: tokens(),
            cost: 0,
            time: { created: Date.now(), updated: Date.now() },
          }
          env.sessions.set(id, info)
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async get(input: any) {
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async prompt(input: any) {
          if (!env.sessions.has(input.sessionID)) throw new Error("session not found")
          return {}
        },
        async interrupt() {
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
    if (lockOptions.staleMs !== undefined) ctx.__teamLockStaleMs = lockOptions.staleMs
    if (lockOptions.heartbeatMs !== undefined) ctx.__teamLockHeartbeatMs = lockOptions.heartbeatMs
    if (lockOptions.waitMs !== undefined) ctx.__teamLockWaitMs = lockOptions.waitMs
    return ctx
  }
}

const envs: MockEnv[] = []
const engines: TeamEngine[] = []

async function stopWithTimeout(engine: TeamEngine, ms = 1500) {
  let timer: any
  try {
    await Promise.race([
      engine.stop(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } catch {
    // ignore
  } finally {
    clearTimeout(timer)
  }
}

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await stopWithTimeout(engine)
  }
  for (const env of envs.splice(0)) {
    env.close()
    try {
      rmSync(env.tempDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

async function start(lockOptions: LockOptions = {}) {
  const env = new MockEnv()
  envs.push(env)
  const events: any[] = []
  const engine = new TeamEngine(env.ctx(lockOptions), {
    emitChanged: async (payload: any) => {
      events.push(payload)
    },
  })
  engines.push(engine)
  await engine.start()
  return { env, engine, events }
}

async function waitEventsDrained(env: MockEnv, timeoutMs = 1000) {
  // consumeEvents only re-arms `waiter` after fully processing every queued event.
  await waitFor(() => env.queue.length === 0 && env.waiter !== null, timeoutMs, "event queue to drain")
}

async function createAndPropose(engine: TeamEngine, tasks: any[]) {
  await engine.createTeam(ROOT, {
    title: "T",
    brief: "B",
    acceptanceCriteria: ["ok"],
    template: "standard",
  })
  await engine.proposePlan(ROOT, { summary: "s", tasks })
}

async function approve(engine: TeamEngine) {
  const snap = await engine.snapshot(ROOT)
  const res = await engine.approvePlan(ROOT, snap.team.revision)
  expect(res.ok).toBe(true)
}

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((t: any) => t.id === id)
}

function memberOf(snap: any, sessionID: string) {
  return snap.team.members.find((m: any) => m.sessionID === sessionID)
}

function task(id: string, extra: Record<string, any> = {}) {
  return {
    id,
    title: `Task ${id}`,
    description: `Implement ${id}`,
    acceptanceCriteria: [`${id} works`],
    role: "backend",
    mode: "write",
    writeScopes: [`src/${id}`],
    requiredEvidence: ["test"],
    ...extra,
  }
}

const taskA = task("a")
const taskB = task("b", { role: "docs", writeScopes: ["docs/b.md"], requiredEvidence: ["doc"] })
const testEvidence = { kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "tests pass" }
const reviewEvidence = { kind: "review", status: "passed", summary: "reviewed diff and tests" }

describe("regressions3: late failure/interruption events never mutate terminal task members", () => {
  test("done task keeps owner member done after late failed and interrupted events while team stays active", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA, taskB])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    expect(ownerA).toBeTruthy()
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")

    await engine.submitResult(ownerA, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "b").status).toBe("in_progress")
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
    expect(snap.team.status).toBe("active")
    expect(taskOf(snap, "a").status).toBe("done")
    expect(taskOf(snap, "b").status).toBe("in_progress")
    expect(memberOf(snap, ownerA).status).toBe("done")
    expect(snap.team.metrics.blockedTasks).toBe(0)

    for (const type of ["session.execution.failed", "session.execution.interrupted"]) {
      env.pushEvent({ type, properties: { sessionID: ownerA } })
      await waitEventsDrained(env)

      const after = await engine.snapshot(ROOT)
      expect(taskOf(after, "a").status).toBe("done")
      expect(taskOf(after, "a").blockedReason).toBeUndefined()
      const ownerMember = memberOf(after, ownerA)
      expect(ownerMember).toBeTruthy()
      expect(ownerMember.status).toBe("done")
      expect(ownerMember.status).not.toBe("error")
      expect(after.team.status).toBe("active")
      expect(after.team.metrics.blockedTasks).toBe(0)
      expect(taskOf(after, "b").status).toBe("in_progress")
    }
  })

  test("blocked task keeps its member status after a late interrupted event", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    expect(owner).toBeTruthy()
    const blockedRes = await engine.reportBlocker(owner, { taskID: "a", reason: "waiting for dependency" })
    expect(blockedRes.ok).toBe(true)

    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toBe("waiting for dependency")
    expect(memberOf(snap, owner).status).toBe("blocked")
    expect(snap.team.metrics.blockedTasks).toBe(1)

    env.pushEvent({ type: "session.execution.interrupted", properties: { sessionID: owner } })
    await waitEventsDrained(env)

    const after = await engine.snapshot(ROOT)
    expect(taskOf(after, "a").status).toBe("blocked")
    expect(taskOf(after, "a").blockedReason).toBe("waiting for dependency")
    expect(memberOf(after, owner).status).toBe("blocked")
    expect(memberOf(after, owner).status).not.toBe("error")
    expect(after.team.status).toBe("blocked")
    expect(after.team.metrics.blockedTasks).toBe(1)
  })
})

describe("regressions3: session.deleted only affects the current executor", () => {
  test("deleting the stale owner during review keeps task review and member idle", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    expect(owner).toBeTruthy()
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })

    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    const reviewer = taskOf(snap, "a").reviewerSessionID
    expect(reviewer).toBeTruthy()
    expect(reviewer).not.toBe(owner)
    expect(memberOf(snap, owner).status).toBe("idle")
    expect(memberOf(snap, reviewer).status).toBe("running")
    expect(snap.team.metrics.blockedTasks).toBe(0)

    env.pushEvent({ type: "session.deleted", properties: { sessionID: owner } })
    await waitEventsDrained(env)

    const after = await engine.snapshot(ROOT)
    expect(taskOf(after, "a").status).toBe("review")
    expect(taskOf(after, "a").blockedReason).toBeUndefined()
    expect(taskOf(after, "a").reviewerSessionID).toBe(reviewer)
    expect(memberOf(after, owner).status).toBe("idle")
    expect(memberOf(after, owner).status).not.toBe("error")
    expect(memberOf(after, reviewer).status).toBe("running")
    expect(after.team.status).toBe("active")
    expect(after.team.metrics.blockedTasks).toBe(0)
  })

  test("deleting the current reviewer blocks the task and auto-dispatches an independent pending task", async () => {
    const { env, engine } = await start()
    const settings = await engine.setSettings({ maxConcurrency: 1 })
    expect(settings.ok).toBe(true)

    await createAndPropose(engine, [taskA, taskB])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")
    const ownerA = taskOf(snap, "a").ownerSessionID
    expect(ownerA).toBeTruthy()

    await engine.submitResult(ownerA, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "b").status).toBe("pending")
    const reviewerA = taskOf(snap, "a").reviewerSessionID
    expect(reviewerA).toBeTruthy()

    env.pushEvent({ type: "session.deleted", properties: { sessionID: reviewerA } })
    await waitEventsDrained(env)

    const after = await engine.snapshot(ROOT)
    expect(taskOf(after, "a").status).toBe("blocked")
    expect(taskOf(after, "a").blockedReason).toBe("成员会话已删除")
    expect(memberOf(after, reviewerA).status).toBe("error")
    expect(after.team.metrics.blockedTasks).toBe(1)
    expect(taskOf(after, "b").status).toBe("in_progress")
    expect(taskOf(after, "b").ownerSessionID).toBeTruthy()
    expect(after.team.status).toBe("active")
  })

  test("deleting the current owner blocks the task and auto-dispatches an independent pending task", async () => {
    const { env, engine } = await start()
    const settings = await engine.setSettings({ maxConcurrency: 1 })
    expect(settings.ok).toBe(true)

    await createAndPropose(engine, [taskA, taskB])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")
    const ownerA = taskOf(snap, "a").ownerSessionID
    expect(ownerA).toBeTruthy()

    env.pushEvent({ type: "session.deleted", properties: { sessionID: ownerA } })
    await waitEventsDrained(env)

    const after = await engine.snapshot(ROOT)
    expect(taskOf(after, "a").status).toBe("blocked")
    expect(taskOf(after, "a").blockedReason).toBe("成员会话已删除")
    expect(memberOf(after, ownerA).status).toBe("error")
    expect(after.team.metrics.blockedTasks).toBe(1)
    expect(taskOf(after, "b").status).toBe("in_progress")
    expect(taskOf(after, "b").ownerSessionID).toBeTruthy()
    expect(after.team.status).toBe("active")
  })
})

describe("regressions3: writeScopes rejects C1 control characters", () => {
  test("rejects C1 control characters and still accepts a safe relative scope", async () => {
    const { engine } = await start()
    await engine.createTeam(ROOT, {
      title: "T",
      brief: "B",
      acceptanceCriteria: ["ok"],
      template: "standard",
    })
    for (const bad of ["src/\u0085evil", "src/\u0080x", "src/a\u009f"]) {
      await expect(
        engine.proposePlan(ROOT, { summary: "s", tasks: [{ ...taskA, writeScopes: [bad] }] }),
      ).rejects.toThrow("不合法")
    }
    await engine.proposePlan(ROOT, { summary: "s", tasks: [{ ...taskA, writeScopes: ["src/a"] }] })
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.planStatus).toBe("awaiting_approval")
    expect(taskOf(snap, "a").writeScopes).toEqual(["src/a"])
  })
})

describe("regressions3: stale lock reclamation with tokens and reclaim mutex", () => {
  test("reclaims a stale dead-owner lock that has a token", async () => {
    const env = new MockEnv()
    envs.push(env)
    const lockDir = env.lockPath
    mkdirSync(lockDir, { recursive: true })
    const old = new Date(Date.now() - 10_000)
    const ownerFile = join(lockDir, "owner")
    writeFileSync(ownerFile, JSON.stringify({ pid: 999999999, at: old.getTime(), token: "stale-token" }))
    utimesSync(ownerFile, old, old)
    utimesSync(lockDir, old, old)

    const engine = new TeamEngine(env.ctx({ staleMs: 300, heartbeatMs: 60, waitMs: 1500 }), {
      emitChanged: async () => {},
    })
    engines.push(engine)

    const call = engine.getSettings().then(
      (value: any) => ({ kind: "ok" as const, value }),
      (error: any) => ({ kind: "error" as const, error }),
    )
    let result: any
    try {
      result = await withTimeout(call, 1200, "stale tokenized lock reclamation")
    } catch (error) {
      rmSync(lockDir, { recursive: true, force: true })
      await Promise.race([call, tick(400)])
      throw error
    }

    expect(result.kind).toBe("ok")
    if (result.kind === "ok") expect(result.value.ok).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
  })

  test("reclaims a stale lock even when a stale reclaim-mutex directory exists", async () => {
    const env = new MockEnv()
    envs.push(env)
    const lockDir = env.lockPath
    const mutexDir = `${lockDir}.reclaim-mutex`
    const old = new Date(Date.now() - 10_000)
    for (const dir of [lockDir, mutexDir]) {
      mkdirSync(dir, { recursive: true })
      const ownerFile = join(dir, "owner")
      writeFileSync(ownerFile, JSON.stringify({ pid: 999999999, at: old.getTime(), token: "old-token" }))
      utimesSync(ownerFile, old, old)
      utimesSync(dir, old, old)
    }

    const engine = new TeamEngine(env.ctx({ staleMs: 300, heartbeatMs: 60, waitMs: 1500 }), {
      emitChanged: async () => {},
    })
    engines.push(engine)

    const call = engine.getSettings().then(
      (value: any) => ({ kind: "ok" as const, value }),
      (error: any) => ({ kind: "error" as const, error }),
    )
    let result: any
    try {
      result = await withTimeout(call, 1200, "stale lock reclamation with stale reclaim mutex")
    } catch (error) {
      rmSync(lockDir, { recursive: true, force: true })
      rmSync(mutexDir, { recursive: true, force: true })
      await Promise.race([call, tick(400)])
      throw error
    }

    expect(result.kind).toBe("ok")
    if (result.kind === "ok") expect(result.value.ok).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
    expect(existsSync(mutexDir)).toBe(false)
  })
})
