import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { workerPrompt } from "../src/prompts.ts"

const ROOT = "ses_root"
const ROOT2 = "ses_root2"
const CHILD = "ses_child"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

type RpcHandler = (method: string, input: any) => any | Promise<any>

interface DialogLog {
  method: "SelectAsync" | "PromptAsync" | "ConfirmAsync" | "Open" | "Close"
  args: any[]
}

interface GuiHarness {
  rpcCalls: { method: string; input: any }[]
  dialogs: DialogLog[]
  toasts: { type: string; args: any[] }[]
  changedFires: number
  refreshes: number
  dialogSpec: any
  openDialog: string | null
  memoRenders: Map<string, number>
  layoutFocusCalls: string[]
  composerFocusCalls: number
  order: string[]
  eventConnect: ((event: any) => void) | null
  renderToolbar: (props: any) => any
  renderPanel: (props: any) => any
  renderBoard: (props: any) => any
  dialogTree: () => any
  fireEvent: (payload: any) => void
  wait: () => Promise<void>
}

const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))
}

function makeTeam(overrides: any = {}) {
  return {
    id: "team-1",
    title: "QA 团队",
    brief: "验证 UI 修复",
    status: "active",
    revision: 7,
    rootSessionID: ROOT,
    template: "standard",
    concurrency: 4,
    planStatus: "approved",
    tasks: [
      {
        id: "t1",
        title: "待办任务一",
        status: "pending",
        role: "backend",
        ownerRole: "backend",
        reviewerRole: "review",
        acceptanceCriteria: ["通过测试"],
        requiredEvidence: ["test", "diff"],
        writeScopes: ["src"],
      },
      {
        id: "t2",
        title: "进行中任务二",
        status: "in_progress",
        role: "frontend",
        ownerRole: "frontend",
        reviewerRole: "review",
        acceptanceCriteria: ["通过测试"],
        requiredEvidence: ["test"],
        writeScopes: ["gui"],
      },
    ],
    members: [{ sessionID: "ses_member_1", role: "backend", status: "idle" }],
    messages: [{ id: "m1", text: "团队消息正文", fromRole: "backend", toRole: "review", createdAt: 1 }],
    activity: [{ id: "a1", type: "task.created", text: "动态正文", at: 1 }],
    metrics: { reworkRounds: 0 },
    ...overrides,
  }
}

