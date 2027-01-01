import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const ROOT2 = "ses_root2"
const CHILD = "ses_child"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const DEFAULT_TEMPLATES = [
  { id: "standard", label: "标准小队", roles: ["architect", "backend", "frontend", "test", "review", "docs"] },
  { id: "lean", label: "精简小队", roles: ["builder", "review", "docs"] },
  { id: "high-risk", label: "高风险小队", roles: ["architect", "backend", "frontend", "test", "review", "docs"] },
]
const DEFAULT_ROLES = [
  { id: "architect", label: "架构师", hat: "边界、接口、技术方案与风险" },
  { id: "backend", label: "后端", hat: "服务端逻辑、数据与接口实现" },
  { id: "frontend", label: "前端", hat: "界面、交互与客户端实现" },
  { id: "test", label: "测试/质量", hat: "验证策略、测试与质量门禁" },
  { id: "review", label: "审查与安全", hat: "独立审查、安全与交付把关" },
  { id: "docs", label: "文档", hat: "使用说明、变更记录与交付文档" },
  { id: "builder", label: "全栈工程师", hat: "精简团队中的端到端实现" },
]

interface DialogLog { method: string; args: any[] }
interface GuiHarness {
  rpcCalls: { method: string; input: any }[]
  dialogs: DialogLog[]
  toasts: { type: string; args: any[] }[]
  openBoardCalls: any[]
  changedFires: number
  dialogSpec: any
  openDialog: string | null
  memoVersions: Map<string, string[]>
  eventConnect: ((event: any) => void) | null
  renderPanel: (props: any) => any
  renderBoard: (props: any) => any
  dialogTree: () => any
  wait: () => Promise<void>
}

interface GuiOpts {
  snapshotTeam?: (sessionID: string) => any
  templates?: any[]
  roles?: any[]
  selectReply?: any
  confirmReply?: any
  promptReply?: any
  noSelectAsync?: boolean
  noDialog?: boolean
}

const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))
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
      {
        id: "t1",
        title: "待办任务一",
        status: "pending",
        role: "backend",
        ownerRole: "backend",
        reviewerRole: "review",
      },
      {
        id: "t2",
        title: "进行中任务二",
        status: "in_progress",
        role: "frontend",
        ownerRole: "frontend",
        reviewerRole: "review",
      },
    ],
    members: [{ id: "mem1", sessionID: "ses_member_1", role: "backend", status: "idle" }],
    messages: [{ id: "m1", text: "团队消息正文", fromRole: "backend", toRole: "review", createdAt: 1 }],
    activity: [{ id: "a1", type: "task.created", text: "动态正文", at: 1 }],
    ...overrides,
  }
}

