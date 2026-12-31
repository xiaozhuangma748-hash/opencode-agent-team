import { afterEach, describe, expect, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"
import { buildTools } from "../src/tools.ts"
import { DEFAULT_SETTINGS } from "../src/templates.ts"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

class MockEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-test-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
  failPromptFor = new Set<string>()
  created: { id: string; input: any }[] = []
  counter = 0
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false

  constructor() {
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory: "/work" },
      tokens: tokens(10),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
  }

  addSession(id: string, info: any = {}) {
    const session = {
      id,
      title: id,
      location: { directory: "/work" },
      tokens: tokens(),
      cost: 0,
      time: { created: 1, updated: 1 },
      ...info,
    }
    this.sessions.set(id, session)
    return session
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
            location: input.location,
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
                  const onAbort = () => resolve()
                  options?.signal?.addEventListener("abort", onAbort, { once: true })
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
const envs: MockEnv[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    try {
      await engine.stop()
    } catch {
      // ignore
    }
  }
  for (const env of envs.splice(0)) env.close()
})

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

async function setup(settings: Record<string, any> = {}) {
  const env = new MockEnv()
  envs.push(env)
  if (Object.keys(settings).length) env.store.set("settings", { ...DEFAULT_SETTINGS, ...settings })
  const events: any[] = []
  const engine = new TeamEngine(env.ctx(), {
    emitChanged: async (payload: any) => {
      events.push(payload)
    },
  })
  engines.push(engine)
  await engine.start()
  return { env, engine, events }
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

const testEvidence = { kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "tests pass" }
const reviewEvidence = { kind: "review", status: "passed", summary: "reviewed diff and tests" }

async function expectReject(promise: Promise<any>, pattern?: RegExp) {
  let error: any
  try {
    await promise
  } catch (caught) {
    error = caught
  }
  if (!error) console.error("expectReject: promise resolved instead of rejecting\n", new Error().stack)
  expect(error).toBeInstanceOf(Error)
  if (pattern) expect(String(error.message)).toMatch(pattern)
  return error
}

async function createPlan(
  engine: TeamEngine,
  tasks: any[],
  options: { template?: string; concurrency?: number; maxRetries?: number; risk?: string; criteria?: string[] } = {},
) {
  const created = await engine.createTeam(ROOT, {
    title: "Demo Team",
    brief: "Build the demo feature end to end",
    acceptanceCriteria: options.criteria || ["feature works", "tests pass"],
    template: options.template || "standard",
    concurrency: options.concurrency,
    maxRetries: options.maxRetries,
    risk: options.risk,
  })
  await engine.proposePlan(ROOT, { summary: "split into tasks", tasks })
  return created.team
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

async function submitOk(engine: TeamEngine, owner: string, taskID: string, evidence: any[] = [testEvidence]) {
  return engine.submitResult(owner, { taskID, summary: `finished ${taskID}`, evidence })
}

async function passReview(engine: TeamEngine, reviewer: string, taskID: string) {
  return engine.recordVerdict(reviewer, {
    taskID,
    decision: "pass",
    summary: "looks good",
    findings: [],
    evidence: [reviewEvidence],
  })
}

describe("planning & validation", () => {
  test("createTeam validates caller, uniqueness and nesting", async () => {
    const { env, engine } = await setup()
    env.addSession("ses_child", { parentID: ROOT })
    await expectReject(engine.createTeam("ses_child", { title: "x", brief: "y", acceptanceCriteria: ["z"] }), /子智能体会话不能创建团队/)
    await expectReject(engine.createTeam("ses_missing", { title: "x", brief: "y", acceptanceCriteria: ["z"] }), /无法读取当前会话/)
    await expectReject(engine.createTeam(ROOT, { title: " ", brief: "y", acceptanceCriteria: ["z"] }), /title 不能为空/)
    await expectReject(engine.createTeam(ROOT, { title: "x", brief: " ", acceptanceCriteria: ["z"] }), /brief/)
    await expectReject(engine.createTeam(ROOT, { title: "x", brief: "y", acceptanceCriteria: [] }), /验收标准/)

    const created = await engine.createTeam(ROOT, {
      title: "Demo",
      brief: "brief",
      acceptanceCriteria: ["works"],
      template: "unknown-template",
      concurrency: 99,
    })
    expect(created.ok).toBe(true)
    expect(created.team.template).toBe("standard")
    expect(created.team.concurrency).toBe(4)
    expect(created.team.status).toBe("planning")
    expect(created.team.planStatus).toBe("draft")
    expect(created.team.id).toBe(ROOT)
    expect(created.team.rootSessionID).toBe(ROOT)

    await expectReject(engine.createTeam(ROOT, { title: "x", brief: "y", acceptanceCriteria: ["z"] }), /已存在智能体团队/)
  })

  test("proposePlan rejects malformed graphs and enforces independence/DoR", async () => {
    const { engine } = await setup()
    await engine.createTeam(ROOT, { title: "Demo", brief: "brief", acceptanceCriteria: ["works"] })
    await expectReject(engine.proposePlan("ses_other", { summary: "s", tasks: [task("a")] }), /没有团队/)
    await expectReject(engine.proposePlan(ROOT, { summary: "", tasks: [task("a")] }), /summary 不能为空/)
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [] }), /至少需要 1 个任务/)

    // write task must declare writeScopes
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { writeScopes: [] })] }), /writeScopes/)
    // missing DoR
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { acceptanceCriteria: [] })] }), /acceptanceCriteria/)
    // bad id
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("Bad ID")] }), /小写字母/)
    // unknown role / role outside template
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { role: "hacker" })] }), /role 无效/)
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { role: "builder" })] }), /不属于模板/)
    // review seat can not implement
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { role: "review" })] }), /不能作为实现者/)
    // implementer can not review its own task
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { reviewerRole: "backend" })] }), /不能审查/)
    // reviewerRole must belong to template
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { reviewerRole: "builder" })] }), /不能审查/)
    // requiredEvidence can not include review
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { requiredEvidence: ["review"] })] }), /review 由独立审查自动产生/)
    // self dependency
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { blockedBy: ["a"] })] }), /不能 blockedBy 自己|不能依赖自己/)
    // missing dependency
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { blockedBy: ["nope"] })] }), /不存在的任务/)
    // duplicate ids
    await expectReject(engine.proposePlan(ROOT, { summary: "s", tasks: [task("a"), task("a")] }), /任务 ID 重复/)
    // cycle
    await expectReject(
      engine.proposePlan(ROOT, { summary: "s", tasks: [task("a", { blockedBy: ["b"] }), task("b", { blockedBy: ["a"] })] }),
      /依赖存在环/,
    )

    const snap = await engine.snapshot(ROOT)
    expect(snap.team.planStatus).toBe("draft")
    expect(snap.team.tasks.length).toBe(0)
  })

  test("rejectPlan returns to planning and allows a revised plan", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    const rejected = await engine.rejectPlan(ROOT, "拆分太粗")
    expect(rejected.ok).toBe(true)
    expect(rejected.team.planStatus).toBe("rejected")
    expect(rejected.team.status).toBe("planning")
    expect(rejected.team.planRejectedReason).toBe("拆分太粗")
    // lead gets a prompt to revise
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("拆分太粗"))).toBe(true)

    const revised = await engine.proposePlan(ROOT, { summary: "finer split", tasks: [task("a"), task("b", { blockedBy: ["a"] })] })
    expect(revised.team.planStatus).toBe("awaiting_approval")
    expect(revised.team.planRevision).toBe(2)
    expect(revised.team.tasks.length).toBe(2)
    expect(revised.team.planRejectedReason).toBe("")

    // cannot approve after execution started
    await approve(engine)
    await expectReject(engine.proposePlan(ROOT, { summary: "late", tasks: [task("z")] }), /计划已批准/)
  })

  test("approvePlan rejects stale revision and non-pending plans", async () => {
    const { engine } = await setup()
    await createPlan(engine, [task("a")])
    const snap = await engine.snapshot(ROOT)
    const stale = await engine.approvePlan(ROOT, snap.team.revision - 1)
    expect(stale.ok).toBe(false)
    expect(stale.conflict).toBe(true)
    const ok = await engine.approvePlan(ROOT, snap.team.revision)
    expect(ok.ok).toBe(true)
    const again = await engine.approvePlan(ROOT, snap.team.revision + 1)
    expect(again.ok).toBe(false)
    const none = await engine.approvePlan("ses_none", 1)
    expect(none.ok).toBe(false)
  })
})

