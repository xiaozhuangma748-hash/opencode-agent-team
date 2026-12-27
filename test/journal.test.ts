import { describe, expect, test } from "bun:test"
import {
  TeamJournal,
  JournalError,
  canonicalJson,
  sanitizeTeamSnapshot,
  hashCanonical,
  hashTeamAuthoritative,
  stripTelemetryForHash,
  encodeTeamID,
  teamProjectionKey,
  manifestKey,
  eventKey,
  checkpointKey,
  eventPrefix,
  checkpointPrefix,
  formatSeq,
  createTeamEvent,
  createCheckpoint,
  type JournalStorage,
  type JournalStorageEntry,
  type JournalStorageScanOptions,
  type JournalStorageScanResult,
  type TeamSnapshot,
  type TeamManifest,
  type TeamEvent,
} from "../src/journal.ts"

// ---------- 测试用内存 storage ----------

type FailureMode = "before" | "after"

interface Failure {
  predicate: (key: string, value?: any, call?: number) => boolean
  mode: FailureMode
  remaining: number
}

class MemoryStorage implements JournalStorage {
  store = new Map<string, any>()
  pageSize = 100
  reversePages = false
  calls = { get: 0, set: 0, remove: 0, scan: 0 }
  scanPrefixes: string[] = []
  private failures: { set: Failure[]; get: Failure[]; remove: Failure[]; scan: Failure[] } = {
    set: [],
    get: [],
    remove: [],
    scan: [],
  }

  failNextSet(predicate: Failure["predicate"], mode: FailureMode = "before", times = 1): void {
    this.failures.set.push({ predicate, mode, remaining: times })
  }

  failNextGet(predicate: Failure["predicate"], mode: FailureMode = "before", times = 1): void {
    this.failures.get.push({ predicate, mode, remaining: times })
  }

  failNextRemove(predicate: Failure["predicate"], mode: FailureMode = "before", times = 1): void {
    this.failures.remove.push({ predicate, mode, remaining: times })
  }

  clearFailures(): void {
    this.failures = { set: [], get: [], remove: [], scan: [] }
  }

  private takeFailure(kind: "set" | "get" | "remove" | "scan", key: string, value?: any): Failure | null {
    const list = this.failures[kind]
    const call = this.calls[kind]
    const index = list.findIndex((item) => item.remaining > 0 && item.predicate(key, value, call))
    if (index < 0) return null
    const failure = list[index]
    failure.remaining -= 1
    return failure
  }

  private clone<T>(value: T): T {
    if (value === undefined) return value
    return JSON.parse(JSON.stringify(value))
  }

  async get(key: string): Promise<unknown | undefined> {
    this.calls.get += 1
    const failure = this.takeFailure("get", key)
    if (failure && failure.mode === "before") throw new Error(`injected get failure for ${key}`)
    const value = this.store.has(key) ? this.clone(this.store.get(key)) : undefined
    if (failure && failure.mode === "after") throw new Error(`injected get failure after read for ${key}`)
    return value
  }

  async set(key: string, value: unknown): Promise<void> {
    this.calls.set += 1
    const failure = this.takeFailure("set", key, value)
    if (failure && failure.mode === "before") throw new Error(`injected set failure for ${key}`)
    this.store.set(key, this.clone(value))
    if (failure && failure.mode === "after") throw new Error(`injected set failure after write for ${key}`)
  }

  async remove(key: string): Promise<void> {
    this.calls.remove += 1
    const failure = this.takeFailure("remove", key)
    if (failure && failure.mode === "before") throw new Error(`injected remove failure for ${key}`)
    this.store.delete(key)
    if (failure && failure.mode === "after") throw new Error(`injected remove failure after delete for ${key}`)
  }

  async scan(options: JournalStorageScanOptions): Promise<JournalStorageScanResult> {
    this.calls.scan += 1
    this.scanPrefixes.push(options.prefix)
    const failure = this.takeFailure("scan", options.prefix)
    if (failure && failure.mode === "before") throw new Error(`injected scan failure for ${options.prefix}`)
    const keys = [...this.store.keys()].filter((key) => key.startsWith(options.prefix || "")).sort()
    let start = 0
    if (options.after) {
      const index = keys.indexOf(options.after)
      start = index >= 0 ? index + 1 : 0
    }
    const limit = options.limit && options.limit > 0 ? Math.min(options.limit, this.pageSize) : this.pageSize
    const page = keys.slice(start, start + limit)
    const entries: JournalStorageEntry[] = page.map((key) => ({ key, value: this.clone(this.store.get(key)) }))
    if (this.reversePages) entries.reverse()
    const next = start + page.length < keys.length ? page[page.length - 1] : undefined
    return { entries, next }
  }

  keys(prefix = ""): string[] {
    return [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort()
  }

  resetCalls(): void {
    this.calls = { get: 0, set: 0, remove: 0, scan: 0 }
    this.scanPrefixes = []
  }
}

function makeClock(start = 1_000): () => number {
  let value = start
  return () => {
    value += 1
    return value
  }
}

function makeIds(): (prefix?: string) => string {
  let counter = 0
  return (prefix = "id") => `${prefix}_${++counter}`
}

function makeTeam(id = "ses_team_1", revision = 1, extra: Record<string, any> = {}): TeamSnapshot {
  return {
    schemaVersion: 1,
    id,
    rootSessionID: id,
    directory: "/work",
    title: "Team",
    brief: "Brief",
    acceptanceCriteria: ["ok"],
    template: "standard",
    status: "planning",
    planStatus: "draft",
    tasks: [],
    members: [],
    activity: [],
    metrics: { tasksTotal: 0, createdAt: 1000 },
    notified: {},
    leadOutbox: [],
    messages: [],
    approvals: {},
    revision,
    boardRevision: revision,
    createdAt: 1000,
    updatedAt: 1000,
    ...extra,
  }
}

function makeJournal(storage: MemoryStorage, overrides: Record<string, any> = {}) {
  const warnings: string[] = []
  const journal = new TeamJournal({
    storage,
    now: makeClock(),
    randomId: makeIds(),
    checkpointEvery: 16,
    maxBytes: 0,
    prune: true,
    onWarning: (message) => warnings.push(message),
    ...overrides,
  })
  return { journal, warnings }
}

function activeManifest(storage: MemoryStorage, teamID: string): TeamManifest {
  const raw = storage.store.get(manifestKey(teamID))
  expect(raw).toBeTruthy()
  return JSON.parse(JSON.stringify(raw))
}

function eventKeysFor(storage: MemoryStorage, teamID: string): string[] {
  return storage.keys(eventPrefix(teamID))
}

function checkpointKeysFor(storage: MemoryStorage, teamID: string): string[] {
  return storage.keys(checkpointPrefix(teamID))
}

function readRawEvent(storage: MemoryStorage, teamID: string, incarnation: string, seq: number): TeamEvent {
  const raw = storage.store.get(eventKey(teamID, incarnation, seq))
  expect(raw).toBeTruthy()
  return JSON.parse(JSON.stringify(raw))
}

async function persistRevisions(journal: TeamJournal, teamID: string, from: number, to: number, extra: Record<string, any> = {}) {
  let last: any
  for (let rev = from; rev <= to; rev += 1) {
    last = await journal.persistTeam(makeTeam(teamID, rev, extra), { reason: `rev.${rev}` })
  }
  return last
}

// ---------- 测试 ----------

describe("canonicalization, hashing, sanitize, keys", () => {
  test("canonical JSON sorts object keys, preserves arrays, drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { z: 2, y: undefined, x: [3, undefined, { d: 4, c: 5 }] } })).toBe(
      '{"a":{"x":[3,null,{"c":5,"d":4}],"z":2},"b":1}',
    )
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }))
    expect(hashCanonical({ a: 1, b: 2 })).toBe(hashCanonical({ b: 2, a: 1 }))
    expect(hashCanonical({ a: [1, 2] })).not.toBe(hashCanonical({ a: [2, 1] }))
    expect(hashCanonical({ a: 1 })).toMatch(/^[a-f0-9]{64}$/)
  })

  test("sanitizeTeamSnapshot deep-clones and strips _liveLead*/journal* fields", () => {
    const input = makeTeam("ses:colon", 2, {
      _liveLeadTokens: 12,
      _liveLeadCost: 0.5,
      journalSeq: 9,
      journalMeta: { x: 1 },
      nested: { _liveTemp: true, journalThing: 1, keep: "yes", arr: [{ journalNested: 1, a: 1 }] },
    })
    const sanitized = sanitizeTeamSnapshot(input)
    expect(sanitized.id).toBe("ses:colon")
    expect(sanitized._liveLeadTokens).toBeUndefined()
    expect(sanitized._liveLeadCost).toBeUndefined()
    expect(sanitized.journalSeq).toBeUndefined()
    expect(sanitized.journalMeta).toBeUndefined()
    expect(sanitized.nested).toEqual({ keep: "yes", arr: [{ a: 1 }] })
    expect(sanitized.schemaVersion).toBe(1)
    // 深拷贝，不修改入参
    sanitized.nested.keep = "changed"
    expect(input.nested.keep).toBe("yes")
    expect(() => sanitizeTeamSnapshot({ title: "no id" })).toThrow(JournalError)
    expect(() => sanitizeTeamSnapshot([])).toThrow(JournalError)
  })

  test("stripTelemetryForHash ignores member telemetry but keeps authoritative fields", () => {
    const base = makeTeam("ses_telemetry", 1, {
      members: [{ id: "m1", sessionID: "s1", status: "running", tokens: 10, cost: 0.1, lastSeenAt: 100, promptedAt: 100, promptAttempts: 1, idleSince: 100 }],
    })
    const changed = makeTeam("ses_telemetry", 1, {
      members: [{ id: "m1", sessionID: "s1", status: "running", tokens: 99, cost: 9.9, lastSeenAt: 999, promptedAt: 999, promptAttempts: 5, idleSince: 999 }],
    })
    expect(hashCanonical(stripTelemetryForHash(base))).toBe(hashCanonical(stripTelemetryForHash(changed)))
    const statusChanged = makeTeam("ses_telemetry", 1, {
      members: [{ id: "m1", sessionID: "s1", status: "done", tokens: 99, cost: 9.9 }],
    })
    expect(hashCanonical(stripTelemetryForHash(base))).not.toBe(hashCanonical(stripTelemetryForHash(statusChanged)))
  })

  test("key formats encode teamID and zero-pad seq", () => {
    const teamID = "ses:root:1"
    expect(teamProjectionKey(teamID)).toBe("team:ses:root:1")
    expect(encodeTeamID(teamID)).toBe("ses%3Aroot%3A1")
    expect(manifestKey(teamID)).toBe("team-stream:ses%3Aroot%3A1")
    expect(formatSeq(1)).toBe("0000000001")
    expect(eventKey(teamID, "inc_1", 7)).toBe("team-event:ses%3Aroot%3A1:inc_1:0000000007")
    expect(checkpointKey(teamID, "inc_1", 7)).toBe("team-ckpt:ses%3Aroot%3A1:inc_1:0000000007")
    expect(eventPrefix(teamID)).toBe("team-event:ses%3Aroot%3A1:")
    expect(checkpointPrefix(teamID, "inc_1")).toBe("team-ckpt:ses%3Aroot%3A1:inc_1:")
    // 新前缀不能进入 engine 的 team: 扫描
    expect(manifestKey(teamID).startsWith("team:")).toBe(false)
    expect(eventKey(teamID, "inc_1", 1).startsWith("team:")).toBe(false)
    expect(checkpointKey(teamID, "inc_1", 1).startsWith("team:")).toBe(false)
  })
})

