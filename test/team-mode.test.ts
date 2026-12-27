import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { TeamEngine } from "../src/engine.ts"
import { AgentTeamRpc } from "../src/rpc.ts"
import { TEAM_TOOL_NAMES, buildTools } from "../src/tools.ts"
import plugin from "../src/index.ts"
import {
  DRAFT_TTL_MS,
  TEAM_TOOL_NAMES as PURE_TEAM_TOOL_NAMES,
  buildTeamGuidance,
  claimDraftTeamMode,
  draftKeyForDirectory,
  evaluateSessionHook,
  evaluateToolGuard,
  filterTeamTools,
  normalizeDraftRecord,
  normalizeTeamModeRecord,
  resolveRootSession,
  setDraftTeamModeRecord,
  teamModeKey,
  toEpochMs,
} from "../src/team-mode.ts"

const ROOT = "ses_root"
const DIR = "/work"
const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

class ModeEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-mode-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  sessionHooks = new Map<string, Function>()
  toolHooks: Function[] = []
  toolHookFail = false
  sessionHookFail = false
  prompts: { sessionID: string; text: string }[] = []
  counter = 0
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  changed: any[] = []
  _ctx: any = null

  constructor() {
    this.addSession(ROOT, { time: { created: 1, updated: 1 } })
  }

  addSession(id: string, info: any = {}) {
    const session = {
      id,
      title: id,
      location: { directory: DIR },
      tokens: tokens(),
      cost: 0,
      time: { created: Date.now(), updated: Date.now() },
      ...info,
    }
    this.sessions.set(id, session)
    return session
  }

  ctx(): any {
    if (this._ctx) return this._ctx
    const env = this
    this._ctx = {
      __teamLockPath: env.lockPath,
      location: { directory: DIR },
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
          env.prompts.push({ sessionID: input.sessionID, text: input.text })
          return {}
        },
        async interrupt() {
          return {}
        },
        async hook(kind: string, cb: Function) {
          if (env.sessionHookFail) throw new Error("session hook unsupported")
          env.sessionHooks.set(kind, cb)
          return { async dispose() { env.sessionHooks.delete(kind) } }
        },
      },
      permission: {
        async hook() {
          return { async dispose() {} }
        },
      },
      tool: {
        async hook(kind: string, cb: Function) {
          if (env.toolHookFail) throw new Error("tool hook unsupported")
          expect(kind).toBe("execute.before")
          env.toolHooks.push(cb)
          return { async dispose() {} }
        },
        async transform() {
          return { async dispose() {} }
        },
      },
      agent: {
        async transform() {
          return { async dispose() {} }
        },
        async reload() {},
      },
      rpc: {
        async register(_def: any, handlers: any) {
          return {
            events: { async emit(name: string, payload: any) { env.changed.push({ name, payload }) } },
            handlers,
            async dispose() {},
          }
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
    return this._ctx
  }

  close() {
    this.closed = true
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }
}

const envs: ModeEnv[] = []
const engines: TeamEngine[] = []
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  for (const engine of engines.splice(0)) await engine.stop().catch(() => {})
  for (const env of envs.splice(0)) env.close()
})

async function setup() {
  const env = new ModeEnv()
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), {
    emitChanged: async (payload) => { env.changed.push({ name: "changed", payload }) },
  })
  engines.push(engine)
  await engine.start()
  return { env, engine }
}

const taskA = {
  id: "a",
  title: "A",
  description: "Do A",
  acceptanceCriteria: ["A works"],
  role: "backend",
  mode: "write",
  writeScopes: ["src/a"],
  requiredEvidence: ["test"],
}

const taskB = {
  id: "b",
  title: "B",
  description: "Do B",
  acceptanceCriteria: ["B works"],
  role: "docs",
  mode: "write",
  writeScopes: ["docs/b.md"],
  requiredEvidence: ["doc"],
}

function makeEvent(sessionID = ROOT, tools?: any) {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "test", id: "m" },
    system: [{ type: "text", text: "base" }],
    messages: [],
    options: {},
    tools: tools || Object.fromEntries(TEAM_TOOL_NAMES.map((name) => [name, { description: name, input: {} }])),
  }
}