describe("end-to-end task lifecycle", () => {
  test("plan → dispatch → rework → independent review → integration → final acceptance", async () => {
    const { env, engine, events } = await setup()
    await createPlan(engine, [task("api", { blockedBy: [] }), task("docs", { role: "docs", writeScopes: ["docs"], requiredEvidence: ["doc"], blockedBy: ["api"] })])
    let snap = await engine.snapshot(ROOT)
    expect(snap.team.planStatus).toBe("awaiting_approval")
    expect(snap.team.tasks.every((t: any) => t.status === "pending")).toBe(true)
    expect(env.created.length).toBe(0)

    let team = await approve(engine)
    expect(team.status).toBe("active")
    expect(team.planStatus).toBe("approved")
    snap = await engine.snapshot(ROOT)
    const api = taskOf(snap, "api")
    const docs = taskOf(snap, "docs")
    expect(api.status).toBe("in_progress")
    expect(docs.status).toBe("pending")
    expect(team.members.length).toBe(1)
    const owner = api.ownerSessionID
    expect(owner).toBe("ses_mem_1")
    expect(team.members[0].role).toBe("backend")
    expect(team.members[0].agent).toBe("team-backend")
    expect(team.members[0].status).toBe("running")

    // worker session is created as a child of the root with scoped permissions and hidden agent
    const created = env.created[0].input
    expect(created.parentID).toBe(ROOT)
    expect(created.agent).toBe("team-backend")
    expect(created.applyPatch).toBeUndefined()
    expect(created.permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/api", effect: "allow" },
      { action: "edit", resource: "src/api/**", effect: "allow" },
    ])
    expect(created.metadata.agentTeam).toEqual({ teamID: ROOT, taskID: "api", role: "backend", phase: "work" })
    // worker prompt carries task contract
    const workerPrompts = env.promptsFor(owner)
    expect(workerPrompts.length).toBe(1)
    expect(workerPrompts[0].text).toContain("team_submit_result")
    expect(workerPrompts[0].text).toContain("src/api")
    expect(workerPrompts[0].text).toContain("requiredEvidence")

    // --- evidence validation ---
    await expectReject(engine.submitResult(owner, { taskID: "api", summary: "done", evidence: [] }), /至少需要一条结构化证据/)
    await expectReject(
      engine.submitResult(owner, { taskID: "api", summary: "done", evidence: [{ kind: "test", status: "passed", summary: "ok" }] }),
      /exitCode=0/,
    )
    await expectReject(
      engine.submitResult(owner, { taskID: "api", summary: "done", evidence: [{ kind: "test", status: "passed", command: "bun test", summary: "ok" }] }),
      /exitCode=0/,
    )
    await expectReject(
      engine.submitResult(owner, {
        taskID: "api",
        summary: "done",
        evidence: [{ kind: "test", status: "failed", command: "bun test", exitCode: 1, summary: "failing" }],
      }),
      /status=failed/,
    )
    await expectReject(engine.submitResult(owner, { taskID: "api", summary: "done", evidence: [{ kind: "diff", status: "passed", summary: "changed" }] }), /缺少必需证据类型「test」/)
    await expectReject(engine.submitResult(owner, { taskID: "api", summary: "done", evidence: [{ kind: "review", status: "passed", summary: "self review" }] }), /kind 无效/)
    await expectReject(engine.submitResult(owner, { taskID: "api", summary: " ", evidence: [testEvidence] }), /summary 不能为空/)
    await expectReject(engine.submitResult(owner, { taskID: "nope", summary: "done", evidence: [testEvidence] }), /未找到任务/)
    await expectReject(engine.submitResult(owner, { teamID: "team_x", taskID: "api", summary: "done", evidence: [testEvidence] }), /teamID/)
    await expectReject(engine.submitResult(ROOT, { taskID: "api", summary: "done", evidence: [testEvidence] }), /只有该任务的实现者会话/)

    // --- submit enters review and dispatches an independent reviewer ---
    const submitted = await submitOk(engine, owner, "api", [testEvidence, { kind: "diff", status: "passed", summary: "diff", paths: ["src/api/x.ts"] }])
    expect(submitted.ok).toBe(true)
    expect(submitted.next).toBe("review")
    snap = await engine.snapshot(ROOT)
    let reviewed = taskOf(snap, "api")
    expect(reviewed.status).toBe("review")
    const reviewer1 = reviewed.reviewerSessionID
    expect(reviewer1).toBe("ses_mem_2")
    expect(reviewer1).not.toBe(owner)
    expect(snap.team.members.length).toBe(2)
    const reviewerMember = snap.team.members.find((m: any) => m.sessionID === reviewer1)
    expect(reviewerMember.role).toBe("review")
    expect(reviewerMember.phase).toBe("review")
    const reviewerInput = env.created[1].input
    expect(reviewerInput.agent).toBe("team-review")
    expect(reviewerInput.metadata.agentTeam).toEqual({ teamID: ROOT, taskID: "api", role: "review", phase: "review" })
    // reviewer gets read-only permissions (no allow rules even for write task)
    expect(reviewerInput.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    expect(env.promptsFor(reviewer1)[0].text).toContain("team_record_verdict")
    expect(env.promptsFor(reviewer1)[0].text).toContain("bun test")

    // even the implementer session is rejected from reviewing
    await expectReject(
      engine.recordVerdict(owner, { taskID: "api", decision: "pass", summary: "self", findings: [], evidence: [reviewEvidence] }),
      /只有任务指定的独立审查者会话/,
    )
    // reviewer validations
    await expectReject(engine.recordVerdict(reviewer1, { taskID: "api", decision: "pass", summary: "ok", findings: [] }), /至少需要一条结构化证据/)
    await expectReject(
      engine.recordVerdict(reviewer1, { taskID: "api", decision: "pass", summary: "ok", findings: [], evidence: [{ kind: "note", status: "passed", summary: "ok" }] }),
      /kind=review/,
    )
    await expectReject(engine.recordVerdict(reviewer1, { taskID: "api", decision: "fail", summary: "bad", findings: [], evidence: [reviewEvidence] }), /findings/)
    await expectReject(
      engine.recordVerdict(reviewer1, {
        taskID: "api",
        decision: "fail",
        summary: "bad",
        findings: ["fix it"],
        evidence: [{ kind: "review", status: "failed", summary: "bad" }],
      }),
      /不能包含 failed/,
    )
    await expectReject(engine.recordVerdict(reviewer1, { taskID: "api", decision: "maybe", summary: "x", findings: [], evidence: [reviewEvidence] }), /decision 必须是 pass 或 fail/)

    // --- failing review sends task back to the SAME implementer session for rework ---
    const failed = await engine.recordVerdict(reviewer1, {
      taskID: "api",
      decision: "fail",
      summary: "missing edge case",
      findings: ["handle empty input"],
      evidence: [{ kind: "note", status: "passed", summary: "checked edge cases" }],
    })
    expect(failed.next).toBe("rework")
    snap = await engine.snapshot(ROOT)
    reviewed = taskOf(snap, "api")
    expect(reviewed.status).toBe("in_progress")
    expect(reviewed.reworkCount).toBe(1)
    expect(reviewed.ownerSessionID).toBe(owner)
    expect(reviewed.reviewerSessionID).toBeUndefined()
    expect(snap.team.members.length).toBe(2) // rework reuses the owner session
    const reworkPrompt = env.promptsFor(owner).at(-1)!
    expect(reworkPrompt.text).toContain("handle empty input")
    const reviewer1Member = snap.team.members.find((m: any) => m.sessionID === reviewer1)
    expect(reviewer1Member.status).toBe("done")

    // submitting again without new evidence still must satisfy the contract
    await submitOk(engine, owner, "api", [testEvidence])
    snap = await engine.snapshot(ROOT)
    reviewed = taskOf(snap, "api")
    expect(reviewed.status).toBe("review")
    const reviewer2 = reviewed.reviewerSessionID
    expect(reviewer2).not.toBe(reviewer1)
    expect(reviewer2).not.toBe(owner)

    // --- pass marks the task done and dispatches the next dependent task ---
    const passed = await passReview(engine, reviewer2, "api")
    expect(passed.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    reviewed = taskOf(snap, "api")
    expect(reviewed.status).toBe("done")
    expect(reviewed.firstPass).toBe(false)
    expect(reviewed.blockedBy).toEqual([])
    expect(reviewed.verdicts.length).toBe(2)
    const docsTask = taskOf(snap, "docs")
    expect(docsTask.status).toBe("in_progress")
    // session ids: mem_1 owner, mem_2 reviewer1, mem_3 reviewer2, mem_4 docs owner, mem_5 docs reviewer
    const docsOwner = docsTask.ownerSessionID
    expect(docsOwner).toBe("ses_mem_4")
    expect(env.created[3].input.agent).toBe("team-docs")
    expect(env.created[3].input.permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "docs", effect: "allow" },
      { action: "edit", resource: "docs/**", effect: "allow" },
    ])
    expect(snap.team.status).toBe("active")

    // --- docs task: doc evidence required, then review passes → integration_ready ---
    await expectReject(engine.submitResult(docsOwner, { taskID: "docs", summary: "docs", evidence: [{ kind: "diff", status: "passed", summary: "x" }] }), /缺少必需证据类型「doc」/)
    const docsSubmit = await engine.submitResult(docsOwner, {
      taskID: "docs",
      summary: "wrote docs",
      evidence: [{ kind: "doc", status: "passed", summary: "README updated", paths: ["docs/README.md"] }],
    })
    expect(docsSubmit.next).toBe("review")
    snap = await engine.snapshot(ROOT)
    const docsReviewer = taskOf(snap, "docs").reviewerSessionID
    expect(docsReviewer).toBe("ses_mem_5")
    await passReview(engine, docsReviewer, "docs")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "docs").status).toBe("done")
    expect(taskOf(snap, "docs").firstPass).toBe(true)
    expect(snap.team.status).toBe("integration_ready")
    // lead was notified exactly once about integration
    const integrationPrompts = env.promptsFor(ROOT).filter((p) => p.text.includes("team_finalize"))
    expect(integrationPrompts.length).toBe(1)

    // metrics
    expect(snap.team.metrics.tasksTotal).toBe(2)
    expect(snap.team.metrics.tasksCompleted).toBe(2)
    expect(snap.team.metrics.firstPassAccepted).toBe(1)
    expect(snap.team.metrics.reworkRounds).toBe(1)
    expect(snap.team.metrics.humanInterventions).toBe(1)

    // --- finalize: only lead, only when all done, acceptance must be met ---
    await expectReject(engine.finalize(owner, { summary: "x", acceptance: [{ criterion: "feature works", evidence: "e" }] }), /顶层负责人会话/)
    await expectReject(engine.finalize(ROOT, { summary: "", acceptance: [{ criterion: "feature works", evidence: "e" }] }), /summary 不能为空/)
    await expectReject(engine.finalize(ROOT, { summary: "done", acceptance: [] }), /至少需要一条验收标准映射/)
    await expectReject(
      engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "feature works", status: "not_met", evidence: "" }] }),
      /未满足的验收标准/,
    )
    const finalized = await engine.finalize(ROOT, {
      summary: "delivered",
      acceptance: [
        { criterion: "feature works", status: "met", evidence: "api + docs tasks", taskIDs: ["api", "docs"] },
        { criterion: "tests pass", evidence: "bun test exit 0" },
      ],
      residualRisks: ["no e2e yet"],
      changedFiles: ["src/api/x.ts", "docs/README.md"],
    })
    expect(finalized.ok).toBe(true)
    expect(finalized.team.status).toBe("awaiting_acceptance")
    expect(finalized.team.finalReport.summary).toBe("delivered")

    // --- reject final → active, lead prompted, can add task; accept final → completed ---
    const rejectFinal = await engine.rejectFinal(ROOT, "漏了 changelog")
    expect(rejectFinal.ok).toBe(true)
    expect(rejectFinal.team.status).toBe("active")
    expect(rejectFinal.team.finalReport).toBeUndefined()
    expect(env.promptsFor(ROOT).at(-1)!.text).toContain("漏了 changelog")

    // add a task after final rejection (plan stays approved; add_task is the supported path)
    const added = await engine.addTask(ROOT, {
      task: { id: "changelog", title: "Changelog", description: "Add changelog", acceptanceCriteria: ["listed"], role: "docs", mode: "write", writeScopes: ["docs/CHANGELOG.md"], requiredEvidence: ["doc"] },
    })
    expect(added.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "changelog").status).toBe("in_progress")
    expect(snap.team.status).toBe("active")
    const clOwner = taskOf(snap, "changelog").ownerSessionID
    await engine.submitResult(clOwner, { taskID: "changelog", summary: "changelog", evidence: [{ kind: "doc", status: "passed", summary: "added" }] })
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "changelog").reviewerSessionID, "changelog")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    // integration notification is sent once per team (documented behaviour)
    await engine.finalize(ROOT, { summary: "delivered again", acceptance: [{ criterion: "feature works", evidence: "all" }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    expect(accepted.team.approvals.final.reviewer).toBe("human")
    expect(accepted.team.metrics.completedAt).toBeGreaterThan(0)
    // completed teams reopen in the same team when a task is added
    const reopened = await engine.addTask(ROOT, {
      task: { id: "more", title: "More", description: "d", acceptanceCriteria: ["a"], role: "docs", writeScopes: ["docs/x"], requiredEvidence: ["doc"] },
    })
    expect(reopened.ok).toBe(true)
    expect(reopened.team.status).toBe("active")
    expect(reopened.team.finalReports.length).toBe(1)
    expect(reopened.team.finalReports[0].summary).toBe("delivered again")
    expect(reopened.team.finalReport).toBeUndefined()
    expect(reopened.team.approvals.final).toBeUndefined()
    expect(taskOf(reopened, "api").evidence.length).toBeGreaterThan(0)
    const retryAfter = await engine.retryTask(ROOT, "api")
    expect(retryAfter.ok).toBe(false)

    // changed events were emitted with root session id & monotonic reasons
    expect(events.length).toBeGreaterThan(10)
    expect(events.every((event) => event.rootSessionID === ROOT && typeof event.revision === "number")).toBe(true)
    expect(events.some((event) => event.reason === "plan.approved")).toBe(true)
    expect(events.some((event) => event.reason === "final.accepted")).toBe(true)
  })
})