describe("persist/load/restart/projection", () => {
  test("persist creates baseline event/checkpoint/manifest and v1-shaped projection", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    const team = makeTeam("ses_basic", 1, {
      _liveLeadTokens: 7,
      _liveLeadCost: 0.3,
      journalSeq: 5,
      members: [{ id: "m1", sessionID: "s1", status: "running", tokens: 10, cost: 0.1 }],
    })
    const result = await journal.persistTeam(team, { reason: "team.created" })
    expect(result.ok).toBe(true)
    expect(result.seq).toBe(1)
    expect(result.checkpointSeq).toBe(1)
    expect(result.eventID).toMatch(/^evt_[a-f0-9]{24}$/)
    expect(result.telemetryOnly).toBe(false)

    const projection = storage.store.get(teamProjectionKey("ses_basic"))
    expect(projection.id).toBe("ses_basic")
    expect(projection.schemaVersion).toBe(1)
    expect(projection._liveLeadTokens).toBeUndefined()
    expect(projection._liveLeadCost).toBeUndefined()
    expect(projection.journalSeq).toBeUndefined()
    expect(Object.keys(projection).some((key) => key.startsWith("journal"))).toBe(false)
    expect(projection.members[0].tokens).toBe(10)

    const manifest = activeManifest(storage, "ses_basic")
    expect(manifest.state).toBe("active")
    expect(manifest.lastSeq).toBe(1)
    expect(manifest.checkpointSeq).toBe(1)
    expect(manifest.lastEventHash).toMatch(/^[a-f0-9]{64}$/)
    expect(eventKeysFor(storage, "ses_basic").length).toBe(1)
    expect(checkpointKeysFor(storage, "ses_basic").length).toBe(1)

    const loaded = await journal.loadTeams()
    expect(loaded.teams.map((t) => t.id)).toEqual(["ses_basic"])
    expect(loaded.teams[0].title).toBe("Team")
    expect(loaded.teams[0].members[0].tokens).toBe(10)
    expect(loaded.diagnostics).toEqual([])
    expect(loaded.degradedTeamIDs).toEqual([])
    expect(loaded.legacyTeamIDs).toEqual([])
  })

  test("loadTeams normal path scans only projections and manifests, not events/checkpoints", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await persistRevisions(journal, "ses_scan", 1, 5)
    storage.resetCalls()
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(storage.scanPrefixes).toEqual(["team:", "team-stream:"])
    expect(storage.scanPrefixes.some((prefix) => prefix.startsWith("team-event:") || prefix.startsWith("team-ckpt:"))).toBe(false)
  })

  test("restart/new journal instance continues sequence from storage", async () => {
    const storage = new MemoryStorage()
    const { journal: j1 } = makeJournal(storage)
    await j1.persistTeam(makeTeam("ses_restart", 1), { reason: "created" })
    const { journal: j2 } = makeJournal(storage)
    const r2 = await j2.persistTeam(makeTeam("ses_restart", 2, { title: "T2" }), { reason: "renamed" })
    expect(r2.seq).toBe(2)
    const { journal: j3 } = makeJournal(storage)
    const loaded = await j3.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].title).toBe("T2")
    expect(loaded.teams[0].revision).toBe(2)
    const r3 = await j3.persistTeam(makeTeam("ses_restart", 3, { title: "T3" }), { reason: "renamed2" })
    expect(r3.seq).toBe(3)
    expect((await j3.verifyTeam("ses_restart")).ok).toBe(true)
  })

  test("telemetry-only writes update projection without event unless recordTelemetry:true", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2 })
    const member = { id: "m1", sessionID: "s1", status: "running", tokens: 10, cost: 0.1, lastSeenAt: 100 }
    const r1 = await journal.persistTeam(makeTeam("ses_tele", 1, { members: [member] }), { reason: "created" })
    expect(r1.seq).toBe(1)

    const tele = makeTeam("ses_tele", 1, { members: [{ ...member, tokens: 50, cost: 0.5, lastSeenAt: 200 }] })
    const r2 = await journal.persistTeam(tele, { reason: "reconcile.tokens" })
    expect(r2.seq).toBe(1)
    expect(r2.telemetryOnly).toBe(true)
    expect(r2.changed).toBe(true)
    expect(storage.store.get(teamProjectionKey("ses_tele")).members[0].tokens).toBe(50)
    expect(eventKeysFor(storage, "ses_tele").length).toBe(1)

    const r3 = await journal.persistTeam(tele, { reason: "reconcile.tokens", recordTelemetry: true })
    expect(r3.seq).toBe(2)
    expect(r3.telemetryOnly).toBe(false)
    expect(eventKeysFor(storage, "ses_tele").length).toBe(2)

    // 完全相同的快照且不强制记录：无写入、无事件
    const r4 = await journal.persistTeam(tele, { reason: "noop" })
    expect(r4.seq).toBe(2)
    expect(r4.telemetryOnly).toBe(true)
    expect(r4.changed).toBe(false)
    expect((await journal.verifyTeam("ses_tele")).ok).toBe(true)
  })

  test("rejects snapshot revision regression", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_rev", 3), { reason: "created" })
    await expect(journal.persistTeam(makeTeam("ses_rev", 2, { title: "stale" }), { reason: "stale" })).rejects.toMatchObject({ code: "stale_revision" })
    expect((await journal.loadTeams()).teams[0].revision).toBe(3)
  })
})

