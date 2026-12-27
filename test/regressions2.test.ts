import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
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
    this.tempDir = mkdtempSync(join(TMP_BASE, "agent-team-regress2-"))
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

async function waitEventsDrained(env: MockEnv, timeoutMs = 1000) {
  // consumeEvents only re-arms `waiter` after fully processing every queued event.
  await waitFor(() => env.queue.length === 0 && env.waiter !== null, timeoutMs, "event queue to drain")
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

describe("regressions2: late session events after cancellation and completion", () => {
  test("cancelled team members stay cancelled after interrupted, idle and succeeded events", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA])
    await approve(engine)
    const dispatched = await engine.snapshot(ROOT)
    const owner = taskOf(dispatched, "a").ownerSessionID
    expect(owner).toBeTruthy()

    await engine.cancelTeam(ROOT, "user cancel")
    const cancelled = await engine.snapshot(ROOT)
    expect(cancelled.team.status).toBe("cancelled")
    expect(cancelled.team.members.length).toBeGreaterThan(0)
    expect(cancelled.team.members.every((m: any) => m.status === "cancelled")).toBe(true)

    const lateEvents = [
      { type: "session.execution.interrupted", properties: { sessionID: owner } },
      { type: "session.status", properties: { sessionID: owner, status: { type: "idle" } } },
      { type: "session.execution.succeeded", properties: { sessionID: owner } },
    ]
    for (const event of lateEvents) {
      env.pushEvent(event)
      await waitEventsDrained(env)
      const snap = await engine.snapshot(ROOT)
      expect(snap.team.status).toBe("cancelled")
      expect(snap.team.members.length).toBeGreaterThan(0)
      expect(snap.team.members.every((m: any) => m.status === "cancelled")).toBe(true)
    }
  })

  test("completed team members stay done after a late idle event", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA])
    await approve(engine)

    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    expect(owner).toBeTruthy()
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })

    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    expect(reviewer).toBeTruthy()
    await engine.recordVerdict(reviewer, {
      taskID: "a",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    await engine.finalize(ROOT, {
      summary: "done",
      acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["a"] }],
    })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)

    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("completed")
    expect(snap.team.members.length).toBeGreaterThan(0)
    expect(snap.team.members.every((m: any) => m.status === "done")).toBe(true)
    const statuses = new Map(snap.team.members.map((m: any) => [m.sessionID, m.status]))

    env.pushEvent({ type: "session.status", properties: { sessionID: owner, status: { type: "idle" } } })
    await waitEventsDrained(env)

    const after = await engine.snapshot(ROOT)
    expect(after.team.status).toBe("completed")
    for (const member of after.team.members) {
      expect(member.status).toBe("done")
      expect(member.status).toBe(statuses.get(member.sessionID))
    }
  })
})

describe("regressions2: failure events only affect the current executor", () => {
  test("stale owner failure during review is ignored; reviewer failure blocks the task", async () => {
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

    expect(memberOf(snap, owner)?.status).toBe("idle")
    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: owner } })
    await waitEventsDrained(env)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").blockedReason).toBeUndefined()
    expect(snap.team.status).toBe("active")
    expect(snap.team.metrics.blockedTasks).toBe(0)
    expect(memberOf(snap, owner)?.status).toBe("idle")

    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: reviewer } })
    await waitEventsDrained(env)
    await waitFor(
      async () => taskOf(await engine.snapshot(ROOT), "a").status === "blocked",
      1000,
      "task to become blocked after reviewer failure",
    )
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toBe("成员会话执行失败")
    expect(snap.team.metrics.blockedTasks).toBe(1)
    const reviewerMember = snap.team.members.find((m: any) => m.sessionID === reviewer)
    expect(reviewerMember).toBeTruthy()
    expect(reviewerMember.status).toBe("error")
  })
})

describe("regressions2: failure events keep independent tasks moving", () => {
  test("after the active owner fails, a pending independent task is dispatched", async () => {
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

    env.pushEvent({ type: "session.execution.failed", properties: { sessionID: ownerA } })
    await waitFor(
      async () => {
        const current = await engine.snapshot(ROOT)
        return (
          taskOf(current, "a").status === "blocked" &&
          taskOf(current, "b").status === "in_progress" &&
          Boolean(taskOf(current, "b").ownerSessionID)
        )
      },
      1000,
      "independent task b to be dispatched after task a fails",
    )

    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "b").status).toBe("in_progress")
    expect(taskOf(snap, "b").ownerSessionID).toBeTruthy()
    expect(snap.team.status).toBe("active")
  })
})