describe("workspace isolation & concurrency", () => {
  test("write tasks are serialized, reads/reviews run in parallel, blockedBy is respected", async () => {
    const { env, engine } = await setup()
    await createPlan(
      engine,
      [
        task("w1", { writeScopes: ["src/w1"] }),
        task("r1", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [], blockedBy: [] }),
        task("w2", { writeScopes: ["src/w2"] }),
        task("r2", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [], blockedBy: ["w1"] }),
      ],
      { concurrency: 4 },
    )
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    // w1 (write) and r1 (read) run; w2 waits for the write lock; r2 waits for w1
    expect(taskOf(snap, "w1").status).toBe("in_progress")
    expect(taskOf(snap, "r1").status).toBe("in_progress")
    expect(taskOf(snap, "w2").status).toBe("pending")
    expect(taskOf(snap, "r2").status).toBe("pending")
    expect(snap.team.members.filter((m: any) => m.status === "running").length).toBe(2)
    // read task creation is read-only
    const r1Owner = taskOf(snap, "r1").ownerSessionID
    expect(env.created.find((c) => c.id === r1Owner)!.input.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    // auto-completed requiredEvidence for read task is "note"
    expect(taskOf(snap, "r1").requiredEvidence).toEqual(["note"])

    // review of r1 can run in parallel with the write task w1, but w2 still cannot start
    await engine.submitResult(r1Owner, { taskID: "r1", summary: "design notes", evidence: [{ kind: "note", status: "passed", summary: "notes" }] })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "r1").status).toBe("review")
    expect(taskOf(snap, "w2").status).toBe("pending")
    const r1Reviewer = taskOf(snap, "r1").reviewerSessionID
    await passReview(engine, r1Reviewer, "r1")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "r1").status).toBe("done")
    // w1 still holds the write lock
    expect(taskOf(snap, "w2").status).toBe("pending")

    // finish w1 → w2 and r2 become runnable (r2 immediately, w2 as the only writer)
    const w1Owner = taskOf(snap, "w1").ownerSessionID
    await submitOk(engine, w1Owner, "w1")
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "w1").reviewerSessionID, "w1")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "w1").status).toBe("done")
    expect(taskOf(snap, "w2").status).toBe("in_progress")
    expect(taskOf(snap, "r2").status).toBe("in_progress")
    // two active tasks at most for one write + one read... concurrency is server enforced
    expect(snap.team.tasks.filter((t: any) => ["in_progress", "review"].includes(t.status)).length).toBeLessThanOrEqual(4)

    // cancel interrupts active members
    const activeMembers = snap.team.members.filter((m: any) => ["running", "waiting", "idle"].includes(m.status))
    const cancelled = await engine.cancelTeam(ROOT, "stop now")
    expect(cancelled.ok).toBe(true)
    expect(cancelled.team.status).toBe("cancelled")
    expect(cancelled.team.tasks.filter((t: any) => ["pending", "in_progress", "review", "rework"].includes(t.status)).length).toBe(0)
    for (const member of activeMembers) expect(env.interrupted).toContain(member.sessionID)
  })

  test("concurrency cap limits active tasks", async () => {
    const { engine } = await setup()
    await createPlan(
      engine,
      [
        task("w1"),
        task("r1", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] }),
        task("r2", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] }),
        task("r3", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] }),
      ],
      { concurrency: 2 },
    )
    const team = await approve(engine)
    expect(team.concurrency).toBe(2)
    const snap = await engine.snapshot(ROOT)
    const active = snap.team.tasks.filter((t: any) => ["in_progress", "review"].includes(t.status))
    expect(active.length).toBe(2)
    expect(taskOf(snap, "w1").status).toBe("in_progress")
    expect(taskOf(snap, "r1").status).toBe("in_progress")
    expect(taskOf(snap, "r2").status).toBe("pending")
    expect(taskOf(snap, "r3").status).toBe("pending")
  })

  test("high-risk tasks wait for a human gate before dispatch", async () => {
    const { engine } = await setup()
    await createPlan(engine, [task("risky", { risk: "high" }), task("normal", { role: "docs", writeScopes: ["docs"], requiredEvidence: ["doc"] })], { template: "high-risk" })
    const team = await approve(engine)
    expect(team.status).toBe("active")
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "risky").status).toBe("pending")
    expect(taskOf(snap, "risky").gateApproved).toBe(false)
    // the normal write task takes the single write slot (parallel writes are disabled)
    expect(taskOf(snap, "normal").status).toBe("in_progress")
    expect(team.members.length).toBe(1)

    const gate = await engine.approveTaskGate(ROOT, "risky")
    expect(gate.ok).toBe(true)
    expect(gate.team.tasks.find((t: any) => t.id === "risky").gateApproved).toBe(true)
    // still pending because normal holds the write lock
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "risky").status).toBe("pending")
    const normalOwner = taskOf(snap, "normal").ownerSessionID
    await engine.submitResult(normalOwner, { taskID: "normal", summary: "d", evidence: [{ kind: "doc", status: "passed", summary: "d" }] })
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "normal").reviewerSessionID, "normal")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "risky").status).toBe("in_progress")
    // approving the gate twice is idempotent
    const again = await engine.approveTaskGate(ROOT, "risky")
    expect(again.ok).toBe(true)
    const missing = await engine.approveTaskGate(ROOT, "nope")
    expect(missing.ok).toBe(false)
  })
})

