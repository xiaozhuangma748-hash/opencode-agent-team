import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const DEFAULT_ROLES = [
  { id: "architect", label: "架构师", hat: "边界、接口、技术方案与风险" },
  { id: "backend", label: "后端", hat: "服务端逻辑、数据与接口实现" },
  { id: "frontend", label: "前端", hat: "界面、交互与客户端实现" },
  { id: "test", label: "测试/质量", hat: "验证策略、测试与质量门禁" },
  { id: "review", label: "审查与安全", hat: "独立审查、安全与交付把关" },
  { id: "docs", label: "文档", hat: "使用说明、变更记录与交付文档" },
  { id: "builder", label: "全栈工程师", hat: "精简团队中的端到端实现" },
]
const DEFAULT_TEMPLATES = [
  { id: "standard", label: "标准小队", roles: ["architect", "backend", "frontend", "test", "review", "docs"] },
]

interface GuiHarness {
  changedFires: number
  memoVersions: Map<string, string[]>
  renderPanel: (props: any) => any
  renderBoard: (props: any) => any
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
    status: "active",
    revision: 7,
    rootSessionID: ROOT,
    template: "standard",
    planStatus: "approved",
    tasks: [
      { id: "t1", title: "任务一", status: "in_progress", role: "backend", ownerRole: "backend", reviewerRole: "review" },
    ],
    members: [{ id: "mem1", sessionID: "ses_member_1", role: "backend", status: "idle" }],
    messages: [],
    activity: [],
    metrics: { reworkRounds: 0 },
    ...overrides,
  }
}

function makeGui(team: any): GuiHarness {
  const source = readFileSync(GUI_URL, "utf8")
  expect(source.startsWith('import plugin from "@opencode/plugin"\nimport ui from "@opencode/ui"')).toBe(true)
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const state: GuiHarness = {
    changedFires: 0,
    memoVersions: new Map(),
    renderPanel: null as any,
    renderBoard: null as any,
    fireEvent: (payload: any) => state.eventConnect?.({ data: payload }),
    wait: tick,
  }
  let version = 0
  const noop = () => {}
  const signal = {
    Fire() { state.changedFires += 1; version += 1 },
    Version() { return version },
  }
  let eventConnect: ((event: any) => void) | null = null
  Object.defineProperty(state, "eventConnect", { get: () => eventConnect, set: (fn) => { eventConnect = fn } })
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => ({ id, directory: DIR, created: 1 }),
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
        const output = name === "snapshot"
          ? {
              ok: true,
              team,
              settings: {},
              templates: DEFAULT_TEMPLATES,
              roles: DEFAULT_ROLES,
              now: 1700000000000,
              teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: input.sessionID === ROOT, defaultEnabled: true },
            }
          : name === "listTeams"
            ? { ok: true, teams: [], settings: {} }
            : { ok: true }
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: (fn: (event: any) => void) => { eventConnect = fn } }),
    },
    Toast: {
      Success: noop,
      Error: noop,
      Info: noop,
    },
    Layout: { SideWidth: () => 360, TogglePanel: noop, OpenPanel: noop, PanelState: () => "closed" },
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
        : { kind: name, props: first || {}, children: rest.flat() },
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

const textOf = (node: any) => (walk(node).filter((n) => n.kind === "text").map((n) => n.text)).join(" ")