describe("checkpoint policy, retention and pruning", () => {
  test("checkpoint every N events and prune only after two valid checkpoints", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 3, prune: true })
    await journal.persistTeam(makeTeam("ses_ckpt", 1), { reason: "created" }) // seq1 ckpt1
    await journal.persistTeam(makeTeam("ses_ckpt", 2), { reason: "r2" }) // seq2
    await journal.persistTeam(makeTeam("ses_ckpt", 3), { reason: "r3" }) // seq3
    let ckpts = checkpointKeysFor(storage, "ses_ckpt")
    expect(ckpts.length).toBe(1) // 仅 baseline checkpoint 时不裁剪
    expect(eventKeysFor(storage, "ses_ckpt").length).toBe(3)

    const r4 = await journal.persistTeam(makeTeam("ses_ckpt", 4), { reason: "r4" }) // seq4 -> 距 ckpt1 3 个事件
    expect(r4.checkpointCreated).toBe(true)
    expect(r4.checkpointSeq).toBe(4)
    ckpts = checkpointKeysFor(storage, "ses_ckpt")
    expect(ckpts.length).toBe(2)
    expect(ckpts.some((key) => key.endsWith(":0000000001"))).toBe(true)
    expect(ckpts.some((key) => key.endsWith(":0000000004"))).toBe(true)
    // 保留两份 checkpoint 后，才删除 <= olderCheckpoint(1) 的事件
    expect(eventKeysFor(storage, "ses_ckpt").some((key) => key.endsWith(":0000000001"))).toBe(false)
    expect(eventKeysFor(storage, "ses_ckpt").length).toBe(3) // 2,3,4
    expect(r4.prunedEvents).toBe(1)

    await journal.persistTeam(makeTeam("ses_ckpt", 5), { reason: "r5" })
    await journal.persistTeam(makeTeam("ses_ckpt", 6), { reason: "r6" })
    const r7 = await journal.persistTeam(makeTeam("ses_ckpt", 7), { reason: "r7" }) // seq7 -> 距 ckpt4 3 个事件
    expect(r7.checkpointCreated).toBe(true)
    expect(r7.checkpointSeq).toBe(7)
    ckpts = checkpointKeysFor(storage, "ses_ckpt")
    expect(ckpts.length).toBe(2)
    expect(ckpts.some((key) => key.endsWith(":0000000004"))).toBe(true)
    expect(ckpts.some((key) => key.endsWith(":0000000007"))).toBe(true)
    expect(ckpts.some((key) => key.endsWith(":0000000001"))).toBe(false)
    // olderCheckpoint=4 -> 删除 seq<=4 的事件，保留 5,6,7
    const evs = eventKeysFor(storage, "ses_ckpt")
    expect(evs.length).toBe(3)
    expect(evs.every((key) => Number(key.slice(-10)) >= 5)).toBe(true)
    expect((await journal.verifyTeam("ses_ckpt")).ok).toBe(true)
  })

  test("prune:false keeps all events while still writing checkpoints", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: false })
    await journal.persistTeam(makeTeam("ses_noprune", 1), { reason: "created" })
    await journal.persistTeam(makeTeam("ses_noprune", 2), { reason: "r2" })
    const r3 = await journal.persistTeam(makeTeam("ses_noprune", 3), { reason: "r3" })
    expect(r3.checkpointCreated).toBe(true)
    expect(r3.prunedEvents).toBe(0)
    expect(checkpointKeysFor(storage, "ses_noprune").length).toBe(2)
    expect(eventKeysFor(storage, "ses_noprune").length).toBe(3)
  })

  test("maxBytes threshold triggers checkpoint", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 1000, maxBytes: 1, prune: true })
    const r1 = await journal.persistTeam(makeTeam("ses_bytes", 1), { reason: "created" })
    expect(r1.checkpointSeq).toBe(1)
    const r2 = await journal.persistTeam(makeTeam("ses_bytes", 2), { reason: "r2" })
    expect(r2.checkpointCreated).toBe(true)
    expect(r2.checkpointSeq).toBe(2)
    expect(checkpointKeysFor(storage, "ses_bytes").length).toBe(2)
  })
})

describe("verify/rebuild, checkpoint fallback, corruption and allowDataLoss", () => {
  test("verify reports corrupt checkpoint while rebuild falls back to older checkpoint + events", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_fallback", 1, 5)
    // checkpoints: 1,3,5; prune 后保留 3,5；events 4,5
    let ckpts = checkpointKeysFor(storage, "ses_fallback")
    expect(ckpts.length).toBe(2)
    const latestKey = ckpts[ckpts.length - 1]
    expect(latestKey.endsWith(":0000000005")).toBe(true)
    storage.store.set(latestKey, { ...storage.store.get(latestKey), team: { ...storage.store.get(latestKey).team, title: "corrupted" } })

    const verified = await journal.verifyTeam("ses_fallback")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.base?.kind).toBe("checkpoint")
    expect(verified.base?.seq).toBe(3)
    expect(verified.issues.some((issue) => issue.code === "checkpoint_invalid" && issue.severity === "error")).toBe(true)
    expect(verified.team?.revision).toBe(5)

    // rebuild 仍可回退旧 checkpoint 恢复 head；损坏 checkpoint 仍保留，verify 继续报告。
    const rebuilt = await journal.rebuildTeam("ses_fallback")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team?.revision).toBe(5)
    expect(rebuilt.issues.some((issue) => issue.code === "checkpoint_invalid")).toBe(true)
    expect(checkpointKeysFor(storage, "ses_fallback").length).toBe(2)
    expect((await journal.verifyTeam("ses_fallback")).ok).toBe(false)
  })

  test("missing projection: verify fails, rebuild restores without data loss, loadTeams quarantines", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await persistRevisions(journal, "ses_proj", 1, 3)
    storage.store.delete(teamProjectionKey("ses_proj"))

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.degradedTeamIDs).toContain("ses_proj")
    expect(loaded.diagnostics.some((d) => d.code === "projection_missing")).toBe(true)

    const verified = await journal.verifyTeam("ses_proj")
    expect(verified.ok).toBe(false)
    expect(verified.projectionMatches).toBe(false)

    const rebuilt = await journal.rebuildTeam("ses_proj")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.rebuilt).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team?.revision).toBe(3)
    expect((await journal.verifyTeam("ses_proj")).ok).toBe(true)
    expect((await journal.loadTeams()).teams.length).toBe(1)
  })

  test("corrupt event: degraded does not overwrite projection; allowDataLoss bumps revision and recovers", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 100, prune: true })
    await persistRevisions(journal, "ses_corrupt", 1, 5)
    const manifestBefore = activeManifest(storage, "ses_corrupt")
    const projectionBefore = canonicalJson(storage.store.get(teamProjectionKey("ses_corrupt")))
    const event4Key = eventKey("ses_corrupt", manifestBefore.incarnation!, 4)
    const event4 = JSON.parse(JSON.stringify(storage.store.get(event4Key)))
    event4.payload.team.title = "tampered"
    storage.store.set(event4Key, event4)

    const verified = await journal.verifyTeam("ses_corrupt")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.throughSeq).toBe(3)
    expect(verified.issues.some((issue) => issue.code === "event_corrupt")).toBe(true)

    const noLoss = await journal.rebuildTeam("ses_corrupt")
    expect(noLoss.ok).toBe(false)
    expect(noLoss.degraded).toBe(true)
    expect(noLoss.dataLoss).toBe(false)
    expect(canonicalJson(storage.store.get(teamProjectionKey("ses_corrupt")))).toBe(projectionBefore)
    expect(activeManifest(storage, "ses_corrupt").state).toBe("active")
    expect(storage.store.get(event4Key).payload.team.title).toBe("tampered")

    const withLoss = await journal.rebuildTeam("ses_corrupt", { allowDataLoss: true })
    expect(withLoss.ok).toBe(true)
    expect(withLoss.dataLoss).toBe(true)
    expect(withLoss.revision).toBeGreaterThanOrEqual(manifestBefore.revisionHighWater + 1)
    expect(withLoss.revision).toBe(6)
    expect(withLoss.seq).toBe(4)
    expect(withLoss.diagnostic?.code).toBe("team_rebuilt_data_loss")
    expect(withLoss.team?.revision).toBe(6)
    expect(storage.store.get(teamProjectionKey("ses_corrupt")).revision).toBe(6)
    // 旧的损坏/冲突尾部事件已清理，新恢复事件 seq=4 存在
    expect(storage.store.has(eventKey("ses_corrupt", manifestBefore.incarnation!, 5))).toBe(false)
    const recovered = await journal.verifyTeam("ses_corrupt")
    expect(recovered.ok).toBe(true)
    expect(recovered.team?.revision).toBe(6)
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].revision).toBe(6)
  })

  test("missing event gap with corrupt projection can rebuild with allowDataLoss from last checkpoint", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 100, prune: true })
    await persistRevisions(journal, "ses_gap", 1, 5) // 仅 baseline checkpoint1；events 1..5 全保留
    const manifestBefore = activeManifest(storage, "ses_gap")
    const inc = manifestBefore.incarnation!
    storage.store.delete(eventKey("ses_gap", inc, 4))
    storage.store.set(teamProjectionKey("ses_gap"), "not-json-object")

    const noLoss = await journal.rebuildTeam("ses_gap")
    expect(noLoss.ok).toBe(false)
    expect(noLoss.degraded).toBe(true)
    expect(noLoss.seq).toBe(3)
    // 投影损坏但未被覆盖
    expect(storage.store.get(teamProjectionKey("ses_gap"))).toBe("not-json-object")

    const withLoss = await journal.rebuildTeam("ses_gap", { allowDataLoss: true })
    expect(withLoss.ok).toBe(true)
    expect(withLoss.dataLoss).toBe(true)
    expect(withLoss.revision).toBe(manifestBefore.revisionHighWater + 1)
    expect(withLoss.team?.revision).toBe(manifestBefore.revisionHighWater + 1)
    expect(withLoss.seq).toBe(4) // 从 checkpoint 1 + 事件 2,3 重放到 seq3，再写恢复事件 seq4
    expect((await journal.verifyTeam("ses_gap")).ok).toBe(true)
  })

  test("old checkpoint schema version is reported invalid; events remain usable via rebuild", async () => {
    const storage = new MemoryStorage()
    const { journal: oldJournal } = makeJournal(storage, { checkpointEvery: 2, prune: false, checkpointSchemaVersion: 1 })
    await persistRevisions(oldJournal, "ses_schema", 1, 3)
    expect(checkpointKeysFor(storage, "ses_schema").length).toBe(2)

    const { journal: newJournal } = makeJournal(storage, { checkpointEvery: 2, prune: false })
    const verified = await newJournal.verifyTeam("ses_schema")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.base?.kind).toBe("genesis")
    expect(verified.issues.some((issue) => issue.code === "checkpoint_invalid" && issue.severity === "error")).toBe(true)
    const rebuilt = await newJournal.rebuildTeam("ses_schema")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.team?.revision).toBe(3)
    expect(rebuilt.issues.some((issue) => issue.code === "checkpoint_invalid")).toBe(true)
    expect(checkpointKeysFor(storage, "ses_schema").length).toBe(2)
    expect((await newJournal.verifyTeam("ses_schema")).ok).toBe(false)
  })
})

