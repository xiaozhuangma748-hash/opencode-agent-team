import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const CHILD = "ses_child"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

type RpcHandler = (method: string, input: any) => any | Promise<any>

interface GuiHarness {
  rpcCalls: { method: string; input: any }[]
  toasts: { type: string; args: any[] }[]
  changedFires: number
  slotRefreshes: { id: string; at: string }[]
  sideWidthCalls: number
  waitCalls: number[]
  deferCalls: (() => void)[]
  memoVersions: { key: string; version: string }[]
  layoutFocusCalls: string[]
  composerFocusCalls: number
  order: string[]
  eventConnect: ((event: any) => void) | null
  sessions: Map<string, any>
  render: (props: any) => any
  fireEvent: (payload: any) => void
  wait: () => Promise<void>
  flushDefer: () => void
}

const tick = async () => {
  // 等待两层 0.02s 宿主唤醒与异步 RPC 完成
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 8))
}

function walk(node: any): any[] {
  if (!node || typeof node !== "object") return []
  const out = [node]
  for (const child of node.children || []) out.push(...walk(child))
  return out
}

// 递归跨越状态宿主 wrapper 定位原生动效开关，兼容 ui.row/ui.box 包裹
function toggleSwitch(tree: any) {
  const hit = walk(tree).find((n) => n.kind === "switch" && n.props?.key === "team-mode-toggle")
  expect(hit).toBeTruthy()
  return hit
}

function toggleLabel(tree: any) {
  const hit = walk(tree).find((n) => n.kind === "text" && n.props?.key === "team-mode-toggle-label")
  expect(hit).toBeTruthy()
  return hit
}

function toggleHostKey(tree: any) {
  const host = walk(tree).find((n) => typeof n.props?.key === "string" && n.props.key.startsWith("team-mode-toggle-host:"))
  expect(host).toBeTruthy()
  return host.props.key
}

function clickToggle(tree: any) {
  const sw = toggleSwitch(tree)
  sw.props.onChange({ checked: !sw.props.checked })
}

