import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const ROOT2 = "ses_root2"
const CHILD = "ses_child"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const DEFAULT_TEMPLATES = [
  { id: "standard", label: "标准小队", roles: ["architect", "backend", "frontend", "test", "review", "docs"] },
]
const DEFAULT_ROLES = [
  { id: "architect", label: "架构师", hat: "边界、接口、技术方案与风险" },
  { id: "backend", label: "后端", hat: "服务端逻辑、数据与接口实现" },
  { id: "frontend", label: "前端", hat: "界面、交互与客户端实现" },
  { id: "docs", label: "文档", hat: "使用说明、变更记录与交付文档" },
  { id: "review", label: "审查与安全", hat: "独立审查、安全与交付把关" },
  { id: "builder", label: "全栈工程师", hat: "精简团队中的端到端实现" },
]

interface GuiHarness {
  rpcCalls: { method: string; input: any }[]
  toastErrors: any[][]
  openTabCalls: any[]
  changedFires: number
  memoVersions: Map<string, string[]>
  eventConnect: ((event: any) => void) | null
  renderPanel: (props: any) => any
  wait: () => Promise<void>
}

const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))
}

function makeMembers() {
  return [
    { id: "m_run", sessionID: "ses_m_run", role: "frontend", status: "running", taskID: "t1", tokens: 32000 },
    { id: "m_idle", sessionID: "ses_m_idle", role: "backend", status: "idle", taskID: "t2", tokens: 8000 },
    { id: "m_err", sessionID: "ses_m_err", role: "architect", status: "error", tokens: 0 },
    { id: "m_done", sessionID: "ses_m_done", role: "docs", status: "done", taskID: "t3", tokens: 20000 },
    {
      id: "m_ret",
      sessionID: "ses_m_ret",
      role: "review",
      status: "running",
      taskID: "t1",
      tokens: 10000,
      retiredAt: 100,
      retiredReason: "任务改派",
    },
    { id: "m_can", sessionID: "ses_m_can", role: "builder", status: "cancelled", tokens: 0 },
  ]
}

function makeTeam(overrides: any = {}) {
  return {
    id: "team-1",
    title: "QA 团队",
    status: "active",
    revision: 7,
    rootSessionID: ROOT,
    template: "standard",
    planStatus: "approved",
    tasks: [
      { id: "t1", title: "任务一", status: "in_progress", role: "frontend", ownerRole: "frontend" },
      { id: "t2", title: "任务二", status: "pending", role: "backend", ownerRole: "backend" },
      { id: "t3", title: "任务三", status: "done", role: "docs", ownerRole: "docs" },
    ],
    members: makeMembers(),
    messages: [{ id: "msg1", text: "团队消息正文", fromRole: "frontend", createdAt: 1 }],
    activity: [{ id: "act1", type: "task.created", text: "动态正文", at: 1 }],
    ...overrides,
  }
}

function makeGui(opts: { snapshotTeam?: (sessionID: string) => any } = {}): GuiHarness {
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
    toastErrors: [],
    openTabCalls: [],
    changedFires: 0,
    memoVersions: new Map(),
    eventConnect: null,
    renderPanel: null as any,
    wait: tick,
  }
  let version = 0
  const noop = () => {}
  const signal = {
    Fire() {
      state.changedFires += 1
      version += 1
    },
    Version() {
      return version
    },
  }
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => ({ id, directory: DIR, created: 1, parentId: id === CHILD ? ROOT : undefined }),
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
        const output =
          name === "snapshot"
            ? {
                ok: true,
                team: (opts.snapshotTeam || (() => makeTeam()))(input.sessionID),
                settings: {},
                templates: DEFAULT_TEMPLATES,
                roles: DEFAULT_ROLES,
                now: Date.now(),
                teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: input.sessionID === ROOT, defaultEnabled: true },
              }
            : { ok: true }
        return { ok: true, json: { output } }
      },
    },
    ServerEvents: { OnEvent: () => ({ Connect: (fn: (event: any) => void) => { state.eventConnect = fn } }) },
    Toast: {
      Success: noop,
      Error: (...args: any[]) => state.toastErrors.push(args),
      Info: noop,
    },
    Dialog: { SelectAsync: async () => "", ConfirmAsync: async () => false, PromptAsync: async () => "" },
    Layout: { SideWidth: () => 360, TogglePanel: noop },
    Windows: { IsOpen: () => false, Changed: { Connect: noop }, Open: noop, Focus: noop },
    Tabs: { Open: (spec: any) => state.openTabCalls.push(spec) },
  }
  // gui/init.ts 从 ctx.GetService("Server").OnEvent 订阅事件
  services.Server.OnEvent = () => ({ Connect: (fn: (event: any) => void) => { state.eventConnect = fn } })
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    AddSlot: noop,
    AddPanel: (panel: any) => { if (panel.id === "team") panelRef = panel },
    AddWindow: noop,
    AddComposerPill: noop,
    AddSettingsPage: noop,
    AddMentionProvider: noop,
    AddCommand: noop,
  }
  let panelRef: any = null
  const uiMock = new Proxy({}, {
    get: (_t, name: string) => (first: any, ...rest: any[]) =>
      name === "text" || name === "icon"
        ? { kind: name, text: first, props: rest[0] || {}, children: rest.slice(1).flat() }
        : { kind: name, props: first, children: rest.flat() },
  })
  const pluginMock = { defineWindow: (setup: (c: any) => void) => ({ setup }) }
  const taskMock = { spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) }, wait: () => new Promise(() => {}) }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  expect(panelRef).toBeTruthy()
  const view = {
    Memo: (key: string, memoVersion: string, render: () => any) => {
      const ck = `${key}|${memoVersion}`
      const list = state.memoVersions.get(key) || []
      if (!list.includes(memoVersion)) list.push(memoVersion)
      state.memoVersions.set(key, list)
      if (!view._cache.has(ck)) view._cache.set(ck, render())
      return view._cache.get(ck)
    },
    _cache: new Map<string, any>(),
    Handler: (fn: () => void) => fn,
  }
  state.renderPanel = (props: any) => panelRef.render(view, props)
  return state
}

