import { afterEach, describe, expect, mock, test } from "bun:test"
import { TeamEngine } from "../src/engine.ts"
import {
  DEFAULT_ROLE_AVATARS,
  DEFAULT_SETTINGS,
  ROLES,
  SIDEBAR_LAYOUTS,
} from "../src/templates.ts"

const ROOT = "ses_root"

function tokens(input = 0, output = 0) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
}

class MockEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-sidebar-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  prompts: { sessionID: string; text: string }[] = []
  interrupted: string[] = []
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

async function startWith(rawSettings?: any) {
  const env = new MockEnv()
  envs.push(env)
  if (rawSettings !== undefined) env.store.set("settings", rawSettings)
  const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
  engines.push(engine)
  await engine.start()
  return { env, engine }
}

async function setup(settings: Record<string, any> = {}) {
  return startWith(Object.keys(settings).length ? { ...DEFAULT_SETTINGS, ...settings } : undefined)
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

function teamOf(listed: any, id: string = ROOT) {
  return listed.teams.find((team: any) => team.id === id)
}

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((item: any) => item.id === id)
}

const testEvidence = {
  kind: "test",
  status: "passed",
  command: "bun test test/sidebar-settings.test.ts",
  exitCode: 0,
  summary: "sidebar settings tests pass",
}
const reviewEvidence = { kind: "review", status: "passed", summary: "reviewed diff and tests" }

const OBA_RIGS = new Set([
  "controller",
  "barbell",
  "mug",
  "lightbulb",
  "chat",
  "sprout",
  "watering-can",
  "book",
  "brain",
  "bull",
  "bunny",
  "camera",
  "cat",
  "cloud",
  "egg",
  "ghost",
  "magnifier",
  "paint-brush",
  "palette",
  "rocket",
  "shield",
  "star",
  "witch-hat",
])
const BLOUB_SHAPES = new Set([
  "circle",
  "pebble",
  "squircle",
  "capsule",
  "triangle",
  "hexagon",
  "cloud",
  "droplet",
  "square",
  "diamond",
  "pentagon",
  "ghost",
  "jellyfish",
  "octopus",
])
const BLOUB_EXPRESSIONS = new Set([
  "neutral",
  "attentive",
  "surprised",
  "excited",
  "happy",
  "laughing",
  "angry",
  "sad",
  "scared",
  "wary",
  "confused",
  "curious",
  "proud",
  "shy",
  "unimpressed",
  "sleepy",
])
const PLUSH_CHARACTERS = ["nexo", "vita", "cloe", "malu", "yoshi", "fred"]

function isSupportedAvatarId(id: string) {
  if (OBA_RIGS.has(id)) return true
  for (const prefix of ["bloub:", "sticker:", "matrix:"]) {
    if (!id.startsWith(prefix)) continue
    const parts = id.slice(prefix.length).split(":")
    return parts.length === 2 && BLOUB_SHAPES.has(parts[0]) && BLOUB_EXPRESSIONS.has(parts[1])
  }
  if (id.startsWith("plush:")) {
    const parts = id.slice("plush:".length).split(":")
    const bodies = new Set([...PLUSH_CHARACTERS, ...BLOUB_SHAPES])
    return parts.length === 2 && bodies.has(parts[0]) && (parts[1] === "own" || BLOUB_EXPRESSIONS.has(parts[1]))
  }
  return false
}

