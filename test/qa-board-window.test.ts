import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const OTHER_ROOT = "ses_other_root"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

function makeTeam(overrides: any = {}) {
  return {
    id: "team-1",
    title: "看板侧边栏测试团队",
    brief: "验证右侧边栏看板",
    status: "active",
    revision: 3,
    rootSessionID: ROOT,
    template: "standard",
    concurrency: 4,
    planStatus: "approved",
    tasks: [
      {
        id: "t1",
        title: "任务一",
        status: "pending",
        role: "frontend",
        ownerRole: "frontend",
        reviewerRole: "review",
        acceptanceCriteria: ["通过测试"],
        requiredEvidence: ["test"],
        writeScopes: ["gui"],
      },
      { id: "t2", title: "任务二", status: "in_progress", role: "backend" },
    ],
    members: [{ sessionID: "ses_member_1", role: "frontend", status: "idle" }],
    messages: [],
    activity: [],
    metrics: { reworkRounds: 0 },
    ...overrides,
  }
}

const tick = async (ms = 12) => {
  for (let i = 0; i < ms; i++) await new Promise((r) => setTimeout(r, 5))
}

function walk(node: any): any[] {
  if (!node || typeof node !== "object") return []
  const out = [node]
  for (const child of node.children || []) out.push(...walk(child))
  return out
}

interface BoardPanelHarness {
  source: string
  panels: any[]
  windows: any[]
  commands: any[]
  slots: any[]
  pill: any
  panelCalls: any[]
  panelStateCalls: any[]
  rpcCalls: { method: string; input: any }[]
  toasts: { type: string; args: any[] }[]
  waitCalls: number[]
  fireCalls: number
  windowsCalled: () => boolean
  panelState: string
  setPanelState: (state: string) => void
  renderPanel: (props: any) => any
  renderBoard: (props: any) => any
  renderPill: (sessionID: string) => any
  runCommand: (id: string) => void
  fireEvent: (payload: any) => void
  wait: (ms?: number) => Promise<void>
}