function makeGui(handler: (method: string, input: any) => any = () => ({ ok: true }), opts: GuiOpts = {}): GuiHarness {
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
    dialogs: [],
    toasts: [],
    openBoardCalls: [],
    changedFires: 0,
    dialogSpec: null,
    openDialog: null,
    memoVersions: new Map(),
    eventConnect: null,
    renderPanel: null as any,
    renderBoard: null as any,
    dialogTree: () => state.dialogSpec?.render(view, { data: undefined }),
    wait: tick,
  }
  let version = 0
  const noop = () => {}
  const signal = {
    Fire() { state.changedFires += 1; version += 1 },
    Version() { return version },
  }
  const editor = (() => {
    let text = ""
    let ver = 0
    return {
      Text: () => text,
      SetText: (next: string) => { text = String(next || ""); ver += 1 },
      Version: () => ver,
      Focus: noop,
      Blur: noop,
      SelectAll: noop,
      Changed: { Connect: () => ({ Dispose: noop }) },
      Submitted: { Connect: () => ({ Dispose: noop }) },
      KeyPressed: { Connect: () => ({ Dispose: noop }) },
    }
  })()
  const reply = (value: any, args: any[]) => (typeof value === "function" ? value(args, state.dialogs.length) : value)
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
        const output = name === "snapshot"
          ? {
              ok: true,
              team: (opts.snapshotTeam || (() => makeTeam()))(input.sessionID),
              settings: {},
              templates: opts.templates || DEFAULT_TEMPLATES,
              roles: opts.roles || DEFAULT_ROLES,
              now: Date.now(),
              teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: input.sessionID === ROOT, defaultEnabled: true },
            }
          : name === "listTeams"
            ? { ok: true, teams: [], settings: {} }
            : await handler(name, input)
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: (fn: (event: any) => void) => { state.eventConnect = fn } }),
    },
    Toast: {
      Success(...args: any[]) { state.toasts.push({ type: "Success", args }) },
      Error(...args: any[]) { state.toasts.push({ type: "Error", args }) },
      Info(...args: any[]) { state.toasts.push({ type: "Info", args }) },
    },
    Dialog: {
      Open(id: string, data: any) {
        state.dialogs.push({ method: "Open", args: [id, data] })
        state.openDialog = id
      },
      Close() {
        state.dialogs.push({ method: "Close", args: [] })
        state.openDialog = null
        state.dialogSpec?.onDismiss?.()
      },
      IsOpen: (id: string) => state.openDialog === id,
      ...(opts.noSelectAsync ? {} : {
        async SelectAsync(...args: any[]) {
          state.dialogs.push({ method: "SelectAsync", args })
          return reply(opts.selectReply, args)
        },
      }),
      async ConfirmAsync(...args: any[]) {
        state.dialogs.push({ method: "ConfirmAsync", args })
        return reply(opts.confirmReply, args)
      },
      async PromptAsync(...args: any[]) {
        state.dialogs.push({ method: "PromptAsync", args })
        return reply(opts.promptReply, args)
      },
    },
    Layout: {
      SideWidth: () => 360,
      TogglePanel: noop,
      OpenPanel: (id: string, options: any) => { state.openBoardCalls.push({ id, options }) },
      PanelState: () => "closed",
    },
    Windows: {
      IsOpen: () => { throw new Error("team-board 不再使用独立窗口") },
      Changed: { Connect: noop },
      Open: () => { throw new Error("team-board 不再使用独立窗口") },
      Focus: noop,
    },
    Tabs: { Open: noop },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const slots: any[] = []
  const panels: any[] = []
  const windows: any[] = []
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    ...(opts.noDialog ? {} : {
      CreateEditor: (initial?: string) => { editor.SetText(initial || ""); return editor },
      AddDialog: (spec: any) => {
        state.dialogSpec = spec
        return { Withdraw: noop, Refresh: noop }
      },
    }),
    AddSlot: (slot: any) => {
      slots.push(slot)
      return { Withdraw: noop, Refresh: noop }
    },
    AddPanel: (panel: any) => panels.push(panel),
    AddWindow: (win: any) => windows.push(win),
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
  const taskMock = {
    spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) },
    wait: () => new Promise(() => {}),
  }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const panel = panels.find((p) => p.id === "team")
  const board = panels.find((p) => p.id === "team-board")
  expect(panel).toBeTruthy()
  expect(board).toBeTruthy()
  expect(windows.length).toBe(0)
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
  state.renderPanel = (props: any) => panel.render(view, props)
  state.renderBoard = (props: any) => board.render(view, props)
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

const expand = (tree: any, id: string) => {
  const hit = byLabel(tree, `${id}，已折叠，点击展开`)[0]
  expect(hit).toBeTruthy()
  hit.props.onPress()
}