describe("pending recovery and failure injection", () => {
  test("pending manifest write failure leaves no event and retry succeeds", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_pending", 1), { reason: "created" })
    storage.failNextSet((key, value) => key === manifestKey("ses_pending") && value?.state === "appending", "before")
    await expect(journal.persistTeam(makeTeam("ses_pending", 2), { reason: "r2" })).rejects.toMatchObject({ code: "manifest_write_failed" })
    expect(eventKeysFor(storage, "ses_pending").length).toBe(1)
    expect(activeManifest(storage, "ses_pending").state).toBe("active")
    expect(activeManifest(storage, "ses_pending").lastSeq).toBe(1)
    const retry = await journal.persistTeam(makeTeam("ses_pending", 2), { reason: "r2" })
    expect(retry.seq).toBe(2)
  })

  test("event write failure before write: pending manifest is cleared on loadTeams", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_eventfail", 1), { reason: "created" })
    storage.failNextSet((key) => key.startsWith(eventPrefix("ses_eventfail")), "before")
    await expect(journal.persistTeam(makeTeam("ses_eventfail", 2), { reason: "r2" })).rejects.toMatchObject({ code: "event_write_failed" })
    expect(activeManifest(storage, "ses_eventfail").state).toBe("appending")
    expect(eventKeysFor(storage, "ses_eventfail").length).toBe(1)

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].revision).toBe(1)
    expect(activeManifest(storage, "ses_eventfail").state).toBe("active")
    expect(activeManifest(storage, "ses_eventfail").lastSeq).toBe(1)
    const retry = await journal.persistTeam(makeTeam("ses_eventfail", 2), { reason: "r2" })
    expect(retry.seq).toBe(2)
  })

  test("event write throws after writing: readback treats it as committed", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_eventafter", 1), { reason: "created" })
    storage.failNextSet((key) => key.startsWith(eventPrefix("ses_eventafter")), "after")
    const result = await journal.persistTeam(makeTeam("ses_eventafter", 2), { reason: "r2" })
    expect(result.seq).toBe(2)
    expect(activeManifest(storage, "ses_eventafter").lastSeq).toBe(2)
    expect((await journal.verifyTeam("ses_eventafter")).ok).toBe(true)
  })

  test("projection write failure leaves pending; loadTeams completes from event even if projection missing", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_projfail", 1), { reason: "created" })
    storage.failNextSet((key) => key === teamProjectionKey("ses_projfail"), "before")
    await expect(journal.persistTeam(makeTeam("ses_projfail", 2, { title: "New" }), { reason: "r2" })).rejects.toMatchObject({ code: "projection_write_failed" })
    expect(activeManifest(storage, "ses_projfail").state).toBe("appending")
    expect(eventKeysFor(storage, "ses_projfail").length).toBe(2)
    // 投影仍是旧状态
    expect(storage.store.get(teamProjectionKey("ses_projfail")).revision).toBe(1)

    // 再模拟投影 key 丢失
    storage.store.delete(teamProjectionKey("ses_projfail"))
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].title).toBe("New")
    expect(loaded.teams[0].revision).toBe(2)
    expect(loaded.diagnostics.some((d) => d.code === "pending_recovered")).toBe(true)
    expect(activeManifest(storage, "ses_projfail").state).toBe("active")
    expect(activeManifest(storage, "ses_projfail").lastSeq).toBe(2)
    expect((await journal.verifyTeam("ses_projfail")).ok).toBe(true)
  })

  test("active manifest write failure leaves pending; loadTeams completes recovery", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_activefail", 1), { reason: "created" })
    storage.failNextSet((key, value) => key === manifestKey("ses_activefail") && value?.state === "active", "before")
    await expect(journal.persistTeam(makeTeam("ses_activefail", 2, { title: "New2" }), { reason: "r2" })).rejects.toMatchObject({ code: "manifest_write_failed" })
    expect(activeManifest(storage, "ses_activefail").state).toBe("appending")
    // 投影已写入新状态
    expect(storage.store.get(teamProjectionKey("ses_activefail")).title).toBe("New2")

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].title).toBe("New2")
    expect(activeManifest(storage, "ses_activefail").state).toBe("active")
    expect(activeManifest(storage, "ses_activefail").lastSeq).toBe(2)
  })

  test("checkpoint write failure does not prune events; next checkpoint can prune safely", async () => {
    const storage = new MemoryStorage()
    const { journal, warnings } = makeJournal(storage, { checkpointEvery: 1, prune: true })
    await journal.persistTeam(makeTeam("ses_ckfail", 1), { reason: "created" }) // ckpt1
    storage.failNextSet((key) => key.startsWith(checkpointPrefix("ses_ckfail")), "before")
    const r2 = await journal.persistTeam(makeTeam("ses_ckfail", 2), { reason: "r2" })
    expect(r2.ok).toBe(true)
    expect(r2.checkpointCreated).toBe(false)
    expect(r2.checkpointSeq).toBe(1)
    expect(r2.warnings.some((w) => w.includes("checkpoint not written"))).toBe(true)
    expect(warnings.some((w) => w.includes("checkpoint not written"))).toBe(true)
    expect(r2.prunedEvents).toBe(0)
    // checkpoint 失败，因此 event1 仍在（未裁剪）
    expect(eventKeysFor(storage, "ses_ckfail").some((key) => key.endsWith(":0000000001"))).toBe(true)
    expect(activeManifest(storage, "ses_ckfail").checkpointSeq).toBe(1)

    const r3 = await journal.persistTeam(makeTeam("ses_ckfail", 3), { reason: "r3" })
    expect(r3.checkpointCreated).toBe(true)
    expect(r3.checkpointSeq).toBe(3)
    expect(checkpointKeysFor(storage, "ses_ckfail").some((key) => key.endsWith(":0000000003"))).toBe(true)
    // 新 checkpoint 成功且 active manifest 落盘后才裁剪：checkpoints [3,1] -> 删除 seq<=1
    expect(eventKeysFor(storage, "ses_ckfail").some((key) => key.endsWith(":0000000001"))).toBe(false)
    expect((await journal.verifyTeam("ses_ckfail")).ok).toBe(true)
  })

  test("pending event hash mismatch marks degraded and never overwrites corrupt event", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_conflict", 1), { reason: "created" })
    storage.failNextSet((key) => key === teamProjectionKey("ses_conflict"), "before")
    await expect(journal.persistTeam(makeTeam("ses_conflict", 2), { reason: "r2" })).rejects.toMatchObject({ code: "projection_write_failed" })
    const manifest = activeManifest(storage, "ses_conflict")
    expect(manifest.state).toBe("appending")
    const inc = manifest.incarnation!
    const pending = manifest.pending!
    const prevEvent = readRawEvent(storage, "ses_conflict", inc, 1)
    const conflicting = createTeamEvent({
      teamID: "ses_conflict",
      incarnation: inc,
      seq: 2,
      type: "team.snapshot",
      reason: "conflicting",
      revision: 2,
      boardRevision: 2,
      recordedAt: 999999,
      prevHash: prevEvent.hash,
      payload: { kind: "team.snapshot", team: makeTeam("ses_conflict", 2, { title: "Conflicting" }) },
    })
    const key2 = eventKey("ses_conflict", inc, 2)
    storage.store.set(key2, conflicting)
    const before = canonicalJson(storage.store.get(key2))

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.degradedTeamIDs).toContain("ses_conflict")
    expect(loaded.diagnostics.some((d) => d.code === "pending_event_corrupt")).toBe(true)
    expect(activeManifest(storage, "ses_conflict").state).toBe("degraded")
    expect(canonicalJson(storage.store.get(key2))).toBe(before)
    await expect(journal.persistTeam(makeTeam("ses_conflict", 3), { reason: "r3" })).rejects.toMatchObject({ code: "team_degraded" })
    // 显式 allowDataLoss 可恢复
    const rebuilt = await journal.rebuildTeam("ses_conflict", { allowDataLoss: true })
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.dataLoss).toBe(true)
  })

  test("idempotent retry after active-manifest failure does not append a second event", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_idem", 1), { reason: "created" })
    storage.failNextSet((key, value) => key === manifestKey("ses_idem") && value?.state === "active", "before")
    const team2 = makeTeam("ses_idem", 2, { title: "Idem" })
    await expect(journal.persistTeam(team2, { reason: "r2" })).rejects.toMatchObject({ code: "manifest_write_failed" })
    const retry = await journal.persistTeam(team2, { reason: "r2" })
    expect(retry.seq).toBe(2)
    expect(retry.telemetryOnly).toBe(true) // recovery completed seq2，快照相同，不重复追加
    expect(eventKeysFor(storage, "ses_idem").length).toBe(2)
    expect((await journal.verifyTeam("ses_idem")).ok).toBe(true)
  })

  test("conflicting event at next seq throws event_conflict before pending manifest; allowDataLoss resolves extra key", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_seqconflict", 1), { reason: "created" })
    const manifest = activeManifest(storage, "ses_seqconflict")
    const inc = manifest.incarnation!
    const ev1 = readRawEvent(storage, "ses_seqconflict", inc, 1)
    const conflicting = createTeamEvent({
      teamID: "ses_seqconflict",
      incarnation: inc,
      seq: 2,
      type: "team.snapshot",
      reason: "other",
      revision: 2,
      boardRevision: 2,
      recordedAt: 123456,
      prevHash: ev1.hash,
      payload: { kind: "team.snapshot", team: makeTeam("ses_seqconflict", 2, { title: "Other" }) },
    })
    storage.store.set(eventKey("ses_seqconflict", inc, 2), conflicting)

    await expect(journal.persistTeam(makeTeam("ses_seqconflict", 2, { title: "Mine" }), { reason: "mine" })).rejects.toMatchObject({ code: "event_conflict" })
    // 冲突在写 pending manifest 之前被拒绝：manifest 仍是 active，未留下 pending
    const after = activeManifest(storage, "ses_seqconflict")
    expect(after.state).toBe("active")
    expect(after.lastSeq).toBe(1)
    expect(after.pending).toBeUndefined()
    expect(storage.store.get(teamProjectionKey("ses_seqconflict")).revision).toBe(1)
    expect(storage.store.get(eventKey("ses_seqconflict", inc, 2)).reason).toBe("other")

    const verified = await journal.verifyTeam("ses_seqconflict")
    expect(verified.ok).toBe(false)
    expect(verified.issues.some((issue) => issue.code === "extra_events_beyond_head")).toBe(true)

    const noLoss = await journal.rebuildTeam("ses_seqconflict")
    expect(noLoss.ok).toBe(false)
    expect(storage.store.has(eventKey("ses_seqconflict", inc, 2))).toBe(true)

    const withLoss = await journal.rebuildTeam("ses_seqconflict", { allowDataLoss: true })
    expect(withLoss.ok).toBe(true)
    expect(withLoss.dataLoss).toBe(true)
    expect(withLoss.seq).toBe(2)
    expect(withLoss.revision).toBe(2)
    expect((await journal.verifyTeam("ses_seqconflict")).ok).toBe(true)
  })
})