describe("sidebar and member avatar settings", () => {
  test("defaults expose all sidebar options and seven distinct supported role avatars", () => {
    expect(SIDEBAR_LAYOUTS).toEqual([
      "chats",
      "names",
      "status",
      "awake",
      "pile",
      "starters",
      "recent",
      "grid",
      "teams",
      "spotlight",
      "orbit",
      "dock",
    ])
    expect(DEFAULT_SETTINGS.sidebar).toEqual({
      layout: "awake",
      names: {},
      fill: {},
      needsPlace: "above",
      needsSize: "small",
      news: "words",
      size: "medium",
    })
    expect(DEFAULT_SETTINGS.memberAvatars).toEqual(DEFAULT_ROLE_AVATARS)
    expect(DEFAULT_SETTINGS.memberActions).toEqual({
      architect: "auto",
      backend: "auto",
      frontend: "auto",
      test: "auto",
      review: "auto",
      docs: "auto",
      builder: "auto",
    })
    expect(Object.keys(DEFAULT_SETTINGS.memberActions).sort()).toEqual(Object.keys(ROLES).sort())
    expect(Object.keys(DEFAULT_ROLE_AVATARS).sort()).toEqual(Object.keys(ROLES).sort())
    const ids = new Set<string>()
    for (const role of Object.keys(ROLES)) {
      const entry = (DEFAULT_ROLE_AVATARS as any)[role]
      expect(typeof entry.avatarId).toBe("string")
      expect(entry.avatarId.length).toBeGreaterThan(0)
      expect(isSupportedAvatarId(entry.avatarId)).toBe(true)
      expect(["flat", "solid", "glass", "metal", "plush", "sticker", "matrix"]).toContain(entry.material)
      expect(/^#[0-9a-fA-F]{6}$/.test(entry.color)).toBe(true)
      ids.add(entry.avatarId)
    }
    expect(ids.size).toBe(7)
  })

  test("sanitizeSettings whitelists sidebar and memberAvatars while keeping every other field", async () => {
    const { engine } = await setup()
    const staleFxKeys = {
      ["fx" + "Enabled"]: false,
      ["fx" + "Style"]: "orb",
      ["fx" + "Speed"]: "fast",
      ["fx" + "TauntEnabled"]: false,
      ["fx" + "TauntText"]: "stale",
    }
    const res = await engine.setSettings({
      maxConcurrency: 3,
      sidebar: {
        layout: "cards",
        names: { grid: true, awake: false, bogus: true, chat: "yes" },
        fill: { grid: false, nope: true, awake: "no" },
        needsPlace: "below",
        needsSize: "large",
        news: "icon",
        size: "large",
        ["follow" + "Pointer"]: false,
        ...staleFxKeys,
      },
      memberAvatars: {
        backend: { avatarId: "  rocket  ", material: "glass", color: "#112233" },
        review: { avatarId: "   ", material: "not-a-material", color: "red" },
        bogus: { avatarId: "cat", material: "solid", color: "#000000" },
      },
      memberActions: {
        review: "off",
        builder: "terminal",
        backend: "bogus",
        hacker: "typing",
      },
    })
    expect(res.ok).toBe(true)
    expect(res.settings.maxConcurrency).toBe(3)
    expect(res.settings.defaultTemplate).toBe("standard")
    expect(res.settings.maxRetries).toBe(2)
    expect(res.settings.autoDispatch).toBe(true)
    expect(res.settings.parallelWrites).toBe(false)
    expect(res.settings.sandboxMode).toBe("off")
    expect(res.settings.sandboxNetwork).toBe("deny")
    expect(res.settings.sandboxGitWrites).toBe("off")
    expect(res.settings.roleModels).toEqual({})
    expect(Object.keys(res.settings).sort()).toEqual([...Object.keys(DEFAULT_SETTINGS)].sort())
    expect(res.settings.sidebar).toEqual({
      layout: "grid",
      names: { grid: true, awake: false },
      fill: { grid: false },
      needsPlace: "below",
      needsSize: "large",
      news: "icon",
      size: "large",
    })
    expect(res.settings.memberAvatars.backend).toEqual({
      avatarId: "rocket",
      material: "glass",
      color: "#112233",
    })
    expect(res.settings.memberAvatars.review).toEqual(DEFAULT_ROLE_AVATARS.review)
    expect(res.settings.memberAvatars.architect).toEqual(DEFAULT_ROLE_AVATARS.architect)
    expect(res.settings.memberAvatars.docs).toEqual(DEFAULT_ROLE_AVATARS.docs)
    expect(Object.keys(res.settings.memberAvatars).sort()).toEqual(Object.keys(ROLES).sort())
    expect((res.settings.memberAvatars as any).bogus).toBeUndefined()
    expect(res.settings.memberActions).toEqual({
      architect: "auto",
      backend: "auto",
      frontend: "auto",
      test: "auto",
      review: "off",
      docs: "auto",
      builder: "terminal",
    })
    expect(Object.keys(res.settings.memberActions).sort()).toEqual(Object.keys(ROLES).sort())
    expect((res.settings.memberActions as any).hacker).toBeUndefined()
  })

  test("invalid sidebar and memberAvatars values fall back to defaults", async () => {
    const { engine } = await setup()
    const res = await engine.setSettings({
      sidebar: {
        layout: "nope",
        names: ["x"],
        fill: "bad",
        needsPlace: "middle",
        needsSize: "medium",
        news: "loud",
        size: "tiny",
        ["follow" + "Pointer"]: "yes",
      },
      memberAvatars: "not-an-object",
      memberActions: "not-an-object",
    })
    expect(res.ok).toBe(true)
    expect(res.settings.sidebar).toEqual(DEFAULT_SETTINGS.sidebar)
    expect(res.settings.memberAvatars).toEqual(DEFAULT_ROLE_AVATARS)
    expect(res.settings.memberActions).toEqual(DEFAULT_SETTINGS.memberActions)

    const res2 = await engine.setSettings({
      sidebar: null,
      memberAvatars: { backend: { avatarId: 42, material: null, color: "#12" } },
      memberActions: { review: 7, builder: null, docs: "typing" },
    })
    expect(res2.ok).toBe(true)
    expect(res2.settings.sidebar).toEqual(DEFAULT_SETTINGS.sidebar)
    expect(res2.settings.memberAvatars).toEqual(DEFAULT_ROLE_AVATARS)
    expect(res2.settings.memberActions).toEqual({ ...DEFAULT_SETTINGS.memberActions, docs: "typing" })
  })

  test("ignores residual fx sidebar keys from legacy stored settings", async () => {
    const { engine } = await startWith({
      sidebar: {
        layout: "dock",
        ["fx" + "Enabled"]: false,
        ["fx" + "Style"]: "orb",
        ["fx" + "Speed"]: "fast",
        ["fx" + "TauntEnabled"]: false,
        ["fx" + "TauntText"]: "legacy",
        ["follow" + "Pointer"]: false,
      },
    })
    const got = await engine.getSettings()
    expect(got.ok).toBe(true)
    expect(got.settings.sidebar).toEqual({
      layout: "dock",
      names: {},
      fill: {},
      needsPlace: "above",
      needsSize: "small",
      news: "words",
      size: "medium",
    })
    expect(Object.keys(got.settings.sidebar).sort()).toEqual([
      "fill",
      "layout",
      "names",
      "needsPlace",
      "needsSize",
      "news",
      "size",
    ])
  })

  test("reads legacy settings without sidebar fields and fills defaults without losing old values", async () => {
    const { engine } = await startWith({
      defaultTemplate: "lean",
      maxConcurrency: 2,
      autoDispatch: false,
      parallelWrites: true,
      roleModels: { backend: { providerID: "acme", id: "model-x" } },
    })
    const got = await engine.getSettings()
    expect(got.ok).toBe(true)
    expect(got.settings.defaultTemplate).toBe("lean")
    expect(got.settings.maxConcurrency).toBe(2)
    expect(got.settings.autoDispatch).toBe(false)
    expect(got.settings.parallelWrites).toBe(true)
    expect(got.settings.roleModels).toEqual({ backend: { providerID: "acme", id: "model-x" } })
    expect(got.settings.sidebar).toEqual(DEFAULT_SETTINGS.sidebar)
    expect(got.settings.memberAvatars).toEqual(DEFAULT_ROLE_AVATARS)
    expect(got.settings.memberActions).toEqual(DEFAULT_SETTINGS.memberActions)
  })

  test("merges partial stored sidebar and memberAvatars with defaults on load", async () => {
    const { engine } = await startWith({
      sidebar: {
        layout: "recent",
        names: { recent: true, invalid: true, awake: "yes" },
        fill: { recent: false, invalid: true },
        needsPlace: "below",
        needsSize: "invalid",
      },
      memberAvatars: {
        docs: { avatarId: "star", material: "metal", color: "#abcdef" },
        backend: { avatarId: "", material: "nope", color: "#zzzzzz" },
      },
      memberActions: {
        review: "review-paper",
        builder: "nope",
        ghost: "off",
      },
      autoDispatch: false,
    })
    const got = await engine.getSettings()
    expect(got.settings.autoDispatch).toBe(false)
    expect(got.settings.sidebar).toEqual({
      layout: "recent",
      names: { recent: true },
      fill: { recent: false },
      needsPlace: "below",
      needsSize: "small",
      news: "words",
      size: "medium",
    })
    expect(got.settings.memberAvatars.docs).toEqual({ avatarId: "star", material: "metal", color: "#abcdef" })
    expect(got.settings.memberAvatars.backend).toEqual(DEFAULT_ROLE_AVATARS.backend)
    expect(got.settings.memberAvatars.architect).toEqual(DEFAULT_ROLE_AVATARS.architect)
    expect(Object.keys(got.settings.memberAvatars).sort()).toEqual(Object.keys(ROLES).sort())
    expect(got.settings.memberActions).toEqual({ ...DEFAULT_SETTINGS.memberActions, review: "review-paper" })
    expect(Object.keys(got.settings.memberActions).sort()).toEqual(Object.keys(ROLES).sort())
  })

  test("setSettings persists sanitized sidebar settings and a fresh engine reads them back unchanged", async () => {
    const { env, engine } = await setup()
    const saved = await engine.setSettings({
      sidebar: {
        layout: "orbit",
        names: { orbit: false, teams: true },
        fill: { orbit: true },
        needsPlace: "below",
        needsSize: "large",
        news: "off",
        size: "small",
        ["follow" + "Pointer"]: false,
      },
      memberAvatars: {
        builder: { avatarId: "cat", material: "plush", color: "#00aa11" },
        docs: { avatarId: "book", material: "metal", color: "#123456" },
      },
      memberActions: {
        builder: "terminal",
        review: "inspect",
      },
    })
    expect(saved.ok).toBe(true)
    expect(["follow" + "Pointer"] in (saved.settings.sidebar as any)).toBe(false)

    const engine2 = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine2)
    await engine2.start()
    const restored = await engine2.getSettings()
    expect(restored.settings.sidebar).toEqual(saved.settings.sidebar)
    expect(restored.settings.memberAvatars).toEqual(saved.settings.memberAvatars)
    expect(restored.settings.memberAvatars.builder).toEqual({ avatarId: "cat", material: "plush", color: "#00aa11" })
    expect(restored.settings.memberAvatars.docs).toEqual({ avatarId: "book", material: "metal", color: "#123456" })
    expect(restored.settings.memberAvatars.backend).toEqual(DEFAULT_ROLE_AVATARS.backend)
    expect(restored.settings.memberActions).toEqual({ ...DEFAULT_SETTINGS.memberActions, builder: "terminal", review: "inspect" })
    const listed = await engine2.listTeams()
    expect(listed.settings.memberAvatars.builder).toEqual({ avatarId: "cat", material: "plush", color: "#00aa11" })
    expect(listed.settings.memberActions.builder).toBe("terminal")
    expect(listed.settings.memberActions.review).toBe("inspect")
    expect(listed.settings.sidebar.layout).toBe("orbit")
  })
})