describe("team-mode: pure helpers", () => {
  test("toEpochMs handles numeric, Date, Effect DateTime and invalid values", () => {
    expect(toEpochMs(1700000000000)).toBe(1700000000000)
    expect(toEpochMs(new Date(1700000000000))).toBe(1700000000000)
    expect(toEpochMs({ epochMilliseconds: 1700000000000 })).toBe(1700000000000)
    expect(toEpochMs("1700000000000")).toBe(1700000000000)
    expect(Number.isNaN(toEpochMs("not-a-date"))).toBe(true)
    expect(Number.isNaN(toEpochMs(undefined))).toBe(true)
  })

  test("resolveRootSession follows parentID/parentId with cycle and missing-parent protection", async () => {
    const info = new Map<string, any>([
      ["root", { id: "root" }],
      ["mid", { id: "mid", parentID: "root" }],
      ["leaf", { id: "leaf", parentId: "mid" }],
      ["cyc1", { id: "cyc1", parentID: "cyc2" }],
      ["cyc2", { id: "cyc2", parentID: "cyc1" }],
    ])
    const get = async (id: string) => info.get(id) || null
    expect(await resolveRootSession("root", get)).toEqual({ rootSessionID: "root", isRoot: true })
    expect(await resolveRootSession("leaf", get)).toEqual({ rootSessionID: "root", isRoot: false })
    expect(await resolveRootSession("cyc1", get)).toBeNull()
    expect(await resolveRootSession("missing", get)).toBeNull()
  })

  test("normalizeTeamModeRecord and normalizeDraftRecord reject malformed values", () => {
    expect(normalizeTeamModeRecord({ version: 1, enabled: false, updatedAt: 5 })).toEqual({ version: 1, enabled: false, updatedAt: 5 })
    expect(normalizeTeamModeRecord({ version: 2, enabled: false })).toBeNull()
    expect(normalizeTeamModeRecord({ version: 1, enabled: "false" })).toBeNull()
    expect(normalizeDraftRecord({ version: 1, enabled: false, at: 5, token: "t" })).toEqual({ version: 1, enabled: false, at: 5, token: "t" })
    expect(normalizeDraftRecord({ version: 1, enabled: true, at: 5, token: "t" })).toBeNull()
    expect(normalizeDraftRecord({ version: 1, enabled: false, at: 0, token: "t" })).toBeNull()
  })

  test("filterTeamTools removes all 10 team tools only when disabled", () => {
    expect(TEAM_TOOL_NAMES.length).toBe(10)
    expect(PURE_TEAM_TOOL_NAMES).toEqual(TEAM_TOOL_NAMES)
    const tools = { ...Object.fromEntries(TEAM_TOOL_NAMES.map((n) => [n, {}])), read: {} }
    const filtered = filterTeamTools(tools, false)
    expect(Object.keys(filtered)).toEqual(["read"])
    expect(Object.keys(tools).length).toBe(11)
    expect(filterTeamTools(tools, true)).toBe(tools)
    expect(filterTeamTools(tools, undefined)).toBe(tools)
  })

  test("buildTeamGuidance covers all team states and skips child/disabled", () => {
    expect(buildTeamGuidance({ enabled: false, isRoot: true, team: null })).toBeNull()
    expect(buildTeamGuidance({ enabled: true, isRoot: false, team: null })).toBeNull()
    const none = buildTeamGuidance({ enabled: true, isRoot: true, team: null })!
    expect(none).toContain("team_create")
    expect(none).toContain("team_propose_plan")
    expect(none).toContain("简单问答")
    expect(none).toContain("不要要求用户手动创建团队")
    const planning = buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status: "planning", planStatus: "draft", planRejectedReason: "" } })!
    expect(planning).toContain("禁止再次调用 team_create")
    expect(planning).toContain("team_propose_plan")
    expect(buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status: "planning", planStatus: "awaiting_approval" } })!).toContain("等待人类")
    expect(buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status: "planning", planStatus: "rejected", planRejectedReason: "补充测试" } })!).toContain("补充测试")
    for (const status of ["active", "blocked", "integration_ready"]) {
      expect(buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status, planStatus: "approved" } })!).toContain("team_finalize")
    }
    for (const status of ["awaiting_acceptance", "completed"]) {
      const text = buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status, planStatus: "approved" } })!
      expect(text).toContain("team_add_task")
      expect(text).toContain("重新激活")
    }
    expect(buildTeamGuidance({ enabled: true, isRoot: true, team: { id: ROOT, title: "T", status: "cancelled", planStatus: "approved" } })!).toContain("终态")
  })
})

