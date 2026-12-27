import { afterEach, describe, expect, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"

const ROOT = "ses_root"
const tmp = process.env.TMPDIR || "/tmp"

function makeEnv() {
  const store = new Map<string, any>()
  const sessions = new Map<string, any>()
  const queue: any[] = []
  let waiter: (() => void) | null = null
  let closed = false
  let counter = 0
  const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
  sessions.set(ROOT, { id: ROOT, title: "Root", location: { directory: "/work" }, tokens: tokens(), cost: 0, time: { created: 1, updated: 1 } })
  const ctx: any = {
    __teamLockPath: `${tmp}/agent-team-regress-${crypto.randomUUID()}.lock`,
    location: { directory: "/work" },
    storage: {
      async get(key: string) { return store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : undefined },
      async set(key: string, value: any) { store.set(key, JSON.parse(JSON.stringify(value))) },
      async remove(key: string) { store.delete(key) },
      async scan(options: any) {
        const keys = [...store.keys()].filter((k) => k.startsWith(options?.prefix || "")).sort()
        const start = options?.after ? keys.indexOf(options.after) + 1 : 0
        const page = keys.slice(start, start + (options?.limit || 100))
        return { entries: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(store.get(key))) })), next: start + page.length < keys.length ? page[page.length - 1] : undefined }
      },
    },
    session: {
      async create(input: any) {
        const id = `ses_mem_${++counter}`
        const info = { id, parentID: input.parentID, title: input.title, agent: input.agent, location: input.location, permissions: input.permissions, metadata: input.metadata, model: input.model, tokens: tokens(), cost: 0, time: { created: Date.now(), updated: Date.now() } }
        sessions.set(id, info)
        return { data: JSON.parse(JSON.stringify(info)) }
      },
      async get(input: any) {
        const info = sessions.get(input.sessionID)
        if (!info) throw new Error("session not found")
        return { data: JSON.parse(JSON.stringify(info)) }
      },
      async prompt(input: any) {
        if (!sessions.has(input.sessionID)) throw new Error("session not found")
        return {}
      },
      async interrupt() { return {} },
    },
    event: {
      subscribe(options: any) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!closed && !options?.signal?.aborted) {
              if (queue.length) { yield queue.shift(); continue }
              await new Promise<void>((resolve) => { waiter = resolve; options?.signal?.addEventListener("abort", () => resolve(), { once: true }) })
            }
          },
        }
      },
    },
  }
  return {
    ctx,
    pushEvent(e: any) { queue.push(e); const w = waiter; waiter = null; w?.() },
    close() { closed = true; const w = waiter; waiter = null; w?.() },
  }
}

const envs: ReturnType<typeof makeEnv>[] = []
const engines: TeamEngine[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    try { await engine.stop() } catch {}
  }
  for (const env of envs.splice(0)) env.close()
})

async function start() {
  const env = makeEnv()
  const events: any[] = []
  const engine = new TeamEngine(env.ctx, { emitChanged: async (p: any) => { events.push(p) } })
  await engine.start()
  envs.push(env)
  engines.push(engine)
  return { env, engine, events }
}

const taskA = { id: "a", title: "A", description: "Do A", acceptanceCriteria: ["A works"], role: "backend", mode: "write", writeScopes: ["src/a"], requiredEvidence: ["test"] }
const taskB = { id: "b", title: "B", description: "Do B", acceptanceCriteria: ["B works"], role: "docs", mode: "write", writeScopes: ["docs/b.md"], requiredEvidence: ["doc"] }

async function createAndPropose(engine: TeamEngine, tasks: any[]) {
  await engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"], template: "standard" })
  await engine.proposePlan(ROOT, { summary: "s", tasks })
}

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((t: any) => t.id === id)
}

describe("regressions: GUI approval contract", () => {
  test("approvePlan accepts team.revision (what the GUI now sends) and rejects stale revision", async () => {
    const { engine } = await start()
    await createAndPropose(engine, [taskA])
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.planRevision).not.toBe(snap.team.revision)
    const stale = await engine.approvePlan(ROOT, snap.team.planRevision)
    expect(stale.ok).toBe(false)
    expect(stale.conflict).toBe(true)
    const ok = await engine.approvePlan(ROOT, snap.team.revision)
    expect(ok.ok).toBe(true)
  })
})

