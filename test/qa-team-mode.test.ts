import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { TeamEngine } from "../src/engine.ts"
import { AgentTeamRpc } from "../src/rpc.ts"
import { TEAM_TOOL_NAMES, buildTools } from "../src/tools.ts"
import plugin from "../src/index.ts"
import {
  DRAFT_TTL_MS,
  claimDraftTeamMode,
  draftKeyForDirectory,
  evaluateSessionHook,
  evaluateToolGuard,
  normalizeDirKey,
  readRootTeamMode,
  resolveRootSession,
  setDraftTeamModeRecord,
  teamModeKey,
} from "../src/team-mode.ts"

const ROOT = "ses_root"
const DIR = "/qa/work"
const T0 = 1_700_000_000_000
const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

class QaEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-qa-mode-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  hooks = new Map<string, Function>()
  toolHooks: Function[] = []
  permissionHooks: Function[] = []
  changed: any[] = []
  rpcHandlers: any = null
  rpcEvents: any = null
  prompts: { sessionID: string; text: string }[] = []
  counter = 0
  queue: any[] = []
  waiter: (() => void) | null = null
  closed = false
  storageGetThrows = false
  _ctx: any = null

  constructor() {
    this.addSession(ROOT, { time: { created: T0 - 1000, updated: T0 - 1000 } })
  }

  addSession(id: string, info: any = {}) {
    const session = {
      id,
      title: id,
      location: { directory: DIR },
      tokens: tokens(),
      cost: 0,
      time: { created: T0, updated: T0 },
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
          if (env.storageGetThrows) throw new Error("storage unavailable")
          return env.store.has(key) ? JSON.parse(JSON.stringify(env.store.get(key))) : undefined
        },
        async set(key: string, value: any) {
          env.store.set(key, JSON.parse(JSON.stringify(value)))
        },
        async remove(key: string) {
          env.store.delete(key)
        },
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
        async interrupt() { return {} },
        async hook(kind: string, cb: Function) {
          env.hooks.set(kind, cb)
          return { async dispose() { env.hooks.delete(kind) } }
        },
      },
      permission: {
        async hook(kind: string, cb: Function) {
          expect(kind).toBe("evaluate")
          env.permissionHooks.push(cb)
          return { async dispose() {} }
        },
        async assert() { return {} },
      },
      tool: {
        async hook(kind: string, cb: Function) {
          expect(kind).toBe("execute.before")
          env.toolHooks.push(cb)
          return { async dispose() {} }
        },
        async transform() { return { async dispose() {} } },
      },
      agent: {
        async transform() { return { async dispose() {} } },
        async reload() {},
      },
      rpc: {
        async register(_def: any, handlers: any) {
          env.rpcHandlers = handlers
          env.rpcEvents = {
            async emit(name: string, payload: any) { env.changed.push({ name, payload }) },
          }
          return { events: env.rpcEvents, handlers, async dispose() {} }
        },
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

const envs: QaEnv[] = []
const engines: TeamEngine[] = []
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  for (const engine of engines.splice(0)) await engine.stop().catch(() => {})
  for (const env of envs.splice(0)) env.close()
})

async function setup() {
  const env = new QaEnv()
  envs.push(env)
  const engine = new TeamEngine(env.ctx(), {
    emitChanged: async (payload) => { env.changed.push({ name: "changed", payload }) },
  })
  engines.push(engine)
  await engine.start()
  return { env, engine }
}

async function setupPlugin() {
  const env = new QaEnv()
  envs.push(env)
  const cleanup = await plugin.setup(env.ctx())
  cleanups.push(cleanup)
  await new Promise((r) => setTimeout(r, 10))
  return { env }
}

function event(sessionID = ROOT, extra: any = {}) {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "qa", id: "m" },
    system: [{ type: "text", text: "base" }],
    messages: [],
    options: {},
    tools: Object.fromEntries(TEAM_TOOL_NAMES.map((name) => [name, { description: name, input: {} }])),
    ...extra,
  }
}