function makeGui(
  handler: RpcHandler,
  opts: { snapshotTeam?: (sessionID: string) => any; promptReply?: any; selectReply?: any; confirmReply?: any; noDialog?: boolean } = {},
): GuiHarness {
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
    memoRenders: new Map(),
    layoutFocusCalls: [],
    composerFocusCalls: 0,
    order: [],
    eventConnect: null,
    renderToolbar: null as any,
    renderPanel: null as any,
    renderBoard: null as any,
    dialogTree: () => state.dialogSpec?.render(view, { data: undefined }),
    fireEvent: (payload: any) => state.eventConnect?.({ data: payload }),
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
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => ({ id, directory: DIR, created: 1 }) ,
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
        if (name === "setDraftTeamMode" || name === "setTeamMode") state.order.push(`rpc:${name}`)
        const output = name === "snapshot"
          ? {
              ok: true,
              team: (opts.snapshotTeam || (() => makeTeam()))(input.sessionID),
              settings: {},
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
      async SelectAsync(...args: any[]) {
        state.dialogs.push({ method: "SelectAsync", args })
        return typeof opts.selectReply === "function" ? opts.selectReply(args, state.dialogs.length) : opts.selectReply
      },
      async PromptAsync(...args: any[]) {
        state.dialogs.push({ method: "PromptAsync", args })
        return typeof opts.promptReply === "function" ? opts.promptReply(args, state.dialogs.length) : opts.promptReply
      },
      async ConfirmAsync(...args: any[]) {
        state.dialogs.push({ method: "ConfirmAsync", args })
        return typeof opts.confirmReply === "function" ? opts.confirmReply(args, state.dialogs.length) : opts.confirmReply
      },
    },
    Layout: {
      SideWidth: () => 360,
      TogglePanel: noop,
      Focus: (key: string) => { state.layoutFocusCalls.push(key); state.order.push(`layout.focus:${key}`) },
      OpenPanel: noop,
      PanelState: () => "closed",
    },
    Composer: {
      Focus: () => { state.composerFocusCalls += 1; state.order.push("composer.focus") },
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
        return { Withdraw: noop, Refresh: () => { state.refreshes += 1 } }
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
  const toolbar = slots.find((s) => s.id === "team-mode-toggle" && s.at === "composer.toolbar")
  const panel = panels.find((p) => p.id === "team")
  const board = panels.find((p) => p.id === "team-board")
  expect(toolbar).toBeTruthy()
  expect(panel).toBeTruthy()
  expect(board).toBeTruthy()
  expect(windows.length).toBe(0)

  // Memo 按 key+version 缓存，模拟宿主渲染器；只有 version 变化才会重新执行 render。
  const view = {
    Memo: (key: string, memoVersion: string, render: () => any) => {
      const ck = `${key}|${memoVersion}`
      state.memoRenders.set(ck, (state.memoRenders.get(ck) || 0) + 1)
      if (!view._cache.has(ck)) view._cache.set(ck, render())
      return view._cache.get(ck)
    },
    _cache: new Map<string, any>(),
    Handler: (fn: () => void) => fn,
  }

  state.renderToolbar = (props: any) => toolbar.render(view, props)
  state.renderPanel = (props: any) => panel.render(view, props)
  state.renderBoard = (props: any) => board.render(view, props)
  // 用可注入 handler 重新装配 RPC 发送逻辑
  state.fireEvent = (payload: any) => state.eventConnect?.({ data: payload })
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

function toggleSwitch(root: any) {
  const hit = walk(root).find((n) => n.kind === "switch" && n.props?.key === "team-mode-toggle")
  expect(hit).toBeTruthy()
  return hit
}

function toggleLabel(root: any) {
  const hit = walk(root).find((n) => n.kind === "text" && n.props?.key === "team-mode-toggle-label")
  expect(hit).toBeTruthy()
  return hit
}

function clickToggle(root: any) {
  const sw = toggleSwitch(root)
  sw.props.onChange({ checked: !sw.props.checked })
}

function toggleHostKey(root: any) {
  const host = walk(root).find((n) => typeof n.props?.key === "string" && n.props.key.startsWith("team-mode-toggle-host:"))
  expect(host).toBeTruthy()
  return host.props.key
}

function byText(root: any, needle: string) {
  return walk(root).filter((n) => n.kind === "text" && typeof n.text === "string" && n.text.includes(needle))
}

function expandTasks(gui: GuiHarness) {
  const tree = gui.renderPanel({ sessionId: ROOT })
  const toggle = byKey(tree, "tasks-head-toggle")
  expect(toggle).toBeTruthy()
  if (byKey(tree, "tasks-body") === undefined) toggle.props.onPress()
  return gui.renderPanel({ sessionId: ROOT })
}

function selectReassign(gui: GuiHarness, value: string) {
  const option = byKey(gui.dialogTree(), `reassign-option:${value}`)
  expect(option).toBeTruthy()
  option.props.onPress()
  byKey(gui.dialogTree(), "reassign-confirm").props.onPress()
}

describe("QA ui-fixes: task card actions reach Dialog and RPC", () => {
  test("编辑任务/改派实现者/改派审查者/取消任务按钮可点击并进入 Dialog → RPC", async () => {
    const gui = makeGui(
      (method) => {
        if (method === "editTask") return { ok: true, team: makeTeam(), message: "已编辑" }
        if (method === "reassignTask") return { ok: true, team: makeTeam(), message: "已改派" }
        if (method === "cancelTask") return { ok: true, team: makeTeam(), message: "已取消" }
        return { ok: true }
      },
      {
        promptReply: '{"title":"修正后的标题"}',
        confirmReply: true,
      },
    )

    // 首次渲染会触发 snapshot；等待快照加载完成，再展开默认折叠的任务分区
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = expandTasks(gui)
    expect(byText(tree, "待办任务一").length).toBeGreaterThan(0)

    // 编辑任务（pending 且未派发）
    const edit = byKey(tree, "edit:t1")
    expect(edit).toBeTruthy()
    expect(edit.kind).toBe("row")
    expect(edit.props.role).toBe("button")
    expect(typeof edit.props.onPress).toBe("function")
    edit.props.onPress()
    await gui.wait()
    expect(gui.dialogs.at(-1)).toMatchObject({ method: "PromptAsync" })
    expect(gui.dialogs.at(-1)?.args[0]?.title).toBe("编辑任务 #t1")
    expect(gui.rpcCalls.filter((c) => c.method === "editTask")).toEqual([
      { method: "editTask", input: { sessionID: ROOT, taskID: "t1", patch: { title: "修正后的标题" }, reason: "人类编辑任务", expectedRevision: 7 } },
    ])

    // 改派实现者（in_progress 任务 t2）
    const reassignOwner = byKey(tree, "reassign-owner:t2")
    expect(reassignOwner?.props.label).toBe("改派实现者")
    expect(typeof reassignOwner?.props.onPress).toBe("function")
    reassignOwner.props.onPress()
    await gui.wait()
    expect(gui.dialogSpec?.id).toBe("team-reassign")
    expect(gui.dialogs.at(-1)?.method).toBe("Open")
    expect(gui.dialogs.at(-1)?.args[0]).toBe("team-reassign")
    expect(byText(gui.dialogTree(), "改派实现者").length).toBe(1)
    expect(byText(gui.dialogTree(), "#t2").length).toBe(1)
    expect(byText(gui.dialogTree(), "当前角色").some((n) => n.text === "当前角色")).toBe(true)
    expect(byText(gui.dialogTree(), "中断并退休旧实现者，等待新成员会话派发").length).toBe(1)
    selectReassign(gui, "test")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)).toEqual({
      method: "reassignTask",
      input: { sessionID: ROOT, taskID: "t2", seat: "owner", reason: "GUI 改派任务", expectedRevision: 7, role: "test", discardWip: false },
    })

    // 改派审查者：选择「保持当前角色」时不传 role
    const reassignReviewer = byKey(tree, "reassign-reviewer:t2")
    expect(reassignReviewer?.props.label).toBe("改派审查者")
    reassignReviewer.props.onPress()
    await gui.wait()
    expect(gui.dialogs.at(-1)?.method).toBe("Open")
    expect(gui.dialogs.at(-1)?.args[0]).toBe("team-reassign")
    expect(byText(gui.dialogTree(), "改派审查者").length).toBe(1)
    expect(byText(gui.dialogTree(), "中断并退休旧审查者，等待新成员会话派发").length).toBe(1)
    selectReassign(gui, "keep")
    await gui.wait()
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).toMatchObject({
      taskID: "t2", seat: "reviewer", discardWip: false,
    })
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").at(-1)?.input).not.toHaveProperty("role")

    // 取消任务：Confirm body 必须含真实任务标题（旧 task 遮蔽会输出 #t2）
    const cancel = byKey(tree, "cancel-task:t2")
    expect(cancel?.props.label).toBe("取消任务")
    cancel.props.onPress()
    await gui.wait()
    expect(gui.dialogs.at(-1)).toMatchObject({ method: "ConfirmAsync" })
    expect(gui.dialogs.at(-1)?.args[0]?.title).toBe("取消任务 #t2？")
    expect(gui.dialogs.at(-1)?.args[0]?.body).toContain("「进行中任务二」")
    expect(gui.rpcCalls.filter((c) => c.method === "cancelTask")).toEqual([
      { method: "cancelTask", input: { sessionID: ROOT, taskID: "t2", reason: "人类取消任务", cascade: true, expectedRevision: 7 } },
    ])
  })

  test("取消/改派 Dialog 被用户取消时不发 RPC，改派遇未提交改动可二次确认丢弃", async () => {
    let reassignCalls = 0
    const gui = makeGui(
      (method) => {
        if (method === "reassignTask") {
          reassignCalls += 1
          if (reassignCalls === 1) return { ok: false, error: "旧工作树存在未提交改动，需 discardWip=true" }
          return { ok: true, team: makeTeam(), message: "已改派" }
        }
        return { ok: true }
      },
      {
        confirmReply: (args: any[]) => String(args[0]?.title).includes("丢弃旧工作树"),
      },
    )

    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = expandTasks(gui)
    byKey(tree, "cancel-task:t2").props.onPress()
    await gui.wait()
    expect(gui.rpcCalls.some((c) => c.method === "cancelTask")).toBe(false)
    expect(gui.dialogs.at(-1)?.method).toBe("ConfirmAsync")

    const logsBefore = gui.dialogs.length
    byKey(tree, "reassign-owner:t2").props.onPress()
    await gui.wait()
    selectReassign(gui, "backend")
    await gui.wait()
    expect(gui.dialogs.slice(logsBefore).map((d) => d.method)).toEqual(["Open", "Close", "ConfirmAsync"])
    expect(gui.dialogs.at(-1)?.args[0]?.title).toBe("丢弃旧工作树的未提交改动并改派？")
    expect(gui.rpcCalls.filter((c) => c.method === "reassignTask").map((c) => c.input.discardWip)).toEqual([false, true])
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(gui.toasts.some((t) => t.type === "Success")).toBe(true)
  })
})