describe("team-mode: storage & draft lifecycle", () => {
  test("setDraftTeamModeRecord writes/disables, token guards clearing, and claim requires new root + TTL", async () => {
    const { env } = await setup()
    const storage = env.ctx().storage
    const at = 1_700_000_000_000
    const disabled = await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at })
    expect(disabled.ok).toBe(true)
    expect(disabled.draft.version).toBe(1)
    expect(disabled.draft.enabled).toBe(false)
    expect(disabled.draft.at).toBe(at)
    expect(disabled.token).toBeTruthy()
    expect(await storage.get(draftKeyForDirectory(DIR))).toEqual(disabled.draft)

    // 旧会话（created 早于草稿）不认领
    const old = await claimDraftTeamMode(storage, { rootSessionID: ROOT, sessionCreatedAt: at - 1, directory: DIR, at: at + 1000 })
    expect(old.claimed).toBe(false)
    expect(await storage.get(teamModeKey(ROOT))).toBeUndefined()

    // 新根会话在 TTL 内认领：写入显式关闭并清除草稿
    const claimed = await claimDraftTeamMode(storage, { rootSessionID: "ses_new", sessionCreatedAt: at + 1, directory: DIR, at: at + 1000 })
    expect(claimed.claimed).toBe(true)
    expect(await storage.get(teamModeKey("ses_new"))).toEqual({ version: 1, enabled: false, updatedAt: at + 1000 })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()

    // token 不匹配不清除他人新草稿
    await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: at + 2000 })
    const mismatch = await setDraftTeamModeRecord(storage, { directory: DIR, enabled: true, token: "stale" })
    expect(mismatch.cleared).toBe(false)
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeTruthy()
    const cleared = await setDraftTeamModeRecord(storage, { directory: DIR, enabled: true })
    expect(cleared.cleared).toBe(true)
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()

    // 超过 TTL 的草稿过期清理，不认领
    await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at })
    const expired = await claimDraftTeamMode(storage, {
      rootSessionID: "ses_late",
      sessionCreatedAt: at + 100,
      directory: DIR,
      at: at + DRAFT_TTL_MS + 1000,
    })
    expect(expired.claimed).toBe(false)
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect(await storage.get(teamModeKey("ses_late"))).toBeUndefined()
  })

  test("engine.setDraftTeamMode and setTeamMode integration + changed reason=team.mode", async () => {
    const { env, engine } = await setup()
    const draft = await engine.setDraftTeamMode({ directory: DIR, enabled: false })
    expect(draft.ok).toBe(true)
    expect(draft.draft.enabled).toBe(false)
    expect(draft.token).toBeTruthy()
    const cleared = await engine.setDraftTeamMode({ directory: DIR, enabled: true, token: draft.token })
    expect(cleared.cleared).toBe(true)

    const off = await engine.setTeamMode(ROOT, false)
    expect(off.ok).toBe(true)
    expect(off.teamMode).toEqual({ enabled: false, explicit: true, rootSessionID: ROOT, isRoot: true, defaultEnabled: true })
    expect(env.changed.at(-1)?.payload.reason).toBe("team.mode")
    expect(env.changed.at(-1)?.payload.enabled).toBe(false)
    expect(await env.ctx().storage.get(teamModeKey(ROOT))).toMatchObject({ version: 1, enabled: false })
    const snap = await engine.snapshot(ROOT)
    expect(snap.teamMode).toEqual({ enabled: false, explicit: true, rootSessionID: ROOT, isRoot: true, defaultEnabled: true })

    const on = await engine.setTeamMode(ROOT, true)
    expect(on.teamMode.enabled).toBe(true)
    expect((await engine.snapshot(ROOT)).teamMode.enabled).toBe(true)
  })
})