function makeGui(options: any = {}): BoardPanelHarness {
  const source = readFileSync(GUI_URL, "utf8")
  expect(source.startsWith('import plugin from "@opencode/plugin"\nimport ui from "@opencode/ui"')).toBe(true)
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const state: BoardPanelHarness = {
    source,
    panels: [],
    windows: [],
    commands: [],
    slots: [],
    pill: null as any,
    panelCalls: [],
    panelStateCalls: [],
    rpcCalls: [],
    toasts: [],
    waitCalls: [],
    fireCalls: 0,
    windowsCalled: () => windowCalled,
    panelState: "closed",
    setPanelState: (next: string) => { state.panelState = next },
    renderPanel: null as any,
    renderBoard: null as any,
    renderPill: null as any,
    runCommand: null as any,
    fireEvent: (payload: any) => eventConnect?.({ data: payload }),
    wait: tick,
  }
  let windowCalled = false
  let version = 0
  let eventConnect: ((event: any) => void) | null = null
  const noop = () => {}
  const signal = {
    Fire() { version += 1; state.fireCalls += 1 },
    Version() { return version },
  }
  const routedSession = options.routed === undefined ? { id: ROOT, directory: DIR } : options.routed
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => ({ id, directory: DIR, created: 1 }),
      Routed: () => routedSession,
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
        const team = typeof options.team === "function" ? options.team(input) : options.team === undefined ? makeTeam() : options.team
        const output = name === "snapshot"
          ? { ok: true, team, settings: {}, now: Date.now(), teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: true, defaultEnabled: true } }
          : name === "listTeams"
            ? { ok: true, teams: options.teams || [], settings: {} }
            : { ok: true }
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: (fn: (event: any) => void) => { eventConnect = fn } }),
    },
    Toast: {
      Success(...args: any[]) { state.toasts.push({ type: "Success", args }) },
      Error(...args: any[]) { state.toasts.push({ type: "Error", args }) },
      Info(...args: any[]) { state.toasts.push({ type: "Info", args }) },
    },
    Dialog: {
      SelectAsync: async () => undefined,
      PromptAsync: async () => undefined,
      ConfirmAsync: async () => undefined,
    },
    Layout: {
      SideWidth: () => 720,
      TogglePanel: noop,
      Focus: noop,
      OpenPanel: (id: string, opts: any) => { state.panelCalls.push({ id, options: opts }) },
      PanelState: (id: string, sessionId?: string) => {
        state.panelStateCalls.push({ id, sessionId })
        return state.panelState
      },
    },
    Composer: { Focus: noop },
    Tabs: { Open: noop },
    // 看板迁移到侧边栏后不应再访问 Windows 服务；任何调用都显式记录并失败。
    Windows: new Proxy({}, {
      get(_target, key: string) {
        return (...args: any[]) => {
          windowCalled = true
          throw new Error(`team-board 不再使用 Windows.${key}(${args.join(",")})`)
        }
      },
    }),
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    AddSlot: (slot: any) => { state.slots.push(slot); return { Withdraw: noop, Refresh: noop } },
    AddPanel: (panel: any) => state.panels.push(panel),
    AddWindow: (win: any) => state.windows.push(win),
    AddComposerPill: (pill: any) => { state.pill = pill },
    AddSettingsPage: noop,
    AddMentionProvider: noop,
    AddCommand: (cmd: any) => state.commands.push(cmd),
  }
  const pluginMock = { defineWindow: (setup: (c: any) => void) => ({ setup }) }
  const uiMock = new Proxy({}, {
    get: (_t, name: string) => (first: any, ...rest: any[]) =>
      name === "text" || name === "icon"
        ? { kind: name, text: first, props: rest[0] || {}, children: rest.slice(1).flat() }
        : { kind: name, props: first || {}, children: rest.flat() },
  })
  let pollTicks = 0
  let otherWaits = 0
  const taskMock = {
    spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) },
    wait: (seconds = 0) => {
      state.waitCalls.push(seconds)
      if (seconds >= 2 && pollTicks++ < 30) {
        return new Promise((resolve) => setTimeout(() => resolve(seconds), 6))
      }
      if (seconds < 2 && otherWaits++ < 20) {
        return new Promise((resolve) => setTimeout(() => resolve(seconds), 1))
      }
      return new Promise(() => {})
    },
  }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const view = {
    Memo: (_key: string, _memoVersion: string, render: () => any) => render(),
    Handler: (fn: () => void) => fn,
  }
  const panel = state.panels.find((p) => p.id === "team")
  const board = state.panels.find((p) => p.id === "team-board")
  expect(panel).toBeTruthy()
  expect(board).toBeTruthy()
  state.renderPanel = (props: any) => panel.render(view, props)
  state.renderBoard = (props: any) => board.render(view, props)
  state.renderPill = (sessionID: string) => state.pill.show({ sessionId: sessionID })
  state.runCommand = (id: string) => state.commands.find((c) => c.id === id).run()
  return state
}

function byKey(root: any, key: string) {
  return walk(root).find((n) => n.props?.key === key)
}

function buttonByText(root: any, label: string) {
  return walk(root).find((n) => n.kind === "button" && n.props?.text === label)
}

function textItems(root: any, needle: string) {
  return walk(root).filter((n) => n.kind === "text" && String(n.text || "").includes(needle))
}