describe("rework exhaustion, blocked escalation and recovery", () => {
  test("review failures beyond maxRetries block the task and the team; human retry recovers it", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")], { maxRetries: 1 })
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // round 1: submit → review fail → rework
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    let res = await engine.recordVerdict(taskOf(snap, "a").reviewerSessionID, {
      taskID: "a",
      decision: "fail",
      summary: "round 1",
      findings: ["issue 1"],
      evidence: [{ kind: "note", status: "passed", summary: "n" }],
    })
    expect(res.next).toBe("rework")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").reworkCount).toBe(1)

    // round 2: fail again → exhausted → blocked → team blocked
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    res = await engine.recordVerdict(taskOf(snap, "a").reviewerSessionID, {
      taskID: "a",
      decision: "fail",
      summary: "round 2",
      findings: ["issue 2"],
      evidence: [{ kind: "note", status: "passed", summary: "n" }],
    })
    expect(res.next).toBe("blocked")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toMatch(/最大返工次数 1/)
    expect(snap.team.status).toBe("blocked")
    expect(snap.team.metrics.blockedTasks).toBe(1)
    expect(snap.team.metrics.reworkRounds).toBe(2)
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("连续审查未通过并阻塞"))).toBe(true)

    // nudge lead works while blocked and prompts root
    const before = env.promptsFor(ROOT).length
    const nudge = await engine.nudgeLead(ROOT, "please look")
    expect(nudge.ok).toBe(true)
    expect(env.promptsFor(ROOT).length).toBe(before + 1)

    // retry resets the task and reuses the original owner session
    const retried = await engine.retryTask(ROOT, "a")
    expect(retried.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    const taskA = taskOf(snap, "a")
    expect(taskA.status).toBe("in_progress")
    expect(taskA.reworkCount).toBe(0)
    expect(taskA.ownerSessionID).toBe(owner)
    expect(taskA.blockedReason).toBeUndefined()
    expect(snap.team.status).toBe("active")

    // recover: submit and pass
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "a").reviewerSessionID, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
    expect(snap.team.metrics.recoverySuccess).toBe(1)

    // retry only works on blocked tasks
    const retryDone = await engine.retryTask(ROOT, "a")
    expect(retryDone.ok).toBe(false)
    const retryMissing = await engine.retryTask(ROOT, "zzz")
    expect(retryMissing.ok).toBe(false)
    // nudging is allowed in integration_ready (lead is reminded to finalize), but not while running
    const nudgeReady = await engine.nudgeLead(ROOT, "x")
    expect(nudgeReady.ok).toBe(true)
    expect(env.promptsFor(ROOT).at(-1)!.text).toContain("team_finalize")
  })

  test("worker blockers notify the lead, block the team, and can be retried", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    await expectReject(engine.reportBlocker(ROOT, { taskID: "a", reason: "x" }), /只有该任务的实现者或审查者/)
    await expectReject(engine.reportBlocker(owner, { taskID: "a", reason: " " }), /reason 不能为空/)
    await expectReject(engine.reportBlocker(owner, { taskID: "zzz", reason: "x" }), /未找到任务/)

    const blocked = await engine.reportBlocker(owner, { taskID: "a", reason: "缺少 API 凭证" })
    expect(blocked.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toBe("缺少 API 凭证")
    expect(snap.team.status).toBe("blocked")
    expect(snap.team.members.find((m: any) => m.sessionID === owner).status).toBe("blocked")
    const leadPrompts = env.promptsFor(ROOT).filter((p) => p.text.includes("缺少 API 凭证"))
    expect(leadPrompts.length).toBe(1)

    // retry → rework goes back to the owner session, submit → review, reviewer also can block
    await engine.retryTask(ROOT, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBe(owner)
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    await engine.reportBlocker(reviewer, { taskID: "a", reason: "测试环境不可用" })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(snap.team.status).toBe("blocked")

    // retry a blocked review: goes back to owner rework, then to a fresh reviewer
    await engine.retryTask(ROOT, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").reviewerSessionID).toBeUndefined()
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").reviewerSessionID).not.toBe(reviewer)
    await passReview(engine, taskOf(snap, "a").reviewerSessionID, "a")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
  })

  test("reviewer prompt failure blocks the task; session creation failure blocks the task; both recover on retry", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // the reviewer session (ses_mem_2) will fail to receive its prompt
    env.failPromptFor.add("ses_mem_2")
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toBe("审查提示发送失败")
    expect(snap.team.status).toBe("blocked")
    expect(snap.team.members.find((m: any) => m.sessionID === "ses_mem_2").status).toBe("error")

    // retry goes back to the owner for rework; creation failure now blocks it again
    await engine.retryTask(ROOT, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    const reviewer2 = taskOf(snap, "a").reviewerSessionID
    expect(reviewer2).toBe("ses_mem_3")

    // simulate create failure for the NEXT added task
    const originalCreate = engine.ctx.session.create
    let failures = 1
    ;(engine.ctx.session as any).create = async (input: any) => {
      if (failures-- > 0) throw new Error("quota exceeded")
      return originalCreate(input)
    }
    await passReview(engine, reviewer2, "a")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    const added = await engine.addTask(ROOT, {
      task: { id: "b", title: "B", description: "More", acceptanceCriteria: ["b works"], role: "docs", mode: "write", writeScopes: ["docs"], requiredEvidence: ["doc"] },
    })
    expect(added.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    const taskB = taskOf(snap, "b")
    expect(taskB.status).toBe("blocked")
    expect(taskB.blockedReason).toContain("创建成员会话失败")
    expect(taskB.blockedReason).toContain("quota exceeded")
    expect(snap.team.status).toBe("blocked")

    // retry now that create works again → dispatched → can finish
    await engine.retryTask(ROOT, "b")
    snap = await engine.snapshot(ROOT)
    const bOwner = taskOf(snap, "b").ownerSessionID
    expect(taskOf(snap, "b").status).toBe("in_progress")
    expect(bOwner).toBe("ses_mem_4")
    await engine.submitResult(bOwner, { taskID: "b", summary: "docs", evidence: [{ kind: "doc", status: "passed", summary: "done" }] })
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "b").reviewerSessionID, "b")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("done")
    expect(snap.team.status).toBe("integration_ready")
  })

  test("prompt failure during dispatch blocks the task and the team", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    // every new member session will fail prompting
    const originalCreate = env.ctx
    ;(engine.ctx.session as any).prompt = async () => {
      throw new Error("network down")
    }
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedReason).toBe("任务提示发送失败")
    expect(snap.team.status).toBe("blocked")
  })

  test("failing review prompts and stuck sessions reconcile into blocked state", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // stalled implementer: session idle for > 9s → first a reminder, then blocked
    env.sessions.get(owner)!.time = { created: 1, updated: 2, busy: 1, idle: 2 }
    let raw = engine.teams.get(ROOT)
    let member = raw.members.find((m: any) => m.sessionID === owner)
    // session went idle (event or earlier reconcile marked it idle) and stayed idle without submitting
    member.status = "idle"
    member.promptedAt = Date.now() - 20000
    member.idleSince = Date.now() - 20000
    await engine.saveTeam(raw)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)
    member = raw.members.find((m: any) => m.sessionID === owner)
    expect(member.stallReminders).toBe(1)
    expect(env.promptsFor(owner).length).toBe(2) // original prompt + reminder
    expect(env.promptsFor(owner)[1].text).toContain("team_submit_result")
    // still in_progress after first reminder
    expect(raw.tasks[0].status).toBe("in_progress")

    // second stall → blocked (the reminder did not produce a submission either)
    member.status = "idle"
    member.promptedAt = Date.now() - 20000
    member.idleSince = Date.now() - 20000
    await engine.saveTeam(raw)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)
    expect(raw.tasks[0].status).toBe("blocked")
    expect(raw.tasks[0].blockedReason).toBe("实现者会话结束但未提交结果")
    expect(raw.status).toBe("blocked")

    // human retry sends it back for rework; now make token usage change and verify reconcile updates tokens
    await engine.retryTask(ROOT, "a")
    env.sessions.get(owner)!.tokens = tokens(120, 30)
    env.sessions.get(owner)!.cost = 0.25
    env.sessions.get(owner)!.time = { created: 1, updated: 3, busy: 5, idle: 3 }
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)
    member = raw.members.find((m: any) => m.sessionID === owner)
    expect(member.tokens).toBe(150)
    expect(member.cost).toBe(0.25)
    expect(member.status).toBe("running")
  })

  test("session failure events block the task; deletion blocks/cancels; idle events mark members idle", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // session.status busy → running; idle → idle (and idleSince set)
    env.pushEvent({ type: "session.status", data: { sessionID: owner, status: { type: "busy" } } })
    await tick()
    env.pushEvent({ type: "session.status", data: { sessionID: owner, status: { type: "idle" } } })
    await tick(30)
    let member = engine.teams.get(ROOT).members.find((m: any) => m.sessionID === owner)
    expect(member.status).toBe("idle")
    expect(member.idleSince).toBeGreaterThan(0)

    // execution.failed blocks the task, member error, team blocked
    env.pushEvent({ type: "session.execution.failed", data: { sessionID: owner } })
    await tick(30)
    let raw = engine.teams.get(ROOT)
    expect(raw.tasks[0].status).toBe("blocked")
    expect(raw.tasks[0].blockedReason).toBe("成员会话执行失败")
    expect(raw.members.find((m: any) => m.sessionID === owner).status).toBe("error")
    expect(raw.status).toBe("blocked")

    // retry → rework; now delete the member session → blocked with deleted reason
    await engine.retryTask(ROOT, "a")
    env.pushEvent({ type: "session.deleted", data: { sessionID: owner } })
    await tick(30)
    raw = engine.teams.get(ROOT)
    expect(raw.tasks[0].status).toBe("blocked")
    expect(raw.tasks[0].blockedReason).toBe("成员会话已删除")

    // deleting the root session cancels the team
    env.pushEvent({ type: "session.deleted", data: { sessionID: ROOT } })
    await tick(30)
    raw = engine.teams.get(ROOT)
    expect(raw.status).toBe("cancelled")
    expect(raw.cancelledReason).toBe("根会话已删除")
  })
})

