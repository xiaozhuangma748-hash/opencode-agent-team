import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TeamEngine } from "../src/engine.ts"

const ROOT = "ses_root"
const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

function git(repo: string, args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim()
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "agent-team-reopen-repo-"))
  git(dir, ["init", "-q", "-b", "main"])
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "a.txt"), "base-a\n")
  writeFileSync(join(dir, "src", "b.txt"), "base-b\n")
  writeFileSync(join(dir, "README.md"), "base-readme\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "init"])
  return dir
}

class ReopenEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-reopen-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  counter = 0
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  worktreeBase: string
  directory: string
  _ctx: any = null

  constructor(directory: string) {
    this.directory = directory
    this.worktreeBase = mkdtempSync(join(tmpdir(), "agent-team-reopen-wt-"))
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

const envs: ReopenEnv[] = []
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

const testEvidence = [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }]
const reviewEvidence = [{ kind: "review", status: "passed", summary: "ok" }]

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

async function setup(parallelWrites = false, repo?: string) {
  const dir = repo || makeRepo()
  if (!repo) dirs.push(dir)
  const env = new ReopenEnv(dir)
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  if (parallelWrites) {
    const set = await engine.setSettings({ parallelWrites: true })
    expect(set.ok).toBe(true)
  }
  return { env, engine, dir }
}

async function createAndApprove(engine: TeamEngine, tasks: any[]) {
  await engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"] })
  await engine.proposePlan(ROOT, { summary: "s", tasks })
  const snap = await engine.snapshot(ROOT)
  await engine.approvePlan(ROOT, snap.team.revision)
}