describe("QA team-mode: default, explicit persistence and root resolution", () => {
  test("snapshot with no team reports defaultEnabled=true, explicit=false, root flags", async () => {
    const { engine } = await setup()
    const snap = await engine.snapshot(ROOT)
    expect(snap.team).toBeNull()
    expect(snap.teamMode).toEqual({
      enabled: true,
      explicit: false,
      rootSessionID: ROOT,
      isRoot: true,
      defaultEnabled: true,
    })
  })

  test("explicit disable/enable persists version=1 record with updatedAt and shows explicit=true", async () => {
    const { env, engine } = await setup()
    const off = await engine.setTeamMode(ROOT, false)
    expect(off.ok).toBe(true)
    expect(off.teamMode).toEqual({ enabled: false, explicit: true, rootSessionID: ROOT, isRoot: true, defaultEnabled: true })
    const rec = await env.ctx().storage.get(teamModeKey(ROOT))
    expect(rec.version).toBe(1)
    expect(rec.enabled).toBe(false)
    expect(rec.updatedAt).toBeGreaterThan(0)
    expect((await engine.snapshot(ROOT)).teamMode.explicit).toBe(true)

    const on = await engine.setTeamMode(ROOT, true)
    expect(on.teamMode.enabled).toBe(true)
    expect((await env.ctx().storage.get(teamModeKey(ROOT))).enabled).toBe(true)
    expect((await engine.snapshot(ROOT)).teamMode).toEqual(on.teamMode)
  })

  test("child inherits root mode across parentID/parentId chain, never gets its own record and cannot toggle", async () => {
    const { env, engine } = await setup()
    env.addSession("ses_a", { parentID: ROOT })
    env.addSession("ses_b", { parentId: "ses_a" })
    env.addSession("ses_c", { parentID: "ses_b" })
    expect((await engine.snapshot("ses_c")).teamMode).toEqual({
      enabled: true,
      explicit: false,
      rootSessionID: ROOT,
      isRoot: false,
      defaultEnabled: true,
    })
    await engine.setTeamMode(ROOT, false)
    expect((await engine.snapshot("ses_c")).teamMode).toEqual({
      enabled: false,
      explicit: true,
      rootSessionID: ROOT,
      isRoot: false,
      defaultEnabled: true,
    })
    expect(await env.ctx().storage.get(teamModeKey("ses_c"))).toBeUndefined()
    await expect(engine.setTeamMode("ses_c", true)).rejects.toThrow("只有顶层根会话")
    await expect(engine.createTeam("ses_c", { title: "T", brief: "B", acceptanceCriteria: ["ok"] })).rejects.toThrow("子智能体会话")
  })

  test("missing parent, cycle and >64 parent depth degrade to defaultEnabled without claiming root", async () => {
    const info = new Map<string, any>([
      ["orphan", { id: "orphan", parentID: "gone" }],
      ["c1", { id: "c1", parentID: "c2" }],
      ["c2", { id: "c2", parentID: "c1" }],
    ])
    for (let i = 0; i < 70; i++) info.set(`d${i}`, { id: `d${i}`, parentID: i === 0 ? undefined : `d${i - 1}` })
    const get = async (id: string) => info.get(id) || null
    expect(await resolveRootSession("orphan", get)).toBeNull()
    expect(await resolveRootSession("c1", get)).toBeNull()
    expect(await resolveRootSession("d69", get)).toBeNull()

    const { env, engine } = await setup()
    env.addSession("ses_orphan", { parentID: "ses_missing_parent" })
    const snap = await engine.snapshot("ses_orphan")
    expect(snap.teamMode.enabled).toBe(true)
    expect(snap.teamMode.isRoot).toBe(false)
    expect(snap.teamMode.defaultEnabled).toBe(true)
    await engine.setTeamMode(ROOT, false)
    // 父链断裂时不能把断链会话误判为根并继承不存在的关系；默认开启，工具仍可见
    expect((await engine.snapshot("ses_orphan")).teamMode.enabled).toBe(true)
  })

  test("storage/session failures and malformed mode records degrade to default enabled safely", async () => {
    const { env, engine } = await setup()
    await env.ctx().storage.set(teamModeKey(ROOT), { version: 99, enabled: false })
    expect((await engine.snapshot(ROOT)).teamMode).toEqual({
      enabled: true,
      explicit: false,
      rootSessionID: ROOT,
      isRoot: true,
      defaultEnabled: true,
    })
    await env.ctx().storage.set(teamModeKey(ROOT), { version: 1, enabled: "false", updatedAt: 1 })
    expect((await engine.snapshot(ROOT)).teamMode.enabled).toBe(true)
    await env.ctx().storage.remove(teamModeKey(ROOT))

    // session.hook 层对 storage/session 异常无锁降级为默认开启，不会阻塞模型请求
    env.storageGetThrows = true
    const ev = event("ses_unknown")
    const result = await evaluateSessionHook(ev, { ctx: env.ctx(), engine, injectGuidance: true })
    expect(result.enabled).toBe(true)
    expect(Object.keys(ev.tools).length).toBe(TEAM_TOOL_NAMES.length)
    env.storageGetThrows = false
  })
})

