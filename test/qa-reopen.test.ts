import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TeamEngine } from "../src/engine.ts"

const ROOT = "ses_root"
const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
const testEvidence = [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }]
const reviewEvidence = [{ kind: "review", status: "passed", summary: "ok" }]

function git(repo: string, args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=qa", "-c", "user.email=qa@example.com", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim()
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "agent-team-qa-repo-"))
  git(dir, ["init", "-q", "-b", "main"])
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "a.txt"), "base-a\n")
  writeFileSync(join(dir, "src", "b.txt"), "base-b\n")
  writeFileSync(join(dir, "README.md"), "base-readme\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "init"])
  return dir
}

class QaReopenEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-qa-reopen-${crypto.randomUUID()}.lock`
  worktreeBase = mkdtempSync(join(tmpdir(), "agent-team-qa-wt-"))
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  counter = 0
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  _ctx: any = null
  directory: string

  constructor(directory: string) {
    this.directory = directory
    this.sessions.set(ROOT, {
      id: ROOT,
      title: "Root",
      location: { directory },
      tokens: tokens(),
      cost: 0,
      time: { created: 1, updated: 1 },
    })
  }

  ctx(): any {
    if (this._ctx) return this._ctx
    const env = this
    this._ctx = {
      __teamLockPath: env.lockPath,
      __teamWorktreeRoot: env.worktreeBase,
      location: { directory: env.directory },
      storage: {
        async get(key: string) { return env.store.has(key) ? JSON.parse(JSON.stringify(env.store.get(key))) : undefined },
        async set(key: string, value: any) { env.store.set(key, JSON.parse(JSON.stringify(value))) },
        async remove(key: string) { env.store.delete(key) },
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
          const parent = env.sessions.get(input.parentID)
          const info = {
            id,
            parentID: input.parentID,
            title: input.title,
            agent: input.agent,
            location: parent ? { directory: parent.location.directory } : input.location,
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
        async move(input: any) {
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          info.location = { directory: input.directory }
          return {}
        },
        async prompt(input: any) {
          env.prompts.push({ sessionID: input.sessionID, text: input.text })
          return {}
        },
        async interrupt() { return {} },
      },
      event: {
        subscribe(options: any) {
          return {
            async *[Symbol.asyncIterator]() {
              while (!env.closed && !options?.signal?.aborted) {
                if (env.queue.length) { yield env.queue.shift(); continue }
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
    return this._ctx
  }

  close() {
    this.closed = true
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }
}

const envs: QaReopenEnv[] = []
const engines: TeamEngine[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop().catch(() => {})
  for (const env of envs.splice(0)) {
    env.close()
    rmSync(env.worktreeBase, { recursive: true, force: true })
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((t: any) => t.id === id)
}

function task(id: string, overrides: any = {}) {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    acceptanceCriteria: [`${id} works`],
    role: "backend",
    mode: "write",
    writeScopes: [`src/${id}.txt`],
    requiredEvidence: ["test"],
    ...overrides,
  }
}

async function setup(parallelWrites = false) {
  const dir = makeRepo()
  dirs.push(dir)
  const env = new QaReopenEnv(dir)
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  if (parallelWrites) expect((await engine.setSettings({ parallelWrites: true })).ok).toBe(true)
  return { env, engine, dir }
}

async function createAndApprove(engine: TeamEngine, tasks: any[]) {
  await engine.createTeam(ROOT, { title: "QA", brief: "B", acceptanceCriteria: ["ok"] })
  await engine.proposePlan(ROOT, { summary: "s", tasks })
  const snap = await engine.snapshot(ROOT)
  expect((await engine.approvePlan(ROOT, snap.team.revision)).ok).toBe(true)
}

async function finishTask(engine: TeamEngine, id: string, files: Record<string, string> = {}) {
  const snap = await engine.snapshot(ROOT)
  const owner = taskOf(snap, id).ownerSessionID
  const wt = taskOf(snap, id).worktreePath
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(wt ? join(wt, rel) : join((engine.ctx as any).location.directory, rel), content)
  }
  await engine.submitResult(owner, { taskID: id, summary: `done ${id}`, evidence: testEvidence }, 30000)
  const after = await engine.snapshot(ROOT)
  const reviewer = taskOf(after, id).reviewerSessionID
  await engine.recordVerdict(reviewer, {
    teamID: ROOT,
    taskID: id,
    decision: "pass",
    summary: "ok",
    findings: [],
    evidence: reviewEvidence,
  })
}

describe("QA same-team reopen: serial lifecycle and history", () => {
  test("reopen preserves rework verdicts/evidence and clears acceptance state while archiving finalReports", async () => {
    const { engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    const snap0 = await engine.snapshot(ROOT)
    const owner0 = taskOf(snap0, "t0").ownerSessionID
    await engine.submitResult(owner0, { taskID: "t0", summary: "first attempt", evidence: testEvidence })
    const snapReview = await engine.snapshot(ROOT)
    const reviewer0 = taskOf(snapReview, "t0").reviewerSessionID
    await engine.recordVerdict(reviewer0, {
      teamID: ROOT,
      taskID: "t0",
      decision: "fail",
      summary: "needs fix",
      findings: ["补一行注释"],
      evidence: [{ kind: "diff", status: "passed", summary: "ok" }],
    })
    const rework = await engine.snapshot(ROOT)
    expect(["rework", "in_progress"]).toContain(taskOf(rework, "t0").status)
    expect(taskOf(rework, "t0").verdicts.at(-1)?.decision).toBe("fail")
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "report-0", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.snapshot(ROOT)).team.status).toBe("awaiting_acceptance")

    const before = await engine.snapshot(ROOT)
    const reopened = await engine.addTask(ROOT, { task: task("t1") })
    expect(reopened.ok).toBe(true)
    expect(reopened.reopened).toBe(true)
    expect(reopened.team.id).toBe(ROOT)
    expect(reopened.team.status).toBe("active")
    expect(reopened.team.revision).toBeGreaterThan(before.team.revision)
    expect(reopened.team.finalReport).toBeUndefined()
    expect(reopened.team.finalReports.map((r: any) => r.summary)).toEqual(["report-0"])
    expect(reopened.team.approvals.final).toBeUndefined()
    expect(reopened.team.completedAt).toBeUndefined()
    expect(reopened.team.metrics.completedAt).toBeUndefined()
    expect(reopened.team.activity.some((a: any) => a.type === "team.reopened")).toBe(true)
    const t0 = taskOf(reopened, "t0")
    expect(t0.evidence.length).toBeGreaterThan(0)
    expect(t0.verdicts.map((v: any) => v.decision)).toContain("fail")
    expect(t0.verdicts.map((v: any) => v.decision)).toContain("pass")
    expect(taskOf(reopened, "t1").status).toBe("in_progress")

    // active 状态下终态操作与验收操作都不生效
    expect((await engine.acceptFinal(ROOT)).ok).toBe(false)
    expect((await engine.rejectFinal(ROOT, "back")).ok).toBe(false)
    expect((await engine.deleteTeam(ROOT)).ok).toBe(false)
    expect((await engine.cleanupRetained(ROOT)).ok).toBe(false)
  })

  test("finalReports cap is 10 across many finalize/reopen cycles and all historical tasks remain", async () => {
    const { engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "r0", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    for (let i = 0; i < 12; i++) {
      const id = `t${i + 1}`
      const next = await engine.addTask(ROOT, { task: task(id) })
      expect(next.ok).toBe(true)
      expect(next.team.finalReports.length).toBe(Math.min(i + 1, 10))
      await finishTask(engine, id)
      expect((await engine.finalize(ROOT, { summary: `r${i + 1}`, acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: [id] }] })).ok).toBe(true)
    }
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("awaiting_acceptance")
    expect(snap.team.tasks.length).toBe(13)
    expect(snap.team.finalReports.length).toBe(10)
    expect(snap.team.finalReports[0].summary).toBe("r2")
    expect(snap.team.finalReports.at(-1).summary).toBe("r11")
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    const accepted = await engine.snapshot(ROOT)
    expect(accepted.team.status).toBe("completed")
    expect(accepted.team.finalReports.length).toBe(10)
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  })

  test("rejectFinal returns to active without archiving; invalid reopen task does not mutate terminal state", async () => {
    const { env, engine } = await setup()
    await createAndApprove(engine, [task("a")])
    await finishTask(engine, "a")
    await engine.finalize(ROOT, { summary: "first", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["a"] }] })
    const rejected = await engine.rejectFinal(ROOT, "不完整")
    expect(rejected.ok).toBe(true)
    expect(rejected.team.status).toBe("active")
    expect(rejected.team.finalReport).toBeUndefined()
    expect(rejected.team.finalReports || []).toEqual([])
    expect(env.prompts.some((p) => String(p.text || "").includes("不完整"))).toBe(true)

    await engine.finalize(ROOT, { summary: "second", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["a"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    const done = await engine.snapshot(ROOT)
    await expect(engine.addTask(ROOT, { task: task("bad", { acceptanceCriteria: [] }) })).rejects.toThrow()
    const unchanged = await engine.snapshot(ROOT)
    expect(unchanged.team.status).toBe("completed")
    expect(unchanged.team.tasks.length).toBe(done.team.tasks.length)
    expect(unchanged.team.finalReport.summary).toBe("second")
    expect(unchanged.team.finalReports || []).toEqual([])
  })

  test("cancelled is terminal; concurrent addTask calls archive finalReport exactly once", async () => {
    const { engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "last", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    const results = await Promise.allSettled([
      engine.addTask(ROOT, { task: task("race") }),
      engine.addTask(ROOT, { task: task("race") }),
    ])
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1)
    const after = await engine.snapshot(ROOT)
    expect(after.team.tasks.filter((t: any) => t.id === "race").length).toBe(1)
    expect(after.team.finalReports.length).toBe(1)
    expect(after.team.status).toBe("active")

    expect((await engine.cancelTeam(ROOT, "stop")).ok).toBe(true)
    await expect(engine.addTask(ROOT, { task: task("never") })).rejects.toThrow(/已取消/)
    expect((await engine.snapshot(ROOT)).team.status).toBe("cancelled")
    expect((await engine.setTeamMode(ROOT, false)).ok).toBe(true)
  })

  test("autoDispatch=false reopen keeps new task pending with no member prompt until autoDispatch is enabled", async () => {
    const { env, engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "r0", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    expect((await engine.setSettings({ autoDispatch: false })).ok).toBe(true)
    env.prompts.splice(0)

    // completed -> active，但手动派发模式下新任务保持 pending 且无成员 prompt
    const r1 = await engine.addTask(ROOT, { task: task("t1") })
    expect(r1.ok).toBe(true)
    expect(r1.reopened).toBe(true)
    expect(r1.team.status).toBe("active")
    expect(taskOf(r1, "t1").status).toBe("pending")
    expect(env.prompts.length).toBe(0)

    // 手动 dispatchNow 可派发
    expect((await engine.dispatchNow(ROOT)).ok).toBe(true)
    expect(taskOf(await engine.snapshot(ROOT), "t1").status).toBe("in_progress")
    expect(env.prompts.length).toBeGreaterThan(0)

    // 完成并再次 finalize，从 awaiting_acceptance 重开同样遵守 autoDispatch=false
    expect((await engine.setSettings({ autoDispatch: true })).ok).toBe(true)
    await finishTask(engine, "t1")
    expect((await engine.setSettings({ autoDispatch: false })).ok).toBe(true)
    await engine.finalize(ROOT, { summary: "r1", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t1"] }] })
    expect((await engine.snapshot(ROOT)).team.status).toBe("awaiting_acceptance")
    env.prompts.splice(0)
    const r2 = await engine.addTask(ROOT, { task: task("t2") })
    expect(r2.ok).toBe(true)
    expect(r2.reopened).toBe(true)
    expect(r2.team.status).toBe("active")
    expect(taskOf(r2, "t2").status).toBe("pending")
    expect(env.prompts.length).toBe(0)

    // 重新打开 autoDispatch 后引擎推进已批准且 active 的团队
    expect((await engine.setSettings({ autoDispatch: true })).ok).toBe(true)
    expect(taskOf(await engine.snapshot(ROOT), "t2").status).toBe("in_progress")
    expect(env.prompts.length).toBeGreaterThan(0)
  })

  test("reopen respects blockedBy gate, human approval gate and concurrency=1 when autoDispatch resumes", async () => {
    const { env, engine } = await setup()
    await engine.createTeam(ROOT, { title: "QA", brief: "B", acceptanceCriteria: ["ok"], concurrency: 1 })
    await engine.proposePlan(ROOT, { summary: "s", tasks: [task("t0")] })
    const p0 = await engine.snapshot(ROOT)
    expect((await engine.approvePlan(ROOT, p0.team.revision)).ok).toBe(true)
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "r0", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    expect((await engine.setSettings({ autoDispatch: false })).ok).toBe(true)
    env.prompts.splice(0)

    // 重开后连续追加 ta、tb(blockedBy ta)、tc(独立) 以及 td(需人工确认门禁)
    expect((await engine.addTask(ROOT, { task: task("ta") })).ok).toBe(true)
    expect((await engine.addTask(ROOT, { task: task("tb", { blockedBy: ["ta"] }) })).ok).toBe(true)
    expect((await engine.addTask(ROOT, { task: task("tc") })).ok).toBe(true)
    expect((await engine.addTask(ROOT, { task: task("td", { requiresApproval: true }) })).ok).toBe(true)
    const queued = await engine.snapshot(ROOT)
    expect(queued.team.status).toBe("active")
    expect(queued.team.concurrency).toBe(1)
    expect(queued.team.tasks.map((t: any) => t.status)).toEqual(["done", "pending", "pending", "pending", "pending"])
    expect(taskOf(queued, "td").gateApproved).toBe(false)
    expect(env.prompts.length).toBe(0)

    // 恢复自动派发：concurrency=1 仅派发一个任务，blockedBy 与人工门禁均不放行
    expect((await engine.setSettings({ autoDispatch: true })).ok).toBe(true)
    const dispatched = await engine.snapshot(ROOT)
    expect(dispatched.team.tasks.filter((t: any) => t.status === "in_progress").length).toBe(1)
    expect(taskOf(dispatched, "ta").status).toBe("in_progress")
    expect(taskOf(dispatched, "tb").status).toBe("pending")
    expect(taskOf(dispatched, "tc").status).toBe("pending")
    expect(taskOf(dispatched, "td").status).toBe("pending")
    expect(taskOf(dispatched, "td").gateApproved).toBe(false)
    expect(env.prompts.length).toBe(1)

    // 人工批准 td 门禁，且 ta 完成后依赖满足的 tb 按序获得唯一并发席位
    expect((await engine.approveTaskGate(ROOT, "td")).ok).toBe(true)
    expect(taskOf(await engine.snapshot(ROOT), "td").gateApproved).toBe(true)
    await finishTask(engine, "ta")
    const next = await engine.snapshot(ROOT)
    expect(taskOf(next, "tb").status).toBe("in_progress")
    expect(next.team.tasks.filter((t: any) => t.status === "in_progress").length).toBe(1)
  })
})

describe("QA same-team reopen: parallel worktree/branch reset", () => {
  test("dirty workspace rejects reopen without mutating state; clean reopen resets branches/worktrees to current HEAD", async () => {
    const { env, engine, dir } = await setup(true)
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0", { "src/t0.txt": "done-t0\n" })
    await engine.finalize(ROOT, { summary: "p1", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "integrate first"])
    const head = git(dir, ["rev-parse", "HEAD"])
    const done = await engine.snapshot(ROOT)
    expect(head).not.toBe(done.team.baseCommit)

    // 旧版本残留分支与陈旧工作树目录（落在旧任务工作树路径上）
    git(dir, ["branch", `agent-team/${ROOT}/legacy-stale`, done.team.baseCommit])
    const staleWorktree = taskOf(done, "t0").worktreePath
    expect(staleWorktree).toBeTruthy()
    mkdirSync(staleWorktree, { recursive: true })
    const staleMarker = join(staleWorktree, "stale-marker")
    writeFileSync(staleMarker, "stale")
    expect(existsSync(staleMarker)).toBe(true)

    writeFileSync(join(dir, "src", "dirty.txt"), "uncommitted\n")
    const before = await engine.snapshot(ROOT)
    await expect(engine.addTask(ROOT, { task: task("t1") })).rejects.toThrow(/干净/)
    const still = await engine.snapshot(ROOT)
    expect(still.team.status).toBe("completed")
    expect(still.team.finalReport.summary).toBe("p1")
    expect(still.team.baseCommit).toBe(before.team.baseCommit)
    expect(git(dir, ["for-each-ref", "--format=%(refname:short)", `refs/heads/agent-team/${ROOT}/`]).split("\n")).toContain(`agent-team/${ROOT}/legacy-stale`)
    rmSync(join(dir, "src", "dirty.txt"))

    const reopened = await engine.addTask(ROOT, { task: task("t1") })
    expect(reopened.ok).toBe(true)
    expect(reopened.reopened).toBe(true)
    expect(reopened.team.baseCommit).toBe(head)
    expect(reopened.team.integrationHead).toBe(head)
    expect(reopened.team.appliedHead).toBe(head)
    expect(reopened.team.integrationState).toBe("pending")
    expect(git(reopened.team.integrationWorktreePath, ["rev-parse", "HEAD"])).toBe(head)
    expect(readFileSync(join(reopened.team.integrationWorktreePath, "src", "t0.txt"), "utf8")).toBe("done-t0\n")
    expect(existsSync(staleMarker)).toBe(false)
    const branches = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent-team/"]).split("\n").filter(Boolean)
    expect(branches).toContain(`agent-team/${ROOT}/integration`)
    expect(branches).toContain(`agent-team/${ROOT}/tasks/t1`)
    expect(branches).not.toContain(`agent-team/${ROOT}/legacy-stale`)
    expect(branches).not.toContain(`agent-team/${ROOT}/tasks/t0`)
    expect(reopened.team.finalReports.map((r: any) => r.summary)).toEqual(["p1"])
    expect(taskOf(reopened, "t0").verdicts.at(-1)?.decision).toBe("pass")
    expect(taskOf(reopened, "t1").worktreeBaseHead).toBe(head)
    // 重开后新任务未完成，retryApply 必须拒绝回写；陈旧 revision 报冲突
    expect((await engine.retryApply(ROOT, reopened.team.revision + 999)).conflict).toBe(true)
    expect((await engine.retryApply(ROOT, reopened.team.revision)).ok).toBe(false)
  }, 30000)

  test("purgeParallelArtifacts reports actionable error when an old worktree cannot be removed", async () => {
    const { engine, dir } = await setup(true)
    const external = mkdtempSync(join(tmpdir(), "agent-team-qa-stale-wt-"))
    try {
      const fakeTeam = {
        id: ROOT,
        integrationWorktreePath: "",
        members: [{ sessionID: "ses_old", worktreePath: external }],
        tasks: [],
        retainedWork: { worktrees: [], branches: [] },
      }
      await expect(engine.purgeParallelArtifacts(fakeTeam, dir)).rejects.toThrow(/清理旧工作树\/分支失败：残留 1 个工作树/)
    } finally {
      rmSync(external, { recursive: true, force: true })
    }
  })

  test("GUI source contract: default-enabled, child hidden, departure cleanup and rollback (behavior in qa-gui-behavior.test.ts)", () => {
    const gui = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    expect(gui).toContain("let enabled = true")
    expect(gui).toContain("const enabled = override ? override.enabled : mode?.enabled !== false")
    expect(gui).toContain("if (!isDraft && !isRoot) return null")
    expect(gui).toContain("draftMode.set(dir, previous)")
    expect(gui).toContain("modeOverride.delete(sessionID)")
    expect(gui).toContain("scheduleDraftDeparture(previousDir")
    expect(gui).toContain("pendingDepartures.set(dir")
    expect(gui).toContain("payload.reason === \"team.mode\"")
  })
})
