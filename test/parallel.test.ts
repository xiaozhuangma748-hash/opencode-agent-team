import { afterEach, describe, expect, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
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

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "agent-team-parallel-test-"))
  git(dir, ["init", "-q", "-b", "main"])
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "a.txt"), "base-a\n")
  writeFileSync(join(dir, "src", "b.txt"), "base-b\n")
  writeFileSync(join(dir, "src", "shared.txt"), "base-shared\n")
  writeFileSync(join(dir, "README.md"), "base-readme\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "init"])
  return dir
}

class ParallelEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/agent-team-parallel-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
  failPromptFor = new Set<string>()
  failMoveFor = new Set<string>()
  failGetFor = new Map<string, string>()
  created: { id: string; input: any }[] = []
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0
  worktreeBase: string
  directory: string

  constructor(directory: string, worktreeBase?: string) {
    this.directory = directory
    this.worktreeBase = worktreeBase || mkdtempSync(join(tmpdir(), "agent-team-worktrees-"))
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
          // 真实 OpenCode：parentID 存在时 location 被忽略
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
          if (env.failGetFor.has(input.sessionID)) throw new Error(env.failGetFor.get(input.sessionID))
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
const envs: ParallelEnv[] = []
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
    if (env.worktreeBase) {
      try {
        rmSync(env.worktreeBase, { recursive: true, force: true })
      } catch {}
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

async function setupParallel(repo?: string) {
  const dir = repo || makeRepo()
  if (!repo) dirs.push(dir)
  const env = new ParallelEnv(dir)
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  const set = await engine.setSettings({ parallelWrites: true })
  expect(set.ok).toBe(true)
  return { dir, env, engine }
}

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

async function submitOwner(engine: TeamEngine, snap: any, taskId: string, files: Record<string, string>) {
  const owner = taskOf(snap, taskId).ownerSessionID
  const wt = taskOf(snap, taskId).worktreePath
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(wt, rel), content)
  await engine.submitResult(owner, {
    taskID: taskId,
    summary: `done ${taskId}`,
    evidence: [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }],
  }, 30000)
}

async function passReview(engine: TeamEngine, taskId: string) {
  const snap = await engine.snapshot(ROOT)
  const reviewer = taskOf(snap, taskId).reviewerSessionID
  return engine.recordVerdict(reviewer, {
    taskID: taskId,
    decision: "pass",
    summary: "looks good",
    findings: [],
    evidence: [{ kind: "review", status: "passed", summary: "reviewed" }],
  }, 30000)
}