describe("v1 legacy migration and old-version writes", () => {
  test("ensureLegacyTeam migrates v1 projection to baseline seq1, keeps projection shape, and is idempotent", async () => {
    const storage = new MemoryStorage()
    const legacy = makeTeam("ses_legacy", 4, { title: "Legacy", _liveLeadTokens: 3 })
    storage.store.set(teamProjectionKey("ses_legacy"), JSON.parse(JSON.stringify(legacy)))
    const { journal } = makeJournal(storage)

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.legacyTeamIDs).toEqual(["ses_legacy"])
    expect(loaded.diagnostics.some((d) => d.code === "legacy_unmigrated")).toBe(true)
    expect(storage.store.has(manifestKey("ses_legacy"))).toBe(false)

    const migrated = await journal.ensureLegacyTeam(legacy)
    expect(migrated.ok).toBe(true)
    expect(migrated.migrated).toBe(true)
    expect(migrated.seq).toBe(1)
    expect(migrated.checkpointSeq).toBe(1)
    expect(eventKeysFor(storage, "ses_legacy").length).toBe(1)
    expect(checkpointKeysFor(storage, "ses_legacy").length).toBe(1)
    const projection = storage.store.get(teamProjectionKey("ses_legacy"))
    expect(projection.title).toBe("Legacy")
    expect(projection.revision).toBe(4)
    expect(projection.schemaVersion).toBe(1)
    expect(projection._liveLeadTokens).toBeUndefined()
    expect(projection.journalSeq).toBeUndefined()
    const manifest = activeManifest(storage, "ses_legacy")
    expect(manifest.state).toBe("active")
    expect(manifest.lastSeq).toBe(1)
    const ev = readRawEvent(storage, "ses_legacy", manifest.incarnation!, 1)
    expect(ev.type).toBe("team.migrated")
    expect(ev.payload.kind).toBe("team.migrated")

    const again = await journal.ensureLegacyTeam(legacy)
    expect(again.ok).toBe(true)
    expect(again.already).toBe(true)
    expect(again.seq).toBe(1)
    expect(eventKeysFor(storage, "ses_legacy").length).toBe(1)

    const loaded2 = await journal.loadTeams()
    expect(loaded2.teams.length).toBe(1)
    expect(loaded2.legacyTeamIDs).toEqual([])
    expect((await journal.verifyTeam("ses_legacy")).ok).toBe(true)
  })

  test("ensureLegacyTeams migrates multiple teams", async () => {
    const storage = new MemoryStorage()
    storage.store.set(teamProjectionKey("ses_a"), makeTeam("ses_a", 1))
    storage.store.set(teamProjectionKey("ses_b"), makeTeam("ses_b", 2, { title: "B" }))
    const { journal } = makeJournal(storage)
    const results = await journal.ensureLegacyTeams([makeTeam("ses_a", 1), makeTeam("ses_b", 2, { title: "B" })])
    expect(results.length).toBe(2)
    expect(results.every((r) => r.ok && r.migrated)).toBe(true)
    expect((await journal.loadTeams()).teams.map((t) => t.id)).toEqual(["ses_a", "ses_b"])
  })

  test("active manifest + missing projection is quarantined, not auto-resurrected by ensure/load; explicit rebuild works", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_missingproj", 1), { reason: "created" })
    storage.store.delete(teamProjectionKey("ses_missingproj"))

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.degradedTeamIDs).toContain("ses_missingproj")
    expect(storage.store.has(teamProjectionKey("ses_missingproj"))).toBe(false)

    const ensured = await journal.ensureLegacyTeam(makeTeam("ses_missingproj", 1))
    expect(ensured.ok).toBe(false)
    expect(ensured.quarantined).toBe(true)
    expect(storage.store.has(teamProjectionKey("ses_missingproj"))).toBe(false)

    const rebuilt = await journal.rebuildTeam("ses_missingproj")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.team?.id).toBe("ses_missingproj")
    expect(storage.store.has(teamProjectionKey("ses_missingproj"))).toBe(true)
  })

  test("old-version projection write (newer revision) is detected and adopted as team.adopted event", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_old", 1), { reason: "created" })
    const oldWriter = makeTeam("ses_old", 2, { title: "Changed by old plugin", updatedAt: 999999 })
    storage.store.set(teamProjectionKey("ses_old"), oldWriter)

    const inspected = await journal.inspectTeam("ses_old")
    expect(inspected.projectionMatches).toBe(false)
    expect(inspected.degraded).toBe(false)
    expect(inspected.diagnostic?.code).toBe("external_projection_change")

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].title).toBe("Changed by old plugin")
    expect(loaded.diagnostics.some((d) => d.code === "external_projection_change")).toBe(true)
    // loadTeams 不覆盖外部写入
    expect(storage.store.get(teamProjectionKey("ses_old")).title).toBe("Changed by old plugin")

    const ensured = await journal.ensureLegacyTeam(oldWriter)
    expect(ensured.ok).toBe(true)
    expect(ensured.adopted).toBe(true)
    expect(ensured.seq).toBe(2)
    const manifest = activeManifest(storage, "ses_old")
    expect(manifest.lastSeq).toBe(2)
    const ev2 = readRawEvent(storage, "ses_old", manifest.incarnation!, 2)
    expect(ev2.type).toBe("team.adopted")
    expect(ev2.reason).toBe("team.adopted.legacy")
    expect(ev2.payload.kind).toBe("team.adopted")
    expect((await journal.verifyTeam("ses_old")).ok).toBe(true)
    expect((await journal.loadTeams()).teams[0].title).toBe("Changed by old plugin")
  })

  test("old-version bypass telemetry-only write is accepted as cache drift without rebuild", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_drift", 1, { members: [{ id: "m1", tokens: 1 }] }), { reason: "created" })
    const drift = makeTeam("ses_drift", 1, { members: [{ id: "m1", tokens: 999 }] })
    storage.store.set(teamProjectionKey("ses_drift"), drift)

    const ensured = await journal.ensureLegacyTeam(drift)
    expect(ensured.ok).toBe(true)
    expect(ensured.rebuilt).toBeUndefined()
    expect(ensured.already).toBe(true)
    expect(storage.store.get(teamProjectionKey("ses_drift")).members[0].tokens).toBe(999)
    expect(activeManifest(storage, "ses_drift").lastSeq).toBe(1)
    expect((await journal.verifyTeam("ses_drift")).ok).toBe(true)
  })

  test("old-version bypass authoritative write without revision bump is rebuilt from journal", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_drift_auth", 1, { title: "Journal Title" }), { reason: "created" })
    const drift = makeTeam("ses_drift_auth", 1, { title: "Old Plugin Drift" })
    storage.store.set(teamProjectionKey("ses_drift_auth"), drift)

    const inspected = await journal.inspectTeam("ses_drift_auth")
    expect(inspected.projectionMatches).toBe(false)
    const ensured = await journal.ensureLegacyTeam(drift)
    expect(ensured.ok).toBe(true)
    expect(ensured.rebuilt).toBe(true)
    expect(storage.store.get(teamProjectionKey("ses_drift_auth")).title).toBe("Journal Title")
    expect(activeManifest(storage, "ses_drift_auth").lastSeq).toBe(1)
    expect((await journal.verifyTeam("ses_drift_auth")).ok).toBe(true)
  })

  test("old-version delete (projection missing) does not resurrect team; explicit rebuild can restore", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_olddelete", 1), { reason: "created" })
    storage.store.delete(teamProjectionKey("ses_olddelete"))
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(storage.store.has(teamProjectionKey("ses_olddelete"))).toBe(false)
    const rebuilt = await journal.rebuildTeam("ses_olddelete")
    expect(rebuilt.ok).toBe(true)
    expect(storage.store.get(teamProjectionKey("ses_olddelete")).id).toBe("ses_olddelete")
  })
})