describe("auto dispatch off, settings, persistence and recovery", () => {
  test("manual dispatch mode: nothing starts until dispatchNow", async () => {
    const { engine } = await setup({ autoDispatch: false })
    await createPlan(engine, [task("a")])
    const team = await approve(engine)
    expect(team.status).toBe("active")
    expect(team.members.length).toBe(0)
    let snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("pending")

    const dispatched = await engine.dispatchNow(ROOT)
    expect(dispatched.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(owner).toBe("ses_mem_1")

    // submit does not auto-dispatch the reviewer in manual mode
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").reviewerSessionID).toBeUndefined()
    expect(snap.team.members.length).toBe(1)
    await engine.dispatchNow(ROOT)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").reviewerSessionID).toBe("ses_mem_2")

    // enabling autoDispatch resumes the team automatically
    const updated = await engine.setSettings({ autoDispatch: true })
    expect(updated.ok).toBe(true)
    const passed = await passReview(engine, taskOf(snap, "a").reviewerSessionID, "a")
    expect(passed.next).toBe("done")
  })

  test("settings are validated and persisted (including parallelWrites)", async () => {
    const { env, engine } = await setup()
    const accepted = await engine.setSettings({ parallelWrites: true })
    expect(accepted.ok).toBe(true)
    expect(accepted.settings.parallelWrites).toBe(true)
    expect(accepted.settings.sandboxMode).toBe("off")
    expect(accepted.settings.sandboxNetwork).toBe("deny")
    expect(accepted.settings.sandboxGitWrites).toBe("off")

    const res = await engine.setSettings({
      defaultTemplate: "nope",
      maxConcurrency: 99,
      maxRetries: -3,
      autoDispatch: false,
      parallelWrites: true,
      sandboxMode: "workspace-write",
      sandboxNetwork: "allow",
      sandboxGitWrites: "narrow",
      roleModels: {
        backend: { providerID: "openai", id: "gpt-5", variant: "high" },
        review: { providerID: "", id: "x" },
        bogus: { providerID: "a", id: "b" },
      },
    })
    expect(res.ok).toBe(true)
    expect(res.settings.defaultTemplate).toBe("standard")
    expect(res.settings.maxConcurrency).toBe(8)
    expect(res.settings.maxRetries).toBe(0)
    expect(res.settings.autoDispatch).toBe(false)
    expect(res.settings.parallelWrites).toBe(true)
    expect(res.settings.sandboxMode).toBe("workspace-write")
    expect(res.settings.sandboxNetwork).toBe("allow")
    expect(res.settings.sandboxGitWrites).toBe("narrow")
    expect(res.settings.roleModels).toEqual({ backend: { providerID: "openai", id: "gpt-5", variant: "high" } })

    const listed = await engine.listTeams()
    expect(listed.settings.maxConcurrency).toBe(8)

    // a fresh engine restores settings from storage
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const restored = await engine2.getSettings()
    expect(restored.settings.roleModels.backend).toEqual({ providerID: "openai", id: "gpt-5", variant: "high" })
    expect(restored.settings.autoDispatch).toBe(false)
    expect(restored.settings.parallelWrites).toBe(true)
    expect(restored.settings.sandboxMode).toBe("workspace-write")
    expect(restored.settings.sandboxNetwork).toBe("allow")
    expect(restored.settings.sandboxGitWrites).toBe("narrow")
  })

  test("memberActions sanitize whitelists 7 roles, falls back invalid to auto and fills missing", async () => {
    const { engine } = await setup()
    const res = await engine.setSettings({
      memberActions: {
        review: "review-paper",
        builder: "terminal",
        backend: "off",
        frontend: "not-an-action",
        hacker: "typing",
      },
    })
    expect(res.ok).toBe(true)
    expect(Object.keys(res.settings.memberActions).sort()).toEqual([
      "architect", "backend", "builder", "docs", "frontend", "review", "test",
    ])
    expect(res.settings.memberActions).toEqual({
      architect: "auto",
      backend: "off",
      frontend: "auto",
      test: "auto",
      review: "review-paper",
      docs: "auto",
      builder: "terminal",
    })
    expect((res.settings.memberActions as any).hacker).toBeUndefined()

    const reset = await engine.setSettings({ memberActions: { review: 123, builder: [] } })
    expect(reset.settings.memberActions).toEqual(DEFAULT_SETTINGS.memberActions)
  })

  test("role models are applied to member sessions", async () => {
    const { env, engine } = await setup()
    await engine.setSettings({ roleModels: { backend: { providerID: "acme", id: "model-x" }, review: { providerID: "acme", id: "model-r" } } })
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    expect(env.created[0].input.model).toEqual({ providerID: "acme", id: "model-x" })
    const owner = taskOf(snap, "a").ownerSessionID
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    expect(env.created[1].input.model).toEqual({ providerID: "acme", id: "model-r" })
  })

  test("member sessions inherit the root session model when no role model is configured", async () => {
    const { env, engine } = await setup()
    env.sessions.get(ROOT)!.model = { providerID: "opencode", id: "root-model", variant: "max" }
    await createPlan(engine, [task("a")])
    await approve(engine)
    expect(env.created.length).toBe(1)
    expect(env.created[0].input.model).toEqual({ providerID: "opencode", id: "root-model", variant: "max" })
  })

  test("teams survive engine restart with full state, listTeams and snapshot aliases", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a"), task("b", { blockedBy: ["a"] })])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // simulate plugin reload
    await engine.stop()
    engine.close?.()
    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()

    snap = await engine2.snapshot(ROOT)
    expect(snap.team.id).toBe(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBe(owner)
    expect(snap.team.planStatus).toBe("approved")

    // member session resolves to the root team (GUI aliasing relies on it)
    const viaMember = await engine2.snapshot(owner)
    expect(viaMember.team.id).toBe(ROOT)
    const viaReviewerAlias = await engine2.snapshot("ses_unknown")
    expect(viaReviewerAlias.team).toBeNull()

    const listed = await engine2.listTeams()
    expect(listed.teams.length).toBe(1)
    expect(listed.teams[0]).toMatchObject({ id: ROOT, rootSessionID: ROOT, tasksTotal: 2, tasksDone: 0, status: "active" })

    // continue the flow on the restarted engine: resume via reviewer dispatch
    await submitOk(engine2, owner, "a")
    snap = await engine2.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").reviewerSessionID).toBe("ses_mem_2")
  })

  test("stale plugin instance cannot overwrite a submission persisted by another instance", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    // 第二个插件实例先加载旧状态（任务仍在进行中），随后第一个实例收到成员提交
    const stale = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(stale)
    await stale.start()
    expect(stale.teams.get(ROOT).tasks[0].status).toBe("in_progress")

    await submitOk(engine, owner, "a")
    // 旧实例即使马上跑 reconcile（并且会话已经空闲很久），也只能基于最新存储状态工作
    env.sessions.get(owner)!.time = { created: 1, updated: 2, busy: 1, idle: 2 }
    await stale.reconcileTeam(ROOT)

    snap = await stale.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").reviewerSessionID).toBe("ses_mem_2")
    expect(taskOf(snap, "a").blockedReason).toBeUndefined()
    expect(env.created.length).toBe(2)
    expect((stale.teams.get(ROOT).activity as any[]).some((item) => item.type === "task.submitted")).toBe(true)
  })

  test("concurrent dispatch from two plugin instances creates only one worker session", async () => {
    const { env, engine } = await setup({ autoDispatch: false })
    await createPlan(engine, [task("a")])
    await approve(engine)
    const second = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(second)
    await second.start()

    const [a, b] = await Promise.all([engine.dispatchNow(ROOT), second.dispatchNow(ROOT)])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(env.created.length).toBe(1)
    const snap = await second.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").ownerSessionID).toBe("ses_mem_1")
  })

  test("reconcile detects the quiet-submit case and completes after restart with event fallback", async () => {
    // A member finishes and submits; engine restart in between must keep everything consistent.
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    // reviewer idle/ended without verdict and is stalled > 9s
    env.sessions.get(reviewer)!.time = { created: 1, updated: 2, busy: 1, idle: 2 }
    const raw = engine.teams.get(ROOT)
    const member = raw.members.find((m: any) => m.sessionID === reviewer)
    member.status = "idle"
    member.promptedAt = Date.now() - 20000
    member.idleSince = Date.now() - 20000
    await engine.saveTeam(raw)
    await engine.reconcileTeam(ROOT)
    const after1 = engine.teams.get(ROOT)
    expect(after1.tasks[0].status).toBe("review")
    expect(after1.members.find((m: any) => m.sessionID === reviewer).stallReminders).toBe(1)
    expect(env.promptsFor(reviewer).at(-1)!.text).toContain("team_record_verdict")
    // second stall blocks the review task
    const m2 = after1.members.find((m: any) => m.sessionID === reviewer)
    m2.status = "idle"
    m2.promptedAt = Date.now() - 20000
    m2.idleSince = Date.now() - 20000
    await engine.saveTeam(after1)
    await engine.reconcileTeam(ROOT)
    const after2 = engine.teams.get(ROOT)
    expect(after2.tasks[0].status).toBe("blocked")
    expect(after2.tasks[0].blockedReason).toBe("审查者会话结束但未给出审查结论")
    expect(after2.status).toBe("blocked")
  })
})