describe("ui-tasks-fold: 任务分区折叠与打开看板独立", () => {
  test("默认只显示箭头/任务 · N/打开看板；标题区展开收起并保留卡片渲染", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })

    expect(byKey(tree, "tasks")).toBeTruthy()
    expect(byKey(tree, "tasks-head")).toBeTruthy()
    expect(byText(tree, "任务 · 2").length).toBe(1)
    expect(byText(tree, "打开看板").length).toBe(1)
    expect(byKey(tree, "tasks-body")).toBeUndefined()
    expect(byText(tree, "待办任务一").length).toBe(0)
    expect(byKey(tree, "section-head:members")).toBeTruthy()
    expect(byKey(tree, "section-head:messages")).toBeTruthy()
    expect(byKey(tree, "section-head:activity")).toBeTruthy()

    // 打开看板独立于折叠切换
    const firesBefore = gui.changedFires
    byKey(tree, "tasks-head-board").props.onPress()
    expect(gui.openBoardCalls.length).toBe(1)
    expect(gui.openBoardCalls[0]).toEqual({ id: "team-board", options: { sessionId: ROOT, mode: "open" } })
    expect(gui.changedFires).toBe(firesBefore)
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeUndefined()

    // 点击标题区展开
    byKey(tree, "tasks-head-toggle").props.onPress()
    expect(gui.changedFires).toBeGreaterThan(firesBefore)
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeTruthy()
    expect(byText(tree, "待办任务一").length).toBe(1)
    expect(byText(tree, "进行中任务二").length).toBe(1)
    expect(byKey(tree, "task:t1").props.pad).toBe(11) // compact 卡片
    expect(byLabel(tree, "任务 · 2，已展开，点击收起").length).toBe(1)
    expect(byText(tree, "打开看板").length).toBe(1)

    // 标题区再次点击收起
    byKey(tree, "tasks-head-toggle").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeUndefined()
    expect(byText(tree, "待办任务一").length).toBe(0)
    expect(byText(tree, "任务 · 2").length).toBe(1)
    expect(byText(tree, "打开看板").length).toBe(1)
  })

  test("折叠状态按 root/session + tasks 保存，子会话继承根会话状态", async () => {
    const gui = makeGui(() => ({ ok: true }), {
      snapshotTeam: (sid) => sid === ROOT2 ? makeTeam({ rootSessionID: ROOT2, title: "第二团队" }) : makeTeam(),
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    byKey(tree, "tasks-head-toggle").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeTruthy()

    gui.renderPanel({ sessionId: ROOT2 })
    await gui.wait()
    tree = gui.renderPanel({ sessionId: ROOT2 })
    expect(byKey(tree, "tasks-body")).toBeUndefined()
    byKey(tree, "tasks-head-toggle").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT2 })
    expect(byKey(tree, "tasks-body")).toBeTruthy()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeTruthy()

    // 子会话按根会话 ROOT 的 tasks 键继承
    gui.renderPanel({ sessionId: CHILD })
    await gui.wait()
    tree = gui.renderPanel({ sessionId: CHILD })
    expect(byKey(tree, "tasks-body")).toBeTruthy()
  })

  test("空任务折叠/展开文案正常，折叠时不显示空态", async () => {
    const gui = makeGui(() => ({ ok: true }), {
      snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, tasks: [] }),
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expect(byText(tree, "任务 · 0").length).toBe(1)
    expect(byText(tree, "打开看板").length).toBe(1)
    expect(byKey(tree, "tasks-body")).toBeUndefined()
    expect(byText(tree, "尚无任务").length).toBe(0)

    byKey(tree, "tasks-head-toggle").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "tasks-body")).toBeTruthy()
    expect(byText(tree, "尚无任务：负责人提交计划后会出现在这里。").length).toBe(1)

    const planGui = makeGui(() => ({ ok: true }), {
      snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, tasks: [], planStatus: "awaiting_approval" }),
    })
    planGui.renderPanel({ sessionId: ROOT })
    await planGui.wait()
    let planTree = planGui.renderPanel({ sessionId: ROOT })
    expand(planTree, "任务 · 0")
    planTree = planGui.renderPanel({ sessionId: ROOT })
    expect(byText(planTree, "批准计划后将开始派发任务。").length).toBe(1)
  })
})