describe("delete tombstone, cleanup crash recovery and recreate", () => {
  test("deleteTeam writes tombstone, removes all keys, keeps deleted manifest, and recreate uses new incarnation", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_delete", 1, 4)
    const oldManifest = activeManifest(storage, "ses_delete")
    const oldInc = oldManifest.incarnation!
    expect(eventKeysFor(storage, "ses_delete").length).toBeGreaterThan(0)
    expect(checkpointKeysFor(storage, "ses_delete").length).toBe(2)

    const deleted = await journal.deleteTeam("ses_delete")
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
    expect(deleted.incarnation).toBe(oldInc)
    expect(storage.store.has(teamProjectionKey("ses_delete"))).toBe(false)
    expect(eventKeysFor(storage, "ses_delete").length).toBe(0)
    expect(checkpointKeysFor(storage, "ses_delete").length).toBe(0)
    const tomb = activeManifest(storage, "ses_delete")
    expect(tomb.state).toBe("deleted")
    expect(tomb.incarnation).toBe(oldInc)
    expect(tomb.projectionHash).toBeNull()
    expect((await journal.loadTeams()).teams.length).toBe(0)
    expect((await journal.loadTeams()).deletedTeamIDs).toContain("ses_delete")
    expect((await journal.getStatus("ses_delete")).state).toBe("deleted")

    const again = await journal.deleteTeam("ses_delete")
    expect(again.alreadyDeleted).toBe(true)

    // 同 id 重新创建：新 incarnation，seq 从 1 开始
    const recreated = await journal.persistTeam(makeTeam("ses_delete", 1, { title: "Recreated" }), { reason: "team.created" })
    expect(recreated.seq).toBe(1)
    expect(recreated.incarnation).not.toBe(oldInc)
    const newManifest = activeManifest(storage, "ses_delete")
    expect(newManifest.state).toBe("active")
    expect(newManifest.incarnation).toBe(recreated.incarnation)
    expect(newManifest.lastSeq).toBe(1)
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].title).toBe("Recreated")
    expect((await journal.verifyTeam("ses_delete")).ok).toBe(true)
  })

  test("delete cleanup crash leaves deleting tombstone; loadTeams resumes and excludes team", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_delcrash", 1, 4)
    storage.failNextRemove((key) => key.startsWith(eventPrefix("ses_delcrash")), "before")
    let cleanupError: any
    try {
      await journal.deleteTeam("ses_delcrash")
    } catch (error) {
      cleanupError = error
    }
    expect(cleanupError).toBeInstanceOf(JournalError)
    expect(cleanupError.code).toBe("delete_cleanup_failed")
    expect(cleanupError.details?.cleanupPending).toBe(true)
    expect(activeManifest(storage, "ses_delcrash").state).toBe("deleting")
    expect(storage.store.has(teamProjectionKey("ses_delcrash"))).toBe(true)

    // tombstone 已落盘：loadTeams 不把残留投影当团队，并继续清理
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.deletedTeamIDs).toContain("ses_delcrash")
    expect(activeManifest(storage, "ses_delcrash").state).toBe("deleted")
    expect(storage.store.has(teamProjectionKey("ses_delcrash"))).toBe(false)
    expect(eventKeysFor(storage, "ses_delcrash").length).toBe(0)
    expect(checkpointKeysFor(storage, "ses_delcrash").length).toBe(0)
  })

  test("delete tombstone write failure does not remove projection/events", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await persistRevisions(journal, "ses_deltomb", 1, 2)
    storage.failNextSet((key, value) => key === manifestKey("ses_deltomb") && value?.state === "deleting", "before")
    let tombstoneError: any
    try {
      await journal.deleteTeam("ses_deltomb")
    } catch (error) {
      tombstoneError = error
    }
    expect(tombstoneError).toBeInstanceOf(JournalError)
    expect(tombstoneError.code).toBe("manifest_write_failed")
    expect(tombstoneError.details?.cleanupPending).not.toBe(true)
    expect(storage.store.has(teamProjectionKey("ses_deltomb"))).toBe(true)
    expect(eventKeysFor(storage, "ses_deltomb").length).toBe(2)
    expect(activeManifest(storage, "ses_deltomb").state).toBe("active")
    expect((await journal.loadTeams()).teams.length).toBe(1)
  })

  test("recreate ignores residual old-incarnation keys and delete cleans all incarnations", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { prune: false })
    await persistRevisions(journal, "ses_residual", 1, 2)
    const oldInc = activeManifest(storage, "ses_residual").incarnation!
    const oldEvent = readRawEvent(storage, "ses_residual", oldInc, 2)
    await journal.deleteTeam("ses_residual")
    // 人为留下旧 incarnation 的残留 key，模拟异常/外部残留
    storage.store.set(eventKey("ses_residual", oldInc, 2), oldEvent)
    storage.store.set(checkpointKey("ses_residual", oldInc, 2), createCheckpoint({
      checkpointSchemaVersion: 2,
      teamID: "ses_residual",
      incarnation: oldInc,
      seq: 2,
      revision: 2,
      boardRevision: 2,
      lastEventID: oldEvent.eventID,
      lastEventHash: oldEvent.hash,
      createdAt: 1,
      team: makeTeam("ses_residual", 2),
    }))

    const recreated = await journal.persistTeam(makeTeam("ses_residual", 1, { title: "New" }), { reason: "created" })
    expect(recreated.seq).toBe(1)
    expect(recreated.incarnation).not.toBe(oldInc)
    expect((await journal.verifyTeam("ses_residual")).ok).toBe(true)
    expect((await journal.loadTeams()).teams[0].title).toBe("New")
    // 旧 incarnation 的残留 key 不影响新流
    expect(storage.store.has(eventKey("ses_residual", oldInc, 2))).toBe(true)

    const deleted = await journal.deleteTeam("ses_residual")
    expect(deleted.removedEvents).toBeGreaterThanOrEqual(2) // 新 seq1 + 旧残留
    expect(deleted.removedCheckpoints).toBeGreaterThanOrEqual(2)
    expect(eventKeysFor(storage, "ses_residual").length).toBe(0)
    expect(checkpointKeysFor(storage, "ses_residual").length).toBe(0)
  })
})