function makeGui(handler: RpcHandler, options: {
  withRefresh?: boolean
  withoutDefer?: boolean
  withoutComposer?: boolean
  withoutComposerFocus?: boolean
  withoutLayoutFocus?: boolean
} = {}): GuiHarness {
  const source = readFileSync(GUI_URL, "utf8")
  expect(source.startsWith('import plugin from "@opencode/plugin"\nimport ui from "@opencode/ui"')).toBe(true)
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const state: GuiHarness = {
    rpcCalls: [],
    toasts: [],
    changedFires: 0,
    slotRefreshes: [],
    sideWidthCalls: 0,
    waitCalls: [],
    deferCalls: [],
    memoVersions: [],
    layoutFocusCalls: [],
    composerFocusCalls: 0,
    order: [],
    eventConnect: null,
    sessions: new Map<string, any>([
      [ROOT, { id: ROOT, directory: DIR, created: 1 }],
      [CHILD, { id: CHILD, parentId: ROOT, directory: DIR, created: 1 }],
    ]),
    render: null as any,
    fireEvent: (payload: any) => state.eventConnect?.({ data: payload }),
    wait: tick,
    // 模拟宿主在当前 handler/event batch 结束、帧提交前排空 defer 回调
    flushDefer: () => {
      const queued = deferQueue.splice(0)
      for (const fn of queued) fn()
    },
  }
  const deferQueue: (() => void)[] = []
  let version = 0
  const noop = () => {}
  const signal = {
    Fire() { state.changedFires += 1; version += 1 },
    Version() { return version },
  }
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => state.sessions.get(id) || null,
      Routed: () => ({ id: ROOT, directory: DIR }),
      List: () => [{ id: ROOT, directory: DIR }],
      Changed: { Connect: noop },
      RoutedChanged: { Connect: noop },
    },
    Server: {
      EncodeUri: (value: string) => encodeURIComponent(value),
      async RequestAsync(_method: string, url: string, body: any) {
        const m = String(url).match(/\/api\/rpc\/agent-team\/([^?]+)/)
        const name = m ? decodeURIComponent(m[1]) : ""
        const input = body?.input || {}
        state.rpcCalls.push({ method: name, input })
        state.order.push(`rpc:${name}`)
        const output = await handler(name, input)
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: (fn: (event: any) => void) => { state.eventConnect = fn } }),
    },
    Toast: {
      Success(...args: any[]) { state.toasts.push({ type: "Success", args }) },
      Error(...args: any[]) { state.toasts.push({ type: "Error", args }) },
      Info(...args: any[]) { state.toasts.push({ type: "Info", args }) },
    },
    Layout: {
      SideWidth: () => { state.sideWidthCalls += 1; return 240 },
      Focus: options.withoutLayoutFocus
        ? undefined
        : (key: string) => { state.layoutFocusCalls.push(key); state.order.push(`layout.focus:${key}`) },
    },
    Composer: options.withoutComposerFocus
      ? {}
      : { Focus: () => { state.composerFocusCalls += 1; state.order.push("composer.focus") } },
    Windows: { IsOpen: () => false, Changed: { Connect: noop } },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const slots: any[] = []
  const ctx = {
    GetService: (name: string) => {
      if (options.withoutComposer && name === "Composer") throw new Error("Composer service missing")
      return serviceProxy[name as keyof typeof serviceProxy]
    },
    CreateSignal: () => signal,
    AddSlot: (slot: any) => {
      slots.push(slot)
      const contribution = options.withRefresh === false
        ? { Withdraw: noop }
        : {
            Withdraw: noop,
            Refresh() { state.slotRefreshes.push({ id: slot.id, at: slot.at }) },
          }
      return contribution
    },
    AddPanel: noop,
    AddWindow: noop,
    AddComposerPill: noop,
    AddSettingsPage: noop,
    AddMentionProvider: noop,
    AddCommand: noop,
  }
  const pluginMock = { defineWindow: (setup: (c: any) => void) => ({ setup }) }
  const uiMock = new Proxy({}, {
    get: (_t, name: string) => (first: any, ...rest: any[]) =>
      name === "text" || name === "icon"
        ? { kind: name, text: first, props: rest[0] || {}, children: rest.slice(1).flat() }
        : { kind: name, props: first, children: rest.flat() },
  })
  const taskMock: Record<string, any> = {
    spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) },
    wait: (seconds = 0) => {
      state.waitCalls.push(seconds)
      const ms = Number(seconds) * 1000
      // 短延时（<1s）按秒数真实 resolve，以验证 kickRepaint；长轮询保持 pending
      if (Number.isFinite(ms) && ms > 0 && ms < 1000) {
        return new Promise((resolve) => setTimeout(() => resolve(seconds), ms))
      }
      return new Promise(() => {})
    },
  }
  if (!options.withoutDefer) {
    taskMock.defer = (fn: () => void) => {
      state.deferCalls.push(fn)
      deferQueue.push(fn)
    }
  }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const toolbar = slots.find((s) => s.id === "team-mode-toggle" && s.at === "composer.toolbar")
  expect(toolbar).toBeTruthy()
  const view = {
    Memo: (key: string, version: string, render: () => any) => {
      state.memoVersions.push({ key, version })
      return render()
    },
    Handler: (fn: () => void) => fn,
  }
  state.render = (props: any) => toolbar.render(view, props)
  return state
}

const defaultHandler: RpcHandler = (method) => {
  if (method === "snapshot") return { ok: true, team: null, settings: {}, now: Date.now() }
  if (method === "listTeams") return { ok: true, teams: [], settings: {} }
  return { ok: true }
}