async function finishTask(engine: TeamEngine, id: string, files: Record<string, string> = {}) {
  const snap = await engine.snapshot(ROOT)
  const owner = taskOf(snap, id).ownerSessionID
  const wt = taskOf(snap, id).worktreePath
  for (const [rel, content] of Object.entries(files)) {
    const target = wt ? join(wt, rel) : join((engine.ctx as any).location.directory, rel)
    writeFileSync(target, content)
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

describe("same-team reopen: serial", () => {
  test("addTask reopens from awaiting_acceptance and completed, archives finalReports up to 10, preserves history", async () => {
    const { engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0")
    await engine.finalize(ROOT, { summary: "report-0", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.snapshot(ROOT)).team.status).toBe("awaiting_acceptance")

    // 从 awaiting_acceptance 重新激活
    const before = await engine.snapshot(ROOT)
    const reopened = await engine.addTask(ROOT, { task: task("t1") })
    expect(reopened.ok).toBe(true)
    expect(reopened.reopened).toBe(true)
    expect(reopened.team.status).toBe("active")
    expect(reopened.team.revision).toBeGreaterThan(before.team.revision)
    expect(reopened.team.boardRevision).toBeGreaterThan(before.team.boardRevision)
    expect(reopened.team.finalReport).toBeUndefined()
    expect(reopened.team.finalReports?.length).toBe(1)
    expect(reopened.team.finalReports[0].summary).toBe("report-0")
    expect(reopened.team.tasks.length).toBe(2)
    expect(taskOf(reopened, "t0").verdicts.at(-1)?.decision).toBe("pass")
    expect(taskOf(reopened, "t0").evidence.length).toBeGreaterThan(0)

    // 终态清理/验收守卫不回归
    expect((await engine.acceptFinal(ROOT)).ok).toBe(false)
    expect((await engine.deleteTeam(ROOT)).ok).toBe(false)
    expect((await engine.cleanupRetained(ROOT)).ok).toBe(false)

    // 反复 finalize → addTask，验证归档上限 10 且同一团队 ID 不变
    for (let i = 1; i <= 11; i++) {
      const id = `t${i}`
      await finishTask(engine, id)
      const finalized = await engine.finalize(ROOT, {
        summary: `report-${i}`,
        acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: [id] }],
      })
      expect(finalized.ok).toBe(true)
      if (i === 1) {
        const accepted = await engine.acceptFinal(ROOT)
        expect(accepted.ok).toBe(true)
        expect(accepted.team.status).toBe("completed")
      }
      const next = await engine.addTask(ROOT, { task: task(`t${i + 1}`) })
      expect(next.ok).toBe(true)
      expect(next.reopened).toBe(true)
      expect(next.team.status).toBe("active")
      expect(next.team.id).toBe(ROOT)
      expect(next.team.finalReports.length).toBe(Math.min(i + 1, 10))
      expect(next.team.finalReports.at(-1).summary).toBe(`report-${i}`)
      expect(next.team.approvals.final).toBeUndefined()
      expect(next.team.completedAt).toBeUndefined()
      expect(next.team.metrics.completedAt).toBeUndefined()
    }
    const finalSnap = await engine.snapshot(ROOT)
    expect(finalSnap.team.tasks.length).toBe(13)
    expect(finalSnap.team.finalReports.length).toBe(10)
    expect(finalSnap.team.finalReports[0].summary).toBe("report-2")
    expect(finalSnap.team.finalReports.at(-1).summary).toBe("report-11")
  })

  test("cancelled remains terminal and cannot be revived by addTask", async () => {
    const { engine } = await setup()
    await createAndApprove(engine, [task("t0")])
    expect((await engine.cancelTeam(ROOT, "stop")).ok).toBe(true)
    await expect(engine.addTask(ROOT, { task: task("t1") })).rejects.toThrow(/已取消/)
    await expect(engine.finalize(ROOT, { summary: "x", acceptance: [{ criterion: "ok", evidence: "ok" }] })).rejects.toThrow(/已取消/)
    expect((await engine.acceptFinal(ROOT)).ok).toBe(false)
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("cancelled")
    expect(snap.team.tasks.length).toBe(1)
    const off = await engine.setTeamMode(ROOT, false)
    expect(off.ok).toBe(true)
  })
})

describe("same-team reopen: parallel", () => {
  test("dirty workspace is rejected without mutating team state, then reopens from current HEAD", async () => {
    const { engine, dir } = await setup(true)
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0", { "src/t0.txt": "done-t0\n" })
    await engine.finalize(ROOT, { summary: "p1", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    expect((await engine.acceptFinal(ROOT)).ok).toBe(true)
    const done = await engine.snapshot(ROOT)
    expect(done.team.status).toBe("completed")
    // 并行团队回写主工作区为未提交改动；提交后才满足重开所需的干净仓库预检
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "integrate first"])
    const headAfterFirst = git(dir, ["rev-parse", "HEAD"])
    expect(headAfterFirst).not.toBe(done.team.baseCommit)

    // 主工作区脏：拒绝重开，不改团队状态
    writeFileSync(join(dir, "src", "dirty.txt"), "uncommitted\n")
    await expect(engine.addTask(ROOT, { task: task("t1") })).rejects.toThrow(/干净/)
    const still = await engine.snapshot(ROOT)
    expect(still.team.status).toBe("completed")
    expect(still.team.finalReport.summary).toBe("p1")
    expect(still.team.tasks.length).toBe(1)
    rmSync(join(dir, "src", "dirty.txt"))

    // 干净后重开：基于当前 HEAD 重建集成分支/工作树，旧 finalReport 归档
    const reopened = await engine.addTask(ROOT, { task: task("t1") })
    expect(reopened.ok).toBe(true)
    expect(reopened.reopened).toBe(true)
    expect(reopened.team.status).toBe("active")
    expect(reopened.team.baseCommit).toBe(headAfterFirst)
    expect(reopened.team.integrationHead).toBe(headAfterFirst)
    expect(reopened.team.appliedHead).toBe(headAfterFirst)
    expect(reopened.team.integrationState).toBe("pending")
    expect(existsSync(reopened.team.integrationWorktreePath)).toBe(true)
    expect(git(reopened.team.integrationWorktreePath, ["rev-parse", "HEAD"])).toBe(headAfterFirst)
    expect(readFileSync(join(reopened.team.integrationWorktreePath, "src", "t0.txt"), "utf8")).toBe("done-t0\n")
    expect(reopened.team.finalReports?.length).toBe(1)
    expect(reopened.team.finalReport).toBeUndefined()
    expect(taskOf(reopened, "t0").verdicts.at(-1)?.decision).toBe("pass")
    expect(taskOf(reopened, "t0").evidence.length).toBeGreaterThan(0)
    expect(taskOf(reopened, "t1").worktreeBaseHead).toBe(headAfterFirst)
    const branches = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent-team/"]).split("\n").filter(Boolean)
    expect(branches).toContain(`agent-team/${ROOT}/integration`)
    expect(branches).toContain(`agent-team/${ROOT}/tasks/t1`)
    expect(branches).not.toContain(`agent-team/${ROOT}/tasks/t0`)
  }, 30000)

  test("reopen from awaiting_acceptance purges stale worktrees/branches and supports full second delivery", async () => {
    const { engine, dir } = await setup(true)
    await createAndApprove(engine, [task("t0")])
    await finishTask(engine, "t0", { "src/t0.txt": "v1\n" })
    await engine.finalize(ROOT, { summary: "first", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t0"] }] })
    const waiting = await engine.snapshot(ROOT)
    expect(waiting.team.status).toBe("awaiting_acceptance")
    expect(existsSync(waiting.team.integrationWorktreePath)).toBe(true)
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "integrate first"])
    // 模拟旧版本残留分支
    git(dir, ["branch", `agent-team/${ROOT}/legacy-stale`, waiting.team.baseCommit])

    const reopened = await engine.addTask(ROOT, { task: task("t1") })
    expect(reopened.ok).toBe(true)
    expect(reopened.team.status).toBe("active")
    expect(reopened.team.finalReports?.length).toBe(1)
    expect(reopened.team.finalReports[0].summary).toBe("first")
    const branches = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent-team/"]).split("\n").filter(Boolean)
    expect(branches).toContain(`agent-team/${ROOT}/integration`)
    expect(branches).not.toContain(`agent-team/${ROOT}/legacy-stale`)
    expect(branches).not.toContain(`agent-team/${ROOT}/tasks/t0`)
    expect(git(reopened.team.integrationWorktreePath, ["rev-parse", "HEAD"])).toBe(reopened.team.baseCommit)

    // 第二轮完整交付 + 接受 + 清理收敛
    await finishTask(engine, "t1", { "src/t1.txt": "v2\n" })
    await engine.finalize(ROOT, { summary: "second", acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["t1"] }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    const remaining = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent-team/"])
    expect(remaining.trim()).toBe("")
    expect((await engine.deleteTeam(ROOT)).ok).toBe(true)
  }, 30000)
})