describe("pagination, out-of-order scan, corruption resilience, status", () => {
  test("loadTeams handles >100 keys, small pages, and reversed entry order without scanning events", async () => {
    const storage = new MemoryStorage()
    storage.pageSize = 2
    storage.reversePages = true
    const { journal } = makeJournal(storage)
    const ids = Array.from({ length: 7 }, (_, index) => `ses_page_${index}`)
    for (const id of ids) await journal.persistTeam(makeTeam(id, 1), { reason: "created" })
    // 额外制造 >100 个事件 key 在同一团队，确认 loadTeams 正常路径不会扫描它们
    for (let seq = 2; seq <= 60; seq += 1) {
      // 直接构造合法事件/checkpoint 不必要；只放额外 key 让 event 扫描变重
      storage.store.set(eventKey("ses_page_0", "junk", seq), { junk: true })
    }
    storage.resetCalls()
    const loaded = await journal.loadTeams()
    expect(loaded.teams.map((t) => t.id)).toEqual([...ids].sort())
    expect(loaded.degradedTeamIDs).toEqual([])
    expect(storage.scanPrefixes.length).toBeGreaterThan(2)
    expect(storage.scanPrefixes.every((prefix) => prefix === "team:" || prefix === "team-stream:")).toBe(true)
    expect(storage.scanPrefixes).toContain("team:")
    expect(storage.scanPrefixes).toContain("team-stream:")
    // 单团队 verify 在分页/乱序下仍正确
    expect((await journal.verifyTeam("ses_page_0")).ok).toBe(true)
  })

  test("scanAll handles more than 100 projection and manifest keys", async () => {
    const storage = new MemoryStorage()
    storage.pageSize = 100
    storage.reversePages = true
    const { journal } = makeJournal(storage)
    const count = 105
    for (let index = 0; index < count; index += 1) {
      await journal.persistTeam(makeTeam(`ses_bulk_${String(index).padStart(3, "0")}`, 1), { reason: "created" })
    }
    expect(storage.keys("team:").length).toBe(count)
    expect(storage.keys("team-stream:").length).toBe(count)
    storage.resetCalls()
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(count)
    expect(loaded.degradedTeamIDs).toEqual([])
    expect(storage.scanPrefixes.filter((prefix) => prefix === "team:").length).toBe(2)
    expect(storage.scanPrefixes.filter((prefix) => prefix === "team-stream:").length).toBe(2)
    expect(storage.scanPrefixes.some((prefix) => prefix.startsWith("team-event:") || prefix.startsWith("team-ckpt:"))).toBe(false)
  })

  test("verify/rebuild handle paginated checkpoint/event scans and out-of-order entries", async () => {
    const storage = new MemoryStorage()
    storage.pageSize = 2
    storage.reversePages = true
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_page_verify", 1, 7)
    const verified = await journal.verifyTeam("ses_page_verify")
    expect(verified.ok).toBe(true)
    expect(verified.team?.revision).toBe(7)
    storage.store.delete(teamProjectionKey("ses_page_verify"))
    const rebuilt = await journal.rebuildTeam("ses_page_verify")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.team?.revision).toBe(7)
  })

  test("corrupt JSON projection/manifest/event/checkpoint never crashes load/inspect/verify/rebuild", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_json", 1), { reason: "created" })
    const inc = activeManifest(storage, "ses_json").incarnation!

    // 损坏投影
    storage.store.set(teamProjectionKey("ses_json"), "{bad-json")
    const loadedBadProj = await journal.loadTeams()
    expect(loadedBadProj.teams.length).toBe(0)
    expect(loadedBadProj.degradedTeamIDs).toContain("ses_json")
    expect(loadedBadProj.diagnostics.some((d) => d.code === "projection_corrupt")).toBe(true)
    await expect(journal.persistTeam(makeTeam("ses_json", 2), { reason: "r2" })).rejects.toMatchObject({ code: "projection_corrupt" })
    const inspectedBadProj = await journal.inspectTeam("ses_json")
    expect(inspectedBadProj.projectionCorrupt).toBe(true)
    expect((await journal.verifyTeam("ses_json")).ok).toBe(false)

    // 显式重建修复投影，并追加一个未被 checkpoint 覆盖的事件
    expect((await journal.rebuildTeam("ses_json")).ok).toBe(true)
    expect((await journal.loadTeams()).teams.length).toBe(1)
    await journal.persistTeam(makeTeam("ses_json", 2), { reason: "r2" })

    // 损坏未被 checkpoint 覆盖的事件 JSON（seq2）
    const ev2Key = eventKey("ses_json", inc, 2)
    storage.store.set(ev2Key, "{bad-event")
    const verifiedBadEvent = await journal.verifyTeam("ses_json")
    expect(verifiedBadEvent.ok).toBe(false)
    expect(verifiedBadEvent.issues.some((i) => i.code === "event_corrupt" || i.code === "event_missing")).toBe(true)
    const noLoss = await journal.rebuildTeam("ses_json")
    expect(noLoss.ok).toBe(false)
    const loss = await journal.rebuildTeam("ses_json", { allowDataLoss: true })
    expect(loss.ok).toBe(true)
    expect(loss.dataLoss).toBe(true)

    // 损坏 manifest JSON
    storage.store.set(manifestKey("ses_json"), "{bad-manifest")
    const loadedBadManifest = await journal.loadTeams()
    expect(loadedBadManifest.diagnostics.some((d) => d.code === "manifest_corrupt")).toBe(true)
    expect((await journal.inspectTeam("ses_json")).state).toBe("corrupt")
    expect((await journal.verifyTeam("ses_json")).ok).toBe(false)
    await expect(journal.persistTeam(makeTeam("ses_json", 9), { reason: "r9" })).rejects.toMatchObject({ code: "manifest_corrupt" })
    // deleteTeam 仍可清理损坏 manifest 对应的记录
    const del = await journal.deleteTeam("ses_json")
    expect(del.ok).toBe(true)
    expect((await journal.getStatus("ses_json")).state).toBe("deleted")
  })

  test("getStatus/inspect expose manifest and projection state without writes", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    const missing = await journal.getStatus("ses_none")
    expect(missing.exists).toBe(false)
    expect(missing.state).toBe("missing")

    await persistRevisions(journal, "ses_status", 1, 3)
    storage.resetCalls()
    const status = await journal.getStatus("ses_status")
    expect(status.exists).toBe(true)
    expect(status.state).toBe("active")
    expect(status.lastSeq).toBe(3)
    expect(status.checkpointSeq).toBe(1)
    expect(status.lastEventID).toMatch(/^evt_/)
    expect(status.projectionMatches).toBe(true)
    expect(status.degraded).toBe(false)
    // status/inspect 不应写 storage，也不应扫描事件
    expect(storage.calls.set).toBe(0)
    expect(storage.scanPrefixes).toEqual([])

    const inspected = await journal.inspectTeam("ses_status")
    expect(inspected.teamID).toBe("ses_status")
    expect(inspected.projection?.revision).toBe(3)
    expect(inspected.manifest?.lastSeq).toBe(3)
  })

  test("journal with missing team delete throws clear error", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await expect(journal.deleteTeam("ses_not_found")).rejects.toMatchObject({ code: "team_not_found" })
    await expect(journal.rebuildTeam("ses_not_found")).resolves.toMatchObject({ ok: false, degraded: true })
    const verified = await journal.verifyTeam("ses_not_found")
    expect(verified.ok).toBe(false)
    expect(verified.state).toBe("missing")
  })
})