describe("terminal guards and lead outbox", () => {
  test("cancelled team cannot be revived by approvePlan or rejectPlan", async () => {
    const { engine } = await setup()
    await createPlan(engine, [task("a")])
    const cancelled = await engine.cancelTeam(ROOT, "stop now")
    expect(cancelled.ok).toBe(true)
    let snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("cancelled")
    expect(snap.team.planStatus).toBe("awaiting_approval")

    const approveRes = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approveRes.ok).toBe(false)
    expect(approveRes.error).toContain("已取消")
    const rejectRes = await engine.rejectPlan(ROOT, "too late")
    expect(rejectRes.ok).toBe(false)
    expect(rejectRes.error).toContain("已取消")

    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("cancelled")
    expect(snap.team.planStatus).toBe("awaiting_approval")
    expect(snap.team.tasks[0].status).toBe("cancelled")
  })

  test("completed team cannot approvePlan or rejectPlan", async () => {
    const { engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "a").reviewerSessionID, "a")
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "feature works", evidence: "e" }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("completed")

    const approveRes = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approveRes.ok).toBe(false)
    const rejectRes = await engine.rejectPlan(ROOT, "x")
    expect(rejectRes.ok).toBe(false)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("completed")
  })

  test("failed lead notification stays in outbox and is retried by reconcileTeam", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    env.failPromptFor.add(ROOT)
    await engine.reportBlocker(owner, { taskID: "a", reason: "缺少 API 凭证" })
    let raw = engine.teams.get(ROOT)
    expect(raw.leadOutbox.length).toBe(1)
    const key = raw.leadOutbox[0].key
    expect(key).toContain("block:")
    expect(raw.notified[key]).toBeUndefined()
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("缺少 API 凭证"))).toBe(false)

    env.failPromptFor.delete(ROOT)
    await engine.reconcileTeam(ROOT)
    expect(env.promptsFor(ROOT).filter((p) => p.text.includes("缺少 API 凭证")).length).toBe(1)
    raw = engine.teams.get(ROOT)
    expect(raw.leadOutbox.length).toBe(0)
    expect(raw.notified[key]).toBeGreaterThan(0)

    await engine.reconcileTeam(ROOT)
    expect(env.promptsFor(ROOT).filter((p) => p.text.includes("缺少 API 凭证")).length).toBe(1)
  })

  test("rejectPlan succeeds when lead prompt fails and backlog is delivered after reconcileTeam", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    env.failPromptFor.add(ROOT)
    const rejected = await engine.rejectPlan(ROOT, "拆分需要调整")
    expect(rejected.ok).toBe(true)
    expect(rejected.team.planStatus).toBe("rejected")
    expect(rejected.team.status).toBe("planning")
    let raw = engine.teams.get(ROOT)
    expect(raw.leadOutbox.length).toBe(1)
    const key = raw.leadOutbox[0].key
    expect(key).toContain("reject-plan:")
    expect(raw.notified[key]).toBeUndefined()
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("拆分需要调整"))).toBe(false)

    env.failPromptFor.delete(ROOT)
    await engine.reconcileTeam(ROOT)
    const prompts = env.promptsFor(ROOT).filter((p) => p.text.includes("拆分需要调整"))
    expect(prompts.length).toBe(1)
    expect(prompts[0].text).toContain("team_propose_plan")
    raw = engine.teams.get(ROOT)
    expect(raw.leadOutbox.length).toBe(0)
    expect(raw.notified[key]).toBeGreaterThan(0)

    await engine.reconcileTeam(ROOT)
    expect(env.promptsFor(ROOT).filter((p) => p.text.includes("拆分需要调整")).length).toBe(1)
  })
})