describe("QA ui-fixes: collapsible sections", () => {
  test("最近动态/团队消息/成员默认折叠，点击标题展开、再点击收起且状态保留", async () => {
    const gui = makeGui(() => ({ ok: true }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })

    for (const [id, title] of [["activity", "最近动态"], ["messages", "团队消息"], ["members", "成员 1"]] as const) {
      expect(byKey(tree, `section:${id}`)).toBeTruthy()
      expect(byKey(tree, `${id}-body`)).toBeUndefined()
      expect(byLabel(tree, `${title}，已折叠，点击展开`).length).toBe(1)
    }
    expect(byText(tree, "团队消息正文").length).toBe(0)
    expect(byText(tree, "动态正文").length).toBe(0)

    const firesBefore = gui.changedFires
    byLabel(tree, "团队消息，已折叠，点击展开")[0].props.onPress()
    expect(gui.changedFires).toBeGreaterThan(firesBefore)
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeTruthy()
    expect(byText(tree, "团队消息正文").length).toBe(1)
    expect(byLabel(tree, "团队消息，已展开，点击收起").length).toBe(1)
    expect(byKey(tree, "activity-body")).toBeUndefined()

    // 状态按会话保留：再次渲染仍是展开；展开最近动态与成员
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeTruthy()
    byLabel(tree, "最近动态，已折叠，点击展开")[0].props.onPress()
    byLabel(tree, "成员 1，已折叠，点击展开")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byText(tree, "动态正文").length).toBe(1)
    expect(byKey(tree, "members-body")).toBeTruthy()
    expect(byText(tree, "尚无成员会话").length).toBe(0)

    // 再次点击标题可收起
    byLabel(tree, "团队消息，已展开，点击收起")[0].props.onPress()
    byLabel(tree, "最近动态，已展开，点击收起")[0].props.onPress()
    byLabel(tree, "成员 1，已展开，点击收起")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeUndefined()
    expect(byKey(tree, "activity-body")).toBeUndefined()
    expect(byKey(tree, "members-body")).toBeUndefined()
  })

  test("折叠状态按会话隔离，子会话继承其根会话状态", async () => {
    const gui = makeGui(() => ({ ok: true }), {
      snapshotTeam: (sessionID: string) =>
        sessionID === ROOT2
          ? makeTeam({ id: "team-2", title: "第二团队", rootSessionID: ROOT2, revision: 3 })
          : makeTeam(),
    })
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    byLabel(tree, "团队消息，已折叠，点击展开")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeTruthy()

    // 另一根会话独立状态（仍折叠）
    gui.renderPanel({ sessionId: ROOT2 })
    await gui.wait()
    tree = gui.renderPanel({ sessionId: ROOT2 })
    expect(byKey(tree, "messages-body")).toBeUndefined()

    // 子会话按其根会话（ROOT）继承展开状态
    gui.renderPanel({ sessionId: CHILD })
    await gui.wait()
    tree = gui.renderPanel({ sessionId: CHILD })
    expect(byKey(tree, "messages-body")).toBeTruthy()
  })

  test("看板不显示团队消息分区，进度条与任务列直接相邻；侧边面板仍保留团队消息", async () => {
    const gui = makeGui(() => ({ ok: true }))
    let tree = gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "section:messages")).toBeTruthy()
    byLabel(tree, "团队消息，已折叠，点击展开")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byText(tree, "团队消息正文").length).toBe(1)

    const board = gui.renderBoard({ width: 1040, height: 720 })
    expect(byKey(board, "section:messages")).toBeUndefined()
    expect(byKey(board, "messages-body")).toBeUndefined()
    expect(byText(board, "团队消息").length).toBe(0)
    expect(byText(board, "团队消息正文").length).toBe(0)
    expect(byLabel(board, "团队消息").length).toBe(0)
    const progressIndex = board.children.findIndex((n) => n.props?.key === "progress")
    const columnsIndex = board.children.findIndex((n) => typeof n.props?.key === "string" && n.props.key.startsWith("columns:"))
    expect(progressIndex).toBeGreaterThanOrEqual(0)
    expect(columnsIndex).toBeGreaterThan(progressIndex)
    expect(board.children.slice(progressIndex + 1, columnsIndex).every((n) => n.props?.key !== "section:messages")).toBe(true)
  })
})

