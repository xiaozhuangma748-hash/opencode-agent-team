import { afterEach, describe, expect, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"
import { AgentTeamRpc } from "../src/rpc.ts"
import { DEFAULT_SETTINGS } from "../src/templates.ts"
import {
  checkpointPrefix,
  eventKey,
  eventPrefix,
  hashCanonical,
  manifestKey,
  sanitizeTeamSnapshot,
  teamProjectionKey,
} from "../src/journal.ts"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

type Failure = {
  predicate: (key: string, value?: any) => boolean
  mode: "before" | "after"
  remaining: number
}

class JournalMockEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-journal-int-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  created: { id: string; input: any }[] = []
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  counter = 0
  scanPrefixes: string[] = []
  getKeys: string[] = []
  private setFailures: Failure[] = []
  private removeFailures: Failure[] = []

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

  addSession(id: string, info: Record<string, any> = {}) {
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

  failSetOnce(predicate: Failure["predicate"], mode: "before" | "after" = "before") {
    this.setFailures.push({ predicate, mode, remaining: 1 })
  }

  failRemoveOnce(predicate: Failure["predicate"], mode: "before" | "after" = "before") {
    this.removeFailures.push({ predicate, mode, remaining: 1 })
  }

  private takeFailure(list: Failure[], key: string, value?: any): Failure | null {
    const index = list.findIndex((item) => item.remaining > 0 && item.predicate(key, value))
    if (index < 0) return null
    const failure = list[index]
    failure.remaining -= 1
    return failure
  }

  close() {
    this.closed = true
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }

  resetTrace() {
    this.scanPrefixes = []
    this.getKeys = []
  }

  keys(prefix = "") {
    return [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort()
  }

  eventKeys(teamID = ROOT) {
    return this.keys(eventPrefix(teamID))
  }

  checkpointKeys(teamID = ROOT) {
    return this.keys(checkpointPrefix(teamID))
  }

  manifest(teamID = ROOT) {
    const raw = this.store.get(manifestKey(teamID))
    return raw ? JSON.parse(JSON.stringify(raw)) : null
  }

  projection(teamID = ROOT) {
    const raw = this.store.get(teamProjectionKey(teamID))
    return raw === undefined ? undefined : JSON.parse(JSON.stringify(raw))
  }

  ctx(options: { checkpointEvery?: number; journalOptions?: Record<string, any> } = {}): any {
    const env = this
    const ctx: any = {
      __teamLockPath: env.lockPath,
      location: { directory: "/work" },
      storage: {
        async get(key: string) {
          env.getKeys.push(key)
          return env.store.has(key) ? JSON.parse(JSON.stringify(env.store.get(key))) : undefined
        },
        async set(key: string, value: any) {
          const failure = env.takeFailure(env.setFailures, key, value)
          if (failure && failure.mode === "before") throw new Error(`injected set failure for ${key}`)
          env.store.set(key, JSON.parse(JSON.stringify(value)))
          if (failure && failure.mode === "after") throw new Error(`injected set failure after write for ${key}`)
        },
        async remove(key: string) {
          const failure = env.takeFailure(env.removeFailures, key)
          if (failure && failure.mode === "before") throw new Error(`injected remove failure for ${key}`)
          env.store.delete(key)
          if (failure && failure.mode === "after") throw new Error(`injected remove failure after delete for ${key}`)
        },
        async scan(options: any) {
          env.scanPrefixes.push(options?.prefix || "")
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
          if (!env.sessions.has(input.sessionID)) throw new Error("session not found")
          env.prompts.push({ sessionID: input.sessionID, text: input.text })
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
    if (options.checkpointEvery !== undefined) ctx.__teamJournalCheckpointEvery = options.checkpointEvery
    if (options.journalOptions) ctx.__teamJournalOptions = options.journalOptions
    return ctx
  }
}

const engines: TeamEngine[] = []
const envs: JournalMockEnv[] = []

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

async function startEngine(env: JournalMockEnv, options: { checkpointEvery?: number; journalOptions?: Record<string, any>; emitChanged?: (payload: any) => Promise<void> } = {}) {
  const engine = new TeamEngine(env.ctx(options), { emitChanged: options.emitChanged || (async () => {}) })
  engines.push(engine)
  await engine.start()
  return engine
}

async function setup(options: { checkpointEvery?: number; journalOptions?: Record<string, any>; settings?: Record<string, any> } = {}) {
  const env = new JournalMockEnv()
  envs.push(env)
  if (options.settings && Object.keys(options.settings).length) env.store.set("settings", { ...DEFAULT_SETTINGS, ...options.settings })
  const events: any[] = []
  const engine = await startEngine(env, {
    checkpointEvery: options.checkpointEvery,
    journalOptions: options.journalOptions,
    emitChanged: async (payload) => {
      events.push(payload)
    },
  })
  return { env, engine, events }
}

function makeTask(id: string, extra: Record<string, any> = {}) {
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

async function createPlan(engine: TeamEngine, tasks: any[], criteria = ["feature works"]) {
  await engine.createTeam(ROOT, {
    title: "Demo Team",
    brief: "Build the demo feature end to end",
    acceptanceCriteria: criteria,
    template: "standard",
  })
  await engine.proposePlan(ROOT, { summary: "split into tasks", tasks })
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

function memberOf(snap: any, sessionID: string) {
  return snap.team.members.find((item: any) => item.sessionID === sessionID)
}

async function submitOk(engine: TeamEngine, owner: string, taskID: string) {
  return engine.submitResult(owner, { taskID, summary: `finished ${taskID}`, evidence: [testEvidence] })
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

describe("journal integration: lifecycle, restart, and legacy migration", () => {
  test("full lifecycle writes snapshot events, checkpoints and manifest; restart restores completed team", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    await submitOk(engine, owner, "a")
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    await passReview(engine, reviewer, "a")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")
    const fin = await engine.finalize(ROOT, {
      summary: "done",
      acceptance: [{ criterion: "feature works", met: true, evidence: "tested", taskIDs: ["a"] }],
    })
    expect(fin.ok).toBe(true)
    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("completed")

    const manifest = env.manifest(ROOT)
    expect(manifest.state).toBe("active")
    expect(manifest.lastSeq).toBeGreaterThanOrEqual(9)
    expect(manifest.lastEventID).toMatch(/^evt_/)
    expect(env.eventKeys(ROOT).length).toBe(manifest.lastSeq)
    expect(env.checkpointKeys(ROOT).length).toBeGreaterThanOrEqual(1)
    const projection = env.projection(ROOT)
    expect(hashCanonical(sanitizeTeamSnapshot(projection))).toBe(manifest.projectionHash)
    expect(projection._liveLeadTokens).toBeUndefined()
    expect(projection.schemaVersion).toBe(1)

    const eventTypes = env.eventKeys(ROOT).map((key) => env.store.get(key)?.type)
    for (const type of [
      "team.created",
      "plan.proposed",
      "plan.approved",
      "task.dispatched",
      "task.submitted",
      "review.dispatched",
      "task.passed",
      "final.submitted",
      "final.accepted",
    ]) {
      expect(eventTypes).toContain(type)
    }
    expect(eventTypes.every((type) => typeof type === "string" && type !== "team.snapshot")).toBe(true)

    await engine.stop()
    const restarted = await startEngine(env)
    const after = await restarted.snapshot(ROOT)
    expect(after.team.id).toBe(ROOT)
    expect(after.team.status).toBe("completed")
    expect(taskOf(after, "a").status).toBe("done")
    expect(taskOf(after, "a").ownerSessionID).toBe(owner)
    expect(after.team.finalReport.summary).toBe("done")
    expect(after.team.sandboxMode).toBe("off")
    expect(after.team.sandboxNetwork).toBe("deny")
    expect(after.team.sandboxGitWrites).toBe("off")
    const listed = await restarted.listTeams()
    expect(listed.teams.length).toBe(1)
    expect(listed.teams[0]).toMatchObject({ id: ROOT, status: "completed", tasksTotal: 1, tasksDone: 1 })
    const status = await restarted.getTeamJournalStatus(ROOT)
    expect(status.ok).toBe(true)
    expect(status.degraded).toBe(false)
    expect(status.status.manifest.state).toBe("active")
    expect(status.status.projectionMatches).toBe(true)
  })

  test("lifecycle and sandbox fields survive event journal restart", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    const raw = engine.teams.get(ROOT)
    raw.dispatchPaused = true
    raw.pausedAt = 123456
    raw.pauseReason = "hold all"
    raw.sandboxMode = "workspace-write"
    raw.sandboxNetwork = "allow"
    raw.sandboxGitWrites = "narrow"
    raw.tasks[0].assignmentRound = 2
    raw.tasks[0].assignmentHistory = [{ round: 1, role: "backend" }, { round: 2, role: "backend" }]
    raw.tasks[0].editHistory = [{ at: 1, fields: ["title"] }]
    await engine.saveTeam(raw, { reason: "test.fields" })
    await engine.stop()

    const restarted = await startEngine(env)
    const snap = await restarted.snapshot(ROOT)
    expect(snap.team.dispatchPaused).toBe(true)
    expect(snap.team.pausedAt).toBe(123456)
    expect(snap.team.pauseReason).toBe("hold all")
    expect(snap.team.sandboxMode).toBe("workspace-write")
    expect(snap.team.sandboxNetwork).toBe("allow")
    // 旧存量串行团队的 narrow 在读取归一化阶段修正为 off
    expect(snap.team.sandboxGitWrites).toBe("off")
    expect(taskOf(snap, "a").assignmentRound).toBe(2)
    expect(taskOf(snap, "a").assignmentHistory.length).toBe(2)
    expect(taskOf(snap, "a").editHistory.length).toBe(1)
  })

  test("legacy v1-only team is migrated to baseline event/checkpoint/manifest with normalized fields", async () => {
    const env = new JournalMockEnv()
    envs.push(env)
    env.store.set("team:legacy_team", {
      id: "legacy_team",
      rootSessionID: "legacy_team",
      directory: "/work",
      title: "Legacy",
      status: "planning",
      schemaVersion: 1,
      revision: 5,
      boardRevision: 5,
      createdAt: 123,
      tasks: [{ id: "t1", title: "T1", status: "pending" }],
      members: [],
    })
    const engine = await startEngine(env)
    const manifest = env.manifest("legacy_team")
    expect(manifest.state).toBe("active")
    expect(manifest.lastSeq).toBe(1)
    expect(manifest.checkpointSeq).toBe(1)
    expect(env.eventKeys("legacy_team").length).toBe(1)
    expect(env.checkpointKeys("legacy_team").length).toBe(1)
    const baseline = env.store.get(env.eventKeys("legacy_team")[0])
    expect(baseline.type).toBe("team.migrated")
    expect(baseline.payload.kind).toBe("team.migrated")

    const projection = env.projection("legacy_team")
    expect(projection.schemaVersion).toBe(1)
    expect(projection.sandboxMode).toBe("off")
    expect(projection.sandboxNetwork).toBe("deny")
    expect(projection.sandboxGitWrites).toBe("off")
    expect(projection.dispatchPaused).toBe(false)
    expect(projection.metrics.createdAt).toBe(123)
    expect(projection.tasks[0].assignmentRound).toBe(0)
    expect(projection.tasks[0].assignmentHistory).toEqual([])
    expect(projection.tasks[0].editHistory).toEqual([])
    expect(projection.parallelWrites).toBe(false)
    expect(projection.leadOutbox).toEqual([])
    expect(projection.messages).toEqual([])
    expect(hashCanonical(sanitizeTeamSnapshot(projection))).toBe(manifest.projectionHash)

    const snap = await engine.snapshot("legacy_team")
    expect(snap.team.title).toBe("Legacy")
    expect(snap.team.sandboxMode).toBe("off")
    expect(snap.team.dispatchPaused).toBe(false)
    expect(taskOf(snap, "t1").assignmentRound).toBe(0)
    expect((await engine.listTeams()).teams.some((team: any) => team.id === "legacy_team")).toBe(true)

    const incarnation = manifest.incarnation
    await engine.stop()
    const restarted = await startEngine(env)
    expect(env.eventKeys("legacy_team").length).toBe(1)
    expect(env.manifest("legacy_team").incarnation).toBe(incarnation)
    expect(env.manifest("legacy_team").lastSeq).toBe(1)
    expect((await restarted.snapshot("legacy_team")).team.title).toBe("Legacy")
  })

  test("legacy migration write failure keeps team usable and retries on next sync", async () => {
    const env = new JournalMockEnv()
    envs.push(env)
    env.store.set("team:legacy_retry", {
      id: "legacy_retry",
      rootSessionID: "legacy_retry",
      directory: "/work",
      title: "Legacy Retry",
      status: "planning",
      tasks: [],
      members: [],
    })
    env.failSetOnce((key, value) => key === manifestKey("legacy_retry") && value?.state === "migrating", "before")
    const engine = await startEngine(env)
    // 首次迁移失败：团队仍以归一化投影可用，不丢团队。
    const first = await engine.snapshot("legacy_retry")
    expect(first.team.title).toBe("Legacy Retry")
    expect(first.team.sandboxMode).toBe("off")
    // snapshot 的 exclusive 重试迁移成功。
    expect(env.manifest("legacy_retry").state).toBe("active")
    expect(env.eventKeys("legacy_retry").length).toBe(1)
    expect(env.checkpointKeys("legacy_retry").length).toBe(1)
    expect((await engine.getTeamJournalStatus("legacy_retry")).ok).toBe(true)
  })
})

describe("journal integration: projection quarantine, status and rebuild RPC", () => {
  test("missing/corrupt projection is quarantined, not auto-resurrected; status and rebuild restore it", async () => {
    const { env, engine } = await setup({ checkpointEvery: 2 })
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    const before = await engine.snapshot(ROOT)
    expect(before.team.id).toBe(ROOT)

    // 删除投影：active manifest + 投影缺失 → 不加载进普通 teams，不自动复活。
    env.store.delete(teamProjectionKey(ROOT))
    const snapMissing = await engine.snapshot(ROOT)
    expect(snapMissing.team).toBeNull()
    expect((await engine.listTeams()).teams.some((team: any) => team.id === ROOT)).toBe(false)
    expect(env.store.has(teamProjectionKey(ROOT))).toBe(false)

    const statusMissing = await engine.getTeamJournalStatus(ROOT)
    expect(statusMissing.ok).toBe(true)
    expect(statusMissing.degraded).toBe(true)
    expect(statusMissing.status.state).toBe("active")
    expect(statusMissing.status.projectionPresent).toBe(false)
    expect(statusMissing.status.projectionMatches).toBe(false)
    expect(statusMissing.diagnostics.some((d: any) => d.code === "projection_missing")).toBe(true)

    const rebuilt = await engine.rebuildTeamProjection(ROOT)
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.recovered).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team.id).toBe(ROOT)
    expect(rebuilt.team.revision).toBe(before.team.revision)
    expect((await engine.snapshot(ROOT)).team.id).toBe(ROOT)
    expect((await engine.listTeams()).teams.some((team: any) => team.id === ROOT)).toBe(true)
    expect(env.store.has(teamProjectionKey(ROOT))).toBe(true)

    // 损坏投影：同样不自动覆盖/复活；显式 rebuild 恢复。
    env.store.set(teamProjectionKey(ROOT), "{bad-projection-json")
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    const statusCorrupt = await engine.getTeamJournalStatus(ROOT)
    expect(statusCorrupt.ok).toBe(true)
    expect(statusCorrupt.degraded).toBe(true)
    expect(statusCorrupt.status.projectionMatches).toBe(false)
    const rebuilt2 = await engine.rebuildTeamProjection(ROOT)
    expect(rebuilt2.ok).toBe(true)
    expect(rebuilt2.team.id).toBe(ROOT)
    expect((await engine.snapshot(ROOT)).team.id).toBe(ROOT)
    expect(env.store.get(teamProjectionKey(ROOT))).toBeTruthy()
  })

  test("rebuildTeamProjection permissions: root only, member/child rejected, unknown team errors", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    const snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    env.addSession("ses_other_root", { title: "Other Root" })
    env.addSession("ses_child", { parentID: ROOT, title: "Child" })

    expect((await engine.getTeamJournalStatus(ROOT)).ok).toBe(true)
    expect((await engine.getTeamJournalStatus(ROOT, { teamID: ROOT })).ok).toBe(true)
    const memberStatus = await engine.getTeamJournalStatus(owner)
    expect(memberStatus.ok).toBe(false)
    expect(memberStatus.error).toMatch(/根会话/)
    expect((await engine.getTeamJournalStatus(owner, { teamID: ROOT })).ok).toBe(false)
    const memberRebuild = await engine.rebuildTeamProjection(owner)
    expect(memberRebuild.ok).toBe(false)
    expect(memberRebuild.error).toMatch(/根会话/)
    const childStatus = await engine.getTeamJournalStatus("ses_child")
    expect(childStatus.ok).toBe(false)
    expect(childStatus.error).toMatch(/根会话/)
    const childRebuild = await engine.rebuildTeamProjection("ses_child")
    expect(childRebuild.ok).toBe(false)
    const unknownStatus = await engine.getTeamJournalStatus("ses_other_root")
    expect(unknownStatus.ok).toBe(false)
    expect(unknownStatus.error).toMatch(/未找到/)
    const unknownRebuild = await engine.rebuildTeamProjection("ses_other_root")
    expect(unknownRebuild.ok).toBe(false)
    const missingSession = await engine.getTeamJournalStatus("ses_missing")
    expect(missingSession.ok).toBe(false)
    expect(missingSession.error).toContain("无法读取当前会话")

    // root rebuild 正常
    const rebuilt = await engine.rebuildTeamProjection(ROOT)
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.team.id).toBe(ROOT)

    expect(Object.keys(AgentTeamRpc.methods).length).toBe(25)
    expect(Object.keys(AgentTeamRpc.methods)).toContain("getTeamJournalStatus")
    expect(Object.keys(AgentTeamRpc.methods)).toContain("rebuildTeamProjection")
    expect(Object.keys(AgentTeamRpc.methods)).toContain("setTeamMode")
    expect(Object.keys(AgentTeamRpc.methods)).toContain("setDraftTeamMode")
  })

  test("corrupt latest checkpoint falls back to older checkpoint + events during explicit rebuild", async () => {
    const { env, engine } = await setup({ checkpointEvery: 2 })
    await createPlan(engine, [makeTask("a")]) // seq1 ckpt1 + seq2
    await approve(engine) // seq3 ckpt3 + seq4 dispatch
    const snap = await engine.snapshot(ROOT)
    const manifest = env.manifest(ROOT)
    const ckpts = env.checkpointKeys(ROOT)
    expect(ckpts.length).toBe(2)
    const latestKey = ckpts[ckpts.length - 1]
    expect(latestKey.endsWith(":0000000003")).toBe(true)
    // 破坏最新 checkpoint（篡改 payload 不重算 hash）
    const bad = JSON.parse(JSON.stringify(env.store.get(latestKey)))
    bad.team.title = "Corrupted Checkpoint"
    env.store.set(latestKey, bad)
    // 同时删除投影，迫使显式重建走 checkpoint 回退。
    env.store.delete(teamProjectionKey(ROOT))
    expect((await engine.snapshot(ROOT)).team).toBeNull()

    const rebuilt = await engine.rebuildTeamProjection(ROOT)
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.recovered).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team.title).toBe("Demo Team")
    expect(rebuilt.team.revision).toBe(snap.team.revision)
    expect(rebuilt.status.lastSeq).toBe(manifest.lastSeq)
    expect(rebuilt.status.projectionMatches).toBe(true)
    expect(rebuilt.status.checkpointSeq).toBe(1)
    const after = await engine.snapshot(ROOT)
    expect(after.team.title).toBe("Demo Team")
    expect(taskOf(after, "a").status).toBe("in_progress")
    const verified = await engine.journal.verifyTeam(ROOT)
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.issues.some((issue: any) => issue.code === "checkpoint_invalid")).toBe(true)
    expect(verified.base.seq).toBe(1)
  })

  test("corrupt event gap: default rebuild fails without overwriting projection; allowDataLoss bumps revision and recovers", async () => {
    const { env, engine } = await setup({ checkpointEvery: 100 })
    await createPlan(engine, [makeTask("a")]) // seq1 ckpt1 + seq2
    await approve(engine) // seq3 + seq4 dispatch
    const before = await engine.snapshot(ROOT)
    const manifestBefore = env.manifest(ROOT)
    const ev2Key = eventKey(ROOT, manifestBefore.incarnation, 2)
    const badEvent = JSON.parse(JSON.stringify(env.store.get(ev2Key)))
    badEvent.payload.team.title = "tampered event"
    env.store.set(ev2Key, badEvent)
    const projectionBefore = JSON.stringify(env.store.get(teamProjectionKey(ROOT)))

    const failed = await engine.rebuildTeamProjection(ROOT)
    expect(failed.ok).toBe(false)
    expect(failed.error).toBeTruthy()
    expect(failed.dataLoss).toBe(false)
    expect(failed.diagnostics.some((d: any) => d?.code === "event_corrupt" || d?.code === "rebuild_incomplete")).toBe(true)
    // 不覆盖现有投影，团队仍可通过原投影读取（loadTeams 正常路径不扫事件）。
    expect(JSON.stringify(env.store.get(teamProjectionKey(ROOT)))).toBe(projectionBefore)
    expect((await engine.snapshot(ROOT)).team.id).toBe(ROOT)
    expect(env.store.get(ev2Key).payload.team.title).toBe("tampered event")

    const recovered = await engine.rebuildTeamProjection(ROOT, { allowDataLoss: true })
    expect(recovered.ok).toBe(true)
    expect(recovered.dataLoss).toBe(true)
    expect(recovered.revision).toBeGreaterThanOrEqual(manifestBefore.revisionHighWater + 1)
    expect(recovered.team.revision).toBe(recovered.revision)
    const snap = await engine.snapshot(ROOT)
    expect(snap.team.id).toBe(ROOT)
    expect(snap.team.revision).toBeGreaterThanOrEqual(manifestBefore.revisionHighWater + 1)
    expect(snap.team.revision).toBe(recovered.revision)
    expect(snap.team.title).toBe("Demo Team")
    expect((await engine.listTeams()).teams[0].revision).toBe(snap.team.revision)
    const status = await engine.getTeamJournalStatus(ROOT)
    expect(status.ok).toBe(true)
    expect(status.degraded).toBe(false)
    expect(status.status.projectionMatches).toBe(true)
    const verified = await engine.journal.verifyTeam(ROOT)
    expect(verified.ok).toBe(true)
  })
})