describe("regressions: blocked task does not stall independent tasks", () => {
  test("reportBlocker on one task still dispatches the independent task", async () => {
    const { engine } = await start()
    await createAndPropose(engine, [taskA, taskB])
    const snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    const s1 = await engine.snapshot(ROOT)
    const ownerA = taskOf(s1, "a").ownerSessionID
    await engine.reportBlocker(ownerA, { taskID: "a", reason: "blocked" })
    const s2 = await engine.snapshot(ROOT)
    expect(taskOf(s2, "a").status).toBe("blocked")
    expect(taskOf(s2, "b").status).toBe("in_progress")
    expect(taskOf(s2, "b").ownerSessionID).toBeTruthy()
    expect(s2.team.status).toBe("active")
  })
})

describe("regressions: final acceptance gate", () => {
  test("addTask from awaiting_acceptance reuses the same team and archives the final report", async () => {
    const { engine } = await start()
    await createAndPropose(engine, [taskA])
    const snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    const s1 = await engine.snapshot(ROOT)
    const owner = taskOf(s1, "a").ownerSessionID
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }] })
    const s1b = await engine.snapshot(ROOT)
    const reviewer = taskOf(s1b, "a").reviewerSessionID
    await engine.recordVerdict(reviewer, { taskID: "a", decision: "pass", summary: "ok", findings: [], evidence: [{ kind: "review", status: "passed", summary: "ok" }] })
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["a"] }] })
    const s2 = await engine.snapshot(ROOT)
    expect(s2.team.status).toBe("awaiting_acceptance")
    const reopened = await engine.addTask(ROOT, { task: taskB })
    expect(reopened.ok).toBe(true)
    expect(reopened.reopened).toBe(true)
    const s3 = await engine.snapshot(ROOT)
    expect(s3.team.status).toBe("active")
    expect(s3.team.finalReport).toBeUndefined()
    expect(s3.team.finalReports?.length).toBe(1)
    expect(s3.team.finalReports?.[0].summary).toBe("done")
    expect(taskOf(s3, "a").status).toBe("done")
    expect(taskOf(s3, "a").evidence.length).toBeGreaterThan(0)
    expect(taskOf(s3, "b").status).toBe("in_progress")
  })
})

describe("regressions: settings change broadcast", () => {
  test("setSettings emits a changed event", async () => {
    const { engine, events } = await start()
    const before = events.length
    await engine.setSettings({ autoDispatch: false })
    expect(events.length).toBe(before + 1)
    expect(events[events.length - 1].reason).toBe("settings")
  })
})

describe("regressions: cancelled members are not overwritten by interrupt events", () => {
  test("session.execution.interrupted after cancel keeps member cancelled", async () => {
    const { env, engine } = await start()
    await createAndPropose(engine, [taskA])
    const snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    const s1 = await engine.snapshot(ROOT)
    const owner = taskOf(s1, "a").ownerSessionID
    await engine.cancelTeam(ROOT, "user cancel")
    env.pushEvent({ type: "session.execution.interrupted", properties: { sessionID: owner } })
    await new Promise((r) => setTimeout(r, 60))
    const s2 = await engine.snapshot(ROOT)
    expect(s2.team.status).toBe("cancelled")
    expect(s2.team.members.every((m: any) => m.status !== "error")).toBe(true)
  })
})

describe("regressions: writeScopes path hardening", () => {
  test("rejects escaping, absolute, empty, and glob scopes; accepts safe relative scopes", async () => {
    const { engine } = await start()
    await engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"], template: "standard" })
    for (const bad of ["../shared", "/etc", "src//a", "a/**/b", "C:\\evil", "a/../b"]) {
      await expect(engine.proposePlan(ROOT, { summary: "s", tasks: [{ ...taskA, writeScopes: [bad] }] })).rejects.toThrow("不合法")
    }
    await engine.proposePlan(ROOT, { summary: "s", tasks: [{ ...taskA, writeScopes: ["src/a", "team-e2e/"] }] })
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.planStatus).toBe("awaiting_approval")
  })
})