describe("QA team-mode: draft pending claim and multi-window boundaries", () => {
  test("DRAFT_TTL_MS is fixed at 10 minutes (600_000 ms)", () => {
    expect(DRAFT_TTL_MS).toBe(600_000)
  })

  test("leaving or cancelling draft clears server draft with token and GUI departure paths exist", async () => {
    const { env, engine } = await setup()
    const storage = env.ctx().storage
    const created = await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 })
    expect(created.token).toBeTruthy()
    // 取消/离开草稿：携带 token 清除服务端草稿；旧 token 无法清除更新的草稿
    const cleared = await engine.setDraftTeamMode({ directory: DIR, enabled: true, token: created.token })
    expect(cleared).toMatchObject({ ok: true, cleared: true, draft: null })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()

    const again = await engine.setDraftTeamMode({ directory: DIR, enabled: false })
    const stale = await engine.setDraftTeamMode({ directory: DIR, enabled: true, token: created.token })
    expect(stale).toMatchObject({ ok: true, cleared: false, reason: "token_mismatch" })
    expect(await storage.get(draftKeyForDirectory(DIR))).toMatchObject({ token: again.token })

    // GUI 离开草稿路径源码契约（具体行为由 qa-gui-behavior.test.ts 驱动验证）
    const gui = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    expect(gui).toContain("function scheduleDraftDeparture(")
    expect(gui).toContain("async function clearServerDraft(")
    expect(gui).toContain("pendingDepartures.set(dir")
    expect(gui).toContain("runPendingDeparture(dir)")
    expect(gui).toContain("scheduleDraftDeparture(previousDir")
  })

  test("only a new root session created after draft.at within TTL claims; explicit record wins", async () => {
    const { env } = await setup()
    const storage = env.ctx().storage
    const draft = await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 })
    expect(draft.token).toBeTruthy()

    // old root before draft
    expect(await claimDraftTeamMode(storage, { rootSessionID: ROOT, sessionCreatedAt: T0 - 1, directory: DIR, at: T0 + 10 })).toMatchObject({ claimed: false })
    expect(await storage.get(teamModeKey(ROOT))).toBeUndefined()
    expect(await storage.get(draftKeyForDirectory(DIR))).toEqual(draft.draft)

    // explicit mode already written prevents claim through readRootTeamMode
    await storage.set(teamModeKey("ses_explicit"), { version: 1, enabled: true, updatedAt: T0 - 100 })
    const explicitMode = await readRootTeamMode(env.ctx(), "ses_explicit", {
      info: { time: { created: T0 + 1 }, location: { directory: DIR } },
      claimDraft: true,
      at: T0 + 20,
    })
    expect(explicitMode.enabled).toBe(true)
    expect(explicitMode.draftClaimed).toBe(false)
    expect(await storage.get(draftKeyForDirectory(DIR))).toEqual(draft.draft)

    // new child session cannot claim
    const childMode = await readRootTeamMode(env.ctx(), "ses_child", {
      info: { parentID: ROOT, time: { created: T0 + 1 }, location: { directory: DIR } },
      claimDraft: true,
      at: T0 + 20,
    })
    expect(childMode.draftClaimed).toBe(false)
    expect(await storage.get(draftKeyForDirectory(DIR))).toEqual(draft.draft)

    // TTL exact boundary claims and clears draft
    const claimed = await claimDraftTeamMode(storage, {
      rootSessionID: "ses_fresh",
      sessionCreatedAt: T0 + 1,
      directory: DIR,
      at: T0 + DRAFT_TTL_MS,
    })
    expect(claimed.claimed).toBe(true)
    expect(await storage.get(teamModeKey("ses_fresh"))).toEqual({ version: 1, enabled: false, updatedAt: T0 + DRAFT_TTL_MS })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
  })

  test("TTL expiry, future clock skew and malformed drafts are cleared without claiming", async () => {
    const { env } = await setup()
    const storage = env.ctx().storage
    await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 })
    expect(await claimDraftTeamMode(storage, { rootSessionID: "s1", sessionCreatedAt: T0 + 1, directory: DIR, at: T0 + DRAFT_TTL_MS + 1 })).toMatchObject({ claimed: false, reason: "no_draft" })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect(await storage.get(teamModeKey("s1"))).toBeUndefined()

    await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 + 5000 })
    expect(await claimDraftTeamMode(storage, { rootSessionID: "s2", sessionCreatedAt: T0 + 6000, directory: DIR, at: T0 + 1000 })).toMatchObject({ claimed: false })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect(await storage.get(teamModeKey("s2"))).toBeUndefined()

    await storage.set(draftKeyForDirectory(DIR), { version: 2, enabled: false, at: T0, token: "old" })
    expect(await claimDraftTeamMode(storage, { rootSessionID: "s3", sessionCreatedAt: T0 + 1, directory: DIR, at: T0 + 10 })).toMatchObject({ claimed: false })
    expect(await storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect(await storage.get(teamModeKey("s3"))).toBeUndefined()
  })

  test("directory normalization and token guard prevent stale window from clearing newer draft", async () => {
    const { env, engine } = await setup()
    expect(normalizeDirKey(`${DIR}/sub/../`)).toBe(`${DIR}`)
    const first = await engine.setDraftTeamMode({ directory: `${DIR}/`, enabled: false })
    expect(first.ok).toBe(true)
    expect(first.directory).toBe(DIR)
    const second = await engine.setDraftTeamMode({ directory: DIR, enabled: false })
    expect(second.token).not.toBe(first.token)
    const staleClear = await engine.setDraftTeamMode({ directory: DIR, enabled: true, token: first.token })
    expect(staleClear).toMatchObject({ ok: true, cleared: false, reason: "token_mismatch" })
    expect(await env.ctx().storage.get(draftKeyForDirectory(DIR))).toMatchObject({ token: second.token })
    const freshClear = await engine.setDraftTeamMode({ directory: DIR, enabled: true, token: second.token })
    expect(freshClear.cleared).toBe(true)
    expect(await env.ctx().storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    await expect(setDraftTeamModeRecord(env.ctx().storage, { directory: "   ", enabled: false })).rejects.toThrow("有效的目录")
    // 空目录在 RPC 层回退到 ctx.location.directory，而不是报错
    expect((await engine.setDraftTeamMode({ directory: "   ", enabled: false })).directory).toBe(DIR)
  })

  test("draft claim does not delete a replacement draft written concurrently by another window", async () => {
    const { env } = await setup()
    const storage = env.ctx().storage
    await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 })
    const origGet = storage.get.bind(storage)
    let injected = false
    storage.get = async (key: string) => {
      const value = await origGet(key)
      if (key === draftKeyForDirectory(DIR) && !injected && value?.token) {
        injected = true
        await setDraftTeamModeRecord(storage, { directory: DIR, enabled: false, at: T0 + 10 })
      }
      return value
    }
    const claimed = await claimDraftTeamMode(storage, { rootSessionID: "ses_new", sessionCreatedAt: T0 + 20, directory: DIR, at: T0 + 30 })
    expect(claimed.claimed).toBe(true)
    const current = await origGet(draftKeyForDirectory(DIR))
    expect(current).toBeTruthy()
    expect(current.token).not.toBe(claimed.draft.token)
  })

  test("all three session hooks claim draft before model request without engine locks", async () => {
    const { env, engine } = await setup()
    const origExclusive = (engine as any).exclusive.bind(engine)
    const origSnapshot = (engine as any).snapshot.bind(engine)
    const origGetStatus = (engine as any).getStatus.bind(engine)
    const draft = await engine.setDraftTeamMode({ directory: DIR, enabled: false })
    expect(draft.ok).toBe(true)
    const at = Date.now()
    env.addSession("ses_next", { time: { created: at + 5, updated: at + 5 } })

    // 持有引擎全局状态锁模拟「引擎持锁发 prompt」；session hook 不得等待该锁（防死锁）
    const { mkdirSync, writeFileSync, rmSync } = await import("node:fs")
    mkdirSync(env.lockPath)
    writeFileSync(
      `${env.lockPath}/owner`,
      JSON.stringify({ pid: process.pid, at: Date.now(), token: "qa-held-lock" }),
    )
    try {
      ;(engine as any).exclusive = () => { throw new Error("session hook must not call engine.exclusive") }
      ;(engine as any).snapshot = () => { throw new Error("session hook must not call engine.snapshot") }
      ;(engine as any).getStatus = () => { throw new Error("session hook must not call engine.getStatus") }
      const hooks = ["context", "compaction", "generate"] as const
      const results = await Promise.all(hooks.map(async (kind) => {
        const ev = event("ses_next")
        await evaluateSessionHook(ev, { ctx: env.ctx(), engine, injectGuidance: kind === "context", at: at + 50 })
        return ev
      }))
      for (const ev of results) {
        expect(Object.keys(ev.tools)).toEqual([])
        expect(ev.system.length).toBe(1)
      }
    } finally {
      ;(engine as any).exclusive = origExclusive
      ;(engine as any).snapshot = origSnapshot
      ;(engine as any).getStatus = origGetStatus
      rmSync(env.lockPath, { recursive: true, force: true })
    }
    expect(await env.ctx().storage.get(teamModeKey("ses_next"))).toMatchObject({ version: 1, enabled: false })
    expect(await env.ctx().storage.get(draftKeyForDirectory(DIR))).toBeUndefined()
    expect((await engine.snapshot("ses_next")).teamMode.enabled).toBe(false)
  })
})

