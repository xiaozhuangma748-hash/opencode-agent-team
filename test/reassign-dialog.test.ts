import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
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
      { id: "t1", title: "待办任务一", status: "pending", role: "backend", ownerRole: "backend", reviewerRole: "review" },
      { id: "t2", title: "进行中任务二", status: "in_progress", role: "frontend", ownerRole: "frontend", reviewerRole: "review" },
    ],
    members: [{ id: "mem1", sessionID: "ses_member_1", role: "backend", status: "idle" }],
    messages: [],
    activity: [],
    ...overrides,
  }
}

interface GuiOpts {
  snapshotTeam?: (sessionID: string) => any
  templates?: any[]
  roles?: any[]
  noDialog?: boolean
  noSelectAsync?: boolean
  selectReply?: any
  promptReply?: any
  confirmReply?: any
}

interface GuiHarness {
  rpcCalls: { method: string; input: any }[]
  dialogs: { method: string; args: any[] }[]
  toasts: { type: string; args: any[] }[]
  changedFires: number
  refreshes: number
  dialogSpec: any
  openDialog: string | null
  dismissals: number
  renderPanel: (props: any) => any
  dialogTree: () => any
  typeSearch: (text: string) => void
  pressKey: (key: string) => void
  submitSearch: () => void
  dismiss: () => void
  click: (key: string, tree?: any) => void
  wait: () => Promise<void>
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
    changedFires: 0,
    refreshes: 0,
    dialogSpec: null,
    openDialog: null,
    dismissals: 0,
    renderPanel: null as any,
    dialogTree: null as any,
    typeSearch: null as any,
    pressKey: null as any,
    submitSearch: null as any,
    dismiss: null as any,
    click: null as any,
    wait: tick,
  }
  const noop = () => {}
  const version = () => state.changedFires
  const signal = {
    Fire() { state.changedFires += 1 },
    Version: version,
  }
  const editorHandlers: Record<string, ((...args: any[]) => void)[]> = {
    Changed: [],
    Submitted: [],
    KeyPressed: [],
  }
  const editor = (() => {
    let text = ""
    let ver = 0
    const makeSignal = (name: string) => ({
      Connect: (fn: (...args: any[]) => void) => {
        editorHandlers[name].push(fn)
        return { Dispose: noop }
      },
    })
    return {
      Text: () => text,
      SetText: (next: string) => { text = String(next || ""); ver += 1 },
      Version: () => ver,
      Focus: noop,
      Blur: noop,
      SelectAll: noop,
      Changed: makeSignal("Changed"),
      Submitted: makeSignal("Submitted"),
      KeyPressed: makeSignal("KeyPressed"),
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
      OnEvent: () => ({ Connect: noop }),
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
        state.dismissals += 1
        state.dialogSpec?.onDismiss?.()
      },
      IsOpen: (id: string) => state.openDialog === id,
      ...(opts.noSelectAsync ? {} : {
        async SelectAsync(...args: any[]) {
          state.dialogs.push({ method: "SelectAsync", args })
          return reply(opts.selectReply, args)
        },
      }),
      async PromptAsync(...args: any[]) {
        state.dialogs.push({ method: "PromptAsync", args })
        return reply(opts.promptReply, args)
      },
      async ConfirmAsync(...args: any[]) {
        state.dialogs.push({ method: "ConfirmAsync", args })
        return reply(opts.confirmReply, args)
      },
    },
    Layout: { SideWidth: () => 360, TogglePanel: noop, OpenPanel: noop, PanelState: () => "closed" },
    Tabs: { Open: noop },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const panels: any[] = []
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    ...(opts.noDialog ? {} : {
      CreateEditor: (initial?: string) => { editor.SetText(initial || ""); return editor },
      AddDialog: (spec: any) => {
        state.dialogSpec = spec
        return { Withdraw: noop, Refresh: () => { state.refreshes += 1 } }
      },
    }),
    AddSlot: () => ({ Withdraw: noop, Refresh: noop }),
    AddPanel: (panel: any) => panels.push(panel),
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
  expect(panel).toBeTruthy()
  const view = {
    Memo: (_key: string, _memoVersion: string, build: () => any) => build(),
    Handler: (fn: () => void) => fn,
  }
  state.renderPanel = (props: any) => panel.render(view, props)
  state.dialogTree = () => state.dialogSpec?.render(view, { data: state.openDialog ? undefined : undefined })
  state.typeSearch = (text: string) => {
    editor.SetText(text)
    for (const fn of editorHandlers.Changed) fn(text)
  }
  state.pressKey = (key: string) => {
    for (const fn of editorHandlers.KeyPressed) fn(key)
  }
  state.submitSearch = () => {
    for (const fn of editorHandlers.Submitted) fn(editor.Text())
  }
  state.dismiss = () => {
    state.dialogSpec?.onDismiss?.()
  }
  state.click = (key: string, tree?: any) => {
    const hit = walk(tree || state.dialogTree()).find((n) => n.props?.key === key)
    expect(hit).toBeTruthy()
    expect(typeof hit.props.onPress).toBe("function")
    hit.props.onPress()
  }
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

function byText(root: any, needle: string) {
  return walk(root).filter((n) => n.kind === "text" && typeof n.text === "string" && n.text.includes(needle))
}

function byKind(root: any, kind: string) {
  return walk(root).filter((n) => n.kind === kind)
}

async function clickReassign(gui: GuiHarness, key: string) {
  gui.renderPanel({ sessionId: ROOT })
  await gui.wait()
  const tree = byKey(gui.renderPanel({ sessionId: ROOT }), "tasks-body")
    ? gui.renderPanel({ sessionId: ROOT })
    : (() => {
        const toggle = byKey(gui.renderPanel({ sessionId: ROOT }), "tasks-head-toggle")
        toggle.props.onPress()
        return gui.renderPanel({ sessionId: ROOT })
      })()
  expect(byKey(tree, key)).toBeTruthy()
  byKey(tree, key).props.onPress()
  await gui.wait()
}

function optionKeys(tree: any) {
  return byKind(tree, "option")
    .map((n) => n.props?.key)
    .filter((k: any) => typeof k === "string" && k.startsWith("reassign-option:"))
    .map((k: string) => k.slice("reassign-option:".length))
}

// 与 @opencode/plugin/gui-experimental/opencode.d.ts 的 Role 联合类型保持一致。
const VALID_ROLES = new Set([
  "none", "group", "region", "button", "link", "switch", "checkbox", "radio",
  "tab", "list", "listitem", "heading", "img", "status", "timer", "alert",
])

describe("reassign-dialog: 自定义 team-reassign 角色选择对话框", () => {
  test("打开对话框并渲染预览要求的头部/搜索/保持项/角色选项/底部摘要与按钮", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-owner:t2")

    expect(gui.dialogSpec?.id).toBe("team-reassign")
    expect(gui.dialogSpec?.title).toBe("改派角色")
    expect(gui.dialogSpec?.size).toBe("normal")
    expect(gui.dialogs).toEqual([{ method: "Open", args: ["team-reassign", expect.objectContaining({
      seat: "owner", seatLabel: "实现者", taskID: "t2", currentRole: "frontend", initial: "frontend",
    })] }])
    expect(gui.openDialog).toBe("team-reassign")

    const tree = gui.dialogTree()
    expect(byText(tree, "改派实现者").length).toBe(1)
    expect(byText(tree, "#t2").length).toBe(1)
    expect(byText(tree, "当前角色").find((n) => n.text === "当前角色")).toBeTruthy()
    expect(byText(tree, "前端").length).toBeGreaterThan(0)
    expect(byText(tree, "frontend").length).toBeGreaterThan(0)
    expect(byText(tree, "中断并退休旧实现者，等待新成员会话派发").length).toBe(1)
    expect(byText(tree, "选择一个新角色，或保持当前角色仅重新派发新席位。").length).toBe(1)
    expect(byText(tree, "将改派为 ").length).toBe(1)
    expect(byText(tree, "前端（frontend）").length).toBe(1)
    expect(byText(tree, "改派后旧席位会退休，新成员将收到任务提示。").length).toBe(1)

    const field = byKey(tree, "reassign-search")
    expect(field?.kind).toBe("field")
    expect(field.props).toMatchObject({
      icon: "magnifying-glass",
      clearable: false,
      placeholder: "搜索角色名称或角色 id…",
    })
    const options = byKey(tree, "reassign-options")
    expect(options?.kind).toBe("listbox")
    expect(options.props).toMatchObject({ label: "角色选项", maxH: 300, scrollY: true })
    expect(walk(tree).every((n) => n.props?.role === undefined || VALID_ROLES.has(n.props.role))).toBe(true)
    expect(optionKeys(tree)).toEqual(["keep", "architect", "backend", "frontend", "test", "docs"])
    expect(byText(tree, "不改变角色，仅重新派发新席位").length).toBe(1)
    expect(byKey(tree, "reassign-option:keep").props).toMatchObject({ selected: false, direction: "row", align: "center", justify: "start", w: "full" })
    expect(byKey(tree, "reassign-option:keep").props.fill).toBeUndefined()
    expect(byKey(tree, "reassign-option:frontend").props).toMatchObject({ selected: true, fill: "accent-subtle", border: "accent", direction: "row", align: "center", justify: "start", w: "full" })
    expect(byKey(byKey(tree, "reassign-option:frontend"), "body").props.align).toBe("start")
    expect(byKey(byKey(tree, "reassign-option:frontend"), "current").props.text).toBe("当前")
    expect(byKey(byKey(tree, "reassign-option:keep"), "current").props.text).toBe("当前")
    expect(byKey(byKey(tree, "reassign-option:frontend"), "radio").props.fill).toBe("accent")
    expect(byKey(tree, "reassign-cancel").props).toMatchObject({ text: "取消", variant: "ghost" })
    expect(byKey(tree, "reassign-confirm").props).toMatchObject({ text: "确认改派", variant: "primary" })
    expect(gui.changedFires).toBeGreaterThan(0)
    expect(gui.refreshes).toBeGreaterThan(0)
  })

  test("搜索按中文名/roleId/hat 不区分大小写过滤，无结果空态，回车确认选中角色", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-owner:t2")

    const firesBefore = gui.changedFires
    const refreshesBefore = gui.refreshes
    gui.typeSearch("后端")
    expect(optionKeys(gui.dialogTree())).toEqual(["backend"])
    expect(byKey(gui.dialogTree(), "reassign-option:keep")).toBeUndefined()
    expect(byKey(gui.dialogTree(), "reassign-search").props.clearable).toBe(true)
    expect(gui.changedFires).toBeGreaterThan(firesBefore)
    expect(gui.refreshes).toBeGreaterThan(refreshesBefore)

    gui.typeSearch("FRONT")
    expect(optionKeys(gui.dialogTree())).toEqual(["frontend"])
    gui.typeSearch("技术方案")
    expect(optionKeys(gui.dialogTree())).toEqual(["architect"])
    gui.typeSearch("保持当前")
    expect(optionKeys(gui.dialogTree())).toEqual(["keep"])
    gui.typeSearch("zzzz")
    expect(optionKeys(gui.dialogTree())).toEqual([])
    expect(byText(gui.dialogTree(), "没有匹配的角色").length).toBe(1)

    gui.typeSearch("")
    gui.click("reassign-option:test")
    expect(byText(gui.dialogTree(), "测试/质量（test）").length).toBe(1)
    expect(byKey(gui.dialogTree(), "reassign-option:test").props.fill).toBe("accent-subtle")
    expect(byKey(gui.dialogTree(), "reassign-option:frontend").props.fill).toBeUndefined()
    gui.submitSearch()
    await gui.wait()
    expect(gui.openDialog).toBeNull()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).toMatchObject({
      taskID: "t2", seat: "owner", role: "test", discardWip: false,
    })
  })

  test("点击确认/取消/Esc/dismiss：仅确认发 RPC，其余清 resolver 且关弹窗", async () => {
    const okGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(okGui, "reassign-owner:t2")
    okGui.click("reassign-option:backend")
    okGui.click("reassign-confirm")
    await okGui.wait()
    expect(okGui.openDialog).toBeNull()
    expect(okGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(1)
    expect(okGui.rpcCalls.filter((c) => c.method === "reassignTask")[0].input.role).toBe("backend")

    const cancelGui = makeGui()
    await clickReassign(cancelGui, "reassign-owner:t2")
    cancelGui.click("reassign-cancel")
    await cancelGui.wait()
    expect(cancelGui.openDialog).toBeNull()
    expect(cancelGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(0)

    const escGui = makeGui()
    await clickReassign(escGui, "reassign-owner:t2")
    escGui.pressKey("Escape")
    await escGui.wait()
    expect(escGui.openDialog).toBeNull()
    expect(escGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(0)

    const dismissGui = makeGui()
    await clickReassign(dismissGui, "reassign-owner:t2")
    dismissGui.dismiss()
    await dismissGui.wait()
    expect(dismissGui.openDialog).toBeNull()
    expect(dismissGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(0)
  })

  test("重复打开先 resolve 旧请求为 null，新对话框正常确认", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = gui.renderPanel({ sessionId: ROOT })
    byKey(tree, "tasks-head-toggle").props.onPress()
    const expanded = gui.renderPanel({ sessionId: ROOT })
    byKey(expanded, "reassign-owner:t2").props.onPress()
    byKey(expanded, "reassign-owner:t1").props.onPress()
    await gui.wait()
    expect(gui.dialogs.filter((d) => d.method === "Open").length).toBe(2)
    expect(gui.dialogs.at(-1)?.args[1]?.taskID).toBe("t1")
    gui.click("reassign-confirm")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask")).toEqual([{
      method: "reassignTask",
      input: {
        sessionID: ROOT, taskID: "t1", seat: "owner", reason: "GUI 改派任务",
        expectedRevision: 7, discardWip: false,
      },
    }])
  })

  test("owner/reviewer 过滤与独立性、默认预选、同当前角色不传 role", async () => {
    const gui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(gui, "reassign-reviewer:t2")
    expect(optionKeys(gui.dialogTree())).toEqual(["keep", "review"])
    expect(byText(gui.dialogTree(), "改派审查者").length).toBe(1)
    expect(byText(gui.dialogTree(), "审查与安全").length).toBeGreaterThan(0)
    expect(byText(gui.dialogTree(), "中断并退休旧审查者，等待新成员会话派发").length).toBe(1)
    expect(byKey(gui.dialogTree(), "reassign-option:review").props.fill).toBe("accent-subtle")
    gui.click("reassign-confirm")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")

    const keepGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }))
    await clickReassign(keepGui, "reassign-owner:t2")
    keepGui.click("reassign-option:keep")
    expect(byText(keepGui.dialogTree(), "前端（frontend）").length).toBe(1)
    keepGui.click("reassign-confirm")
    await keepGui.wait()
    expect(keepGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")

    const oddGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      snapshotTeam: (sid) => makeTeam({
        rootSessionID: sid,
        tasks: [{ id: "t3", title: "异常角色任务", status: "in_progress", ownerRole: "reviewer_unknown", reviewerRole: "review" }],
      }),
    })
    await clickReassign(oddGui, "reassign-owner:t3")
    expect(oddGui.dialogs.at(-1)?.args[1]?.initial).toBe("")
    expect(byKey(oddGui.dialogTree(), "reassign-option:keep").props.fill).toBe("accent-subtle")
    oddGui.click("reassign-confirm")
    await oddGui.wait()
    expect(oddGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")
  })

  test("模板与服务端角色能力覆盖过滤集合", async () => {
    const leanGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      snapshotTeam: (sid) => makeTeam({ rootSessionID: sid, template: "lean" }),
    })
    await clickReassign(leanGui, "reassign-owner:t2")
    expect(optionKeys(leanGui.dialogTree())).toEqual(["keep", "builder", "docs"])
    expect(byKey(leanGui.dialogTree(), "reassign-option:keep").props.fill).toBe("accent-subtle")
    leanGui.click("reassign-option:builder")
    leanGui.click("reassign-confirm")
    await leanGui.wait()
    expect(leanGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("builder")

    const roles = DEFAULT_ROLES.map((role) => ({
      ...role,
      canImplement: !["review", "test", "docs"].includes(role.id),
      canReview: role.id === "review" || role.id === "test",
    }))
    const ownerGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), { roles })
    await clickReassign(ownerGui, "reassign-owner:t2")
    expect(optionKeys(ownerGui.dialogTree())).toEqual(["keep", "architect", "backend", "frontend"])

    const reviewGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), { roles })
    await clickReassign(reviewGui, "reassign-reviewer:t2")
    expect(optionKeys(reviewGui.dialogTree())).toEqual(["keep", "test", "review"])
    reviewGui.click("reassign-option:test")
    reviewGui.click("reassign-confirm")
    await reviewGui.wait()
    expect(reviewGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("test")
  })

  test("discardWip 二次确认、成功 toast 与非 discardWip 失败 toast 流程保持", async () => {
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
    gui.click("reassign-option:backend")
    gui.click("reassign-confirm")
    await gui.wait()
    expect(gui.dialogs.at(-1)).toMatchObject({ method: "ConfirmAsync" })
    expect(gui.dialogs.at(-1)?.args[0]?.title).toBe("丢弃旧工作树的未提交改动并改派？")
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").map((c) => c.input.discardWip)).toEqual([false, true])
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").map((c) => c.input.role)).toEqual(["backend", "backend"])
    expect(gui.toasts.some((t) => t.type === "Success")).toBe(true)

    const errGui = makeGui(() => ({ ok: false, error: "权限不足，无法改派" }))
    await clickReassign(errGui, "reassign-owner:t2")
    errGui.click("reassign-confirm")
    await errGui.wait()
    expect(errGui.dialogs.map((d) => d.method)).toEqual(["Open", "Close"])
    expect(errGui.rpcCalls.filter((c) => c.method === "reassignTask").length).toBe(1)
    expect(errGui.toasts.filter((t) => t.type === "Error").length).toBe(1)
    expect(errGui.toasts.some((t) => t.type === "Success")).toBe(false)
  })

  test("旧宿主无 AddDialog/CreateEditor 时降级 SelectAsync / PromptAsync", async () => {
    const selectGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      noDialog: true,
      selectReply: "test",
    })
    await clickReassign(selectGui, "reassign-owner:t2")
    expect(selectGui.dialogSpec).toBeNull()
    expect(selectGui.dialogs.map((d) => d.method)).toEqual(["SelectAsync"])
    expect(selectGui.dialogs[0].args[0]).toMatchObject({ title: "改派实现者 · #t2", value: "frontend" })
    expect(selectGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input.role).toBe("test")

    const promptGui = makeGui(() => ({ ok: true, team: makeTeam(), message: "已改派" }), {
      noDialog: true,
      noSelectAsync: true,
      promptReply: "",
    })
    await clickReassign(promptGui, "reassign-owner:t2")
    expect(promptGui.dialogs.map((d) => d.method)).toEqual(["PromptAsync"])
    expect(promptGui.dialogs[0].args[0]).toMatchObject({ title: "改派实现者 · #t2", placeholder: "新角色 id（留空保持 frontend）" })
    expect(promptGui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")
  })
})