describe("ui-tasks-fold: 折叠分区头/正文对齐结构", () => {
  test("标题 px:5 + 12px 箭头 + gap:6，正文容器 px:5；消息/动态圆点 12px 居中槽", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const collapsed = gui.renderPanel({ sessionId: ROOT })

    for (const id of ["members", "messages", "activity"]) {
      const head = byKey(collapsed, `section-head:${id}`)
      expect(head.props.px).toBe(5)
      expect(head.props.gap).toBe(6)
      expect(head.children[0].kind).toBe("icon")
      expect(head.children[0].props.size).toBe(12)
      expect(head.children[1].props.size).toBe(12)
    }
    const tasksToggle = byKey(collapsed, "tasks-head-toggle")
    expect(tasksToggle.props.px).toBe(5)
    expect(tasksToggle.props.gap).toBe(6)
    expect(tasksToggle.children[0].props.size).toBe(12)
    expect(tasksToggle.children[1].props.size).toBe(12)
    expect(byKey(collapsed, "tasks-head-board").props.px).toBe(5)

    // 展开全部四个分区
    expand(collapsed, "任务 · 2")
    expand(collapsed, "成员 1")
    expand(collapsed, "团队消息")
    expand(collapsed, "最近动态")
    const tree = gui.renderPanel({ sessionId: ROOT })

    for (const id of ["members", "tasks", "messages", "activity"]) {
      expect(byKey(tree, `section-body:${id}`).props.px).toBe(5)
    }

    // 成员行与其它正文共用 px:5 容器，无额外水平内边距，右侧状态列右对齐
    const memberRow = byKey(tree, "mem1")
    expect(memberRow.props.px).toBeUndefined()
    expect(memberRow.children.at(-1).props.align).toBe("end")
    expect(memberRow.children.at(-1).props.shrink).toBe(false)

    // 消息卡片：头部行 7px 角色色点 + 方向 + 投递徽标 + 时间 + 箭头；正文单行摘要（无 12px 前导槽）
    const messageCard = byKey(tree, "messages-body").children[0]
    expect(messageCard.props).toMatchObject({ key: "message:m1", w: "full", radius: 8, px: 8, py: 6 })
    const messageHead = messageCard.children[0]
    expect(messageHead.props.gap).toBe(6)
    expect(messageHead.children[0].props).toMatchObject({ w: 7, h: 7, radius: 4, shrink: false })
    expect(messageHead.children[1].text).toBe("后端")
    expect(messageHead.children[2].text).toBe("→ 审查与安全")
    expect(messageHead.children[3].props.text).toBe("待投递")
    expect(messageHead.children[5].text).toMatch(/^\d{2}:\d{2}$/)

    const activityGroup = byKey(tree, "activity-body").children[0]
    expect(activityGroup.props.key).toBe("activity-group:team")
    expect(byKey(activityGroup, "activity-group-head:team")).toBeTruthy()
    const activityBody = byKey(activityGroup, "activity-group-body:team")
    expect(activityBody.props.pt).toBe(4)
    // 组内容包装可能包含 activity-flow-track/flow overlay，按 key 取活动行
    const activityRow = activityBody.children.find((node: any) => node.props?.key === "a1")
    expect(activityRow.props.key).toBe("a1")
    expect(activityRow.props.px).toBe(5)
    expect(activityRow.props.gap).toBe(6)
    expect(activityRow.props.align).toBe("stretch")
    expect(activityRow.props.pt).toBeUndefined()
    expect(activityRow.props.pb).toBeUndefined()
    const activityGutter = activityRow.children[0]
    expect(activityGutter.props).toMatchObject({ w: 12, align: "center", shrink: false })
    expect(activityGutter.props.h).toBeUndefined()
    // 动态圆点与消息圆点共用 12px 居中槽，首行基线一致；行容器无纵向 padding，连接线在 gutter 内随整行高度拉伸接到下一行圆点。
    const activityDotSlot = activityGutter.children[0]
    expect(activityDotSlot.props).toMatchObject({ w: 12, h: 12, align: "center", justify: "center", shrink: false })
    expect(activityDotSlot.children[0].props).toMatchObject({ w: 6, h: 6, radius: 3 })
    // 行间距移到内部 activity-content 列（pt/pb 4），不再由行容器承担。
    expect(activityRow.children[1].props).toMatchObject({
      key: "activity-content:a1", grow: 1, shrink: true, minW: 0, pt: 4, pb: 4,
    })

    // 空态同样保留 12px 前导槽与右边缘
    const emptyGui = makeGui(() => ({ ok: true }), {
      snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, tasks: [], members: [], messages: [], activity: [] }),
    })
    emptyGui.renderPanel({ sessionId: ROOT })
    await emptyGui.wait()
    let emptyTree = emptyGui.renderPanel({ sessionId: ROOT })
    expand(emptyTree, "任务 · 0")
    expand(emptyTree, "成员 0")
    expand(emptyTree, "团队消息")
    expand(emptyTree, "最近动态")
    emptyTree = emptyGui.renderPanel({ sessionId: ROOT })
    for (const key of ["tasks-body", "members-body", "messages-body", "activity-body"]) {
      const emptyRow = byKey(emptyTree, key).children[0]
      expect(emptyRow.children[0].props.w).toBe(12)
      expect(emptyRow.children[1].props.grow).toBe(1)
    }
  })

  test("看板不含团队消息分区，侧边面板仍保留 23px 对齐与折叠行为", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const board = gui.renderBoard({ width: 1040, height: 720 })
    expect(byKey(board, "section:messages")).toBeUndefined()
    expect(byKey(board, "section-body:messages")).toBeUndefined()
    expect(byKey(board, "messages-body")).toBeUndefined()
    expect(byText(board, "团队消息").length).toBe(0)

    let tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "section-body:messages")).toBeUndefined()
    expand(tree, "团队消息")
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "section-body:messages").props.px).toBe(5)
    const messageRow = byKey(tree, "messages-body").children[0]
    expect(messageRow.props.key).toBe("message:m1")
    expect(messageRow.children[0].props.gap).toBe(6)
    expect(messageRow.children[0].children[0].props).toMatchObject({ w: 7, h: 7 })
  })
})