describe("tools", () => {
  test("registers 12 team tools and exposes consistent content results", async () => {
    const { engine, env } = await setup()
    const tools = buildTools(engine)
    expect(tools.map((tool: any) => tool.name)).toEqual([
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
    const byName = Object.fromEntries(tools.map((tool: any) => [tool.name, tool]))
    const context = (sessionID: string) => ({ sessionID, agent: "build", messageID: "msg_1", id: "call_1" })
    expect(byName.team_message.input.required).toEqual(["text"])
    expect(byName.team_message.input.properties.teamID.type).toBe("string")
    expect(byName.team_message.input.properties.to.type).toBe("string")
    expect(byName.team_message.input.properties.text.type).toBe("string")
    expect(byName.team_exec.input.required).toEqual(["command"])
    expect(byName.team_exec.input.properties.command.type).toBe("string")
    expect(byName.team_exec.input.properties.timeoutMs.type).toBe("integer")
    expect(byName.team_exec.options.codemode).toBe(false)
    expect(byName.team_exec.options.permission).toBe("team_exec")

    const created = await byName.team_create.execute(
      { title: "Tools Team", brief: "via tools", acceptanceCriteria: ["works"], template: "lean" },
      context(ROOT),
    )
    expect(typeof created.content).toBe("string")
    expect(created.content).toContain(`teamID=${ROOT}`)

    const proposed = await byName.team_propose_plan.execute(
      {
        summary: "lean plan",
        tasks: [
          { id: "impl", title: "Impl", description: "Implement", acceptanceCriteria: ["works"], role: "builder", mode: "write", writeScopes: ["src"], requiredEvidence: ["test"] },
        ],
      },
      context(ROOT),
    )
    expect(proposed.content).toContain("等待人类批准")

    const status1 = await byName.team_status.execute({}, context(ROOT))
    expect(status1.content).toContain("planStatus=awaiting_approval")
    expect(status1.content).toContain("串行写入=是")

    // errors are returned as readable content rather than throwing
    const denied = await byName.team_propose_plan.execute({ summary: "x", tasks: [] }, context(ROOT))
    expect(denied.content).toContain("错误：")

    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "impl").ownerSessionID

    const sent = await byName.team_message.execute({ text: "工具消息检查" }, context(owner))
    expect(sent.content).toContain("消息已发送并投递")
    expect(sent.content).toContain("messageID=")
    expect(sent.content).toContain("delivered=true")
    expect(sent.content).toContain("to=lead")
    const sentBlank = await byName.team_message.execute({ text: "   " }, context(owner))
    expect(sentBlank.content).toContain("错误：")

    // worker uses tool with context session
    const submitted = await byName.team_submit_result.execute(
      { teamID: ROOT, taskID: "impl", summary: "done", evidence: [testEvidence] },
      context(owner),
    )
    expect(submitted.content).toContain("status=review")

    const snap2 = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap2, "impl").reviewerSessionID
    const verdict = await byName.team_record_verdict.execute(
      { teamID: ROOT, taskID: "impl", decision: "pass", summary: "ok", findings: [], evidence: [reviewEvidence] },
      context(reviewer),
    )
    expect(verdict.content).toContain("next=done")

    const status2 = await byName.team_status.execute({}, context(ROOT))
    expect(status2.content).toContain("integration_ready")
    expect(status2.content).toContain("最近消息")
    expect(status2.content).toContain("工具消息检查")

    const finalized = await byName.team_finalize.execute(
      { summary: "all done", acceptance: [{ criterion: "works", met: true, evidence: "impl" }] },
      context(ROOT),
    )
    expect(finalized.content).toContain("awaiting_acceptance")

    const added = await byName.team_add_task.execute(
      { task: { id: "extra", title: "Extra", description: "More", acceptanceCriteria: ["a"], role: "docs", mode: "write", writeScopes: ["docs"], requiredEvidence: ["doc"] } },
      context(ROOT),
    )
    expect(added.content).toContain("已追加并等待派发")
    const snap3 = await engine.snapshot(ROOT)
    expect(snap3.team.status).toBe("active")
    expect(snap3.team.finalReport).toBeUndefined()
    expect(snap3.team.finalReports?.length).toBe(1)
    expect(snap3.team.finalReports?.[0].summary).toBe("all done")
  })
})