describe("parallel writes with git worktrees", () => {
  test("runs independent writes in isolated worktrees, merges, applies to workspace and cleans up", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, {
      title: "Parallel team",
      brief: "test parallel",
      acceptanceCriteria: ["done"],
      template: "standard",
    })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
        task("doc", {
          title: "Doc",
          description: "write readme",
          role: "docs",
          writeScopes: ["README.md"],
          requiredEvidence: ["doc"],
          blockedBy: ["a", "b"],
        }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    const approve = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approve.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.parallelWrites).toBe(true)
    expect(snap.team.integrationState).toBe("pending")
    const a = taskOf(snap, "a")
    const b = taskOf(snap, "b")
    const doc = taskOf(snap, "doc")
    expect(a.status).toBe("in_progress")
    expect(b.status).toBe("in_progress")
    expect(doc.status).toBe("pending")
    expect(a.worktreePath).not.toBe(b.worktreePath)
    expect(a.worktreePath).toContain("tasks/a")
    expect(b.worktreePath).toContain("tasks/b")
    // sessions moved into their worktrees
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(a.worktreePath)
    expect(env.sessions.get(b.ownerSessionID).location.directory).toBe(b.worktreePath)
    // worker prompts mention worktree isolation
    expect(env.prompts.find((p) => p.sessionID === a.ownerSessionID)?.text).toContain("并行写入工作树")

    await submitOwner(engine, snap, "a", { "src/a.txt": "A-change\n" })
    await submitOwner(engine, snap, "b", { "src/b.txt": "B-change\n" })
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "b").status).toBe("review")
    expect(taskOf(snap, "a").reviewWorktreePath).toBeTruthy()
    expect(env.sessions.get(taskOf(snap, "a").reviewerSessionID).location.directory).toBe(
      taskOf(snap, "a").reviewWorktreePath,
    )
    expect(taskOf(snap, "a").headCommit).toMatch(/^[0-9a-f]{40}$/)

    const passA = await passReview(engine, "a")
    expect(passA.next).toBe("done")
    const passB = await passReview(engine, "b")
    expect(passB.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "doc").status).toBe("in_progress")
    // dependent doc worktree starts from integration head and sees merged changes
    const docTask = taskOf(snap, "doc")
    expect(readFileSync(join(docTask.worktreePath, "src/a.txt"), "utf8")).toBe("A-change\n")
    expect(readFileSync(join(docTask.worktreePath, "src/b.txt"), "utf8")).toBe("B-change\n")

    const docOwner = docTask.ownerSessionID
    writeFileSync(join(docTask.worktreePath, "README.md"), "updated readme\n")
    await engine.submitResult(docOwner, {
      taskID: "doc",
      summary: "docs done",
      evidence: [{ kind: "doc", status: "passed", summary: "updated README" }],
    })
    const passDoc = await passReview(engine, "doc")
    expect(passDoc.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    expect(snap.team.integrationState).toBe("applied")
    expect(snap.team.appliedHead).toBe(snap.team.integrationHead)
    // main workspace has uncommitted combined changes, HEAD unchanged
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-change\n")
    expect(readFileSync(join(dir, "src/b.txt"), "utf8")).toBe("B-change\n")
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("updated readme\n")
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(snap.team.baseCommit)
    expect(git(dir, ["status", "--porcelain"])).toContain("src/a.txt")
    // finalize + accept + cleanup
    const fin = await engine.finalize(ROOT, {
      summary: "all good",
      acceptance: [{ criterion: "done", met: true, evidence: "ok", taskIDs: ["a", "b", "doc"] }],
    })
    expect(fin.ok).toBe(true)
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    // task worktrees removed; sessions moved back to main directory
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
    // main workspace changes remain uncommitted after cleanup
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-change\n")
  }, 30000)

  test("overlapping writeScopes are serialized until review merge completes", async () => {
    const { engine, env } = await setupParallel()
    await engine.createTeam(ROOT, {
      title: "Overlap",
      brief: "overlap",
      acceptanceCriteria: ["ok"],
      template: "standard",
    })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/shared.txt"] }),
        task("b", { writeScopes: ["src/shared.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "b").status).toBe("pending")
    await submitOwner(engine, snap, "a", { "src/shared.txt": "A-shared\n" })
    snap = await engine.snapshot(ROOT)
    // review pending: b must remain pending while a is in review (overlap still held)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "b").status).toBe("pending")
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "b").status).toBe("in_progress")
    // b worktree based on integration including a's change
    expect(readFileSync(join(taskOf(snap, "b").worktreePath, "src/shared.txt"), "utf8")).toBe("A-shared\n")
    expect(env.prompts.some((p) => p.sessionID === taskOf(snap, "b").ownerSessionID && p.text.includes("并行写入工作树"))).toBe(true)
  }, 30000)

  test("preflight rejects dirty or non-git workspaces for parallel writes", async () => {
    const dirty = makeRepo()
    dirs.push(dirty)
    writeFileSync(join(dirty, "src/a.txt"), "dirty\n")
    const env1 = new ParallelEnv(dirty)
    envs.push(env1)
    const eng1 = new TeamEngine(env1.ctx(), { emitChanged: async () => {} })
    engines.push(eng1)
    await eng1.start()
    await eng1.setSettings({ parallelWrites: true })
    await expect(
      eng1.createTeam(ROOT, { title: "dirty", brief: "b", acceptanceCriteria: ["ok"], template: "standard" }),
    ).rejects.toThrow(/工作区干净/)

    const nonGit = mkdtempSync(join(tmpdir(), "agent-team-nongit-"))
    dirs.push(nonGit)
    const env2 = new ParallelEnv(nonGit)
    envs.push(env2)
    const eng2 = new TeamEngine(env2.ctx(), { emitChanged: async () => {} })
    engines.push(eng2)
    await eng2.start()
    await eng2.setSettings({ parallelWrites: true })
    await expect(
      eng2.createTeam(ROOT, { title: "nongit", brief: "b", acceptanceCriteria: ["ok"], template: "standard" }),
    ).rejects.toThrow(/不在 git 仓库/)
  }, 30000)

  test("out-of-scope modifications are rejected at submit time", async () => {
    const { engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "Scope", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    const snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    const s1 = await engine.snapshot(ROOT)
    const a = taskOf(s1, "a")
    writeFileSync(join(a.worktreePath, "src/b.txt"), "ESCALATE\n")
    await expect(
      engine.submitResult(a.ownerSessionID, {
        taskID: "a",
        summary: "bad",
        evidence: [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }],
      }),
    ).rejects.toThrow(/writeScopes/)
    const s2 = await engine.snapshot(ROOT)
    expect(taskOf(s2, "a").status).toBe("in_progress")
  }, 30000)

  test("apply failure blocks team, finalize is rejected, retryApply succeeds after workspace fix", async () => {
    const { dir, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "ApplyFail", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    await submitOwner(engine, snap, "a", { "src/a.txt": "TEAM\n" })
    // user modifies same line before review pass completes -> apply conflict
    writeFileSync(join(dir, "src/a.txt"), "USER-LOCAL\n")
    const pass = await passReview(engine, "a")
    expect(pass.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.integrationState).toBe("apply_failed")
    expect(snap.team.status).toBe("blocked")
    expect(snap.team.applyError).toBeTruthy()
    const fin = await engine.finalize(ROOT, {
      summary: "s",
      acceptance: [{ criterion: "ok", met: true, evidence: "e" }],
    }).catch((e) => ({ ok: false, error: e.message }))
    expect(fin.ok).toBe(false)
    // restore base line, retry apply
    writeFileSync(join(dir, "src/a.txt"), "base-a\n")
    const retried = await engine.retryApply(ROOT)
    expect(retried.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.integrationState).toBe("applied")
    expect(snap.team.status).toBe("integration_ready")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("TEAM\n")
  }, 30000)
  test("merge conflict blocks task, retryTask reworks and merges after manual resolution", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "Conflict", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    await submitOwner(engine, snap, "a", { "src/a.txt": "TASK-CHANGE\n" })
    snap = await engine.snapshot(ROOT)
    // externally advance integration branch with a conflicting change
    const integ = snap.team.integrationWorktreePath
    writeFileSync(join(integ, "src/a.txt"), "INTEG-CHANGE\n")
    git(integ, ["add", "-A"])
    git(integ, ["commit", "-qm", "conflicting integration change"])
    const newInteg = git(integ, ["rev-parse", "HEAD"])
    const pass = await passReview(engine, "a")
    expect(pass.ok).toBe(true)
    expect(pass.next).toBe("merge_conflict")
    expect(pass.taskStatus).toBe("blocked")
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedKind).toBe("merge_conflict")
    expect(taskOf(snap, "a").conflictFiles).toContain("src/a.txt")
    expect(snap.team.integrationHead).toBe(newInteg)
    expect(taskOf(snap, "a").verdicts.length).toBe(1)
    // retry -> rework and prompt includes conflict instructions
    const retried = await engine.retryTask(ROOT, "a")
    expect(retried.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("in_progress")
    expect(taskOf(snap, "a").reworkCount).toBe(0)
    const owner = taskOf(snap, "a").ownerSessionID
    expect(env.prompts.some((p) => p.sessionID === owner && p.text.includes("合并冲突返工") && p.text.includes("src/a.txt"))).toBe(true)
    // owner merges integration commit and resolves conflict
    const wt = taskOf(snap, "a").worktreePath
    try {
      git(wt, ["merge", newInteg])
    } catch {
      // expected conflict
    }
    writeFileSync(join(wt, "src/a.txt"), "RESOLVED\n")
    git(wt, ["add", "-A"])
    git(wt, ["commit", "-qm", "resolve conflict"])
    await engine.submitResult(owner, {
      taskID: "a",
      summary: "resolved",
      evidence: [{ kind: "test", status: "passed", command: "bun test", exitCode: 0, summary: "ok" }],
    })
    const pass2 = await passReview(engine, "a")
    expect(pass2.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    expect(snap.team.integrationState).toBe("applied")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("RESOLVED\n")
  }, 30000)

  test("read task runs in a detached snapshot of integration head", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "ReadSnapshot", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("r", {
          title: "Read task",
          description: "inspect",
          role: "architect",
          mode: "read",
          writeScopes: [],
          requiredEvidence: ["note"],
          blockedBy: ["a"],
        }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A-change\n" })
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    const r = taskOf(snap, "r")
    expect(r.status).toBe("in_progress")
    expect(r.worktreePath).toBeTruthy()
    expect(existsSync(r.worktreePath)).toBe(true)
    expect(readFileSync(join(r.worktreePath, "src/a.txt"), "utf8")).toBe("A-change\n")
    // read task cannot modify its snapshot
    await engine.submitResult(r.ownerSessionID, {
      taskID: "r",
      summary: "reviewed snapshot",
      evidence: [{ kind: "note", status: "passed", summary: "ok" }],
    })
    const pass = await passReview(engine, "r")
    expect(pass.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    expect(readFileSync(join(dir, "src/a.txt"), "utf8")).toBe("A-change\n")
    expect(env.prompts.some((p) => p.sessionID === r.ownerSessionID && p.text.includes("并行写入工作树"))).toBe(true)
  }, 30000)

  test("acceptFinal keeps worktrees and branches whose member session failed to move back", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "Cleanup", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A-change\n" })
    await submitOwner(engine, snap, "b", { "src/b.txt": "B-change\n" })
    await passReview(engine, "a")
    await passReview(engine, "b")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    const fin = await engine.finalize(ROOT, {
      summary: "all good",
      acceptance: [{ criterion: "ok", met: true, evidence: "ok", taskIDs: ["a", "b"] }],
    })
    expect(fin.ok).toBe(true)
    const aOwner = taskOf(snap, "a").ownerSessionID
    const aBranch = taskOf(snap, "a").worktreeBranch
    const bOwner = taskOf(snap, "b").ownerSessionID
    const bReviewer = taskOf(snap, "b").reviewerSessionID
    const bBranch = taskOf(snap, "b").worktreeBranch
    const integrationBranch = snap.team.integrationBranch
    env.failMoveFor.add(aOwner)
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    // failed-to-move member keeps its worktree and branch
    expect(existsSync(taskOf(snap, "a").worktreePath)).toBe(true)
    expect(git(dir, ["branch", "--list", aBranch])).toContain(aBranch)
    expect(accepted.team.members.find((m: any) => m.sessionID === aOwner).cleanup).toBe("session_kept")
    // other members and task/integration resources are cleaned up
    expect(existsSync(taskOf(snap, "b").worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", bBranch])).toBe("")
    expect(git(dir, ["branch", "--list", integrationBranch])).toBe("")
    expect(accepted.team.members.find((m: any) => m.sessionID === bOwner).cleanup).toBe("session_moved")
    expect(accepted.team.members.find((m: any) => m.sessionID === bReviewer).cleanup).toBe("session_moved")
  }, 30000)

  test("review worktree must remain clean before recording a verdict", async () => {
    const { env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "CleanReview", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A-change\n" })
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    expect(a.status).toBe("review")
    const reviewer = a.reviewerSessionID
    expect(reviewer).toBeTruthy()
    expect(a.reviewWorktreePath).toBeTruthy()
    // mutate the read-only review snapshot without committing
    writeFileSync(join(a.reviewWorktreePath, "src/a.txt"), "TAMPERED\n")
    await expect(
      engine.recordVerdict(reviewer, {
        taskID: "a",
        decision: "pass",
        summary: "looks good",
        findings: [],
        evidence: [{ kind: "review", status: "passed", summary: "reviewed" }],
      }),
    ).rejects.toThrow(/只读审查快照必须保持干净/)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("review")
    expect(taskOf(snap, "a").verdicts.length).toBe(0)
    // restoring the snapshot allows the review to complete
    git(a.reviewWorktreePath, ["checkout", "--", "src/a.txt"])
    const pass = await passReview(engine, "a")
    expect(pass.next).toBe("done")
    expect(env.prompts.some((p) => p.sessionID === reviewer && p.text.includes("并行写入审查快照"))).toBe(true)
  }, 30000)

  test("cancelling a parallel team interrupts members and retains worktrees and branches", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "CancelKeep", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    const cancelled = await engine.cancelTeam(ROOT, "stop")
    expect(cancelled.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("cancelled")
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(env.interrupted).toContain(a.ownerSessionID)
    const branches = git(dir, ["branch", "--list", "agent-team/*"])
    expect(branches).toContain("agent-team/")
    expect(snap.team.retainedWork.branches.length).toBeGreaterThan(0)
  }, 30000)

  test("cleanupRetained removes retained worktrees and branches of cancelled parallel team", async () => {
    const { dir, env, engine } = await setupParallel()
    const noTeam = await engine.cleanupRetained("ses_unknown")
    expect(noTeam.ok).toBe(false)
    expect(noTeam.error).toBe("当前会话没有团队")
    await engine.createTeam(ROOT, { title: "Retained", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    const b = taskOf(snap, "b")
    const integrationPath = snap.team.integrationWorktreePath
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(existsSync(b.worktreePath)).toBe(true)

    const activeCleanup = await engine.cleanupRetained(ROOT)
    expect(activeCleanup.ok).toBe(false)
    expect(activeCleanup.error).toBe("只有已取消或已完成的团队可以清理保留的工作树与分支")

    const cancelled = await engine.cancelTeam(ROOT, "stop")
    expect(cancelled.ok).toBe(true)
    expect(cancelled.team.retainedWork).toBeTruthy()
    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    expect(cleaned.team.status).toBe("cancelled")
    expect(cleaned.team.retainedWork).toBeUndefined()
    expect(cleaned.cleaned.worktrees).toBeGreaterThanOrEqual(2)
    expect(cleaned.cleaned.branches).toBeGreaterThanOrEqual(2)
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(existsSync(b.worktreePath)).toBe(false)
    if (integrationPath) expect(existsSync(integrationPath)).toBe(false)
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
    expect(env.sessions.get(b.ownerSessionID).location.directory).toBe(dir)
    expect(cleaned.team.members.every((m: any) => m.cleanup === "session_moved")).toBe(true)
    expect(cleaned.team.activity.some((x: any) => x.type === "team.retained.cleaned")).toBe(true)

    const again = await engine.cleanupRetained(ROOT)
    expect(again.ok).toBe(true)
    expect(again.retained).toBe(false)
    expect(again.cleaned.worktrees).toBe(0)
    expect(again.cleaned.branches).toBe(0)
  }, 30000)

  test("cleanupRetained keeps worktree and branch when a member move fails, then retries and allows deleteTeam", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "RetainedRetry", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    const b = taskOf(snap, "b")
    const aBranch = a.worktreeBranch
    const bBranch = b.worktreeBranch
    env.failMoveFor.add(a.ownerSessionID)
    const cancelled = await engine.cancelTeam(ROOT, "stop")
    expect(cancelled.ok).toBe(true)

    const first = await engine.cleanupRetained(ROOT)
    expect(first.ok).toBe(true)
    expect(first.retained).toBe(true)
    expect(first.team.status).toBe("cancelled")
    expect(first.team.retainedWork).toBeTruthy()
    expect(first.team.retainedWork.worktrees).toContain(a.worktreePath)
    expect(first.team.retainedWork.branches).toContain(aBranch)
    expect(first.team.retainedWork.lastCleanupAt).toBeGreaterThan(0)
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(git(dir, ["branch", "--list", aBranch])).toContain(aBranch)
    expect(first.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_kept")
    expect(existsSync(b.worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", bBranch])).toBe("")
    expect(first.team.members.find((m: any) => m.sessionID === b.ownerSessionID).cleanup).toBe("session_moved")

    const blocked = await engine.deleteTeam(ROOT)
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain("请先清理保留的工作树与分支")

    env.failMoveFor.delete(a.ownerSessionID)
    const second = await engine.cleanupRetained(ROOT)
    expect(second.ok).toBe(true)
    expect(second.retained).toBe(false)
    expect(second.team.retainedWork).toBeUndefined()
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", aBranch])).toBe("")
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
    expect(second.team.members.every((m: any) => m.cleanup === "session_moved")).toBe(true)

    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
    expect(deleted.teamID).toBe(ROOT)
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    expect((await engine.listTeams()).teams.some((t: any) => t.id === ROOT)).toBe(false)
    const recreated = await engine.createTeam(ROOT, { title: "Again", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    expect(recreated.ok).toBe(true)
  }, 30000)

  test("acceptFinal/cleanupRetained/deleteTeam converge after review worktrees are cleaned and reviewer sessions are missing or unmovable", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "ReviewerCleanup", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A\n" })
    await submitOwner(engine, snap, "b", { "src/b.txt": "B\n" })
    snap = await engine.snapshot(ROOT)
    const reviewerA = taskOf(snap, "a").reviewerSessionID
    const reviewerB = taskOf(snap, "b").reviewerSessionID
    const reviewPathA = taskOf(snap, "a").reviewWorktreePath
    const reviewPathB = taskOf(snap, "b").reviewWorktreePath
    expect(existsSync(reviewPathA)).toBe(true)
    expect(existsSync(reviewPathB)).toBe(true)
    await passReview(engine, "a")
    await passReview(engine, "b")
    // review worktrees are cleaned before completion; reviewer member worktreePath still points at the old paths
    expect(existsSync(reviewPathA)).toBe(false)
    expect(existsSync(reviewPathB)).toBe(false)
    env.sessions.delete(reviewerA)
    env.failMoveFor.add(reviewerB)

    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    const fin = await engine.finalize(ROOT, {
      summary: "all good",
      acceptance: [{ criterion: "ok", met: true, evidence: "done", taskIDs: ["a", "b"] }],
    })
    expect(fin.ok).toBe(true)
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    expect(accepted.team.retainedWork).toBeUndefined()
    expect(accepted.team.members.find((m: any) => m.sessionID === reviewerA).cleanup).toBe("session_missing")
    expect(accepted.team.members.find((m: any) => m.sessionID === reviewerB).cleanup).toBe("session_no_worktree")
    expect(accepted.team.members.some((m: any) => m.cleanup === "session_kept")).toBe(false)

    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    expect(cleaned.team.retainedWork).toBeUndefined()
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect((await engine.snapshot(ROOT)).team).toBeNull()
  }, 30000)

  test("cleanupRetained converges again after a member session disappears following a successful cleanup", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "DeleteAfterClean", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    await engine.cancelTeam(ROOT, "stop")
    const first = await engine.cleanupRetained(ROOT)
    expect(first.ok).toBe(true)
    expect(first.retained).toBe(false)
    expect(existsSync(a.worktreePath)).toBe(false)

    env.sessions.delete(a.ownerSessionID)
    const second = await engine.cleanupRetained(ROOT)
    expect(second.ok).toBe(true)
    expect(second.retained).toBe(false)
    expect(second.team.retainedWork).toBeUndefined()
    expect(second.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_missing")
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

  test("missing owner session does not keep its worktree during acceptFinal cleanup", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "MissingOwner", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    env.sessions.delete(a.ownerSessionID)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A\n" })
    await passReview(engine, "a")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "ok", met: true, evidence: "e" }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.retainedWork).toBeUndefined()
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", a.worktreeBranch])).toBe("")
    expect(accepted.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_missing")
    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

  test("handleSessionDeleted on an active parallel root cancels team, retains worktrees/branches and allows cleanup/delete", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "RootGone", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, {
      summary: "plan",
      tasks: [
        task("a", { writeScopes: ["src/a.txt"] }),
        task("b", { writeScopes: ["src/b.txt"] }),
      ],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    const b = taskOf(snap, "b")
    const integrationPath = snap.team.integrationWorktreePath
    const integrationBranch = snap.team.integrationBranch

    await engine.handleSessionDeleted(ROOT)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("cancelled")
    expect(snap.team.retainedWork).toBeTruthy()
    expect(snap.team.retainedWork.worktrees).toContain(a.worktreePath)
    expect(snap.team.retainedWork.worktrees).toContain(b.worktreePath)
    expect(snap.team.retainedWork.worktrees).toContain(integrationPath)
    expect(snap.team.retainedWork.branches).toContain(a.worktreeBranch)
    expect(snap.team.retainedWork.branches).toContain(b.worktreeBranch)
    expect(snap.team.retainedWork.branches).toContain(integrationBranch)
    expect(new Set(snap.team.retainedWork.worktrees).size).toBe(snap.team.retainedWork.worktrees.length)
    expect(new Set(snap.team.retainedWork.branches).size).toBe(snap.team.retainedWork.branches.length)
    expect(env.interrupted).toContain(a.ownerSessionID)
    expect(env.interrupted).toContain(b.ownerSessionID)

    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(existsSync(b.worktreePath)).toBe(false)
    if (integrationPath) expect(existsSync(integrationPath)).toBe(false)
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

  test("reviewer reportBlocker then retryTask removes old review snapshot before r2", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "ReviewRetry", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    await submitOwner(engine, snap, "a", { "src/a.txt": "A\n" })
    snap = await engine.snapshot(ROOT)
    const firstReviewer = taskOf(snap, "a").reviewerSessionID
    const r1Path = taskOf(snap, "a").reviewWorktreePath
    expect(existsSync(r1Path)).toBe(true)

    const blocked = await engine.reportBlocker(firstReviewer, { taskID: "a", reason: "需求不清，需要确认" })
    expect(blocked.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(taskOf(snap, "a").status).toBe("blocked")
    expect(taskOf(snap, "a").blockedStage).toBe("review")

    const retried = await engine.retryTask(ROOT, "a")
    expect(retried.ok).toBe(true)
    expect(existsSync(r1Path)).toBe(false)
    snap = await engine.snapshot(ROOT)
    const retriedTask = taskOf(snap, "a")
    expect(retriedTask.status).toBe("review")
    expect(retriedTask.reviewerSessionID).not.toBe(firstReviewer)
    expect(retriedTask.reviewWorktreePath).toContain("-r2")
    expect(existsSync(retriedTask.reviewWorktreePath)).toBe(true)

    const passed = await passReview(engine, "a")
    expect(passed.next).toBe("done")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    expect(existsSync(r1Path)).toBe(false)
    expect(existsSync(retriedTask.reviewWorktreePath)).toBe(false)
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "ok", met: true, evidence: "e" }] })
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.retainedWork).toBeUndefined()
    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(env.prompts.some((p) => p.sessionID === ROOT && p.text.includes("需求不清"))).toBe(true)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

  test("cleanupRetained and deleteTeam only accept the root session", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "RootOnly", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    await engine.cancelTeam(ROOT, "stop")

    const cleanupDenied = await engine.cleanupRetained(a.ownerSessionID)
    expect(cleanupDenied).toEqual({ ok: false, error: "只有团队根会话可以清理保留的工作区" })
    const deleteDenied = await engine.deleteTeam(a.ownerSessionID)
    expect(deleteDenied).toEqual({ ok: false, error: "只有团队根会话可以删除团队记录" })
    const after = await engine.snapshot(ROOT)
    expect(after.team.status).toBe("cancelled")
    expect(after.team.retainedWork).toBeTruthy()
    expect(existsSync(a.worktreePath)).toBe(true)

    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
  }, 30000)

  test("transient session lookup failure keeps worktree as session_unknown and converges after retry", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "UnknownRetry", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    env.failGetFor.set(a.ownerSessionID, "network timeout")
    const cancelled = await engine.cancelTeam(ROOT, "stop")
    expect(cancelled.ok).toBe(true)

    const first = await engine.cleanupRetained(ROOT)
    expect(first.ok).toBe(true)
    expect(first.retained).toBe(true)
    expect(first.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_unknown")
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(git(dir, ["branch", "--list", a.worktreeBranch])).toContain(a.worktreeBranch)
    expect(first.team.retainedWork).toBeTruthy()
    expect(first.team.retainedWork.worktrees).toContain(a.worktreePath)
    expect(first.team.retainedWork.branches).toContain(a.worktreeBranch)
    const blocked = await engine.deleteTeam(ROOT)
    expect(blocked.ok).toBe(false)

    env.failGetFor.delete(a.ownerSessionID)
    const second = await engine.cleanupRetained(ROOT)
    expect(second.ok).toBe(true)
    expect(second.retained).toBe(false)
    expect(second.team.retainedWork).toBeUndefined()
    expect(second.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_moved")
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

  test("transient session lookup failure during acceptFinal preserves worktree until cleanupRetained retry", async () => {
    const { dir, env, engine } = await setupParallel()
    await engine.createTeam(ROOT, { title: "UnknownAccept", brief: "b", acceptanceCriteria: ["ok"], template: "standard" })
    await engine.proposePlan(ROOT, { summary: "plan", tasks: [task("a", { writeScopes: ["src/a.txt"] })] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const a = taskOf(snap, "a")
    await submitOwner(engine, snap, "a", { "src/a.txt": "A\n" })
    await passReview(engine, "a")
    await engine.finalize(ROOT, { summary: "done", acceptance: [{ criterion: "ok", met: true, evidence: "e" }] })

    env.failGetFor.set(a.ownerSessionID, "network timeout")
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    expect(accepted.team.status).toBe("completed")
    expect(accepted.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_unknown")
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(git(dir, ["branch", "--list", a.worktreeBranch])).toContain(a.worktreeBranch)
    expect(accepted.team.retainedWork).toBeTruthy()
    expect(accepted.team.retainedWork.worktrees).toContain(a.worktreePath)
    expect(accepted.team.retainedWork.branches).toContain(a.worktreeBranch)
    const blocked = await engine.deleteTeam(ROOT)
    expect(blocked.ok).toBe(false)

    env.failGetFor.delete(a.ownerSessionID)
    const cleaned = await engine.cleanupRetained(ROOT)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.retained).toBe(false)
    expect(cleaned.team.status).toBe("completed")
    expect(cleaned.team.retainedWork).toBeUndefined()
    expect(cleaned.team.members.find((m: any) => m.sessionID === a.ownerSessionID).cleanup).toBe("session_moved")
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(git(dir, ["branch", "--list", "agent-team/*"])).toBe("")
    expect(env.sessions.get(a.ownerSessionID).location.directory).toBe(dir)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
  }, 30000)

})