describe("QA board-panel-sidebar: 任务看板迁移到右侧边栏", () => {
  test("不再注册 team-board 独立窗口，改为注册右侧栏 Panel", () => {
    const gui = makeGui()
    expect(gui.windows.length).toBe(0)
    expect(gui.source).not.toContain("ctx.AddWindow(")
    expect(gui.source).not.toContain("Windows.Open(")
    expect(gui.source).not.toContain('GetService("Windows")')
    expect(gui.source).not.toContain("BOARD_TOP_INSET")
    expect(gui.source).not.toContain("boardWorkArea")
    expect(gui.source).not.toContain("scheduleBoardNormalBounds")

    const board = gui.panels.find((p) => p.id === "team-board")
    expect(board).toMatchObject({
      id: "team-board",
      title: "任务看板",
      description: "查看任务列、计划与交付进度",
      icon: "layout-right",
      width: 720,
      order: 16,
      mobile: { title: "任务看板", order: 16, kind: "menu", icon: "layout-right" },
    })
    expect(typeof board.onFocus).toBe("function")
    expect(typeof board.render).toBe("function")
    expect(gui.panels.find((p) => p.id === "team")).toMatchObject({ id: "team", title: "团队", order: 15 })
  })

  test("团队面板、任务区、输入框胶囊与 /team-board 命令均通过 Layout.OpenPanel 打开侧边栏，不调用 Windows", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const mainBoardButton = buttonByText(gui.renderPanel({ sessionId: ROOT }), "打开任务看板")
    expect(mainBoardButton).toBeTruthy()
    const firesBefore = gui.fireCalls
    mainBoardButton.props.onPress()
    expect(gui.panelCalls).toEqual([{ id: "team-board", options: { sessionId: ROOT, mode: "open" } }])
    expect(gui.fireCalls).toBe(firesBefore)
    expect(gui.windowsCalled()).toBe(false)

    byKey(gui.renderPanel({ sessionId: ROOT }), "tasks-head-board").props.onPress()
    expect(gui.panelCalls.length).toBe(2)
    expect(gui.panelCalls[1]).toEqual({ id: "team-board", options: { sessionId: ROOT, mode: "open" } })

    const pill = gui.renderPill(ROOT)
    pill.rows.find((row: any) => row.id === "board").run()
    expect(gui.panelCalls.length).toBe(3)
    expect(gui.panelCalls[2]).toEqual({ id: "team-board", options: { sessionId: ROOT, mode: "open" } })

    gui.runCommand("board")
    expect(gui.panelCalls.length).toBe(4)
    expect(gui.panelCalls[3]).toEqual({ id: "team-board", options: { sessionId: ROOT, mode: "open" } })
    expect(gui.windowsCalled()).toBe(false)
  })

  test("子会话打开侧边栏看板时传入当前 routed sessionId", async () => {
    const gui = makeGui({ routed: { id: "ses_child", directory: DIR } })
    gui.renderPanel({ sessionId: "ses_child" })
    await gui.wait()
    const commandCallsBefore = gui.panelCalls.length
    gui.runCommand("board")
    expect(gui.panelCalls.length).toBe(commandCallsBefore + 1)
    expect(gui.panelCalls.at(-1)).toEqual({ id: "team-board", options: { sessionId: "ses_child", mode: "open" } })
    expect(gui.windowsCalled()).toBe(false)
  })

  test("侧边栏看板渲染任务列、计划/最终报告与刷新控件，不含窗口按钮和团队消息", async () => {
    const gui = makeGui({
      team: makeTeam({
        planStatus: "awaiting_approval",
        finalReport: { summary: "已完成" },
        dispatchPaused: true,
        pauseReason: "等待人工",
      }),
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = gui.renderBoard({ width: 720, height: 900 })
    expect(tree.props).toMatchObject({ px: 14, pb: 14, pt: 14, gap: 12 })
    expect(tree.props.scrollY).toBe(true)
    for (const key of ["col:pending", "col:active", "col:review", "col:blocked", "col:done", "col:cancelled"]) {
      expect(byKey(tree, key)).toBeTruthy()
    }
    expect(byKey(tree, "columns:0")).toBeTruthy()
    expect(byKey(tree, "columns:1")).toBeTruthy()
    expect(byKey(tree, "columns:2")).toBeUndefined()
    expect(textItems(tree, "任务一").length).toBeGreaterThan(0)
    expect(textItems(tree, "等待人工").length).toBeGreaterThan(0)
    expect(walk(tree).some((n) => n.kind === "iconButton" && n.props?.icon === "refresh")).toBe(true)
    expect(buttonByText(tree, "恢复派发")).toBeTruthy()
    expect(buttonByText(tree, "铺满窗口")).toBeUndefined()
    expect(buttonByText(tree, "还原窗口")).toBeUndefined()
    expect(byKey(tree, "section:messages")).toBeUndefined()
    expect(textItems(tree, "团队消息").length).toBe(0)
    expect(gui.windowsCalled()).toBe(false)
  })

  test("看板按侧边栏宽度响应式排布列与滚动，多团队时保留团队选择器", async () => {
    const other = makeTeam({ id: "team-2", title: "第二个团队", status: "completed", rootSessionID: OTHER_ROOT, revision: 1 })
    const gui = makeGui({
      team: (input: any) => (input.sessionID === OTHER_ROOT ? other : makeTeam()),
      teams: [{ rootSessionID: ROOT, team: makeTeam() }, { rootSessionID: OTHER_ROOT, team: other }],
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()

    const narrow = gui.renderBoard({ width: 620, height: 900 })
    await gui.wait()
    expect(byKey(narrow, "columns:0")).toBeTruthy()
    expect(byKey(narrow, "columns:1")).toBeTruthy()
    expect(byKey(narrow, "columns:2")).toBeTruthy()
    expect(narrow.props.scrollY).toBe(true)

    const wide = gui.renderBoard({ width: 1280, height: 900 })
    expect(byKey(wide, "columns:0")).toBeTruthy()
    expect(byKey(wide, "columns:1")).toBeUndefined()
    expect(wide.props.scrollY).toBe(false)
    expect(byKey(wide, "team-board-picker")).toBeTruthy()
  })

  test("无团队空态与加载态不含还原窗口按钮，打开任务看板按钮使用 Layout.OpenPanel", async () => {
    const gui = makeGui({ team: null })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const empty = gui.renderBoard({ width: 720, height: 800 })
    expect(textItems(empty, "还没有可展示的智能体团队").length).toBe(1)
    expect(buttonByText(empty, "刷新团队列表")).toBeTruthy()
    expect(buttonByText(empty, "打开团队面板")).toBeTruthy()
    expect(buttonByText(empty, "还原窗口")).toBeUndefined()
    expect(buttonByText(empty, "铺满窗口")).toBeUndefined()

    // 加载态按钮（无缓存 entry）同样走侧边栏面板
    const loadingGui = makeGui({ team: null })
    const loading = loadingGui.renderPanel({ sessionId: "ses_loading" })
    const loadingBoard = buttonByText(loading, "打开任务看板")
    expect(loadingBoard).toBeTruthy()
    const before = loadingGui.panelCalls.length
    loadingBoard.props.onPress()
    expect(loadingGui.panelCalls.length).toBe(before + 1)
    expect(loadingGui.panelCalls.at(-1).id).toBe("team-board")
    expect(loadingGui.windowsCalled()).toBe(false)
  })

  test("背景轮询通过 Layout.PanelState 感知看板面板打开状态并刷新数据", async () => {
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      const gui = makeGui({ routed: { id: "ses_other", directory: DIR }, team: (input: any) => (input.sessionID === ROOT ? makeTeam() : null) })
      gui.renderPanel({ sessionId: ROOT })
      await gui.wait()
      expect(gui.panelStateCalls.length).toBeGreaterThan(0)
      expect(gui.panelStateCalls.every((call) => call.id === "team-board")).toBe(true)
      const countRootSnapshots = () => gui.rpcCalls.filter((c) => c.method === "snapshot" && c.input.sessionID === ROOT).length

      // 让初始 wanted 条目全部过期，隔离出「看板面板打开」对 activeRootKey 的保活刷新
      offset += 25000
      gui.setPanelState("closed")
      const beforeClosed = countRootSnapshots()
      await new Promise((r) => setTimeout(r, 30))
      expect(countRootSnapshots()).toBe(beforeClosed)

      gui.setPanelState("listed")
      await new Promise((r) => setTimeout(r, 30))
      expect(countRootSnapshots()).toBe(beforeClosed)

      gui.setPanelState("selected")
      await new Promise((r) => setTimeout(r, 30))
      const selectedCount = countRootSnapshots()
      expect(selectedCount).toBeGreaterThan(beforeClosed)

      offset += 3000
      gui.setPanelState("visible")
      await new Promise((r) => setTimeout(r, 30))
      expect(countRootSnapshots()).toBeGreaterThan(selectedCount)
      expect(gui.windowsCalled()).toBe(false)
    } finally {
      Date.now = realNow
    }
  })

  test("GUI 源码不调用受限的 Symbol()，避免 Psychoscript 运行时崩溃", () => {
    expect(readFileSync(GUI_URL, "utf8")).not.toContain("Symbol(")
  })
})