describe("QA ui-fixes: composer.toolbar immediate refresh", () => {
  test("草稿与根会话切换后仅靠 changed.Fire() 立即反映开/关且开关节点保持稳定", async () => {
    const gui = makeGui((method, input) => {
      if (method === "setDraftTeamMode") {
        if (input.enabled === false) return { ok: true, cleared: false, draft: { version: 1, enabled: false, at: Date.now(), token: "tok1" }, token: "tok1", directory: DIR }
        return { ok: true, cleared: true, draft: null, directory: DIR }
      }
      if (method === "setTeamMode") return { ok: true, teamMode: { ...input, enabled: input.enabled, explicit: true, isRoot: true, defaultEnabled: true }, message: "已切换" }
      return { ok: true }
    })

    // 草稿：点击关闭后同一 props 重渲染必须立即反映 checked=false，宿主与开关 key 不变以保留原生动画
    const draftTreeBefore = gui.renderToolbar({ directory: DIR })
    const draftBefore = toggleSwitch(draftTreeBefore)
    expect(toggleHostKey(draftTreeBefore)).toBe("team-mode-toggle-host:draft")
    expect(toggleLabel(draftTreeBefore).text).toBe("团队")
    expect(draftBefore.props.checked).toBe(true)
    clickToggle(draftTreeBefore)
    await gui.wait()
    const draftTreeAfter = gui.renderToolbar({ directory: DIR })
    const draftAfter = toggleSwitch(draftTreeAfter)
    expect(toggleHostKey(draftTreeAfter)).toBe("team-mode-toggle-host:draft")
    expect(draftAfter.props.key).toBe("team-mode-toggle")
    expect(draftAfter.props.checked).toBe(false)
    expect(draftAfter.props.disabled).toBe(false)

    // 草稿：点击恢复开启后立即反映 checked=true
    clickToggle(draftTreeAfter)
    await gui.wait()
    const draftTreeOn = gui.renderToolbar({ directory: DIR })
    expect(toggleHostKey(draftTreeOn)).toBe("team-mode-toggle-host:draft")
    expect(toggleSwitch(draftTreeOn).props.checked).toBe(true)

    // 根会话：点击关闭后同一 props 重渲染立即反映 checked=false
    const rootTreeBefore = gui.renderToolbar({ sessionId: ROOT, directory: DIR })
    const rootBefore = toggleSwitch(rootTreeBefore)
    expect(toggleHostKey(rootTreeBefore)).toBe("team-mode-toggle-host:session")
    expect(rootBefore.props.checked).toBe(true)
    clickToggle(rootTreeBefore)
    await gui.wait()
    const rootTreeAfter = gui.renderToolbar({ sessionId: ROOT, directory: DIR })
    const rootAfter = toggleSwitch(rootTreeAfter)
    expect(toggleHostKey(rootTreeAfter)).toBe("team-mode-toggle-host:session")
    expect(rootAfter.props.checked).toBe(false)
    expect(rootAfter.props.disabled).toBe(false)

    // 外部 changed reason=team.mode 同样即时刷新，不重建节点
    gui.fireEvent({ reason: "team.mode", rootSessionID: ROOT, enabled: true, explicit: true })
    await gui.wait()
    const rootTreeOn = gui.renderToolbar({ sessionId: ROOT, directory: DIR })
    expect(toggleHostKey(rootTreeOn)).toBe("team-mode-toggle-host:session")
    expect(toggleSwitch(rootTreeOn).props.checked).toBe(true)
    expect(toggleLabel(rootTreeOn).text).toBe("团队")
    expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle", "team-mode-toggle", "team-mode-toggle"])
  })

  test("开关 onChange 先 Layout.Focus 唤醒当帧重绘，80ms 后 Composer.Focus 归还输入焦点", async () => {
    let release: (value: any) => void = () => {}
    const pending = new Promise((r) => { release = r })
    const gui = makeGui((method) => (method === "setDraftTeamMode" || method === "setTeamMode" ? pending : { ok: true }))
    const props = { directory: DIR }
    clickToggle(gui.renderToolbar(props))
    expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle"])
    expect(gui.order.indexOf("layout.focus:team-mode-toggle") + 1).toBe(gui.order.indexOf("rpc:setDraftTeamMode"))
    expect(toggleSwitch(gui.renderToolbar(props)).props.checked).toBe(false)
    expect(gui.changedFires).toBeGreaterThan(0)
    expect(gui.composerFocusCalls).toBe(0)

    await new Promise((r) => setTimeout(r, 130))
    expect(gui.composerFocusCalls).toBe(1)
    expect(gui.order.at(-1)).toBe("composer.focus")
    expect(gui.layoutFocusCalls).toEqual(["team-mode-toggle"])
    release({ ok: true, cleared: true, draft: null, directory: DIR })
  })
})