describe("listTeams members and needs summary", () => {
  test("reports awaiting_plan, pending gates, compact members, dispatch pause and preserves legacy summary fields", async () => {
    const { engine } = await setup()
    await engine.createTeam(ROOT, {
      title: "摘要团队",
      brief: "Build the summary",
      acceptanceCriteria: ["works"],
      template: "standard",
      concurrency: 2,
    })
    let summary = teamOf(await engine.listTeams())
    expect(summary).toMatchObject({
      id: ROOT,
      rootSessionID: ROOT,
      title: "摘要团队",
      status: "planning",
      planStatus: "draft",
      tasksTotal: 0,
      tasksDone: 0,
      running: 0,
    })
    expect(typeof summary.revision).toBe("number")
    expect(typeof summary.boardRevision).toBe("number")
    expect(typeof summary.updatedAt).toBe("number")
    expect(summary.members).toEqual([])
    expect(summary.needs).toEqual({
      awaitingPlan: false,
      pendingGates: [],
      awaitingAcceptance: false,
      blocked: false,
      dispatchPaused: false,
    })

    await engine.proposePlan(ROOT, {
      summary: "计划",
      tasks: [task("high", { title: "高风险任务", requiresApproval: true }), task("normal")],
    })
    summary = teamOf(await engine.listTeams())
    expect(summary.planStatus).toBe("awaiting_approval")
    expect(summary.tasksTotal).toBe(2)
    expect(summary.needs.awaitingPlan).toBe(true)
    expect(summary.needs.pendingGates).toEqual([{ taskID: "high", title: "高风险任务", role: "backend" }])

    const snap = await engine.snapshot(ROOT)
    const approved = await engine.approvePlan(ROOT, snap.team.revision)
    expect(approved.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.status).toBe("active")
    expect(summary.planStatus).toBe("approved")
    expect(summary.needs.awaitingPlan).toBe(false)
    expect(summary.needs.pendingGates).toEqual([{ taskID: "high", title: "高风险任务", role: "backend" }])
    expect(summary.members.length).toBe(1)
    const member = summary.members[0]
    expect(member).toMatchObject({
      role: "backend",
      phase: "work",
      status: "running",
      taskID: "normal",
      sessionID: "ses_mem_1",
    })
    expect(typeof member.id).toBe("string")
    expect(typeof member.createdAt).toBe("number")
    expect(Object.keys(member).sort()).toEqual([
      "createdAt",
      "id",
      "phase",
      "role",
      "sessionID",
      "status",
      "taskID",
    ])
    expect(summary.running).toBe(1)

    const paused = await engine.pauseTeam(ROOT, { reason: "暂停验证" })
    expect(paused.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.needs.dispatchPaused).toBe(true)
    const resumed = await engine.resumeTeam(ROOT)
    expect(resumed.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.needs.dispatchPaused).toBe(false)

    const gated = await engine.approveTaskGate(ROOT, "high")
    expect(gated.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.needs.pendingGates).toEqual([])
  })

  test("reports awaiting_acceptance and clears needs for completed teams", async () => {
    const { engine } = await setup()
    await engine.createTeam(ROOT, {
      title: "验收团队",
      brief: "Deliver",
      acceptanceCriteria: ["works"],
      template: "standard",
    })
    await engine.proposePlan(ROOT, { summary: "计划", tasks: [task("a")] })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    snap = await engine.snapshot(ROOT)
    const owner = taskOf(snap, "a").ownerSessionID
    const submitted = await engine.submitResult(owner, { taskID: "a", summary: "完成", evidence: [testEvidence] })
    expect(submitted.accepted).toBe(true)
    snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "a").reviewerSessionID
    expect(reviewer).toBeTruthy()
    const verdict = await engine.recordVerdict(reviewer, {
      taskID: "a",
      decision: "pass",
      summary: "通过",
      findings: [],
      evidence: [reviewEvidence],
    })
    expect(verdict.decision).toBe("pass")
    snap = await engine.snapshot(ROOT)
    expect(snap.team.status).toBe("integration_ready")

    const finalized = await engine.finalize(ROOT, {
      summary: "完成",
      acceptance: [{ criterion: "works", met: true, evidence: "test", taskIDs: ["a"] }],
    })
    expect(finalized.ok).toBe(true)
    let summary = teamOf(await engine.listTeams())
    expect(summary.status).toBe("awaiting_acceptance")
    expect(summary.needs.awaitingAcceptance).toBe(true)
    expect(summary.needs.awaitingPlan).toBe(false)
    expect(summary.needs.blocked).toBe(false)
    expect(summary.members.length).toBe(2)

    const accepted = await engine.acceptFinal(ROOT)
    expect(accepted.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.status).toBe("completed")
    expect(summary.needs).toEqual({
      awaitingPlan: false,
      pendingGates: [],
      awaitingAcceptance: false,
      blocked: false,
      dispatchPaused: false,
    })
    expect(summary.members.length).toBe(2)
    expect(summary.members.every((item: any) => item.status === "done")).toBe(true)
  })

  test("reports blocked state, retired member fields and excludes cancelled gates", async () => {
    const { engine } = await setup()
    await engine.createTeam(ROOT, {
      title: "阻塞团队",
      brief: "Blocked path",
      acceptanceCriteria: ["works"],
      template: "standard",
    })
    await engine.proposePlan(ROOT, {
      summary: "计划",
      tasks: [task("normal"), task("high", { title: "门禁任务", requiresApproval: true })],
    })
    let snap = await engine.snapshot(ROOT)
    await engine.approvePlan(ROOT, snap.team.revision)
    let summary = teamOf(await engine.listTeams())
    expect(summary.members.length).toBe(1)
    expect(summary.needs.pendingGates).toEqual([{ taskID: "high", title: "门禁任务", role: "backend" }])

    const cancelledNormal = await engine.cancelTask(ROOT, { taskID: "normal", reason: "不做了" })
    expect(cancelledNormal.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.members.length).toBe(1)
    const retired = summary.members[0]
    expect(retired.status).toBe("cancelled")
    expect(typeof retired.retiredAt).toBe("number")
    expect(retired.retiredReason).toBe("任务取消")
    expect(retired.retiredSeat).toBe("owner")
    expect("tokens" in retired).toBe(false)
    expect("cost" in retired).toBe(false)

    const cancelledHigh = await engine.cancelTask(ROOT, { taskID: "high", reason: "不做了" })
    expect(cancelledHigh.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.tasksDone).toBe(0)
    expect(summary.needs.blocked).toBe(true)
    expect(summary.needs.pendingGates).toEqual([])

    const cancelledTeam = await engine.cancelTeam(ROOT, "取消团队")
    expect(cancelledTeam.ok).toBe(true)
    summary = teamOf(await engine.listTeams())
    expect(summary.status).toBe("cancelled")
    expect(summary.needs).toEqual({
      awaitingPlan: false,
      pendingGates: [],
      awaitingAcceptance: false,
      blocked: false,
      dispatchPaused: false,
    })
  })
})