describe("team-mode: session hooks, hard guards and RPC", () => {
  test("session hooks filter all 10 tools when disabled, inject guidance in context only, never call exclusive", async () => {
    const { env, engine } = await setup()
    // 防死锁断言：hook 不得触碰 exclusive/snapshot/getStatus
    const origExclusive = (engine as any).exclusive.bind(engine)
    const origSnapshot = (engine as any).snapshot.bind(engine)
    const origGetStatus = (engine as any).getStatus.bind(engine)
    ;(engine as any).exclusive = () => { throw new Error("engine.exclusive forbidden in session hook") }
    ;(engine as any).snapshot = () => { throw new Error("engine.snapshot forbidden in session hook") }
    ;(engine as any).getStatus = () => { throw new Error("engine.getStatus forbidden in session hook") }
    expect(readFileSync(new URL("../src/team-mode.ts", import.meta.url), "utf8")).not.toContain("exclusive(")

    const ctx = env.ctx()
    const contextEvent = makeEvent()
    const contextResult = await evaluateSessionHook(contextEvent, { ctx, engine, injectGuidance: true })
    expect(contextResult.enabled).toBe(true)
    expect(contextResult.guidanceInjected).toBe(true)
    expect(contextEvent.system.length).toBe(2)
    expect(contextEvent.system[1].type).toBe("text")
    expect(contextEvent.system[1].text).toContain("team_create")
    expect(Object.keys(contextEvent.tools).length).toBe(10)

    // compaction/generate 仅过滤工具，不注入指引
    const compaction = makeEvent()
    await evaluateSessionHook(compaction, { ctx, engine, injectGuidance: false })
    expect(compaction.system.length).toBe(1)
    const generate = makeEvent()
    await evaluateSessionHook(generate, { ctx, engine, injectGuidance: false })
    expect(generate.system.length).toBe(1)

    ;(engine as any).exclusive = origExclusive
    await engine.setTeamMode(ROOT, false)
    ;(engine as any).exclusive = () => { throw new Error("engine.exclusive forbidden in session hook") }
    ;(engine as any).snapshot = () => { throw new Error("engine.snapshot forbidden in session hook") }
    ;(engine as any).getStatus = () => { throw new Error("engine.getStatus forbidden in session hook") }
    for (const injectGuidance of [true, false]) {
      const disabled = makeEvent()
      await evaluateSessionHook(disabled, { ctx, engine, injectGuidance })
      expect(Object.keys(disabled.tools)).toEqual([])
      expect(disabled.system.length).toBe(1)
    }
    ;(engine as any).exclusive = origExclusive
    ;(engine as any).snapshot = origSnapshot
    ;(engine as any).getStatus = origGetStatus
  })

  test("child sessions inherit root mode: tools filtered, no guidance, setTeamMode rejected", async () => {
    const { env, engine } = await setup()
    env.addSession("ses_child", { parentID: ROOT })
    env.addSession("ses_grandchild", { parentID: "ses_child" })
    await engine.setTeamMode(ROOT, false)
    const snap = await engine.snapshot("ses_grandchild")
    expect(snap.teamMode).toEqual({ enabled: false, explicit: true, rootSessionID: ROOT, isRoot: false, defaultEnabled: true })
    await expect(engine.setTeamMode("ses_grandchild", true)).rejects.toThrow("只有顶层根会话")
    const child = makeEvent("ses_grandchild")
    await evaluateSessionHook(child, { ctx: env.ctx(), engine, injectGuidance: true })
    expect(Object.keys(child.tools)).toEqual([])
    expect(child.system.length).toBe(1)
    const guard = await evaluateToolGuard(env.ctx(), { tool: "team_create", sessionID: "ses_grandchild" }).catch((e) => e)
    expect(String(guard.message)).toContain("已关闭")
  })

  test("execute.before blocks team_* when mode is off and keeps sandbox hook otherwise", async () => {
    const env = new ModeEnv()
    envs.push(env)
    const cleanup = await plugin.setup(env.ctx())
    cleanups.push(cleanup)
    expect(env.sessionHooks.size).toBe(3)
    expect(env.toolHooks.length).toBe(1)
    expect(env.ctx().__teamSessionHooksReady).toBe(true)

    const guard = env.toolHooks[0]
    await guard({ tool: "team_create", sessionID: ROOT })
    await expect(guard({ tool: "team_exec", sessionID: ROOT, input: { command: "true" } })).resolves.toBeUndefined()
    await expect(guard({ tool: "read", sessionID: ROOT })).resolves.toBeUndefined()

    const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    engines.push(engine)
    await engine.start()
    await engine.setTeamMode(ROOT, false)
    for (const name of TEAM_TOOL_NAMES) {
      await expect(guard({ tool: name, sessionID: ROOT })).rejects.toThrow("团队工具不可用")
    }
    await expect(guard({ tool: "read", sessionID: ROOT })).resolves.toBeUndefined()
    await expect(engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"] })).rejects.toThrow("已关闭「团队」模式")

    // 所有 3 个 session hook 均过滤全部 10 个 team 工具；关闭模式不注入指引
    for (const kind of ["context", "compaction", "generate"]) {
      const event = makeEvent(ROOT)
      await env.sessionHooks.get(kind)!(event)
      expect(Object.keys(event.tools)).toEqual([])
      expect(event.system.length).toBe(1)
    }
    // 开启后仅 context 注入指引
    await engine.setTeamMode(ROOT, true)
    for (const kind of ["context", "compaction", "generate"]) {
      const event = makeEvent(ROOT)
      await env.sessionHooks.get(kind)!(event)
      expect(Object.keys(event.tools).length).toBe(10)
      expect(event.system.length).toBe(kind === "context" ? 2 : 1)
    }
  })

  test("session hook registration failure logs warning and degrades gracefully", async () => {
    const env = new ModeEnv()
    env.sessionHookFail = true
    envs.push(env)
    const warnings: string[] = []
    const orig = console.warn
    console.warn = (...args: any[]) => { warnings.push(args.join(" ")) }
    try {
      const cleanup = await plugin.setup(env.ctx())
      cleanups.push(cleanup)
    } finally {
      console.warn = orig
    }
    expect(env.ctx().__teamSessionHooksReady).toBe(false)
    expect(warnings.some((line) => line.includes("session hook registration failed"))).toBe(true)
  })

  test("setTeamMode guards: child rejected, active team rejected, terminal allowed", async () => {
    const { env, engine } = await setup()
    env.addSession("ses_child", { parentID: ROOT })
    await expect(engine.setTeamMode("ses_child", false)).rejects.toThrow("只有顶层根会话")

    await engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"] })
    const snap = await engine.snapshot(ROOT)
    expect(snap.teamMode.enabled).toBe(true)
    await expect(engine.setTeamMode(ROOT, false)).rejects.toThrow("不能关闭团队模式")

    await engine.cancelTeam(ROOT, "done")
    const off = await engine.setTeamMode(ROOT, false)
    expect(off.teamMode.enabled).toBe(false)
    const deleted = await engine.deleteTeam(ROOT)
    expect(deleted.ok).toBe(true)
    await expect(engine.createTeam(ROOT, { title: "T2", brief: "B2", acceptanceCriteria: ["ok"] })).rejects.toThrow("已关闭「团队」模式")
  })

  test("draft claim on first new root session occurs before model request via context hook", async () => {
    const { env, engine } = await setup()
    const at = Date.now()
    await engine.setDraftTeamMode({ directory: DIR, enabled: false })
    env.addSession("ses_new", { time: { created: at + 10 } })
    const event = makeEvent("ses_new")
    await evaluateSessionHook(event, { ctx: env.ctx(), engine, injectGuidance: true, at: at + 50 })
    expect(Object.keys(event.tools)).toEqual([])
    expect(event.system.length).toBe(1)
    expect(await env.ctx().storage.get(teamModeKey("ses_new"))).toMatchObject({ version: 1, enabled: false })
    expect(await env.ctx().storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect((await engine.snapshot("ses_new")).teamMode.enabled).toBe(false)
  })

  test("RPC exposes 25 methods including setTeamMode/setDraftTeamMode", () => {
    expect(Object.keys(AgentTeamRpc.methods).length).toBe(25)
    expect(Object.keys(AgentTeamRpc.methods)).toContain("setTeamMode")
    expect(Object.keys(AgentTeamRpc.methods)).toContain("setDraftTeamMode")
    expect(AgentTeamRpc.methods.setTeamMode.input.required).toContain("sessionID")
    expect(AgentTeamRpc.methods.setDraftTeamMode.input.properties).toHaveProperty("directory")
    expect(AgentTeamRpc.methods.setDraftTeamMode.input.properties).toHaveProperty("enabled")
    expect(AgentTeamRpc.methods.setTeamMode.input.properties).toHaveProperty("enabled")
    expect(Object.keys(buildTools({} as any)).length).toBe(10)
  })
})