function walk(node: any): any[] {
  if (!node || typeof node !== "object") return []
  const out = [node]
  for (const child of node.children || []) out.push(...walk(child))
  return out
}

function byKey(root: any, key: string) {
  return walk(root).find((n) => n.props?.key === key)
}

function byLabel(root: any, needle: string) {
  return walk(root).filter((n) => typeof n.props?.label === "string" && n.props.label.includes(needle))
}

function byText(root: any, needle: string) {
  return walk(root).filter((n) => n.kind === "text" && typeof n.text === "string" && n.text.includes(needle))
}

function expandMembers(tree: any) {
  const hit = byLabel(tree, "，已折叠，点击展开").find((n) => String(n.props.label).startsWith("成员 "))
  expect(hit).toBeTruthy()
  hit!.props.onPress()
}

function stripFunctions(value: any): any {
  if (Array.isArray(value)) return value.map(stripFunctions)
  if (!value || typeof value !== "object") return typeof value === "function" ? "[fn]" : value
  const out: any = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "function") out[k] = stripFunctions(v)
  }
  return out
}

describe("qa-members-stats: 成员分区分组进度条行设计", () => {
  test("默认折叠不渲染汇总/分组/成员行，头部提示与展开态保持原有语义", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = gui.renderPanel({ sessionId: ROOT })

    expect(byKey(tree, "section:members")).toBeTruthy()
    expect(byKey(tree, "section-head:members").props.px).toBe(5)
    expect(byKey(tree, "section-body:members")).toBeUndefined()
    expect(byKey(tree, "members-body")).toBeUndefined()
    expect(byKey(tree, "members-summary")).toBeUndefined()
    expect(byKey(tree, "members-group:active")).toBeUndefined()
    expect(byKey(tree, "m_run")).toBeUndefined()
    expect(byText(tree, "成员用量").length).toBe(0)
    expect(byText(tree, "运行中").length).toBe(0)
    expect(byText(tree, "点击打开子会话").length).toBe(1)
    expect(byText(byKey(tree, "section-head:members"), "成员 6").length).toBe(1)

    expandMembers(tree)
    expect(gui.changedFires).toBeGreaterThan(0)
    const expanded = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(expanded, "section-body:members").props.px).toBe(5)
    expect(byKey(expanded, "members-body")).toBeTruthy()
    expect(byLabel(expanded, "成员 6，已展开，点击收起").length).toBe(1)

    // 收起后再次不渲染行
    byLabel(expanded, "成员 6，已展开，点击收起")[0].props.onPress()
    const collapsed = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(collapsed, "members-body")).toBeUndefined()
    expect(byKey(collapsed, "m_run")).toBeUndefined()
  })

  test("展开后顶部汇总 + 按状态分组显示全部成员，空组不显示", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = gui.renderPanel({ sessionId: ROOT })
    expandMembers(tree)
    const expanded = gui.renderPanel({ sessionId: ROOT })
    const body = byKey(expanded, "members-body")

    const summary = byKey(expanded, "members-summary")
    expect(summary).toBeTruthy()
    expect(byText(summary, "成员用量").length).toBe(1)
    expect(byText(summary, "70.0k tok").length).toBe(1)
    expect(byText(summary, "6 位成员").length).toBe(1)
    expect(body.children[0].props.key).toBe("members-summary")

    expect(byKey(expanded, "members-group:active")).toBeTruthy()
    expect(byKey(expanded, "members-group:done")).toBeTruthy()
    expect(byKey(expanded, "members-group:inactive")).toBeTruthy()
    expect(byText(byKey(expanded, "members-group:active"), "活跃").length).toBe(1)
    expect(byText(byKey(expanded, "members-group:active"), "3").length).toBe(1)
    expect(byText(byKey(expanded, "members-group:done"), "已完成").length).toBe(1)
    expect(byText(byKey(expanded, "members-group:done"), "1").length).toBe(1)
    expect(byText(byKey(expanded, "members-group:inactive"), "已停用").length).toBe(1)
    expect(byText(byKey(expanded, "members-group:inactive"), "2").length).toBe(1)

    // 汇总行置顶；分组顺序与每个成员恰好出现一次（含 error/retired/cancelled）
    const keys = body.children.map((n: any) => n.props.key)
    expect(keys).toEqual([
      "members-summary",
      "members-group:active",
      "m_run",
      "m_idle",
      "m_err",
      "members-group:done",
      "m_done",
      "members-group:inactive",
      "m_ret",
      "m_can",
    ])

    // 只有 done 成员时仅显示「已完成」组
    const doneOnly = makeGui({ snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, members: [makeMembers()[3]] }) })
    doneOnly.renderPanel({ sessionId: ROOT })
    await doneOnly.wait()
    const doneTree = doneOnly.renderPanel({ sessionId: ROOT })
    expandMembers(doneTree)
    const doneExpanded = doneOnly.renderPanel({ sessionId: ROOT })
    expect(byKey(doneExpanded, "members-group:done")).toBeTruthy()
    expect(byKey(doneExpanded, "members-group:active")).toBeUndefined()
    expect(byKey(doneExpanded, "members-group:inactive")).toBeUndefined()
  })

  test("每行头像、名称/次要信息、基于成员总量的进度条、token 数与四舍五入百分比", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    expandMembers(gui.renderPanel({ sessionId: ROOT }))
    const tree = gui.renderPanel({ sessionId: ROOT })

    const row = byKey(tree, "m_run")
    expect(row.props.px).toBeUndefined()
    expect(row.children[0].kind).toBe("box") // avatar
    expect(row.children[0].props.w).toBe(22)
    expect(row.children[0].props.fill).toMatch(/^avatar-/)
    expect(byText(row.children[1], "前端").length).toBe(1)
    expect(byText(row.children[1], "运行中 · #t1").length).toBe(1)
    expect(row.children[1].children[1].props.truncate).toBe(true)

    // 进度条：surface-3 轨道 + 按状态语义色填充，宽度 = 四舍五入占比
    const bar = row.children[2]
    expect(bar.kind).toBe("row")
    expect(bar.props.fill).toBe("surface-3")
    expect(bar.children.length).toBe(1)
    expect(bar.children[0].props).toMatchObject({ key: "fill", w: "46%", fill: "status-warning" })

    const right = row.children[3]
    expect(right.props.align).toBe("end")
    expect(right.props.shrink).toBe(false)
    expect(byText(right, "32.0k tok").length).toBe(1)
    expect(byText(right, "46%").length).toBe(1)

    // 已完成 / 已停用 / error 行的颜色与文案
    expect(byKey(tree, "m_done").children[2].children[0].props).toMatchObject({ w: "29%", fill: "status-success" })
    expect(byText(byKey(tree, "m_done").children[1], "已完成 · #t3").length).toBe(1)
    expect(byKey(tree, "m_ret").children[2].children[0].props).toMatchObject({ w: "14%", fill: "text-faint" })
    expect(byText(byKey(tree, "m_ret").children[1], "已退休（任务改派）· 会话已停用 · #t1").length).toBe(1)
    expect(byKey(tree, "m_err").children[2].children.length).toBe(0) // 0 tokens → 空填充
    expect(byText(byKey(tree, "m_err").children[3], "0%").length).toBe(1)
  })

  test("token 总和为 0 时显示空进度条与 —，不产生 NaN", async () => {
    const zeroMembers = makeMembers().map((m) => ({ ...m, tokens: 0 }))
    const gui = makeGui({ snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, members: zeroMembers }) })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    expandMembers(gui.renderPanel({ sessionId: ROOT }))
    const tree = gui.renderPanel({ sessionId: ROOT })

    expect(byText(byKey(tree, "members-summary"), "0 tok").length).toBe(1)
    for (const member of zeroMembers) {
      const row = byKey(tree, member.id)
      expect(row.children[2].props.fill).toBe("surface-3")
      expect(row.children[2].children.length).toBe(0)
      expect(byText(row.children[3], "0 tok").length).toBe(1)
      expect(byText(row.children[3], "—").length).toBe(1)
      expect(byText(row.children[3], "NaN").length).toBe(0)
    }
  })

  test("活跃成员点击打开子会话，退休/取消成员不可点且保留停用说明", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    expandMembers(gui.renderPanel({ sessionId: ROOT }))
    const tree = gui.renderPanel({ sessionId: ROOT })

    for (const id of ["m_run", "m_idle", "m_err", "m_done"]) {
      const row = byKey(tree, id)
      expect(row.props.role).toBe("button")
      expect(row.props.cursor).toBe("pointer")
      expect(row.props.hover).toBe("surface-hover")
      expect(row.props.help).toBe("打开成员子会话")
      expect(typeof row.props.onPress).toBe("function")
    }
    byKey(tree, "m_run").props.onPress()
    expect(gui.openTabCalls.at(-1)).toMatchObject({ sessionId: "ses_m_run", focus: true })

    const retired = byKey(tree, "m_ret")
    expect(retired.props.role).toBeUndefined()
    expect(retired.props.cursor).toBeUndefined()
    expect(retired.props.onPress).toBeUndefined()
    expect(retired.props.help).toBe("已退休，会话已停用")
    expect(byText(retired.children[1], "会话已停用").length).toBe(1)

    const cancelled = byKey(tree, "m_can")
    expect(cancelled.props.role).toBeUndefined()
    expect(cancelled.props.onPress).toBeUndefined()
    expect(cancelled.props.help).toBe("成员已取消，会话已停用")
    expect(byText(cancelled.children[1], "已取消 · 会话已停用").length).toBe(1)
  })

  test("空态与其它分区保持不变：空态 12px 前导槽、消息/动态 23px 对齐、任务折叠", async () => {
    const gui = makeGui({ snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, members: [] }) })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const collapsed = gui.renderPanel({ sessionId: ROOT })
    expect(byText(byKey(collapsed, "section-head:members"), "成员 0").length).toBe(1)
    expect(byText(collapsed, "暂无成员").length).toBe(1)
    expect(byText(collapsed, "尚无成员会话").length).toBe(0)

    expandMembers(collapsed)
    const tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "members-summary")).toBeUndefined()
    expect(byText(tree, "成员用量").length).toBe(0)
    const emptyRow = byKey(tree, "members-body").children[0]
    expect(emptyRow.children[0].props).toMatchObject({ w: 12, shrink: false })
    expect(emptyRow.children[1].props.grow).toBe(1)
    expect(byText(emptyRow, "尚无成员会话").length).toBe(1)

    // 其它分区仍默认折叠、对齐结构不变
    expect(byKey(tree, "section-body:messages")).toBeUndefined()
    expect(byKey(tree, "section-body:activity")).toBeUndefined()
    expect(byKey(tree, "tasks-body")).toBeUndefined()
    expect(byLabel(tree, "团队消息，已折叠，点击展开").length).toBe(1)
    expect(byLabel(tree, "最近动态，已折叠，点击展开").length).toBe(1)
  })

  test("展开状态按会话保留/子会话继承根会话，渲染稳定不闪烁", async () => {
    const gui = makeGui({
      snapshotTeam: (sid) =>
        sid === ROOT2
          ? makeTeam({ id: "team-2", rootSessionID: ROOT2, members: makeMembers().slice(0, 2) })
          : makeTeam(),
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    expandMembers(gui.renderPanel({ sessionId: ROOT }))
    const first = byKey(gui.renderPanel({ sessionId: ROOT }), "members-body")
    const second = byKey(gui.renderPanel({ sessionId: ROOT }), "members-body")
    expect(stripFunctions(second)).toEqual(stripFunctions(first))

    // 另一根会话仍折叠，子会话继承 ROOT 的展开状态
    gui.renderPanel({ sessionId: ROOT2 })
    await gui.wait()
    expect(byKey(gui.renderPanel({ sessionId: ROOT2 }), "members-body")).toBeUndefined()
    gui.renderPanel({ sessionId: CHILD })
    await gui.wait()
    expect(byKey(gui.renderPanel({ sessionId: CHILD }), "members-body")).toBeTruthy()
  })
})