describe("sidebar settings copy targets team panel member avatar card", () => {
  test("names/fill/needsPlace/needsSize/news descriptions point to team panel avatars without left-sidebar wording", async () => {
    const node = (kind: string) => (props: any, children: any = []) => ({ kind, props, children })
    const api = {
      row: node("row"),
      col: node("col"),
      box: node("box"),
      text: (value: any, props: any = {}) => ({ kind: "text", value, props, children: [] }),
      button: node("button"),
      icon: (value: any, props: any = {}) => ({ kind: "icon", value, props, children: [] }),
      iconButton: node("iconButton"),
      frame: node("frame"),
      image: node("image"),
      select: node("select"),
      switch: node("switch"),
      settingsList: node("settingsList"),
      settingsRow: node("settingsRow"),
    }
    mock.module("@opencode/ui", () => ({ ...api, default: api }))
    const model = await import("../gui/team-sidebar-model.ts")
    const settingsUI = await import("../gui/sidebar-settings.ts")
    const layouts = await import("../gui/sidebar-layouts.ts")
    const collect = (root: any, out: any[] = []): any[] => {
      if (root == null || typeof root !== "object") return out
      if (Array.isArray(root)) {
        for (const item of root) collect(item, out)
        return out
      }
      out.push(root)
      collect(root.children, out)
      return out
    }
    const tree = settingsUI.renderSidebarSettings({ Handler: (fn: any) => fn }, {
      sidebar: model.normalizeSidebarSettings({ layout: "awake" }),
      memberAvatars: null,
      onChangeSidebar: () => {},
    })
    const nodes = collect(tree)
    for (const id of ["team.sidebar.fill", "team.sidebar.needsPlace", "team.sidebar.needsSize", "team.sidebar.news", "team.sidebar.names"]) {
      const row = nodes.find((n) => n.props?.id === id)
      expect(row).toBeTruthy()
      const description = String(row?.props?.description ?? "")
      expect(description).toContain("团队面板成员头像")
      expect(description).not.toContain("仅左侧栏")
    }
    const newsDescription = String(nodes.find((n) => n.props?.id === "team.sidebar.news")?.props?.description ?? "")
    expect(newsDescription).toContain("头像上方")
    expect(newsDescription).toContain("自动降级为图标")
    expect(layouts.NAMES_DEFAULT.grid).toBe(false)
    expect(layouts.FILLS_DEFAULT).toEqual({ awake: true, pile: false })
    expect(layouts.LAYOUT_ABOUT.awake).toContain("填满大尺寸位置")
    expect(layouts.LAYOUT_ABOUT.pile).toContain("填满大尺寸位置")
  })
})