describe("QA rework prompt: review findings and summary", () => {
  test("workerPrompt 包含每条审查 findings 与总结，并要求逐条修复后重新提交", () => {
    const findings = ["修复 gui/init.ts 中的 task 参数遮蔽", "补充折叠分区展开/收起回归测试", "确认 changed.Fire() 触发 Memo 刷新"]
    const summary = "审查未通过：存在 3 处可执行缺陷需要逐条修复"
    const prompt = workerPrompt(
      { id: "team-qa", title: "会话团队模式", brief: "实现团队模式" },
      {
        id: "qa-ui-fixes",
        title: "验证 UI 修复",
        role: "test",
        acceptanceCriteria: ["测试通过"],
        requiredEvidence: ["test", "diff"],
        writeScopes: [".agent-team-dev/test"],
      },
      { reviewFeedback: findings, reviewSummary: summary },
    )
    for (const finding of findings) expect(prompt).toContain(`- ${finding}`)
    expect(prompt).toContain(`审查总结：${summary}`)
    expect(prompt).toContain("上一轮审查未通过，必须逐条修复以下问题后重新提交（仍调用 team_submit_result）：")
  })

  test("无审查反馈时不注入返工段落", () => {
    const prompt = workerPrompt(
      { id: "team-qa", title: "会话团队模式", brief: "实现团队模式" },
      {
        id: "qa-ui-fixes",
        title: "验证 UI 修复",
        role: "test",
        acceptanceCriteria: [],
        requiredEvidence: ["test"],
      },
      { reviewFeedback: [], reviewSummary: "" },
    )
    expect(prompt).not.toContain("上一轮审查未通过")
  })
})