describe("QA audit fixes: telemetry-only hash separation, pending recovery, retained verification, delete cleanup", () => {
  test("L1 telemetry-only persistProjection keeps verify ok, load clean, and rebuild preserves telemetry; authoritative tamper still fails", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    const member = { id: "m1", sessionID: "s1", status: "running", tokens: 10, cost: 0.1, lastSeenAt: 100 }
    await journal.persistTeam(makeTeam("ses_tele", 1, { members: [member] }), { reason: "created" })

    const tele1 = makeTeam("ses_tele", 1, { members: [{ ...member, tokens: 150, cost: 0.75, lastSeenAt: 200 }] })
    const r1 = await journal.persistProjection(tele1)
    expect(r1.telemetryOnly).toBe(true)
    expect(r1.changed).toBe(true)
    expect(eventKeysFor(storage, "ses_tele").length).toBe(1)

    let manifest = activeManifest(storage, "ses_tele")
    expect(manifest.lastSeq).toBe(1)
    expect(manifest.authoritativeHash).toBe(hashTeamAuthoritative(tele1))
    expect(manifest.projectionHash).toBe(hashCanonical(sanitizeTeamSnapshot(tele1)))
    expect(manifest.projectionHash).not.toBe(manifest.authoritativeHash)

    let verified = await journal.verifyTeam("ses_tele")
    expect(verified.ok).toBe(true)
    expect(verified.degraded).toBe(false)
    expect(verified.projectionMatches).toBe(true)
    expect(verified.team?.members[0].tokens).toBe(150)

    let loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].members[0].tokens).toBe(150)
    expect(loaded.degradedTeamIDs).toEqual([])
    expect(loaded.diagnostics).toEqual([])

    // 第二次 telemetry-only 更新：比较口径必须是权威哈希，不能被旧 full hash 卡住。
    const tele2 = makeTeam("ses_tele", 1, { members: [{ ...member, tokens: 200, cost: 1.25, lastSeenAt: 300 }] })
    const r2 = await journal.persistProjection(tele2)
    expect(r2.changed).toBe(true)
    expect(eventKeysFor(storage, "ses_tele").length).toBe(1)
    verified = await journal.verifyTeam("ses_tele")
    expect(verified.ok).toBe(true)
    expect(verified.projectionMatches).toBe(true)
    loaded = await journal.loadTeams()
    expect(loaded.teams[0].members[0].tokens).toBe(200)

    // 无数据丢失重建：当前投影存在且权威内容一致 → 保留 tokens/cost/lastSeenAt，而不是回退到事件里的 10。
    let rebuilt = await journal.rebuildTeam("ses_tele")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team?.members[0].tokens).toBe(200)
    expect(rebuilt.team?.members[0].cost).toBe(1.25)
    expect(rebuilt.team?.members[0].lastSeenAt).toBe(300)
    expect(storage.store.get(teamProjectionKey("ses_tele")).members[0].tokens).toBe(200)
    manifest = activeManifest(storage, "ses_tele")
    expect(manifest.authoritativeHash).toBe(hashTeamAuthoritative(tele2))
    expect(manifest.projectionHash).toBe(hashCanonical(sanitizeTeamSnapshot(tele2)))
    expect((await journal.verifyTeam("ses_tele")).ok).toBe(true)

    // 篡改投影的非遥测字段：严格校验必须失败。
    const tampered = JSON.parse(JSON.stringify(storage.store.get(teamProjectionKey("ses_tele"))))
    tampered.title = "Tampered Projection"
    storage.store.set(teamProjectionKey("ses_tele"), tampered)
    verified = await journal.verifyTeam("ses_tele")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.projectionMatches).toBe(false)
    expect(verified.issues.some((issue) => issue.code === "projection_mismatch")).toBe(true)

    // 当前投影权威内容不匹配 → 重建不信任其遥测，使用日志快照恢复非遥测字段（遥测回到事件快照值 10）。
    rebuilt = await journal.rebuildTeam("ses_tele")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.team?.title).toBe("Team")
    expect(rebuilt.team?.members[0].tokens).toBe(10)
    expect(storage.store.get(teamProjectionKey("ses_tele")).title).toBe("Team")
    expect(storage.store.get(teamProjectionKey("ses_tele")).members[0].tokens).toBe(10)
    expect((await journal.verifyTeam("ses_tele")).ok).toBe(true)
  })

  test("L2 forced identical snapshot event failure clears pending active instead of degrading", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    const team = makeTeam("ses_l2_same", 1)
    await journal.persistTeam(team, { reason: "created" })
    storage.failNextSet((key) => key.startsWith(eventPrefix("ses_l2_same")), "before")
    await expect(journal.persistTeam(team, { reason: "force.same", recordTelemetry: true })).rejects.toMatchObject({ code: "event_write_failed" })
    expect(activeManifest(storage, "ses_l2_same").state).toBe("appending")
    expect(eventKeysFor(storage, "ses_l2_same").length).toBe(1)

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(1)
    expect(loaded.teams[0].id).toBe("ses_l2_same")
    expect(loaded.degradedTeamIDs).toEqual([])
    expect(loaded.diagnostics).toEqual([])
    const manifest = activeManifest(storage, "ses_l2_same")
    expect(manifest.state).toBe("active")
    expect(manifest.lastSeq).toBe(1)
    expect(manifest.pending).toBeUndefined()
    expect(eventKeysFor(storage, "ses_l2_same").length).toBe(1)
    expect((await journal.verifyTeam("ses_l2_same")).ok).toBe(true)

    // 可以继续写入后续事件。
    const next = await journal.persistTeam(makeTeam("ses_l2_same", 2, { title: "Next" }), { reason: "r2" })
    expect(next.seq).toBe(2)
    expect((await journal.verifyTeam("ses_l2_same")).ok).toBe(true)
  })

  test("L2 semantic advancement with missing event is still degraded", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await journal.persistTeam(makeTeam("ses_l2_adv", 1, { title: "Old" }), { reason: "created" })
    storage.failNextSet((key) => key === teamProjectionKey("ses_l2_adv"), "before")
    const target = makeTeam("ses_l2_adv", 2, { title: "Target" })
    await expect(journal.persistTeam(target, { reason: "r2" })).rejects.toMatchObject({ code: "projection_write_failed" })
    const pendingManifest = activeManifest(storage, "ses_l2_adv")
    expect(pendingManifest.state).toBe("appending")
    // 人为制造“投影已前进到目标、但待提交事件丢失”的危险状态。
    storage.store.delete(eventKey("ses_l2_adv", pendingManifest.incarnation!, 2))
    storage.store.set(teamProjectionKey("ses_l2_adv"), target)

    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.degradedTeamIDs).toContain("ses_l2_adv")
    expect(activeManifest(storage, "ses_l2_adv").state).toBe("degraded")
    expect(loaded.diagnostics.some((d) => d.code === "pending_projection_without_event" && d.severity === "error")).toBe(true)
  })

  test("L3 verify scans all retained events even when latest checkpoint covers a corrupt older event", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_retained", 1, 5)
    // checkpoints 3,5；retained events 4,5；event4 被 checkpoint5 覆盖但仍保留。
    const ckpts = checkpointKeysFor(storage, "ses_retained")
    expect(ckpts.length).toBe(2)
    const evKeys = eventKeysFor(storage, "ses_retained")
    expect(evKeys.map((key) => Number(key.slice(-10)))).toEqual([4, 5])
    const ev4Key = evKeys[0]
    const originalEv4 = JSON.parse(JSON.stringify(storage.store.get(ev4Key)))
    const tampered = JSON.parse(JSON.stringify(originalEv4))
    tampered.payload.team.title = "Corrupted Retained Event"
    storage.store.set(ev4Key, tampered)

    const verified = await journal.verifyTeam("ses_retained")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.issues.some((issue) => issue.code === "event_corrupt" && issue.severity === "error")).toBe(true)
    // 即使当前投影本身与 head 一致，也不得静默忽略旧保留事件的损坏。
    expect(verified.projectionMatches).toBe(true)

    // rebuild 仍可用最新 checkpoint 恢复 head（不要求旧事件），但损坏 key 不会被静默掩盖。
    const rebuilt = await journal.rebuildTeam("ses_retained")
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.dataLoss).toBe(false)
    expect(rebuilt.team?.revision).toBe(5)
    expect((await journal.verifyTeam("ses_retained")).ok).toBe(false)

    // 修复损坏事件后 verify 才通过。
    storage.store.set(ev4Key, originalEv4)
    const verifiedAfterFix = await journal.verifyTeam("ses_retained")
    expect(verifiedAfterFix.ok).toBe(true)
    expect(verifiedAfterFix.degraded).toBe(false)
    expect(verifiedAfterFix.issues.filter((issue) => issue.severity === "error")).toEqual([])
  })

  test("L3 verify validates retained checkpoint-to-event relationships", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage, { checkpointEvery: 2, prune: true })
    await persistRevisions(journal, "ses_ckrel", 1, 5)
    const manifest = activeManifest(storage, "ses_ckrel")
    const inc = manifest.incarnation!
    const ev4 = readRawEvent(storage, "ses_ckrel", inc, 4)
    const fakeCp = createCheckpoint({
      checkpointSchemaVersion: 2,
      teamID: "ses_ckrel",
      incarnation: inc,
      seq: 4,
      revision: ev4.revision,
      boardRevision: ev4.boardRevision,
      lastEventID: ev4.eventID,
      lastEventHash: "f".repeat(64),
      createdAt: 1,
      team: ev4.payload.team as TeamSnapshot,
    })
    storage.store.set(checkpointKey("ses_ckrel", inc, 4), fakeCp)

    const verified = await journal.verifyTeam("ses_ckrel")
    expect(verified.ok).toBe(false)
    expect(verified.degraded).toBe(true)
    expect(verified.issues.some((issue) => issue.code === "checkpoint_event_mismatch" && issue.severity === "error")).toBe(true)
  })

  test("M2 delete projection cleanup failure reports cleanupPending and retry completes cleanup", async () => {
    const storage = new MemoryStorage()
    const { journal } = makeJournal(storage)
    await persistRevisions(journal, "ses_delproj", 1, 2)
    storage.failNextRemove((key) => key === teamProjectionKey("ses_delproj"), "before")
    let error: any
    try {
      await journal.deleteTeam("ses_delproj")
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(JournalError)
    expect(error.code).toBe("delete_cleanup_failed")
    expect(error.details?.cleanupPending).toBe(true)
    expect(activeManifest(storage, "ses_delproj").state).toBe("deleting")
    expect(storage.store.has(teamProjectionKey("ses_delproj"))).toBe(true)

    const retried = await journal.deleteTeam("ses_delproj")
    expect(retried.ok).toBe(true)
    expect(retried.deleted).toBe(true)
    expect(storage.store.has(teamProjectionKey("ses_delproj"))).toBe(false)
    expect(eventKeysFor(storage, "ses_delproj").length).toBe(0)
    expect(checkpointKeysFor(storage, "ses_delproj").length).toBe(0)
    expect(activeManifest(storage, "ses_delproj").state).toBe("deleted")
    const loaded = await journal.loadTeams()
    expect(loaded.teams.length).toBe(0)
    expect(loaded.deletedTeamIDs).toContain("ses_delproj")
  })
})