describe("regressions2: state lock stale reclamation, heartbeat and ownership", () => {
  test("reclaims a stale dead-owner lock using ctx.__teamLockStaleMs", async () => {
    const env = new MockEnv()
    envs.push(env)
    const lockDir = env.lockPath
    mkdirSync(lockDir, { recursive: true })
    const old = new Date(Date.now() - 10_000)
    const ownerFile = join(lockDir, "owner")
    writeFileSync(ownerFile, JSON.stringify({ pid: 999999999, at: old.getTime() }))
    utimesSync(ownerFile, old, old)
    utimesSync(lockDir, old, old)

    const engine = new TeamEngine(env.ctx({ staleMs: 300, heartbeatMs: 60, waitMs: 3000 }), {
      emitChanged: async () => {},
    })
    engines.push(engine)

    const call = engine.getSettings().then(
      (value: any) => ({ kind: "ok" as const, value }),
      (error: any) => ({ kind: "error" as const, error }),
    )
    let result: any
    try {
      result = await withTimeout(call, 900, "stale lock reclamation via ctx.__teamLockStaleMs")
    } catch (error) {
      // Unblock implementations that ignore the override so cleanup cannot hang.
      rmSync(lockDir, { recursive: true, force: true })
      await Promise.race([call, tick(500)])
      throw error
    }

    expect(result.kind).toBe("ok")
    if (result.kind === "ok") expect(result.value.ok).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
  })

  test("heartbeat keeps a live holder alive past the short stale window; contender succeeds after release", async () => {
    const env = new MockEnv()
    envs.push(env)
    const lockOptions: LockOptions = { staleMs: 300, heartbeatMs: 60, waitMs: 3000 }
    const holder = new TeamEngine(env.ctx(lockOptions), { emitChanged: async () => {} })
    const contender = new TeamEngine(env.ctx(lockOptions), { emitChanged: async () => {} })
    engines.push(holder, contender)

    const lockDir = env.lockPath
    const ownerFile = join(lockDir, "owner")
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const holdOutcome = holder.exclusive(async () => {
      await gate
      return "held"
    }).then(
      (value: any) => ({ kind: "ok" as const, value }),
      (error: any) => ({ kind: "error" as const, error }),
    )

    try {
      await waitFor(() => existsSync(lockDir) && existsSync(ownerFile), 1000, "holder lock acquisition")
      const initialDirMtime = statSync(lockDir).mtimeMs
      const initialOwnerMtime = statSync(ownerFile).mtimeMs
      await waitFor(
        () => {
          try {
            return statSync(lockDir).mtimeMs > initialDirMtime || statSync(ownerFile).mtimeMs > initialOwnerMtime
          } catch {
            return false
          }
        },
        400,
        "lock heartbeat mtime refresh via ctx.__teamLockHeartbeatMs",
      )

      let contenderSettled = false
      const contenderCall = contender.getSettings().then(
        (value: any) => {
          contenderSettled = true
          return { kind: "ok" as const, value }
        },
        (error: any) => {
          contenderSettled = true
          return { kind: "error" as const, error }
        },
      )

      const started = Date.now()
      while (Date.now() - started < 450) {
        expect(contenderSettled).toBe(false)
        await tick(25)
      }
      expect(contenderSettled).toBe(false)

      releaseGate()
      const held = await withTimeout(holdOutcome, 1000, "holder release")
      expect(held.kind).toBe("ok")
      const acquired = await withTimeout(contenderCall, 1000, "contender acquisition after holder release")
      expect(acquired.kind).toBe("ok")
      if (acquired.kind === "ok") expect(acquired.value.ok).toBe(true)
      expect(existsSync(lockDir)).toBe(false)
    } finally {
      releaseGate()
      await Promise.race([holdOutcome, tick(500)])
    }
  })

  test("old release does not delete a lock directory replaced by a new owner token", async () => {
    const env = new MockEnv()
    envs.push(env)
    const engine = new TeamEngine(env.ctx({ staleMs: 300, heartbeatMs: 60, waitMs: 3000 }), {
      emitChanged: async () => {},
    })
    engines.push(engine)

    const lockDir = env.lockPath
    const ownerFile = join(lockDir, "owner")
    const markerFile = join(lockDir, "marker")
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const holdOutcome = engine.exclusive(async () => {
      await gate
      return "old"
    }).then(
      (value: any) => ({ kind: "ok" as const, value }),
      (error: any) => ({ kind: "error" as const, error }),
    )

    try {
      await waitFor(() => existsSync(lockDir) && existsSync(ownerFile), 1000, "holder lock acquisition")
      rmSync(lockDir, { recursive: true, force: true })
      mkdirSync(lockDir, { recursive: true })
      const newOwner = { pid: process.pid, at: Date.now(), token: `new-owner-${crypto.randomUUID()}` }
      writeFileSync(ownerFile, JSON.stringify(newOwner))
      writeFileSync(markerFile, "external-owner")

      releaseGate()
      const released = await withTimeout(holdOutcome, 1000, "old lock release")
      expect(released.kind).toBe("ok")
      expect(existsSync(lockDir)).toBe(true)
      expect(existsSync(markerFile)).toBe(true)
      const ownerNow = JSON.parse(readFileSync(ownerFile, "utf8"))
      expect(ownerNow.token).toBe(newOwner.token)
    } finally {
      releaseGate()
      await Promise.race([holdOutcome, tick(500)])
    }
  })
})

describe("regressions2: writeScopes rejects additional unsafe characters", () => {
  test("rejects tilde-prefixed and NUL-containing writeScopes", async () => {
    for (const bad of ["~/.ssh", "src/\u0000evil"]) {
      const { engine } = await start()
      await engine.createTeam(ROOT, {
        title: "T",
        brief: "B",
        acceptanceCriteria: ["ok"],
        template: "standard",
      })
      await expect(
        engine.proposePlan(ROOT, { summary: "s", tasks: [{ ...taskA, writeScopes: [bad] }] }),
      ).rejects.toThrow("不合法")
    }
  })
})
