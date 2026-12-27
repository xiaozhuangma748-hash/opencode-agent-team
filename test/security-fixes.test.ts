import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TeamEngine } from "../src/engine.ts"
import { buildTools } from "../src/tools.ts"
import { DEFAULT_SETTINGS } from "../src/templates.ts"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

const tempDirs: string[] = []

function makeTempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-team-security-")))
  tempDirs.push(dir)
  return dir
}

class SecEnv {
  lockPath: string
  directory: string
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
  created: { id: string; input: any }[] = []
  failPromptFor = new Set<string>()
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0

  constructor(dir: string) {
    this.directory = dir
    this.lockPath = join(dir, `lock-${crypto.randomUUID()}.lock`)
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory: dir },
      tokens: tokens(10),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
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

  ctx(): any {
    const env = this
    return {
      __teamLockPath: env.lockPath,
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
          env.sessions.delete(input.sessionID)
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
const envs: SecEnv[] = []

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
const reviewEvidence = { kind: "review", status: "passed", summary: "reviewed" }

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

async function setup(settings: Record<string, any> = {}) {
  const dir = makeTempDir()
  const env = new SecEnv(dir)
  envs.push(env)
  if (Object.keys(settings).length) env.store.set("settings", { ...DEFAULT_SETTINGS, ...settings })
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  return { env, engine }
}

async function createPlan(engine: TeamEngine, tasks: any[]) {
  await engine.createTeam(ROOT, {
    title: "Security Team",
    brief: "security fixes",
    acceptanceCriteria: ["works"],
    template: "standard",
    concurrency: 4,
  })
  await engine.proposePlan(ROOT, { summary: "plan", tasks })
}

async function approve(engine: TeamEngine) {
  const snap = await engine.snapshot(ROOT)
  const res = await engine.approvePlan(ROOT, snap.team.revision)
  expect(res.ok).toBe(true)
  return res.team
}

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((item: any) => item.id === id)
}

describe("H1: message re-delivery and recipient lifecycle", () => {
  test("reassign owner stops queued messages and reconcile never prompts the retired session; current owner still works", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const oldOwner = taskOf(snap, "a").ownerSessionID
    expect(oldOwner).toBeTruthy()

    env.failPromptFor.add(oldOwner)
    const sent = await engine.sendMessage(ROOT, { to: "owner:a", text: "queued-to-old-owner" })
    expect(sent.ok).toBe(true)
    expect(sent.delivered).toBe(false)
    const oldPromptsBefore = env.promptsFor(oldOwner).length
    expect(env.promptsFor(oldOwner).some((p) => p.text.includes("queued-to-old-owner"))).toBe(false)

    const reassigned = await engine.reassignTask(ROOT, { taskID: "a", seat: "owner", reason: "handoff" })
    expect(reassigned.ok).toBe(true)
    let raw = engine.teams.get(ROOT)!
    const queued = raw.messages.find((m: any) => m.text === "queued-to-old-owner")
    expect(queued.deliveredAt).toBeUndefined()
    expect(queued.stoppedAt).toBeGreaterThan(0)
    expect(queued.stoppedReason).toBe("收件人已退休")
    expect(queued.attempts).toBe(1)
    const oldMember = raw.members.find((m: any) => m.sessionID === oldOwner)
    expect(oldMember.status).toBe("cancelled")
    expect(oldMember.retiredAt).toBeGreaterThan(0)

    env.failPromptFor.delete(oldOwner)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    const afterReconcile = raw.messages.find((m: any) => m.text === "queued-to-old-owner")
    expect(afterReconcile.attempts).toBe(1)
    expect(afterReconcile.stoppedAt).toBe(queued.stoppedAt)
    expect(afterReconcile.deliveredAt).toBeUndefined()
    expect(env.promptsFor(oldOwner).length).toBe(oldPromptsBefore)
    expect(env.promptsFor(oldOwner).some((p) => p.text.includes("queued-to-old-owner"))).toBe(false)

    const newOwner = raw.tasks.find((t: any) => t.id === "a").ownerSessionID
    expect(newOwner).not.toBe(oldOwner)
    const sentNew = await engine.sendMessage(ROOT, { to: "owner:a", text: "to-new-owner" })
    expect(sentNew.ok).toBe(true)
    expect(sentNew.delivered).toBe(true)
    expect(sentNew.toSessionID).toBe(newOwner)
    expect(env.promptsFor(newOwner).some((p) => p.text.includes("to-new-owner"))).toBe(true)
  })

  test("reassign reviewer stops queued reviewer messages; current reviewer still receives", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    const oldReviewer = taskOf(snap, "a").reviewerSessionID
    expect(oldReviewer).toBeTruthy()

    env.failPromptFor.add(oldReviewer)
    const sent = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "queued-to-old-reviewer" })
    expect(sent.ok).toBe(true)
    expect(sent.delivered).toBe(false)
    const oldPromptsBefore = env.promptsFor(oldReviewer).length

    const reassigned = await engine.reassignTask(ROOT, { taskID: "a", seat: "reviewer", reason: "fresh eyes" })
    expect(reassigned.ok).toBe(true)
    let raw = engine.teams.get(ROOT)!
    const queued = raw.messages.find((m: any) => m.text === "queued-to-old-reviewer")
    expect(queued.stoppedAt).toBeGreaterThan(0)
    expect(queued.stoppedReason).toBe("收件人已退休")
    expect(raw.members.find((m: any) => m.sessionID === oldReviewer).status).toBe("cancelled")

    env.failPromptFor.delete(oldReviewer)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    expect(raw.messages.find((m: any) => m.text === "queued-to-old-reviewer").attempts).toBe(1)
    expect(env.promptsFor(oldReviewer).length).toBe(oldPromptsBefore)

    const newReviewer = raw.tasks.find((t: any) => t.id === "a").reviewerSessionID
    expect(newReviewer).not.toBe(oldReviewer)
    const sentNew = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "to-new-reviewer" })
    expect(sentNew.ok).toBe(true)
    expect(sentNew.delivered).toBe(true)
    expect(sentNew.toSessionID).toBe(newReviewer)
  })

  test("cancelTask stops queued messages for retired seat and sendMessage rejects cancelled/retired targets", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    env.failPromptFor.add(owner)
    const sent = await engine.sendMessage(ROOT, { to: "owner:a", text: "queued-before-cancel" })
    expect(sent.delivered).toBe(false)
    const promptsBefore = env.promptsFor(owner).length

    const cancelled = await engine.cancelTask(ROOT, { taskID: "a", reason: "descoped" })
    expect(cancelled.ok).toBe(true)
    let raw = engine.teams.get(ROOT)!
    const queued = raw.messages.find((m: any) => m.text === "queued-before-cancel")
    expect(queued.stoppedAt).toBeGreaterThan(0)
    expect(queued.stoppedReason).toBe("收件人已退休")
    expect(raw.members.find((m: any) => m.sessionID === owner).status).toBe("cancelled")

    env.failPromptFor.delete(owner)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    expect(raw.messages.find((m: any) => m.text === "queued-before-cancel").attempts).toBe(1)
    expect(env.promptsFor(owner).length).toBe(promptsBefore)

    await expect(engine.sendMessage(ROOT, { to: "owner:a", text: "after-cancel" })).rejects.toThrow(/退休|取消/)

    const statusTool = buildTools(engine).find((tool: any) => tool.name === "team_status")!
    const status = await statusTool.execute({}, { sessionID: owner })
    expect(status.content).toContain("已停止")
    expect(status.content).toContain("queued-before-cancel")
  })

  test("flushTeamMessages marks invalidated recipient stopped without prompting (done task via review)", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID

    env.failPromptFor.add(reviewer)
    const sent = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "queued-before-pass" })
    expect(sent.delivered).toBe(false)
    const reviewerPromptsBefore = env.promptsFor(reviewer).length
    const passed = await engine.recordVerdict(reviewer, {
      taskID: "a",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    expect(passed.ok).toBe(true)
    let raw = engine.teams.get(ROOT)!
    const queued = raw.messages.find((m: any) => m.text === "queued-before-pass")
    expect(queued.deliveredAt).toBeUndefined()
    expect(queued.stoppedAt).toBeUndefined()

    env.failPromptFor.delete(reviewer)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    const stopped = raw.messages.find((m: any) => m.text === "queued-before-pass")
    expect(stopped.stoppedAt).toBeGreaterThan(0)
    expect(stopped.stoppedReason).toBe("收件人已退休或不再负责该任务")
    expect(stopped.attempts).toBe(1)
    expect(stopped.deliveredAt).toBeUndefined()
    expect(env.promptsFor(reviewer).length).toBe(reviewerPromptsBefore)
  })

  test("blocked owner remains a valid message recipient and queued messages are delivered instead of stopped", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    env.failPromptFor.add(owner)
    const queued = await engine.sendMessage(ROOT, { to: "owner:a", text: "queued-before-block" })
    expect(queued.ok).toBe(true)
    expect(queued.delivered).toBe(false)
    let raw = engine.teams.get(ROOT)!
    expect(raw.messages.find((m: any) => m.text === "queued-before-block").attempts).toBe(1)
    expect(raw.messages.find((m: any) => m.text === "queued-before-block").stoppedAt).toBeUndefined()

    const blocked = await engine.reportBlocker(owner, { taskID: "a", reason: "need input" })
    expect(blocked.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedStage).toBe("work")
    expect(snap.team.status).toBe("blocked")

    env.failPromptFor.delete(owner)
    const duringBlock = await engine.sendMessage(ROOT, { to: "owner:a", text: "during-block" })
    expect(duringBlock.ok).toBe(true)
    expect(duringBlock.delivered).toBe(true)
    expect(env.promptsFor(owner).some((p) => p.text.includes("during-block"))).toBe(true)

    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    const deliveredQueued = raw.messages.find((m: any) => m.text === "queued-before-block")
    expect(deliveredQueued.stoppedAt).toBeUndefined()
    expect(deliveredQueued.attempts).toBe(2)
    expect(deliveredQueued.deliveredAt).toBeGreaterThan(0)
    expect(env.promptsFor(owner).some((p) => p.text.includes("queued-before-block"))).toBe(true)

    const retried = await engine.retryTask(ROOT, "a")
    expect(retried.ok).toBe(true)
    const afterRetry = await engine.sendMessage(ROOT, { to: "owner:a", text: "after-retry" })
    expect(afterRetry.ok).toBe(true)
    expect(afterRetry.delivered).toBe(true)
    expect(env.promptsFor(owner).some((p) => p.text.includes("after-retry"))).toBe(true)
  })

  test("reviewer blocked at review stays a valid recipient; queued messages deliver, then reassign stops old binding", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    expect(reviewer).toBeTruthy()

    env.failPromptFor.add(reviewer)
    const queued = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "queued-reviewer-before-block" })
    expect(queued.ok).toBe(true)
    expect(queued.delivered).toBe(false)

    const blocked = await engine.reportBlocker(reviewer, { taskID: "a", reason: "need clarity" })
    expect(blocked.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedStage).toBe("review")
    expect(taskOf(snap, "a").reviewerSessionID).toBe(reviewer)

    env.failPromptFor.delete(reviewer)
    const duringBlock = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "during-review-block" })
    expect(duringBlock.ok).toBe(true)
    expect(duringBlock.delivered).toBe(true)

    await engine.reconcileTeam(ROOT)
    let raw = engine.teams.get(ROOT)!
    const deliveredQueued = raw.messages.find((m: any) => m.text === "queued-reviewer-before-block")
    expect(deliveredQueued.stoppedAt).toBeUndefined()
    expect(deliveredQueued.attempts).toBe(2)
    expect(deliveredQueued.deliveredAt).toBeGreaterThan(0)
    expect(env.promptsFor(reviewer).some((p) => p.text.includes("queued-reviewer-before-block"))).toBe(true)

    // queue another message to the blocked reviewer, then reassign (clears binding + retires old reviewer)
    env.failPromptFor.add(reviewer)
    const pendingBeforeReassign = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "queued-reviewer-before-reassign" })
    expect(pendingBeforeReassign.delivered).toBe(false)
    const beforeReassignPrompts = env.promptsFor(reviewer).length

    const reassigned = await engine.reassignTask(ROOT, { taskID: "a", seat: "reviewer", reason: "fresh eyes" })
    expect(reassigned.ok).toBe(true)
    raw = engine.teams.get(ROOT)!
    const stopped = raw.messages.find((m: any) => m.text === "queued-reviewer-before-reassign")
    expect(stopped.stoppedAt).toBeGreaterThan(0)
    expect(stopped.stoppedReason).toBe("收件人已退休")
    expect(raw.members.find((m: any) => m.sessionID === reviewer).status).toBe("cancelled")
    const newReviewer = raw.tasks.find((t: any) => t.id === "a").reviewerSessionID
    expect(newReviewer).not.toBe(reviewer)
    expect(raw.tasks.find((t: any) => t.id === "a").status).toBe("review")

    env.failPromptFor.delete(reviewer)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)!
    expect(raw.messages.find((m: any) => m.text === "queued-reviewer-before-reassign").attempts).toBe(1)
    expect(env.promptsFor(reviewer).length).toBe(beforeReassignPrompts)

    const sentNew = await engine.sendMessage(ROOT, { to: "reviewer:a", text: "after-reviewer-reassign" })
    expect(sentNew.ok).toBe(true)
    expect(sentNew.delivered).toBe(true)
    expect(sentNew.toSessionID).toBe(newReviewer)
    expect(env.promptsFor(newReviewer).some((p) => p.text.includes("after-reviewer-reassign"))).toBe(true)
  })

  test("sendMessage rejects messages to a task that is no longer bound to the requested active role", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await engine.submitResult(owner, { taskID: "a", summary: "done", evidence: [testEvidence] })
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    await engine.recordVerdict(reviewer, {
      taskID: "a",
      decision: "pass",
      summary: "ok",
      findings: [],
      evidence: [reviewEvidence],
    })
    await expect(engine.sendMessage(ROOT, { to: "owner:a", text: "after done" })).rejects.toThrow(/不再|活跃|当前|退休|完成|结束/)
    await expect(engine.sendMessage(ROOT, { to: "reviewer:a", text: "after done" })).rejects.toThrow(/不再|活跃|当前|退休|完成|结束/)
    // lead target still valid (team non-terminal)
    const toLead = await engine.sendMessage(owner, { text: "lead still valid" })
    expect(toLead.ok).toBe(true)
    expect(toLead.delivered).toBe(true)
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("lead still valid"))).toBe(true)
  })
})