describe("journal integration: delete, recreate, telemetry and scan behavior", () => {
  test("deleteTeam cleans events/checkpoints/projection, keeps deleted manifest; same-root recreate uses new incarnation", async () => {
    const { env, engine } = await setup({ checkpointEvery: 2 })
    await createPlan(engine, [makeTask("a")])
    await engine.cancelTeam(ROOT, "stop")
    const oldManifest = env.manifest(ROOT)
    const oldIncarnation = oldManifest.incarnation
    expect(env.eventKeys(ROOT).length).toBeGreaterThan(0)
    expect(env.checkpointKeys(ROOT).length).toBeGreaterThan(0)

    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
    expect(deleted.teamID).toBe(ROOT)
    expect(env.store.has(teamProjectionKey(ROOT))).toBe(false)
    expect(env.eventKeys(ROOT).length).toBe(0)
    expect(env.checkpointKeys(ROOT).length).toBe(0)
    const tomb = env.manifest(ROOT)
    expect(tomb.state).toBe("deleted")
    expect(tomb.incarnation).toBe(oldIncarnation)
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    expect((await engine.listTeams()).teams.some((team: any) => team.id === ROOT)).toBe(false)

    const recreated = await engine.createTeam(ROOT, { title: "Recreated", brief: "b2", acceptanceCriteria: ["ok"], template: "standard" })
    expect(recreated.ok).toBe(true)
    const newManifest = env.manifest(ROOT)
    expect(newManifest.state).toBe("active")
    expect(newManifest.incarnation).not.toBe(oldIncarnation)
    expect(newManifest.lastSeq).toBe(1)
    expect(env.eventKeys(ROOT).length).toBe(1)
    expect(env.checkpointKeys(ROOT).length).toBe(1)
    expect(env.store.has(eventKey(ROOT, oldIncarnation, 1))).toBe(false)
    expect((await engine.snapshot(ROOT)).team.title).toBe("Recreated")
    expect((await engine.listTeams()).teams.length).toBe(1)
    const status = await engine.getTeamJournalStatus(ROOT)
    expect(status.ok).toBe(true)
    expect(status.status.incarnation).toBe(newManifest.incarnation)

    await engine.stop()
    const restarted = await startEngine(env)
    const after = await restarted.snapshot(ROOT)
    expect(after.team.title).toBe("Recreated")
    expect(after.team.revision).toBe(1)
  })

  test("deleteTeam cleanup failure after tombstone reports cleanupPending and removes team from memory", async () => {
    const { env, engine, events } = await setup()
    await createPlan(engine, [makeTask("a")])
    await engine.cancelTeam(ROOT, "stop")
    env.failRemoveOnce((key) => key.startsWith(eventPrefix(ROOT)), "before")
    env.failRemoveOnce((key) => key.startsWith(eventPrefix(ROOT)), "before")
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
    expect(deleted.cleanupPending).toBe(true)
    expect(deleted.teamID).toBe(ROOT)
    expect(deleted.message).toContain("标记删除")
    expect(deleted.warning).toBeTruthy()
    expect(engine.teams.has(ROOT)).toBe(false)
    expect(env.manifest(ROOT).state).toBe("deleting")
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    expect(env.manifest(ROOT).state).toBe("deleting")
    expect((await engine.listTeams()).teams.some((team: any) => team.id === ROOT)).toBe(false)
    expect(events.some((item: any) => item.reason === "team.deleted" && item.rootSessionID === ROOT)).toBe(true)
  })

  test("deleteTeam tombstone write failure returns error and keeps team in memory", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await engine.cancelTeam(ROOT, "stop")
    env.failSetOnce((key, value) => key === manifestKey(ROOT) && value?.state === "deleting", "before")
    const failed = await engine.deleteTeam(ROOT)
    expect(failed.ok).toBe(false)
    expect(failed.error).toBeTruthy()
    expect(failed.cleanupPending).toBeUndefined()
    expect(engine.teams.has(ROOT)).toBe(true)
    expect(env.store.has(teamProjectionKey(ROOT))).toBe(true)
    expect(env.manifest(ROOT).state).toBe("active")
    expect((await engine.snapshot(ROOT)).team.id).toBe(ROOT)
  })

  test("telemetry-only saveTeam/reconcile updates projection without events; normal sync does not scan events", async () => {
    const { env, engine } = await setup()
    await createPlan(engine, [makeTask("a")])
    await approve(engine)
    let snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    const eventsBefore = env.eventKeys(ROOT).length
    const raw = engine.teams.get(ROOT)
    const member = raw.members.find((m: any) => m.sessionID === owner)
    const revisionBefore = raw.revision
    member.tokens = 123
    member.cost = 0.5
    member.lastSeenAt = Date.now() + 1000
    await engine.saveTeam(raw) // 仅遥测变化：默认走 projection-only，不新增事件
    expect(env.eventKeys(ROOT).length).toBe(eventsBefore)
    expect(env.projection(ROOT).members.find((m: any) => m.sessionID === owner).tokens).toBe(123)
    expect(env.manifest(ROOT).lastSeq).toBe(eventsBefore)

    // 正常 syncState/status 不扫描事件/checkpoint key。
    env.resetTrace()
    snap = await engine.snapshot(ROOT)
    expect(memberOf(snap, owner).tokens).toBe(123)
    expect(snap.team.revision).toBe(revisionBefore)
    expect(env.scanPrefixes.length).toBeGreaterThan(0)
    expect(env.scanPrefixes.every((prefix) => prefix === "team:" || prefix === "team-stream:")).toBe(true)
    expect(env.scanPrefixes.some((prefix) => prefix.startsWith("team-event:") || prefix.startsWith("team-ckpt:"))).toBe(false)
    expect(env.getKeys.every((key) => !key.startsWith("team-event:") && !key.startsWith("team-ckpt:"))).toBe(true)
    const status = await engine.getTeamJournalStatus(ROOT)
    expect(status.ok).toBe(true)
    expect(status.degraded).toBe(false)
    expect(status.status.projectionMatches).toBe(true)
    expect(status.status.lastSeq).toBe(eventsBefore)

    // reconcile 的 token/cost-only 更新：只刷新投影，不产生事件、不递增 revision。
    env.sessions.get(owner).tokens = tokens(500, 50)
    env.sessions.get(owner).cost = 1.25
    env.sessions.get(owner).time = { created: 1, updated: 2, busy: 2, idle: 1 }
    await engine.reconcileTeam(ROOT)
    expect(env.eventKeys(ROOT).length).toBe(eventsBefore)
    expect(env.manifest(ROOT).lastSeq).toBe(eventsBefore)
    snap = await engine.snapshot(ROOT)
    expect(memberOf(snap, owner).tokens).toBe(550)
    expect(memberOf(snap, owner).cost).toBe(1.25)
    expect(memberOf(snap, owner).status).toBe("running")
    expect(snap.team.revision).toBe(revisionBefore)
    expect((await engine.getTeamJournalStatus(ROOT)).status.projectionMatches).toBe(true)
  })
})