describe("team messaging", () => {
  test("member sends message to lead, records message/activity and shows inbox in team_status", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    const result = await engine.sendMessage(owner, { text: "请确认接口字段" })
    expect(result.ok).toBe(true)
    expect(result.delivered).toBe(true)
    expect(result.messageID).toBeTruthy()
    expect(result.to).toBe("lead")
    expect(result.message).toBe("消息已发送并投递")

    const raw = engine.teams.get(ROOT)
    expect(raw.messages.length).toBe(1)
    const msg = raw.messages[0]
    expect(msg.id).toBe(result.messageID)
    expect(msg.fromSessionID).toBe(owner)
    expect(msg.fromRole).toBe("backend")
    expect(msg.fromTaskID).toBe("a")
    expect(msg.fromPhase).toBe("work")
    expect(msg.toSessionID).toBe(ROOT)
    expect(msg.toRole).toBe("lead")
    expect(msg.toTaskID).toBeUndefined()
    expect(msg.toPhase).toBe("lead")
    expect(msg.text).toBe("请确认接口字段")
    expect(msg.attempts).toBe(1)
    expect(msg.deliveredAt).toBeGreaterThan(0)
    expect(raw.activity.some((item: any) => item.type === "team.message")).toBe(true)

    const leadPrompts = env.promptsFor(ROOT).filter((p) => p.text.includes("请确认接口字段"))
    expect(leadPrompts.length).toBe(1)
    expect(leadPrompts[0].text).toContain("team_message")
    expect(leadPrompts[0].text).toContain(`teamID=${ROOT}`)

    const statusTool = buildTools(engine).find((tool: any) => tool.name === "team_status")
    const leadStatus = await statusTool.execute({}, { sessionID: ROOT })
    expect(leadStatus.content).toContain("最近消息")
    expect(leadStatus.content).toContain("请确认接口字段")
    expect(leadStatus.content).toContain("已投递")
    expect(leadStatus.content).toContain("backend（任务 a）")
    const ownerStatus = await statusTool.execute({}, { sessionID: owner })
    expect(ownerStatus.content).not.toContain("最近消息")
    expect(ownerStatus.content).not.toContain("请确认接口字段")
  })

  test("resolves lead/owner/reviewer targets and enforces permissions and validation", async () => {
    const { env, engine } = await setup()
    await createPlan(
      engine,
      [
        task("a"),
        task("b", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] }),
      ],
      { concurrency: 4 },
    )
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const ownerB = taskOf(snap, "b").ownerSessionID
    expect(ownerA).toBeTruthy()
    expect(ownerB).toBeTruthy()

    // lead -> owner:<task>
    const toOwner = await engine.sendMessage(ROOT, { to: "owner:a", text: "负责人给实现者的消息" })
    expect(toOwner.ok).toBe(true)
    expect(toOwner.delivered).toBe(true)
    expect(toOwner.to).toBe("owner:a")
    expect(env.promptsFor(ownerA).some((p) => p.text.includes("负责人给实现者的消息") && p.text.includes("任务 a"))).toBe(true)
    snap = await engine.snapshot(ROOT)
    const sentRecord = snap.team.messages.find((m: any) => m.id === toOwner.messageID)
    expect(sentRecord.fromRole).toBe("lead")
    expect(sentRecord.fromTaskID).toBeUndefined()
    expect(sentRecord.toRole).toBe("backend")
    expect(sentRecord.toTaskID).toBe("a")
    expect(sentRecord.toPhase).toBe("work")

    // member cannot message another task's owner
    await expectReject(engine.sendMessage(ownerA, { to: "owner:b", text: "跨任务" }), /成员只能给负责人或同一任务的成员发送消息/)
    // self messages rejected
    await expectReject(engine.sendMessage(ROOT, { to: "lead", text: "给自己" }), /不能给自己发送消息/)
    await expectReject(engine.sendMessage(ownerA, { to: "owner:a", text: "给自己" }), /不能给自己发送消息/)
    // invalid targets / taskID mismatch / invalid text
    await expectReject(engine.sendMessage(ROOT, { to: "someone", text: "x" }), /无效的 to 目标/)
    await expectReject(engine.sendMessage(ROOT, { to: "owner:", text: "x" }), /无效的 to 目标/)
    await expectReject(engine.sendMessage(ROOT, { to: "owner:missing", text: "x" }), /未找到任务 missing/)
    await expectReject(engine.sendMessage(ROOT, { teamID: "other", text: "x" }), /teamID 与当前会话所属团队不一致/)
    await expectReject(engine.sendMessage(ownerA, { text: "   " }), /text 不能为空/)
    await expectReject(engine.sendMessage(ownerA, { text: "长".repeat(2001) }), /最多 2000 字/)
    // task without reviewer yet
    await expectReject(engine.sendMessage(ownerB, { to: "reviewer:b", text: "还没审查" }), /任务 b 当前没有独立审查者/)
  })

  test("owner and reviewer of the same task can message each other, and terminal/external sessions are rejected", async () => {
    const { env, engine } = await setup()
    await createPlan(
      engine,
      [
        task("a"),
        task("b", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [] }),
      ],
      { concurrency: 4 },
    )
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const ownerA = taskOf(snap, "a").ownerSessionID
    const ownerB = taskOf(snap, "b").ownerSessionID

    // owner -> reviewer after review dispatch
    await submitOk(engine, ownerA, "a")
    snap = await engine.snapshot(ROOT)
    const reviewerA = taskOf(snap, "a").reviewerSessionID
    expect(reviewerA).toBeTruthy()
    const toReviewer = await engine.sendMessage(ownerA, { to: "reviewer:a", text: "请重点检查边界" })
    expect(toReviewer.ok).toBe(true)
    expect(toReviewer.delivered).toBe(true)
    expect(env.promptsFor(reviewerA).some((p) => p.text.includes("请重点检查边界"))).toBe(true)
    snap = await engine.snapshot(ROOT)
    const reviewerMsg = snap.team.messages.find((m: any) => m.id === toReviewer.messageID)
    expect(reviewerMsg.toRole).toBe("review")
    expect(reviewerMsg.toTaskID).toBe("a")
    expect(reviewerMsg.toPhase).toBe("review")

    // reviewer -> owner of same task is allowed
    const toOwner = await engine.sendMessage(reviewerA, { to: "owner:a", text: "确认验收标准" })
    expect(toOwner.ok).toBe(true)
    expect(toOwner.delivered).toBe(true)
    snap = await engine.snapshot(ROOT)
    const ownerMsg = snap.team.messages.find((m: any) => m.id === toOwner.messageID)
    expect(ownerMsg.fromRole).toBe("review")
    expect(ownerMsg.fromTaskID).toBe("a")
    expect(ownerMsg.fromPhase).toBe("review")

    // member of another task cannot message this task's reviewer
    await expectReject(engine.sendMessage(ownerB, { to: "reviewer:a", text: "跨任务" }), /成员只能给负责人或同一任务的成员发送消息/)

    // external non-team session rejected
    env.addSession("ses_external")
    await expectReject(engine.sendMessage("ses_external", { text: "hello" }), /当前会话不属于任何智能体团队/)

    // terminal team rejected
    const cancelled = await engine.cancelTeam(ROOT, "stop")
    expect(cancelled.ok).toBe(true)
    await expectReject(engine.sendMessage(ownerA, { text: "太晚了" }), /团队已结束，不能再发送消息/)
    await expectReject(engine.sendMessage(ROOT, { text: "太晚了" }), /团队已结束，不能再发送消息/)
  })

  test("failed delivery stays undelivered and reconcileTeam retries it", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID

    env.failPromptFor.add(ROOT)
    const result = await engine.sendMessage(owner, { text: "稍后重试投递" })
    expect(result.ok).toBe(true)
    expect(result.delivered).toBe(false)
    expect(result.message).toBe("消息已入队，稍后重试投递")
    let raw = engine.teams.get(ROOT)
    expect(raw.messages[0].deliveredAt).toBeUndefined()
    expect(raw.messages[0].attempts).toBe(1)
    expect(env.promptsFor(ROOT).some((p) => p.text.includes("稍后重试投递"))).toBe(false)

    env.failPromptFor.delete(ROOT)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)
    expect(raw.messages[0].attempts).toBe(2)
    expect(raw.messages[0].deliveredAt).toBeGreaterThan(0)
    const delivered = env.promptsFor(ROOT).filter((p) => p.text.includes("稍后重试投递"))
    expect(delivered.length).toBe(1)
    await engine.reconcileTeam(ROOT)
    expect(env.promptsFor(ROOT).filter((p) => p.text.includes("稍后重试投递")).length).toBe(1)
    expect(engine.teams.get(ROOT).messages[0].attempts).toBe(2)

    // delivery attempts stop at 3 while the target keeps failing
    env.failPromptFor.add(ROOT)
    const failing = await engine.sendMessage(owner, { text: "一直失败的消息" })
    expect(failing.delivered).toBe(false)
    await engine.reconcileTeam(ROOT)
    await engine.reconcileTeam(ROOT)
    await engine.reconcileTeam(ROOT)
    raw = engine.teams.get(ROOT)
    const stuck = raw.messages.find((m: any) => m.text === "一直失败的消息")
    expect(stuck.attempts).toBe(3)
    expect(stuck.deliveredAt).toBeUndefined()
    const statusTool = buildTools(engine).find((tool: any) => tool.name === "team_status")
    const failedStatus = await statusTool.execute({}, { sessionID: ROOT })
    expect(failedStatus.content).toContain("投递失败")
    expect(failedStatus.content).toContain("一直失败的消息")

    await engine.cancelTeam(ROOT, "stop")
    const stoppedStatus = await statusTool.execute({}, { sessionID: ROOT })
    expect(stoppedStatus.content).toContain("已停止")
    expect(stoppedStatus.content).toContain("一直失败的消息")
  })

  test("rejects owner target for pending task without implementer", async () => {
    const { engine } = await setup()
    await createPlan(
      engine,
      [
        task("a"),
        task("b", { role: "architect", mode: "read", writeScopes: [], requiredEvidence: [], blockedBy: ["a"] }),
      ],
      { concurrency: 4 },
    )
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").ownerSessionID).toBeUndefined()
    await expectReject(engine.sendMessage(ROOT, { to: "owner:b", text: "hi" }), /任务 b 当前没有实现者/)
  })
})

describe("team deletion", () => {
  test("deleteTeam rejects running team, deletes cancelled team and allows recreating on same root", async () => {
    const { env, engine, events } = await setup()
    const none = await engine.deleteTeam("ses_none")
    expect(none.ok).toBe(false)
    expect(none.error).toBe("当前会话没有团队")

    await engine.createTeam(ROOT, { title: "Delete Me", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    const active = await engine.deleteTeam(ROOT)
    expect(active.ok).toBe(false)
    expect(active.error).toBe("只有已完成或已取消的团队可以删除；运行中的团队请先取消")
    expect(env.store.has(`team:${ROOT}`)).toBe(true)

    await engine.cancelTeam(ROOT, "done")
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
    expect(deleted.teamID).toBe(ROOT)
    expect(deleted.rootSessionID).toBe(ROOT)
    expect(deleted.message).toBe("团队记录已删除")
    expect(env.store.has(`team:${ROOT}`)).toBe(false)
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    expect((await engine.listTeams()).teams.some((t: any) => t.id === ROOT)).toBe(false)
    expect(events.some((event: any) => event.reason === "team.deleted" && event.rootSessionID === ROOT && event.revision === 0)).toBe(true)

    const recreated = await engine.createTeam(ROOT, { title: "Recreated", brief: "b2", acceptanceCriteria: ["ok"], template: "standard" })
    expect(recreated.ok).toBe(true)
    expect(recreated.team.title).toBe("Recreated")
  })

  test("deleteTeam works for completed team", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [task("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    await passReview(engine, taskOf(snap, "a").reviewerSessionID, "a")
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "feature works", evidence: "e" }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(env.store.has(`team:${ROOT}`)).toBe(false)
    expect((await engine.snapshot(ROOT)).team).toBeNull()
  })
})