describe("QA GUI composer.toolbar team toggle: executable behavior", () => {
  test("defaults to enabled before snapshot, supports compact, hides on child session, defaults draft to enabled", () => {
    const gui = makeGui(defaultHandler)
    const root = toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR }))
    expect(root.kind).toBe("switch")
    expect(root.props.checked).toBe(true)
    expect(root.props.disabled).toBe(false)
    expect(root.props.label).toBe("团队模式开关")
    expect(root.props.help).toContain("当前根会话已开启团队模式")
    expect(toggleLabel(gui.render({ sessionId: ROOT, directory: DIR })).text).toBe("团队")

    const compactTree = gui.render({ sessionId: ROOT, directory: DIR, compact: true })
    const compact = toggleSwitch(compactTree)
    expect(compact.props.checked).toBe(true)
    expect(toggleLabel(compactTree).text).toBe("团队")
    expect(toggleLabel(compactTree).props.size).toBe(12)
    expect(walk(compactTree).find((n) => n.kind === "button" && n.props?.key === "team-mode-toggle")).toBeUndefined()

    expect(gui.render({ sessionId: CHILD, directory: DIR })).toBeNull()
    const draftTree = gui.render({ directory: DIR })
    const draft = toggleSwitch(draftTree)
    expect(draft.kind).toBe("switch")
    expect(draft.props.checked).toBe(true)
    expect(draft.props.help).toContain("新会话默认开启")
    expect(toggleLabel(draftTree).text).toBe("团队")
  })

  test("root toggle calls setTeamMode, updates UI on success and rolls back on ok:false or RPC exception", async () => {
    let modeCall = 0
    const gui = makeGui((method, input) => {
      if (method === "setTeamMode") {
        modeCall += 1
        if (modeCall === 1) return { ok: true, teamMode: { ...input, enabled: false, explicit: true, isRoot: true, defaultEnabled: true }, message: "已关闭会话团队模式" }
        if (modeCall === 2) return { ok: false, error: "当前根会话有未结束的团队，不能关闭团队模式" }
        throw new Error("RPC transport down")
      }
      return defaultHandler(method, input)
    })

    const before = toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR }))
    expect(before.props.checked).toBe(true)
    expect(toggleHostKey(gui.render({ sessionId: ROOT, directory: DIR }))).toBe("team-mode-toggle-host:session")
    const refreshesBefore = gui.slotRefreshes.length
    clickToggle(before)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.disabled).toBe(true)
    // 点击后立即请求宿主刷新团队开关贡献，不等 RPC 返回
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "setTeamMode")).toEqual([
      { method: "setTeamMode", input: { sessionID: ROOT, enabled: false } },
    ])
    expect(gui.toasts.some((t) => t.type === "Success" && String(t.args[1]).includes("已关闭"))).toBe(true)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore + 1)
    const disabled = toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR }))
    expect(disabled.props.checked).toBe(false)
    expect(disabled.props.disabled).toBe(false)

    // 失败（ok:false）：乐观状态回滚并 Toast.Error，同时再次 Refresh
    const changesBefore = gui.changedFires
    const refreshesBeforeFailure = gui.slotRefreshes.length
    clickToggle(disabled)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.disabled).toBe(true)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeFailure)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(true)
    await gui.wait()
    expect(gui.toasts.at(-1)).toMatchObject({ type: "Error" })
    expect(String(gui.toasts.at(-1)?.args[1])).toContain("不能关闭团队模式")
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
    expect(gui.changedFires).toBeGreaterThan(changesBefore)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeFailure + 1)

    // 失败（RPC 异常）：同样立即乐观刷新、回滚并 Toast.Error
    const refreshesBeforeThrow = gui.slotRefreshes.length
    clickToggle(gui.render({ sessionId: ROOT, directory: DIR }))
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeThrow)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(true)
    await gui.wait()
    expect(gui.toasts.at(-1)?.type).toBe("Error")
    expect(String(gui.toasts.at(-1)?.args[1])).toContain("RPC transport down")
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeThrow + 1)
    expect(gui.slotRefreshes.every((r) => r.id === "team-mode-toggle" && r.at === "composer.toolbar")).toBe(true)
  })

  test("draft toggle calls setDraftTeamMode, writes draftMode on success and rolls back previous on failure", async () => {
    let draftCall = 0
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        draftCall += 1
        if (draftCall === 1) return { ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: "tok1" }, token: "tok1", directory: DIR }
        if (draftCall === 2) return { ok: false, error: "draft rpc failed" }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      return defaultHandler(method, input)
    })

    const first = toggleSwitch(gui.render({ directory: DIR }))
    expect(toggleHostKey(gui.render({ directory: DIR }))).toBe("team-mode-toggle-host:draft")
    const refreshesBefore = gui.slotRefreshes.length
    clickToggle(first)
    // 乐观更新立即触发 Refresh，不等 RPC
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "setDraftTeamMode")[0]).toEqual({
      method: "setDraftTeamMode",
      input: { directory: DIR, enabled: false },
    })
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore + 1)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)

    // enabled:true 携带 token 的失败请求：立即乐观刷新，失败后回滚到 previous（关闭）并再刷新
    const refreshesBeforeFailure = gui.slotRefreshes.length
    clickToggle(gui.render({ directory: DIR }))
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeFailure)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(true)
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "setDraftTeamMode")[1]).toEqual({
      method: "setDraftTeamMode",
      input: { directory: DIR, enabled: true, token: "tok1" },
    })
    expect(gui.toasts.at(-1)?.type).toBe("Error")
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeFailure + 1)

    // 清除成功：视觉状态恢复开启并刷新
    const refreshesBeforeClear = gui.slotRefreshes.length
    clickToggle(gui.render({ directory: DIR }))
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeClear)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(true)
    await gui.wait()
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(true)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBeforeClear + 1)
    expect(gui.slotRefreshes.every((r) => r.id === "team-mode-toggle" && r.at === "composer.toolbar")).toBe(true)
  })

  test("token_mismatch keeps disabled draft with server token and refreshes on each state change", async () => {
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        if (input.enabled === false) return { ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: "tokA" }, token: "tokA", directory: DIR }
        if (input.token === "tokA") return { ok: true, cleared: false, reason: "token_mismatch", draft: { version: 1, enabled: false, at: Date.now(), token: "tokB" }, directory: DIR }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      return defaultHandler(method, input)
    })

    clickToggle(gui.render({ directory: DIR }))
    await gui.wait()
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)

    const beforeMismatch = gui.slotRefreshes.length
    clickToggle(gui.render({ directory: DIR }))
    expect(gui.slotRefreshes.length).toBeGreaterThan(beforeMismatch)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(true)
    await gui.wait()
    expect(gui.toasts.some((t) => t.type === "Error" && String(t.args[1]).includes("其他窗口"))).toBe(true)
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)
    expect(gui.slotRefreshes.length).toBeGreaterThan(beforeMismatch + 1)

    const beforeRetry = gui.slotRefreshes.length
    clickToggle(gui.render({ directory: DIR }))
    expect(gui.slotRefreshes.length).toBeGreaterThan(beforeRetry)
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "setDraftTeamMode").at(-1)?.input).toEqual({
      directory: DIR, enabled: true, token: "tokB",
    })
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(true)
    expect(gui.slotRefreshes.length).toBeGreaterThan(beforeRetry + 1)
  })

  test("no-Refresh contribution in legacy host/mock does not throw on toggles", async () => {
    const gui = makeGui(defaultHandler, { withRefresh: false })
    clickToggle(gui.render({ directory: DIR }))
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)
    await gui.wait()
    expect(toggleSwitch(gui.render({ directory: DIR })).props.checked).toBe(false)

    clickToggle(gui.render({ sessionId: ROOT, directory: DIR }))
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
    await gui.wait()
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
  })

  test("leaving draft clears server draft with token and queues departure while an RPC is in flight", async () => {
    let issuedToken = "tok_immediate"
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        if (input.enabled === false) return { ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: issuedToken }, token: issuedToken, directory: DIR }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      return defaultHandler(method, input)
    })

    clickToggle(gui.render({ directory: DIR }))
    await gui.wait()
    // 切到既有会话（非新提交根会话）触发离开草稿清理
    gui.render({ sessionId: ROOT, directory: DIR })
    await gui.wait()
    expect(gui.rpcCalls.some((c) => c.method === "setDraftTeamMode" && c.input.enabled === true && c.input.token === "tok_immediate")).toBe(true)
    expect(gui.toasts.some((t) => t.type === "Error")).toBe(false)

    // 在途 RPC 期间离开草稿：pendingDepartures 在 Promise 完成后补做清除
    let resolveDraft: (value: any) => void = () => {}
    const pending = new Promise((r) => { resolveDraft = r })
    let slowToken = "tok_deferred"
    const slowGui = makeGui((method, input) => {
      if (method === "setDraftTeamMode" && input.enabled === false) return pending
      if (method === "setDraftTeamMode" && input.enabled === true) return { ok: true, cleared: true, draft: null, directory: DIR }
      return defaultHandler(method, input)
    })
    clickToggle(slowGui.render({ directory: DIR }))
    slowGui.render({ sessionId: ROOT, directory: DIR })
    await slowGui.wait()
    expect(slowGui.rpcCalls.filter((c) => c.method === "setDraftTeamMode").length).toBe(1)
    resolveDraft({ ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: slowToken }, token: slowToken, directory: DIR })
    await slowGui.wait()
    expect(slowGui.rpcCalls.some((c) => c.method === "setDraftTeamMode" && c.input.enabled === true && c.input.token === slowToken)).toBe(true)
  })

  test("changed reason=team.mode refreshes sessionMode and fires changed", async () => {
    const gui = makeGui(defaultHandler)
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(true)
    const before = gui.changedFires
    gui.fireEvent({ reason: "team.mode", rootSessionID: ROOT, enabled: false, explicit: true })
    await gui.wait()
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(false)
    gui.fireEvent({ reason: "team.mode", rootSessionID: ROOT, enabled: true, explicit: true })
    await gui.wait()
    expect(toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR })).props.checked).toBe(true)
    expect(gui.changedFires).toBeGreaterThan(before)
  })

  test("draft switch key stays stable across optimistic/busy/success/rollback so native animation plays", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    let step = 0
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        step += 1
        if (step === 1) return pending
        if (step === 2) return { ok: false, error: "其他窗口冲突，回滚" }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      return defaultHandler(method, input)
    })
    const props = { directory: DIR, compact: true }

    const initial = gui.render(props)
    expect(toggleHostKey(initial)).toBe("team-mode-toggle-host:draft")
    const host = walk(initial).find((n) => n.props?.key === "team-mode-toggle-host:draft")
    expect(host.props.gap).toBe(5)
    expect(host.props.align).toBe("center")
    expect(host.children.length).toBe(2)
    expect(toggleSwitch(initial).props.key).toBe("team-mode-toggle")
    expect(toggleSwitch(initial).props.checked).toBe(true)
    expect(toggleLabel(initial).text).toBe("团队")
    expect(toggleLabel(initial).props.color).toBe("text-base")

    const changedBefore = gui.changedFires
    const refreshesBefore = gui.slotRefreshes.length
    const memoBefore = gui.memoVersions.at(-1)?.version
    clickToggle(toggleSwitch(initial))
    // 不等 RPC 返回：checked=false + disabled=true，宿主与开关 key 均稳定，原生动效不中断
    const optimistic = gui.render(props)
    expect(toggleHostKey(optimistic)).toBe("team-mode-toggle-host:draft")
    expect(toggleSwitch(optimistic).props.key).toBe("team-mode-toggle")
    expect(toggleSwitch(optimistic).props.checked).toBe(false)
    expect(toggleSwitch(optimistic).props.disabled).toBe(true)
    expect(toggleLabel(optimistic).text).toBe("团队")
    expect(toggleLabel(optimistic).props.color).toBe("text-weak")
    expect(gui.changedFires).toBeGreaterThan(changedBefore)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore)
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBefore)
    expect(gui.memoVersions.at(-1)?.version).toContain("team-mode-toggle-host:draft")
    expect(gui.memoVersions.at(-1)?.version).toContain(":0:1:")

    release({ ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: "tokHost" }, token: "tokHost", directory: DIR })
    await gui.wait()
    const committed = gui.render(props)
    expect(toggleHostKey(committed)).toBe("team-mode-toggle-host:draft")
    expect(toggleSwitch(committed).props.checked).toBe(false)
    expect(toggleSwitch(committed).props.disabled).toBe(false)
    expect(gui.rpcCalls.filter((c) => c.method === "setDraftTeamMode")[0]).toEqual({
      method: "setDraftTeamMode",
      input: { directory: DIR, enabled: false },
    })
    expect(gui.memoVersions.at(-1)?.version).not.toBe(gui.memoVersions.at(-2)?.version)

    // 失败回滚：乐观 checked=true/disabled -> 回滚到 checked=false/idle
    const memoBeforeFailure = gui.memoVersions.at(-1)?.version
    clickToggle(toggleSwitch(committed))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBeforeFailure)
    await gui.wait()
    const rolledBack = gui.render(props)
    expect(toggleHostKey(rolledBack)).toBe("team-mode-toggle-host:draft")
    expect(toggleSwitch(rolledBack).props.checked).toBe(false)
    expect(gui.toasts.at(-1)?.type).toBe("Error")
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore + 2)
  })

  test("root switch key stays stable on optimistic, success, failure rollback and changed event", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    let step = 0
    const gui = makeGui((method, input) => {
      if (method === "setTeamMode") {
        step += 1
        if (step === 1) return pending
        return { ok: false, error: "有未结束的团队，不能关闭团队模式" }
      }
      return defaultHandler(method, input)
    })
    const props = { sessionId: ROOT, directory: DIR }

    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    const changedBefore = gui.changedFires
    const refreshesBefore = gui.slotRefreshes.length
    const memoBefore = gui.memoVersions.at(-1)?.version
    clickToggle(gui.render(props))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(toggleSwitch(gui.render(props)).props.disabled).toBe(true)
    expect(gui.changedFires).toBeGreaterThan(changedBefore)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore)
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBefore)

    release({ ok: true, teamMode: { enabled: false, explicit: true, rootSessionID: ROOT, isRoot: true, defaultEnabled: true }, message: "已关闭" })
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)

    const memoBeforeFailure = gui.memoVersions.at(-1)?.version
    clickToggle(gui.render(props))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBeforeFailure)
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(gui.toasts.at(-1)?.type).toBe("Error")

    gui.fireEvent({ reason: "team.mode", rootSessionID: ROOT, enabled: true, explicit: true })
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(true)

    // 从初始 checked=true 点击关闭失败：乐观 checked=false/disabled -> 回滚 -> finally checked=true
    const memoBeforeRollback = gui.memoVersions.at(-1)?.version
    clickToggle(gui.render(props))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBeforeRollback)
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:session")
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(true)
    expect(gui.toasts.at(-1)?.type).toBe("Error")
  })

  test("token_mismatch path keeps switch key stable while checked rolls back and retries", async () => {
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        if (input.enabled === false) return { ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: "tokA" }, token: "tokA", directory: DIR }
        if (input.token === "tokA") return { ok: true, cleared: false, reason: "token_mismatch", draft: { version: 1, enabled: false, at: Date.now(), token: "tokB" }, directory: DIR }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      return defaultHandler(method, input)
    })
    const props = { directory: DIR }

    clickToggle(gui.render(props))
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")

    const memoBeforeMismatch = gui.memoVersions.at(-1)?.version
    clickToggle(gui.render(props))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")
    expect(gui.memoVersions.at(-1)?.version).not.toBe(memoBeforeMismatch)
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")
    expect(gui.toasts.some((t) => t.type === "Error" && String(t.args[1]).includes("其他窗口"))).toBe(true)

    clickToggle(gui.render(props))
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")
    await gui.wait()
    expect(toggleHostKey(gui.render(props))).toBe("team-mode-toggle-host:draft")
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(true)
  })

  test("onChange honors explicit checked, falls back to !enabled, ignores no-op and disabled busy state", async () => {
    const gui = makeGui(defaultHandler)
    const tree = () => gui.render({ sessionId: ROOT, directory: DIR })
    const sw = toggleSwitch(tree())
    expect(sw.props.checked).toBe(true)
    expect(sw.props.label).toBe("团队模式开关")
    expect(sw.props.help).toContain("当前根会话已开启团队模式")

    // 同值不触发 RPC
    sw.props.onChange({ checked: true })
    expect(gui.rpcCalls.filter((c) => c.method === "setTeamMode").length).toBe(0)

    // checked 显式为 false 关闭，随后 help 随状态更新
    sw.props.onChange({ checked: false })
    expect(toggleSwitch(tree()).props.checked).toBe(false)
    expect(toggleSwitch(tree()).props.help).toContain("当前根会话已关闭团队模式")
    expect(toggleLabel(tree()).props.color).toBe("text-weak")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "setTeamMode")).toEqual([
      { method: "setTeamMode", input: { sessionID: ROOT, enabled: false } },
    ])

    // 无 checked 字段时回退为 !enabled；busy 期间 disabled=true
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    const slow = makeGui((method) => (method === "setTeamMode" ? pending : defaultHandler(method, {})))
    const slowProps = { sessionId: ROOT, directory: DIR }
    slow.render(slowProps)
    toggleSwitch(slow.render(slowProps)).props.onChange({})
    expect(toggleSwitch(slow.render(slowProps)).props.disabled).toBe(true)
    expect(toggleHostKey(slow.render(slowProps))).toBe("team-mode-toggle-host:session")
    expect(slow.rpcCalls.filter((c) => c.method === "setTeamMode")).toEqual([
      { method: "setTeamMode", input: { sessionID: ROOT, enabled: false } },
    ])
    release({ ok: true, teamMode: { enabled: false, explicit: true, rootSessionID: ROOT, isRoot: true, defaultEnabled: true } })
    await slow.wait()
    expect(toggleSwitch(slow.render(slowProps)).props.disabled).toBe(false)
  })

  test("toggle click wakes host repaint within 150ms via short wait + host service call, without self-loop", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    const handler = (method: string) => (method === "setDraftTeamMode" || method === "setTeamMode" ? pending : defaultHandler(method, {}))

    for (const props of [{ directory: DIR, compact: true }, { sessionId: ROOT, directory: DIR, compact: true }]) {
      const gui = makeGui(handler)
      gui.render(props)
      // poll loop 的首个 2s wait 可能异步注册，这里只统计短延时唤醒
      await Promise.resolve()
      const before = {
        fires: gui.changedFires,
        refreshes: gui.slotRefreshes.length,
        sideWidth: gui.sideWidthCalls,
        waits: gui.waitCalls.length,
        defers: gui.deferCalls.length,
      }
      clickToggle(gui.render(props))
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      expect(gui.changedFires).toBe(before.fires + 1)
      expect(gui.slotRefreshes.length).toBe(before.refreshes + 1)
      // 同步 Fire/Refresh 之外，还调度了当帧提交前的 task.defer 回调
      expect(gui.deferCalls.length).toBe(before.defers + 1)
      gui.flushDefer()
      expect(gui.changedFires).toBe(before.fires + 2)
      expect(gui.slotRefreshes.length).toBe(before.refreshes + 2)
      expect(gui.sideWidthCalls).toBe(before.sideWidth + 1)
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      expect(gui.deferCalls.length).toBe(before.defers + 1)

      // 无外部交互，<150ms 内应出现两层短延时宿主唤醒与额外 Fire/Refresh
      await new Promise((r) => setTimeout(r, 90))
      expect(gui.waitCalls.slice(before.waits).filter((s) => s < 1)).toEqual([0.02, 0.02])
      expect(gui.sideWidthCalls).toBeGreaterThanOrEqual(before.sideWidth + 3)
      expect(gui.changedFires).toBeGreaterThanOrEqual(before.fires + 4)
      expect(gui.slotRefreshes.length).toBeGreaterThanOrEqual(before.refreshes + 4)
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)

      // kickRepaint 不递归调度：再等待一段仍无新增短等待或唤醒
      const settled = {
        fires: gui.changedFires,
        refreshes: gui.slotRefreshes.length,
        sideWidth: gui.sideWidthCalls,
      }
      await new Promise((r) => setTimeout(r, 120))
      expect(gui.waitCalls.slice(before.waits).filter((s) => s < 1).length).toBe(2)
      expect(gui.changedFires).toBe(settled.fires)
      expect(gui.slotRefreshes.length).toBe(settled.refreshes)
      expect(gui.sideWidthCalls).toBe(settled.sideWidth)
    }
    release({ ok: true, cleared: true, draft: null, directory: DIR })
  })

  test("task.defer submits frame-time repaint with latest optimistic state and never self-loops", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    const handler = (method: string) => (method === "setDraftTeamMode" || method === "setTeamMode" ? pending : defaultHandler(method, {}))

    for (const props of [{ directory: DIR, compact: true }, { sessionId: ROOT, directory: DIR, compact: true }]) {
      const gui = makeGui(handler)
      gui.render(props)
      await Promise.resolve()
      const before = {
        fires: gui.changedFires,
        refreshes: gui.slotRefreshes.length,
        sideWidth: gui.sideWidthCalls,
        defers: gui.deferCalls.length,
      }
      clickToggle(gui.render(props))
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      expect(gui.changedFires).toBe(before.fires + 1)
      expect(gui.slotRefreshes.length).toBe(before.refreshes + 1)
      expect(gui.deferCalls.length).toBe(before.defers + 1)

      // 宿主在 handler 结束、当前帧提交前执行 defer：再次调用宿主服务 + Fire/Refresh
      gui.flushDefer()
      expect(gui.sideWidthCalls).toBe(before.sideWidth + 1)
      expect(gui.changedFires).toBe(before.fires + 2)
      expect(gui.slotRefreshes.length).toBe(before.refreshes + 2)
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      expect(gui.slotRefreshes.every((r) => r.id === "team-mode-toggle" && r.at === "composer.toolbar")).toBe(true)
      // defer 回调不调用 kickRepaint，不会递归排入新的 defer
      expect(gui.deferCalls.length).toBe(before.defers + 1)
      gui.flushDefer()
      expect(gui.changedFires).toBe(before.fires + 2)
      expect(gui.slotRefreshes.length).toBe(before.refreshes + 2)
    }
    release({ ok: true, cleared: true, draft: null, directory: DIR })
  })

  test("task.defer on rollback path repaints latest reverted enabled/checked state", async () => {
    const gui = makeGui((method) => (method === "setTeamMode"
      ? { ok: false, error: "当前根会话有未结束的团队，不能关闭团队模式" }
      : defaultHandler(method, {})))
    const props = { sessionId: ROOT, directory: DIR }
    gui.render(props)
    const defersBefore = gui.deferCalls.length
    const firesBefore = gui.changedFires
    const refreshesBefore = gui.slotRefreshes.length
    clickToggle(gui.render(props))
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
    expect(gui.deferCalls.length).toBeGreaterThan(defersBefore)
    await gui.wait()
    expect(gui.toasts.at(-1)?.type).toBe("Error")
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(true)
    const scheduled = gui.deferCalls.length
    const firesBeforeFlush = gui.changedFires
    const refreshesBeforeFlush = gui.slotRefreshes.length
    gui.flushDefer()
    // 排队的 defer 回调均以回滚后的最新状态提交刷新，且不递归调度
    expect(gui.changedFires).toBe(firesBeforeFlush + (scheduled - defersBefore))
    expect(gui.slotRefreshes.length).toBe(refreshesBeforeFlush + (scheduled - defersBefore))
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(true)
    expect(gui.deferCalls.length).toBe(scheduled)
    expect(gui.changedFires).toBeGreaterThan(firesBefore)
    expect(gui.slotRefreshes.length).toBeGreaterThan(refreshesBefore)
  })

  test("legacy host without task.defer still toggles without throwing and keeps short wait fallback", async () => {
    const gui = makeGui((method, input) => (method === "setTeamMode"
      ? { ok: true, teamMode: { ...input, enabled: false, explicit: true, isRoot: true, defaultEnabled: true } }
      : defaultHandler(method, input)), { withoutDefer: true })
    const props = { sessionId: ROOT, directory: DIR }
    gui.render(props)
    await Promise.resolve()
    expect(gui.deferCalls).toEqual([])
    expect(() => clickToggle(gui.render(props))).not.toThrow()
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
    await gui.wait()
    const shortWaits = gui.waitCalls.filter((s) => s < 1)
    expect(shortWaits.length).toBeGreaterThanOrEqual(2)
    expect(shortWaits.every((s) => s === 0.02)).toBe(true)
    expect(gui.sideWidthCalls).toBeGreaterThanOrEqual(2)
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
  })

  test("onChange focuses toggle before state switch and returns focus to Composer after 80ms", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    const handler = (method: string) => (method === "setDraftTeamMode" || method === "setTeamMode" ? pending : defaultHandler(method, {}))

    for (const props of [{ directory: DIR, compact: true }, { sessionId: ROOT, directory: DIR, compact: true }]) {
      const gui = makeGui(handler)
      gui.render(props)
      await Promise.resolve()
      const before = {
        fires: gui.changedFires,
        refreshes: gui.slotRefreshes.length,
        defers: gui.deferCalls.length,
        composerFocus: gui.composerFocusCalls,
      }
      clickToggle(gui.render(props))

      // 状态切换前先请求焦点，随后同步乐观更新与重绘唤醒
      expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle"])
      const focusAt = gui.order.indexOf("layout.focus:team-mode-toggle")
      const toggleAt = gui.order.indexOf(props.sessionId ? "rpc:setTeamMode" : "rpc:setDraftTeamMode")
      expect(focusAt).toBeGreaterThanOrEqual(0)
      expect(toggleAt).toBe(focusAt + 1)
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      expect(gui.changedFires).toBeGreaterThan(before.fires)
      expect(gui.slotRefreshes.length).toBeGreaterThan(before.refreshes)
      expect(gui.deferCalls.length).toBeGreaterThan(before.defers)
      expect(gui.composerFocusCalls).toBe(before.composerFocus)

      // 80ms 后焦点归还输入框，只调用一次
      await new Promise((r) => setTimeout(r, 130))
      expect(gui.composerFocusCalls).toBe(before.composerFocus + 1)
      expect(gui.order.at(-1)).toBe("composer.focus")
      expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle"])
    }
    release({ ok: true, cleared: true, draft: null, directory: DIR })
  })

  test("no-op onChange does not steal focus or schedule Composer.Focus", async () => {
    const gui = makeGui(defaultHandler)
    const sw = toggleSwitch(gui.render({ sessionId: ROOT, directory: DIR }))
    sw.props.onChange({ checked: sw.props.checked })
    expect(gui.layoutFocusCalls).toEqual([])
    await new Promise((r) => setTimeout(r, 120))
    expect(gui.composerFocusCalls).toBe(0)
  })

  test("focus repaint tolerates missing Composer, missing Focus and missing setTimeout", async () => {
    for (const options of [
      { withoutComposer: true },
      { withoutComposerFocus: true },
      { withoutLayoutFocus: true },
    ]) {
      const gui = makeGui(defaultHandler, options)
      const props = { sessionId: ROOT, directory: DIR }
      expect(() => clickToggle(gui.render(props))).not.toThrow()
      expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
      await new Promise((r) => setTimeout(r, 120))
    }

    const gui = makeGui(defaultHandler)
    const props = { directory: DIR }
    const originalSetTimeout = globalThis.setTimeout
    try {
      ;(globalThis as any).setTimeout = () => { throw new Error("setTimeout unavailable") }
      expect(() => clickToggle(gui.render(props))).not.toThrow()
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
    expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle"])
    expect(toggleSwitch(gui.render(props)).props.checked).toBe(false)
  })
})