describe("QA team-mode: tool filtering, guidance branches, hard guards and RPC", () => {
  test("all 10 team tools removed on disabled hooks and preserved on enabled; non-team tools untouched", async () => {
    const { env, engine } = await setupPlugin()
    const rpc = env.rpcHandlers
    const toolsWithOther = { ...event().tools, read: { description: "read" }, bash: { description: "bash" } }
    expect(TEAM_TOOL_NAMES.length).toBe(10)
    await rpc.setTeamMode({ sessionID: ROOT, enabled: false })
    for (const kind of ["context", "compaction", "generate"]) {
      const ev = event(ROOT, { tools: { ...toolsWithOther } })
      await env.hooks.get(kind)!(ev)
      expect(Object.keys(ev.tools).sort()).toEqual(["bash", "read"])
      expect(ev.system.length).toBe(1)
    }
    await rpc.setTeamMode({ sessionID: ROOT, enabled: true })
    for (const kind of ["context", "compaction", "generate"]) {
      const ev = event(ROOT, { tools: { ...toolsWithOther } })
      await env.hooks.get(kind)!(ev)
      expect(Object.keys(ev.tools).sort()).toEqual([...TEAM_TOOL_NAMES, "bash", "read"].sort())
      expect(ev.system.length).toBe(kind === "context" ? 2 : 1)
    }
  })

  test("guidance injects text-only SystemPart and branches on every team status", async () => {
    const { env, engine } = await setup()
    const ctx = env.ctx()
    const teamBase = { id: ROOT, title: "QA", status: "planning", planStatus: "draft" }
    const expected = [
      [{ team: null }, ["team_create", "team_propose_plan", "不要要求用户手动创建团队", "简单问答"]],
      [{ team: { ...teamBase, planStatus: "draft" } }, ["禁止再次调用 team_create", "team_propose_plan", "验收标准"]],
      [{ team: { ...teamBase, planStatus: "awaiting_approval" } }, ["等待人类", "禁止再次调用 team_create"]],
      [{ team: { ...teamBase, planStatus: "rejected", planRejectedReason: "补齐测试" } }, ["补齐测试", "team_propose_plan"]],
      [{ team: { ...teamBase, status: "active" } }, ["team_add_task", "team_finalize", "禁止再次调用 team_create"]],
      [{ team: { ...teamBase, status: "blocked" } }, ["阻塞", "team_add_task"]],
      [{ team: { ...teamBase, status: "integration_ready" } }, ["team_finalize", "全部任务已通过审查"]],
      [{ team: { ...teamBase, status: "awaiting_acceptance" } }, ["team_add_task", "重新激活", "等待人类验收"]],
      [{ team: { ...teamBase, status: "completed" } }, ["team_add_task", "重新激活", "已完成最终验收"]],
      [{ team: { ...teamBase, status: "cancelled" } }, ["终态", "不能在当前会话复活"]],
    ] as const
    for (const [input, needles] of expected) {
      engine.findTeamBySession = () => (input as any).team
      const ev = event(ROOT)
      const res = await evaluateSessionHook(ev, { ctx, engine, injectGuidance: true })
      expect(res.guidanceInjected).toBe(true)
      expect(ev.system[1].type).toBe("text")
      const text = String(ev.system[1].text)
      for (const needle of needles) expect(text).toContain(needle)
      expect(Array.isArray(ev.system)).toBe(true)
    }
    // 子会话与关闭模式均不注入指引，但仍过滤工具
    engine.findTeamBySession = () => null
    env.addSession("ses_child", { parentID: ROOT })
    const child = event("ses_child")
    const childRes = await evaluateSessionHook(child, { ctx, engine, injectGuidance: true })
    expect(childRes.guidanceInjected).toBe(false)
    expect(child.system.length).toBe(1)
    await engine.setTeamMode(ROOT, false)
    const off = event(ROOT)
    const offRes = await evaluateSessionHook(off, { ctx, engine, injectGuidance: true })
    expect(offRes.guidanceInjected).toBe(false)
    expect(Object.keys(off.tools)).toEqual([])
  })

  test("execute.before rejects all 10 team_* names when disabled, supports info.name fallback and allows non-team", async () => {
    const { env } = await setupPlugin()
    const guard = env.toolHooks[0]
    expect(env.hooks.size).toBe(3)
    await expect(guard({ tool: "team_create", sessionID: ROOT })).resolves.toBeUndefined()
    await expect(guard({ info: { name: "team_status" }, sessionID: ROOT })).resolves.toBeUndefined()
    await expect(guard({ tool: "read", sessionID: ROOT })).resolves.toBeUndefined()
    await env.rpcHandlers.setTeamMode({ sessionID: ROOT, enabled: false })
    for (const name of TEAM_TOOL_NAMES) {
      await expect(guard({ tool: name, sessionID: ROOT })).rejects.toThrow("当前根会话已关闭「团队」模式")
    }
    await expect(guard({ info: { name: "team_add_task" }, sessionID: ROOT })).rejects.toThrow("团队工具不可用")
    await expect(guard({ tool: "bash", sessionID: ROOT, input: { command: "true" } })).resolves.toBeUndefined()
    await expect(evaluateToolGuard(env.ctx(), { tool: "unknown_tool", sessionID: ROOT })).resolves.toEqual({ blocked: false })
  })

  test("with team mode off, execute.before still runs evaluateSandboxToolHook and permission.hook stays effective", async () => {
    const { env } = await setupPlugin()
    const teamID = "team_qa_guard"
    const team = {
      id: teamID,
      rootSessionID: ROOT,
      title: "QA Guard",
      status: "active",
      planStatus: "approved",
      directory: DIR,
      concurrency: 1,
      parallelWrites: false,
      sandboxMode: "read-only",
      sandboxNetwork: "deny",
      sandboxGitWrites: "off",
      members: [{ sessionID: "ses_member", role: "backend", status: "running", taskID: "task1", phase: "execute" }],
      tasks: [{ id: "task1", status: "in_progress", mode: "write", writeScopes: ["src/a"], requiredEvidence: ["test"] }],
      revision: 1,
      boardRevision: 1,
      metrics: {},
      activity: [],
      messages: [],
      leadOutbox: [],
    }
    await env.ctx().storage.set(`team:${teamID}`, team)
    env.addSession("ses_member", {
      parentID: ROOT,
      metadata: { agentTeam: { teamID, taskID: "task1" } },
    })
    expect(env.permissionHooks.length).toBe(1)
    expect(env.toolHooks.length).toBe(1)
    expect(env.ctx().__teamSandboxHookReady).toBe(true)
    expect((await env.rpcHandlers.setTeamMode({ sessionID: ROOT, enabled: false })).ok).toBe(true)

    // 权限 hook 仍然生效：沙箱团队禁止 shell
    const permEvent: any = { sessionID: "ses_member", action: "shell", resources: ["ls"] }
    await env.permissionHooks[0](permEvent)
    expect(permEvent.effect).toBe("deny")
    expect(String(permEvent.message)).toContain("沙箱模式禁止使用该工具")

    // execute.before 先通过 evaluateToolGuard（非 team_* 工具），再进入 evaluateSandboxToolHook 并拦截 bash
    await expect(env.toolHooks[0]({ tool: "bash", sessionID: "ses_member", input: { command: "true" } }))
      .rejects.toThrow("沙箱模式（read-only）禁止调用工具「bash」")
    await expect(env.toolHooks[0]({ tool: "team_exec", sessionID: "ses_member" }))
      .rejects.toThrow("团队工具不可用")

    // 关闭沙箱后同一非团队工具放行，且团队模式关闭仍不影响
    await env.ctx().storage.set(`team:${teamID}`, { ...team, sandboxMode: "off" })
    await expect(env.toolHooks[0]({ tool: "bash", sessionID: "ses_member", input: { command: "true" } }))
      .resolves.toBeUndefined()
  })

  test("createTeam enforces mode guard and disabled mode cannot create teams even via RPC", async () => {
    const { env, engine } = await setup()
    await engine.setTeamMode(ROOT, false)
    await expect(engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"] })).rejects.toThrow("已关闭「团队」模式")
    const rpcCreate = buildTools(engine).find((t) => t.name === "team_create")!
    const denied = await rpcCreate.execute({}, { sessionID: ROOT })
    expect(String(denied.content)).toContain("已关闭「团队」模式")
    expect((await engine.snapshot(ROOT)).team).toBeNull()
    await engine.setTeamMode(ROOT, true)
    const created = await rpcCreate.execute({ title: "T", brief: "B", acceptanceCriteria: ["ok"] }, { sessionID: ROOT })
    expect(String(created.content)).toContain("teamID=")
    expect((await engine.snapshot(ROOT)).team.id).toBe(ROOT)
  })

  test("setTeamMode refuses every active lifecycle status and allows completed/cancelled; changed reason=team.mode", async () => {
    const { env, engine } = await setup()
    await engine.createTeam(ROOT, { title: "T", brief: "B", acceptanceCriteria: ["ok"] })
    const originalFind = engine.findTeamBySession.bind(engine)
    for (const status of ["planning", "active", "blocked", "integration_ready", "awaiting_acceptance"]) {
      engine.findTeamBySession = () => ({ id: ROOT, title: "T", status })
      await expect(engine.setTeamMode(ROOT, false)).rejects.toThrow(`status=${status}`)
      expect((await engine.setTeamMode(ROOT, true)).ok).toBe(true)
    }
    for (const status of ["completed", "cancelled"]) {
      engine.findTeamBySession = () => ({ id: ROOT, title: "T", status })
      expect((await engine.setTeamMode(ROOT, false)).ok).toBe(true)
      expect((await engine.setTeamMode(ROOT, true)).ok).toBe(true)
    }
    engine.findTeamBySession = originalFind
    env.changed.splice(0)
    const on = await engine.setTeamMode(ROOT, true)
    expect(on.ok).toBe(true)
    expect(env.changed.at(-1)).toMatchObject({ name: "changed", payload: { reason: "team.mode", rootSessionID: ROOT, enabled: true, explicit: true } })
    expect((await engine.cancelTeam(ROOT, "done")).ok).toBe(true)
    const off = await engine.setTeamMode(ROOT, false)
    expect(off.ok).toBe(true)
    expect(env.changed.at(-1)?.payload).toMatchObject({ reason: "team.mode", enabled: false })
    expect((await engine.snapshot(ROOT)).teamMode.enabled).toBe(false)
  })

  test("concurrent setTeamMode calls serialize and last write wins without losing changed events", async () => {
    const { env, engine } = await setup()
    await Promise.all([
      engine.setTeamMode(ROOT, false),
      engine.setTeamMode(ROOT, true),
      engine.setTeamMode(ROOT, false),
    ])
    const snap = await engine.snapshot(ROOT)
    expect(snap.teamMode.enabled).toBe(false)
    expect((await env.ctx().storage.get(teamModeKey(ROOT))).enabled).toBe(false)
    expect(env.changed.filter((e) => e.payload?.reason === "team.mode").length).toBe(3)
  })

  test("RPC contract exposes 25 methods, setTeamMode errors return ok:false and changed event emits", async () => {
    const { env } = await setupPlugin()
    expect(Object.keys(AgentTeamRpc.methods).length).toBe(25)
    expect(Object.keys(env.rpcHandlers).length).toBe(25)
    expect(readFileSync(new URL("../src/team-mode.ts", import.meta.url), "utf8")).not.toContain("exclusive(")
    const invalid = await env.rpcHandlers.setTeamMode({ sessionID: "ses_missing", enabled: false })
    expect(invalid.ok).toBe(false)
    expect(typeof invalid.error).toBe("string")
    const off = await env.rpcHandlers.setTeamMode({ sessionID: ROOT, enabled: false })
    expect(off.ok).toBe(true)
    expect(env.changed.some((e) => e.name === "changed" && e.payload?.reason === "team.mode")).toBe(true)
  })
})