describe("ui-tasks-fold: 改派角色自定义 team-reassign 对话框", () => {
  const clickReassign = async (gui: GuiHarness, key: string) => {
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    if (!byKey(tree, "tasks-body")) {
      const tasksToggle = byLabel(tree, "已折叠，点击展开").find((n) => String(n.props.label).startsWith("任务 · "))
      expect(tasksToggle).toBeTruthy()
      tasksToggle!.props.onPress()
      tree = gui.renderPanel({ sessionId: ROOT })
    }
    expect(byKey(tree, key)).toBeTruthy()
    byKey(tree, key).props.onPress()
    await gui.wait()
  }
  const optionKeys = (tree: any) => walk(tree)
    .map((n) => n.props?.key)
    .filter((k: any) => typeof k === "string" && k.startsWith("reassign-option:"))
    .map((k: string) => k.slice("reassign-option:".length))
  const pickReassign = (gui: GuiHarness, value: string) => {
    const option = byKey(gui.dialogTree(), `reassign-option:${value}`)
    expect(option).toBeTruthy()
    option.props.onPress()
    byKey(gui.dialogTree(), "reassign-confirm").props.onPress()
  }
  const cancelReassign = (gui: GuiHarness) => {
    byKey(gui.dialogTree(), "reassign-cancel").props.onPress()
  }

  test("实现者选项按模板顺序过滤 review 与当前审查者，保持当前角色不传 role", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-owner:t2")
    expect(gui.dialogSpec?.id).toBe("team-reassign")
    expect(gui.dialogs[0]?.method).toBe("Open")
    expect(gui.dialogs[0]?.args[0]).toBe("team-reassign")
    expect(gui.dialogs[0]?.args[1]).toMatchObject({ title: "改派实现者", taskID: "t2", currentRole: "frontend", initial: "frontend" })
    expect(optionKeys(gui.dialogTree())).toEqual(["keep", "architect", "backend", "frontend", "test", "docs"])
    expect(byText(gui.dialogTree(), "改变角色，仅重新派发新席位").length).toBe(1)
    expect(byText(gui.dialogTree(), "边界、接口、技术方案与风险").length).toBe(1)
    expect(byKey(gui.dialogTree(), "reassign-option:frontend").props.fill).toBe("accent-subtle")
    pickReassign(gui, "keep")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask")).toEqual([{
      method: "reassignTask",
      input: { sessionID: ROOT, taskID: "t2", seat: "owner", reason: "GUI 改派任务", expectedRevision: 7, discardWip: false },
    }])
  })

  test("选择不同角色传 role；初始角色不在可选集时默认空；取消不调用 RPC", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-owner:t2")
    pickReassign(gui, "test")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).toMatchObject({ role: "test" })

    const oddGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      snapshotTeam: (sid) => makeTeam({
        rootSessionID: sid,
        tasks: [{ id: "t3", title: "异常角色任务", status: "in_progress", ownerRole: "reviewer_unknown", reviewerRole: "review" }],
      }),
    })
    await clickReassign(oddGui, "reassign-owner:t3")
    expect(oddGui.dialogs.at(-1)?.args[1]?.initial).toBe("")
    expect(byKey(oddGui.dialogTree(), "reassign-option:keep").props.fill).toBe("accent-subtle")
    cancelReassign(oddGui)
    await oddGui.wait()
    expect(oddGui.rpcCalls.some((c) => c.method === "reassignTask")).toBe(false)
  })

  test("审查者只可保持或选择 review，保持当前角色不传 role", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-reviewer:t2")
    expect(gui.dialogs[0]?.args[1]).toMatchObject({ title: "改派审查者", taskID: "t2", currentRole: "review", initial: "review" })
    expect(optionKeys(gui.dialogTree())).toEqual(["keep", "review"])
    expect(byText(gui.dialogTree(), "独立审查、安全与交付把关").length).toBe(1)
    expect(byKey(gui.dialogTree(), "reassign-option:review").props.fill).toBe("accent-subtle")
    pickReassign(gui, "review")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")
  })

  test("精简小队按模板 roles 提供 builder/docs 并排除审查角色", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, template: "lean" }),
    })
    await clickReassign(gui, "reassign-owner:t2")
    expect(optionKeys(gui.dialogTree())).toEqual(["keep", "builder", "docs"])
    pickReassign(gui, "builder")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("builder")
  })

  test("保留 discardWip 二次确认与失败 Toast 流程", async () => {
    let calls = 0
    const gui = makeGui((method) => {
      if (method === "reassignTask") {
        calls += 1
        if (calls === 1) return { ok: false, error: "旧工作树存在未提交改动，需 discardWip=true" }
        return { ok: true, team: makeTeam(), message: "已改派" }
      }
      return { ok: true }
    }, { confirmReply: true })

    await clickReassign(gui, "reassign-owner:t2")
    pickReassign(gui, "backend")
    await gui.wait()
    expect(gui.dialogs.at(-1)?.args[0].title).toBe("丢弃旧工作树的未提交改动并改派？")
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").map((c) => c.input.discardWip)).toEqual([false, true])
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").map((c) => c.input.role)).toEqual(["backend", "backend"])
    expect(gui.toasts.some((t) => t.type === "Success")).toBe(true)

    const cancelGui = makeGui(() => ({ ok: false, error: "旧工作树存在未提交改动，需 discardWip=true" }), {
      confirmReply: false,
    })
    await clickReassign(cancelGui, "reassign-owner:t2")
    pickReassign(cancelGui, "backend")
    await cancelGui.wait()
    expect(cancelGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(1)
  })

  test("非 discardWip 失败只给错误 Toast，不进入二次确认，也不重试", async () => {
    const gui = makeGui(() => ({ ok: false, error: "权限不足，无法改派" }))
    await clickReassign(gui, "reassign-owner:t2")
    pickReassign(gui, "backend")
    await gui.wait()
    expect(gui.dialogs.map((d) => d.method)).toEqual(["Open", "Close"])
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(1)
    expect(gui.toasts.filter((t) => t.type === "Error").length).toBe(1)
    expect(gui.toasts.some((t) => t.type === "Success")).toBe(false)
  })

  test("旧宿主无 AddDialog/CreateEditor 时回退 Dialog.SelectAsync/PromptAsync，留空不传 role", async () => {
    const selectGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      noDialog: true,
      selectReply: "test",
    })
    await clickReassign(selectGui, "reassign-owner:t2")
    expect(selectGui.dialogs.map((d) => d.method)).toEqual(["SelectAsync"])
    expect(selectGui.dialogs[0].args[0]).toMatchObject({ title: "改派实现者 · #t2", value: "frontend" })
    expect(selectGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("test")

    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      noDialog: true,
      noSelectAsync: true,
      promptReply: "",
    })
    await clickReassign(gui, "reassign-owner:t2")
    expect(gui.dialogs.map((d) => d.method)).toEqual(["PromptAsync"])
    expect(gui.dialogs[0].args[0]).toMatchObject({ title: "改派实现者 · #t2", placeholder: "新角色 id（留空保持 frontend）" })
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")
  })

  test("服务端角色能力元数据可覆盖过滤集合，合法审查角色单独可选", async () => {
    const roles = DEFAULT_ROLES.map((role) => ({
      ...role,
      canImplement: !["review", "test", "docs"].includes(role.id),
      canReview: role.id === "review" || role.id === "test",
    }))
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), { roles })
    await clickReassign(gui, "reassign-owner:t2")
    expect(optionKeys(gui.dialogTree())).toEqual(["keep", "architect", "backend", "frontend"])
    cancelReassign(gui)

    const reviewGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), { roles })
    await clickReassign(reviewGui, "reassign-reviewer:t2")
    expect(optionKeys(reviewGui.dialogTree())).toEqual(["keep", "test", "review"])
    pickReassign(reviewGui, "test")
    await reviewGui.wait()
    expect(reviewGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("test")
  })
})

describe("ui-tasks-fold: memo 版本包含 tasks 折叠状态", () => {
  test("panel 与 board 的 memo version 均随 tasks 展开/收起变化", async () => {
    const gui = makeGui()
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    gui.renderPanel({ sessionId: ROOT })
    gui.renderBoard({ width: 1040, height: 720 })
    for (const key of ["team-panel", "team-board"]) {
      expect(gui.memoVersions.get(key)?.some((v) => v.includes("tasks:0"))).toBe(true)
    }

    byKey(gui.renderPanel({ sessionId: ROOT }), "tasks-head-toggle").props.onPress()
    gui.renderPanel({ sessionId: ROOT })
    gui.renderBoard({ width: 1040, height: 720 })
    for (const key of ["team-panel", "team-board"]) {
      expect(gui.memoVersions.get(key)?.some((v) => v.includes("tasks:1"))).toBe(true)
    }
  })
})