describe("qa-messages-activity-redesign: 团队消息紧凑卡片排版", () => {
  test("每条消息渲染方向/角色/任务标签/右侧时间，已投递不显示 badge，正文独立内容区 maxLines 3", async () => {
    const messages = [
      {
        id: "m-delivered",
        text: "后端已完成任务一的实现并提交证据",
        fromRole: "backend",
        fromTaskID: "t1",
        toRole: "lead",
        deliveredAt: 1700000000000,
        createdAt: 1700000000000,
      },
      {
        id: "m-long",
        text: "长正文".repeat(120),
        fromRole: "lead",
        toRole: "frontend",
        toTaskID: "t2",
        deliveredAt: 1700000060000,
        createdAt: 1700000060000,
      },
    ]
    const gui = makeGui(makeTeam({ messages }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeUndefined()
    expect(byLabel(tree, "团队消息，已折叠，点击展开").length).toBe(1)
    expect(byText(tree, "共 2 条").length).toBe(1)

    expand(tree, "团队消息")
    tree = gui.renderPanel({ sessionId: ROOT })
    const body = byKey(tree, "messages-body")
    expect(body.props).toMatchObject({ gap: 8, w: "full" })
    expect(body.children.length).toBe(2)
    expect(byKey(tree, "section-body:messages").props.px).toBe(5)

    // 最新消息在前（逆序），每条保持 12px 对齐槽 + 卡片
    const first = body.children[0]
    expect(first.props).toMatchObject({ gap: 6, align: "start", w: "full" })
    expect(first.children[0].props).toMatchObject({ w: 12, h: 12, align: "center", justify: "center", shrink: false })
    expect(first.children[0].children[0].props).toMatchObject({ w: 6, h: 6, radius: 3 })
    const card = first.children[1]
    expect(card.props).toMatchObject({
      key: "message-card:m-long",
      grow: 1,
      shrink: true,
      minW: 0,
      radius: 6,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      px: 6,
      py: 5,
      gap: 5,
    })
    const head = card.children[0]
    expect(head.props.key).toBe("message-head:m-long")
    expect(head.props.align).toBe("center")
    expect(head.children.slice(0, 3).map((n: any) => n.text || n.kind)).toEqual(["负责人", "→", "前端 #t2"])
    expect(head.children[3].kind).toBe("box")
    expect(head.children.at(-1).props).toMatchObject({ size: 11, tabular: true, shrink: false })
    expect(head.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(walk(head).filter((n) => n.kind === "badge").length).toBe(0)

    const content = card.children[1]
    expect(content.props).toMatchObject({
      key: "message-content:m-long",
      gap: 6,
      align: "start",
      w: "full",
      radius: 4,
      fill: "surface-2",
    })
    expect(content.children[0].props).toMatchObject({ key: "message-accent:m-long", w: 2, h: 14, radius: 1 })
    const contentText = content.children[1]
    expect(contentText.props).toMatchObject({ size: 12, color: "text-weak", wrap: true, maxLines: 3, grow: 1, shrink: true, minW: 0 })
    expect(contentText.text.length).toBeLessThanOrEqual(201)
    expect(contentText.text.endsWith("…")).toBe(true)

    // 第二条消息的方向角色与时间同样独立成行，已投递无空 badge
    const second = body.children[1]
    const secondHead = second.children[1].children[0]
    expect(secondHead.props.key).toBe("message-head:m-delivered")
    expect(secondHead.children.slice(0, 3).map((n: any) => n.text || n.kind)).toEqual(["后端 #t1", "→", "负责人"])
    expect(secondHead.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(walk(second).filter((n) => n.kind === "badge").length).toBe(0)
    expect(byText(second, "后端已完成任务一的实现并提交证据").length).toBe(1)
  })

  test("非已投递状态显示 badge，停止原因保留在下方小字；折叠状态按会话保留", async () => {
    const messages = [
      {
        id: "m-stopped",
        text: "投递中断的消息正文",
        fromRole: "backend",
        toRole: "review",
        toTaskID: "t1",
        stoppedAt: 1700000100000,
        stoppedReason: "成员会话已停用",
        createdAt: 1700000000000,
      },
      {
        id: "m-failed",
        text: "投递失败的消息正文",
        fromRole: "frontend",
        toRole: "lead",
        attempts: 3,
        createdAt: 1700000020000,
      },
      {
        id: "m-pending",
        text: "待投递的消息正文",
        fromRole: "lead",
        toRole: "backend",
        attempts: 1,
        createdAt: 1700000040000,
      },
    ]
    const gui = makeGui(makeTeam({ messages }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expand(tree, "团队消息")
    tree = gui.renderPanel({ sessionId: ROOT })

    const byMsgId = (id: string) => byKey(tree, `message-card:${id}`)
    const badges = (node: any) => walk(node).filter((n) => n.kind === "badge")

    expect(badges(byMsgId("m-pending")).map((n) => n.props.text)).toEqual(["待投递"])
    expect(badges(byMsgId("m-pending"))[0].props.variant).toBe("warning")
    expect(badges(byMsgId("m-failed")).map((n) => n.props.text)).toEqual(["投递失败"])
    expect(badges(byMsgId("m-failed"))[0].props.variant).toBe("danger")
    expect(badges(byMsgId("m-stopped")).map((n) => n.props.text)).toEqual(["已停止"])
    expect(badges(byMsgId("m-stopped"))[0].props.variant).toBe("subtle")

    const stop = byKey(tree, "stop:m-stopped")
    expect(stop.text).toBe("停止原因：成员会话已停用")
    expect(stop.props).toMatchObject({ size: 11, color: "text-faint", wrap: true, maxLines: 2 })
    expect(byMsgId("m-stopped").children.at(-1)).toBe(stop)

    // 状态保留：再次渲染仍展开，收起后隐藏正文
    expect(byKey(gui.renderPanel({ sessionId: ROOT }), "messages-body")).toBeTruthy()
    byLabel(tree, "团队消息，已展开，点击收起")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeUndefined()
    expect(byText(tree, "投递中断的消息正文").length).toBe(0)
  })
})

describe("qa-messages-activity-redesign: 最近动态紧凑时间线与元信息", () => {
  test("状态槽圆点+连接线按 tone 配色，事件文本与时间/#taskID 元信息分两行且无空 chip", async () => {
    const activity = [
      { id: "a1", type: "task.submitted", text: "任务一提交证据", at: 1700000000000, taskID: "t1", tone: "success" },
      { id: "a2", type: "task.rework", text: "审查退回返工，需要补齐测试覆盖", at: 1700000060000, taskID: "t2", tone: "warning" },
      { id: "a3", type: "team.message", text: "无任务编号的普通动态", at: 1700000120000, tone: "accent" },
    ]
    const gui = makeGui(makeTeam({ activity }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-body")).toBeUndefined()
    expect(byLabel(tree, "最近动态，已折叠，点击展开").length).toBe(1)
    expect(byText(tree, "来自任务板与成员会话 · 共 3 条").length).toBe(1)

    expand(tree, "最近动态")
    tree = gui.renderPanel({ sessionId: ROOT })
    const body = byKey(tree, "activity-body")
    expect(body.props).toMatchObject({ gap: 0, w: "full" })
    expect(body.children.length).toBe(3)
    expect(byKey(tree, "section-body:activity").props.px).toBe(5)

    // 最新在前；状态槽随行拉伸，圆点落在顶部 12px 居中槽，连接线以 grow:1 + 3px 尾段覆盖整行与行距
    const rows = body.children
    expect(rows.map((r: any) => r.props.key)).toEqual(["a3", "a2", "a1"])
    rows.forEach((row: any, index: number) => {
      expect(row.props).toMatchObject({ gap: 6, align: "stretch", w: "full" })
      const gutter = row.children[0]
      expect(gutter.props).toMatchObject({ w: 12, align: "center", shrink: false })
      expect(gutter.props.h).toBeUndefined()
      const dotSlot = gutter.children[0]
      expect(dotSlot.props).toMatchObject({ w: 12, h: 12, align: "center", justify: "center", shrink: false })
      expect(dotSlot.children[0].props).toMatchObject({ w: 6, h: 6, radius: 3 })
      const connector = byKey(gutter, `activity-connector:${row.props.key}`)
      const tail = byKey(gutter, `activity-connector-tail:${row.props.key}`)
      if (index < rows.length - 1) {
        expect(connector).toBeTruthy()
        expect(connector.props).toMatchObject({ w: 1, radius: 1, fill: "border-weak", grow: 1, shrink: false })
        expect(connector.props.h).toBeUndefined()
        expect(tail.props).toMatchObject({ w: 1, h: 3, radius: 1, fill: "border-weak", shrink: false })
        expect(row.children[1].props.pb).toBe(4)
      } else {
        expect(connector).toBeUndefined()
        expect(tail).toBeUndefined()
      }
      expect(row.children[1].props).toMatchObject({ grow: 1, shrink: true, minW: 0, gap: 3 })
    })

    expect(rows[0].children[0].children[0].children[0].props.fill).toBe("accent")
    expect(rows[1].children[0].children[0].children[0].props.fill).toBe("status-warning")
    expect(rows[2].children[0].children[0].children[0].props.fill).toBe("status-success")

    // 未知类型短文本回退为单行原文，12px regular + 右侧 11px 时间
    const firstCompact = byKey(rows[0], "activity-compact:a3")
    expect(firstCompact.props.align).toBe("center")
    expect(firstCompact.children[0].text).toBe("无任务编号的普通动态")
    expect(firstCompact.children[0].props).toMatchObject({ size: 12, weight: "regular", color: "text-base" })
    expect(firstCompact.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(firstCompact.children.at(-1).props).toMatchObject({ size: 11, color: "text-faint", tabular: true, shrink: false })
    expect(walk(rows[0]).filter((n) => n.kind === "badge").length).toBe(0)
    expect(byKey(rows[0], "activity-body-text:a3")).toBeUndefined()

    // 退回返工为例行事件：压缩单行 + subtle 任务 badge + 右侧时间
    const reworkCompact = byKey(rows[1], "activity-compact:a2")
    expect(reworkCompact.children[0].text).toBe("退回返工")
    expect(reworkCompact.children[0].props).toMatchObject({ size: 12, weight: "regular", color: "text-base" })
    expect(reworkCompact.children[1].text).toBe("审查退回返工，需要补齐测试覆盖")
    expect(reworkCompact.children[1].props).toMatchObject({ size: 11, color: "text-weak" })
    expect(byKey(tree, "activity-task:a2").props.text).toBe("#t2")
    expect(byKey(tree, "activity-task:a2").props.variant).toBe("subtle")
    expect(reworkCompact.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(byKey(rows[1], "activity-body-text:a2")).toBeUndefined()

    // 例行事件压缩为单行：标题 + 11px 说明 + subtle badge + 右侧时间
    const submitted = byKey(rows[2], "activity-compact:a1")
    expect(submitted.children[0].text).toBe("提交结果")
    expect(submitted.children[0].props).toMatchObject({ size: 12, weight: "regular", color: "text-base" })
    expect(submitted.children[1].text).toBe("任务一提交证据")
    expect(submitted.children[1].props).toMatchObject({ size: 11, color: "text-weak" })
    expect(submitted.children[2].props.text).toBe("#t1")
    expect(submitted.children[2].props.variant).toBe("subtle")
    expect(submitted.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(byKey(rows[2], "activity-body-text:a1")).toBeUndefined()
  })

  test("圆点基线与团队消息一致，连接线随行高覆盖当前行与行距直到下一状态点", async () => {
    const gui = makeGui(makeTeam({
      messages: [
        { id: "m1", text: "消息正文", fromRole: "backend", toRole: "lead", deliveredAt: 1700000000000, createdAt: 1700000000000 },
      ],
      activity: [
        { id: "a1", type: "task.submitted", text: "第一条动态", at: 1700000000000, taskID: "t1", tone: "success" },
        { id: "a2", type: "task.rework", text: "第二条动态", at: 1700000060000, tone: "warning" },
      ],
    }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expand(tree, "团队消息")
    expand(tree, "最近动态")
    tree = gui.renderPanel({ sessionId: ROOT })

    const messageGutter = byKey(tree, "messages-body").children[0].children[0]
    const activityRow = byKey(tree, "activity-body").children[0]
    const activityGutter = activityRow.children[0]
    const dotSlot = activityGutter.children[0]
    // 两侧同处 px:5 正文容器、同样 12px 居中槽与 6px 圆点（圆点 y=3..9，首行 12px 文本中心 6px）
    expect(byKey(tree, "section-body:messages").props.px).toBe(5)
    expect(byKey(tree, "section-body:activity").props.px).toBe(5)
    expect(dotSlot.props).toMatchObject(messageGutter.props)
    expect(dotSlot.children[0].props).toMatchObject({ ...messageGutter.children[0].props, fill: "status-warning" })

    // 行 stretch + 连接线 grow:1 + 3px 尾段 + 正文 pb:4 + body gap:0：
    // 圆点底 9 → 槽底 12 → grow 填满正文高度（含 pb:4）→ 尾段 3px → 下一行圆点顶 3，全程连续且无溢出
    expect(activityRow.props.align).toBe("stretch")
    expect(byKey(tree, "activity-body").props.gap).toBe(0)
    const connector = byKey(activityGutter, "activity-connector:a2")
    const tail = byKey(activityGutter, "activity-connector-tail:a2")
    expect(connector.props.grow).toBe(1)
    expect(connector.props.h).toBeUndefined()
    expect(tail.props.h).toBe(3)
    expect(activityRow.children[1].props.pb).toBe(4)
    expect(dotSlot.props.h - dotSlot.children[0].props.h).toBe(6) // 3px 上留白 + 3px 下留白，圆点不溢出槽
    expect(tail.props.h).toBe((dotSlot.props.h - dotSlot.children[0].props.h) / 2)
    const lastGutter = byKey(tree, "activity-body").children[1].children[0]
    expect(walk(lastGutter).filter((n) => n.props?.key?.startsWith("activity-connector")).length).toBe(0)
  })

  test("折叠/展开、状态保留与空态不回归；看板无团队消息、面板保留且 memo 稳定", async () => {
    const gui = makeGui(makeTeam({ messages: [], activity: [] }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeUndefined()
    expect(byKey(tree, "activity-body")).toBeUndefined()
    expand(tree, "团队消息")
    expand(tree, "最近动态")
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body").children[0].children[0].props.w).toBe(12)
    expect(byKey(tree, "messages-body").children[0].children[1].props.grow).toBe(1)
    expect(byText(tree, "暂无团队消息。").length).toBe(1)
    expect(byKey(tree, "activity-body").children[0].children[0].props.w).toBe(12)
    expect(byKey(tree, "activity-body").children[0].children[1].props.grow).toBe(1)
    expect(byText(tree, "暂无动态。").length).toBe(1)
    expect(byText(tree, "暂无消息").length).toBe(1)
    expect(byText(tree, "来自任务板与成员会话").length).toBe(1)

    const fires = gui.changedFires
    byLabel(tree, "团队消息，已展开，点击收起")[0].props.onPress()
    expect(gui.changedFires).toBeGreaterThan(fires)
    expect(byKey(gui.renderPanel({ sessionId: ROOT }), "messages-body")).toBeUndefined()
    expect(byKey(gui.renderPanel({ sessionId: ROOT }), "activity-body")).toBeTruthy()

    const board = gui.renderBoard({ width: 1040, height: 720 })
    expect(byKey(board, "section:messages")).toBeUndefined()
    expect(byKey(board, "section-body:messages")).toBeUndefined()
    expect(byKey(board, "messages-body")).toBeUndefined()
    expect(byText(board, "团队消息").length).toBe(0)
    expect(byText(board, "暂无团队消息。").length).toBe(0)
    expect(byText(board, "来自任务板与成员会话").length).toBe(0)

    // memo 版本不因时钟推进而抖动
    const before = new Map(gui.memoVersions)
    await gui.wait()
    gui.renderPanel({ sessionId: ROOT })
    for (const [key, versions] of before) {
      expect(gui.memoVersions.get(key)).toEqual(versions)
    }
  })
})