describe("L4: approvePlan converges when all planned tasks were cancelled", () => {
  test("autoDispatch true: approvePlan ends in blocked/no_deliverable without duplicate activity", async () => {
    const { engine } = await setup()
    await createPlan(engine, [makeTask("a"), makeTask("b")])
    expect((await engine.cancelTask(ROOT, { taskID: "a", reason: "drop a" })).ok).toBe(true)
    expect((await engine.cancelTask(ROOT, { taskID: "b", reason: "drop b" })).ok).toBe(true)
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("planning")
    expect(snap.team.tasks.every((t: any) => t.status === "cancelled")).toBe(true)
    const approved = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approved.ok).toBe(true)
    expect(approved.team.status).toBe("blocked")
    const activities = approved.team.activity.filter((item: any) => item.type === "team.no_deliverable")
    expect(activities.length).toBe(1)
    await engine.reconcileTeam(ROOT)
    const after = await engine.snapshot(ROOT)
    expect(after.team.status).toBe("blocked")
    expect(after.team.activity.filter((item: any) => item.type === "team.no_deliverable").length).toBe(1)
  })

  test("autoDispatch false: approvePlan still converges all-cancelled plan to blocked", async () => {
    const { engine } = await setup()
    await engine.setSettings({ autoDispatch: false })
    await createPlan(engine, [makeTask("a")])
    expect((await engine.cancelTask(ROOT, { taskID: "a", reason: "drop" })).ok).toBe(true)
    const snap = await engine.snapshot(ROOT)
    const approved = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approved.ok).toBe(true)
    expect(approved.team.status).toBe("blocked")
    expect(approved.team.status).not.toBe("active")
    expect(approved.team.activity.filter((item: any) => item.type === "team.no_deliverable").length).toBe(1)
  })

  test("normal plan approval still keeps active and dispatches pending task", async () => {
    const { engine, env } = await setup()
    await createPlan(engine, [makeTask("a")])
    const snap = await engine.snapshot(ROOT)
    const approved = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approved.ok).toBe(true)
    expect(approved.team.status).toBe("active")
    const after = await engine.snapshot(ROOT)
    expect(taskOf(after, "a").status).toBe("in_progress")
    expect(env.created.length).toBe(1)
  })
})
