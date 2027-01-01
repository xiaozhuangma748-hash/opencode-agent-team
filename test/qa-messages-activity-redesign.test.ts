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
  test("每条消息渲染角色色点/方向/右侧时间，已投递不显示 badge，折叠时正文单行摘要可展开全文", async () => {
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
    expect(body.props).toMatchObject({ gap: 6, w: "full" })
    expect(body.children.length).toBe(2)
    expect(byKey(tree, "section-body:messages").props.px).toBe(5)

    // 最新消息在前（逆序）：每条为独立卡片（色点 + 方向 + 时间 + 单行摘要/全文）
    const first = body.children[0]
    expect(first.props).toMatchObject({
      key: "message:m-long",
      gap: 4,
      w: "full",
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      px: 8,
      py: 6,
    })
    const head = first.children[0]
    expect(head.props.key).toBe("message-head:m-long")
    expect(head.props.align).toBe("center")
    expect(head.children[0].kind).toBe("box")
    expect(head.children[0].props.fill).toBe("accent")
    expect(head.children.slice(1, 3).map((n: any) => n.text)).toEqual(["负责人", "→ 前端 #t2"])
    expect(head.children[3].kind).toBe("box")
    expect(head.children[4].props).toMatchObject({ size: 11, tabular: true, shrink: false })
    expect(head.children[4].text).toMatch(/^\d{2}:\d{2}$/)
    expect(head.children.at(-1).text).toBe("chevron-right")
    expect(walk(head).filter((n) => n.kind === "badge").length).toBe(0)

    // 折叠态：单行摘要（160 字截断），点击头部行展开全文
    const summary = first.children[1]
    expect(summary.props).toMatchObject({
      key: "message-sum:m-long",
      size: 12,
      color: "text-weak",
      noWrap: true,
      truncate: true,
    })
    expect(summary.text.length).toBeLessThanOrEqual(161)
    expect(summary.text.endsWith("…")).toBe(true)
    head.props.onPress()
    const expandedTree = gui.renderPanel({ sessionId: ROOT })
    const expandedBody = byKey(expandedTree, "messages-body")
    const expandedCard = expandedBody.children[0]
    const full = expandedCard.children[1]
    expect(full.props).toMatchObject({ key: "message-full:m-long", size: 12, color: "text-weak", wrap: true, maxLines: 12 })
    expect(full.text.length).toBe(360)
    expect(full.text.endsWith("长正文")).toBe(true)
    expect(expandedCard.children[0].props.label).toBe("收起消息全文")
    expandedCard.children[0].props.onPress()
    expect(byKey(gui.renderPanel({ sessionId: ROOT }), "messages-body").children[0].children[1].props.key).toBe("message-sum:m-long")

    // 第二条消息的方向角色与时间同样独立成行，已投递无空 badge
    const second = body.children[1]
    const secondHead = second.children[0]
    expect(secondHead.props.key).toBe("message-head:m-delivered")
    expect(secondHead.children[1].text).toBe("后端 #t1")
    expect(secondHead.children[2].text).toBe("→ 负责人")
    expect(secondHead.children[4].text).toMatch(/^\d{2}:\d{2}$/)
    expect(secondHead.children.at(-1).text).toBe("chevron-right")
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

    const byMsgId = (id: string) => byKey(tree, `message:${id}`)
    const badges = (node: any) => walk(node).filter((n) => n.kind === "badge")

    expect(badges(byMsgId("m-pending")).map((n) => n.props.text)).toEqual(["待投递"])
    expect(badges(byMsgId("m-pending"))[0].props.variant).toBe("warning")
    expect(badges(byMsgId("m-failed")).map((n) => n.props.text)).toEqual(["投递失败"])
    expect(badges(byMsgId("m-failed"))[0].props.variant).toBe("danger")
    expect(badges(byMsgId("m-stopped")).map((n) => n.props.text)).toEqual(["已停止"])
    expect(badges(byMsgId("m-stopped"))[0].props.variant).toBe("subtle")

    // 未送达（失败/待投递）卡片红描边，已停止不高亮
    expect(byMsgId("m-pending").props.border).toBe("status-danger")
    expect(byMsgId("m-failed").props.border).toBe("status-danger")
    expect(byMsgId("m-stopped").props.border).toBe("border-weak")

    const stop = byKey(tree, "stop:m-stopped")
    expect(stop.text).toBe("停止原因：成员会话已停用")
    expect(stop.props).toMatchObject({ size: 11, color: "text-faint", wrap: true, maxLines: 2 })
    expect(byMsgId("m-stopped").children.at(-1)).toBe(stop)

    // 消息全文按消息键保留：点击头部行展开，重渲染不丢；再点收起恢复单行摘要
    const pendingHead = byMsgId("m-pending").children[0]
    expect(pendingHead.props.label).toBe("展开消息全文")
    pendingHead.props.onPress()
    let expanded = gui.renderPanel({ sessionId: ROOT })
    const expandedPending = byKey(expanded, "message:m-pending")
    expect(byKey(expanded, "message-full:m-pending").text).toBe("待投递的消息正文")
    expect(expandedPending.children[0].props.label).toBe("收起消息全文")
    expandedPending.children[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "message-sum:m-pending").text).toBe("待投递的消息正文")

    // 状态保留：再次渲染仍展开，收起后隐藏正文
    expect(byKey(gui.renderPanel({ sessionId: ROOT }), "messages-body")).toBeTruthy()
    byLabel(tree, "团队消息，已展开，点击收起")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeUndefined()
    expect(byText(tree, "投递中断的消息正文").length).toBe(0)
  })
})

const groupRows = (group: any) => (group?.children || [])
  .slice(1)
  .flatMap((child: any) => String(child?.props?.key || "").startsWith("activity-group-body:")
    ? (child.children || []).filter((node: any) => !String(node.props?.key || "").startsWith("activity-flow"))
    : [child])

const activityRows = (tree: any) => {
  const body = byKey(tree, "activity-body")
  return (body?.children || [])
    .filter((node: any) => String(node.props?.key || "").startsWith("activity-group:"))
    .flatMap((group: any) => groupRows(group))
}

const openActivity = async (gui: GuiHarness) => {
  gui.renderPanel({ sessionId: ROOT })
  await gui.wait()
  let tree = gui.renderPanel({ sessionId: ROOT })
  expand(tree, "最近动态")
  return gui.renderPanel({ sessionId: ROOT })
}

const rowHeadGroup = (tree: any, groupKey: string) => byKey(tree, `activity-group-head:${groupKey}`)

describe("qa-messages-activity-redesign: 最近动态紧凑时间线与元信息", () => {
  test("按任务分组：同 taskID 聚合、团队级归入团队组、组间与组内按时间倒序，组头字段齐全且行尾无 #taskID 徽标", async () => {
    const activity = [
      { id: "a1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000000000, taskID: "t1", tone: "success" },
      { id: "a2", type: "task.rework", text: "任务 t2 退回返工（第 1 次）", at: 1700000030000, taskID: "t2", tone: "warning" },
      { id: "a3", type: "team.message", text: "无任务编号的普通动态", at: 1700000020000, tone: "accent" },
      { id: "a4", type: "task.submitted", text: "任务 t1 提交结果（1 条证据），进入独立审查", at: 1700000040000, taskID: "t1", tone: "success" },
      { id: "a5", type: "team.message", text: "计划已批准", at: 1700000050000, tone: "accent" },
      { id: "a6", type: "task.submitted", text: "任务 t9 提交结果（2 条证据），进入独立审查", at: 1700000000500, taskID: "t9", tone: "success" },
    ]
    const gui = makeGui(makeTeam({
      tasks: [
        { id: "t1", title: "内容规划", status: "in_progress", role: "docs" },
        { id: "t2", title: "回归测试", status: "review", role: "test" },
      ],
      activity,
    }))
    const tree = await openActivity(gui)
    expect(byText(tree, "来自任务板与成员会话 · 共 6 条").length).toBe(1)
    const body = byKey(tree, "activity-body")
    expect(body.props).toMatchObject({ gap: 0, w: "full" })
    expect(byKey(tree, "section-body:activity").props.px).toBe(5)

    // 组间顺序：组内最新 at 倒序；组间用细分割线隔开
    expect(body.children.map((n: any) => n.props.key)).toEqual([
      "activity-group:team",
      "activity-group-divider:task:t1",
      "activity-group:task:t1",
      "activity-group-divider:task:t2",
      "activity-group:task:t2",
      "activity-group-divider:task:t9",
      "activity-group:task:t9",
    ])
    for (const node of body.children.filter((n: any) => String(n.props.key).startsWith("activity-group-divider:"))) {
      expect(node.props).toMatchObject({ w: "full", h: 1, fill: "border-weak", mx: 5, my: 8 })
    }

    // 组内按 at 倒序，最新在上；同 taskID 聚合
    expect(activityRows(tree).map((r: any) => r.props.key)).toEqual(["a5", "a3", "a4", "a1", "a2", "a6"])
    expect(groupRows(byKey(tree, "activity-group:team")).map((r: any) => r.props.key)).toEqual(["a5", "a3"])
    expect(groupRows(byKey(tree, "activity-group:task:t1")).map((r: any) => r.props.key)).toEqual(["a4", "a1"])

    // 团队组组头：chevron-down + 团队徽标 + 无任务标题 + 条数 + 时间，整行可点击
    const teamHead = rowHeadGroup(tree, "team")
    expect(teamHead.props).toMatchObject({ role: "button", cursor: "pointer", gap: 6, align: "center", w: "full", px: 5, py: 4 })
    expect(typeof teamHead.props.onPress).toBe("function")
    expect(teamHead.children[0]).toMatchObject({ kind: "icon", text: "chevron-down" })
    expect(teamHead.children[0].props).toMatchObject({ size: 12, color: "text-faint", shrink: false })
    expect(teamHead.children[1]).toMatchObject({ kind: "badge" })
    expect(teamHead.children[1].props).toMatchObject({ key: "activity-group-badge:team", text: "团队", variant: "subtle" })
    expect(teamHead.children.some((n: any) => n?.props?.key === "activity-group-title:team")).toBe(false)
    expect(byKey(teamHead, "activity-group-count:team").text).toBe("2 条")
    expect(byKey(teamHead, "activity-group-time:team").text).toMatch(/^\d{2}:\d{2}$/)

    // 任务组组头：#taskID 徽标 + 任务标题（截断 + help 全名）+ N 条 + 最新时间
    const t1Head = rowHeadGroup(tree, "task:t1")
    expect(t1Head.children[1].props).toMatchObject({ text: "#t1", variant: "subtle" })
    const t1Title = byKey(t1Head, "activity-group-title:task:t1")
    expect(t1Title.text).toBe("内容规划")
    expect(t1Title.props).toMatchObject({ size: 12, weight: "medium", color: "text-base", truncate: true, help: "内容规划", shrink: true, minW: 0, grow: 1 })
    expect(byKey(t1Head, "activity-group-count:task:t1").text).toBe("2 条")
    expect(byKey(t1Head, "activity-group-time:task:t1").text).toMatch(/^\d{2}:\d{2}$/)

    expect(rowHeadGroup(tree, "task:t2").children[1].props.text).toBe("#t2")
    expect(byKey(tree, "activity-group-title:task:t2").text).toBe("回归测试")
    expect(byKey(tree, "activity-group-count:task:t2").text).toBe("1 条")
    // 找不到任务记录时回退 activity 文本标题
    expect(rowHeadGroup(tree, "task:t9").children[1].props.text).toBe("#t9")
    expect(byKey(tree, "activity-group-title:task:t9").text).toBe("提交结果")

    // 行尾不再出现 #taskID 徽标（改由组头展示）
    for (const row of activityRows(tree)) {
      expect(walk(row).filter((n) => n.kind === "badge").length).toBe(0)
      expect(walk(row).some((n) => String(n.props?.key || "").startsWith("activity-task:"))).toBe(false)
    }

    // 行内样式保持：单行紧凑行 / 两行元信息 + 时间
    const reworkRow = groupRows(byKey(tree, "activity-group:task:t2"))[0]
    expect(reworkRow.props).toMatchObject({ key: "a2", px: 5, gap: 6, align: "stretch", w: "full" })
    expect(reworkRow.props.pt).toBeUndefined()
    expect(reworkRow.props.pb).toBeUndefined()
    const reworkCompact = byKey(reworkRow, "activity-compact:a2")
    expect(reworkCompact.children[0].text).toBe("退回返工")
    expect(reworkCompact.children[1].text).toBe("第 1 次")
    expect(reworkCompact.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(reworkRow.children[1].props).toMatchObject({ key: "activity-content:a2", grow: 1, shrink: true, minW: 0, gap: 4, pt: 4, pb: 4 })
    expect(byKey(tree, "activity-group-body:task:t2").props).toMatchObject({ w: "full", pt: 4 })

    const submittedRow = groupRows(byKey(tree, "activity-group:task:t1"))[0]
    expect(byKey(submittedRow, "activity-compact:a4").children[0].text).toBe("提交结果")
    expect(byKey(submittedRow, "activity-compact:a4").children[1].text).toBe("1 条证据 · 进入独立审查")
    expect(byKey(submittedRow, "activity-compact:a4").children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
    expect(byKey(submittedRow, "activity-body-text:a4")).toBeUndefined()

    // 非紧凑行保留元信息文本（无行尾任务徽标）
    const reviewTeam = makeGui(makeTeam({
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress", role: "docs" }],
      activity: [
        { id: "r1", type: "task.failed_review", taskID: "t1", tone: "danger", at: 1700000000000, text: "任务 t1 审查未通过（第 1 次返工）：仍有 2 项问题未解决，请按意见修改后重新提交。" },
      ],
    }))
    const reviewTree = await openActivity(reviewTeam)
    const reviewRow = byKey(reviewTree, "r1")
    const meta = byKey(reviewRow, "activity-meta:r1")
    expect(meta).toBeTruthy()
    expect(walk(meta).filter((n) => n.kind === "badge").length).toBe(0)
    expect(walk(meta).filter((n) => n.kind === "text").map((n) => n.text)).toEqual(["审查与安全", "2 项问题待处理"])
    expect(byKey(reviewRow, "activity-body-text:r1").props).toMatchObject({ maxLines: 2, size: 12, color: "text-weak" })
    expect(byKey(reviewRow, "activity-toggle:r1").children[0].text).toBe("展开审查意见")
  })

  test("组头可折叠：默认展开、点击整行收起隐藏内部行、再点恢复，状态按会话+组记忆且互不干扰", async () => {
    const activity = [
      { id: "a1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
      { id: "a2", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000002000, taskID: "t1", tone: "warning" },
      { id: "a3", type: "team.message", text: "普通动态", at: 1700000003000, tone: "accent" },
    ]
    const gui = makeGui(makeTeam({ tasks: [{ id: "t1", title: "内容规划", status: "in_progress", role: "docs" }], activity }))
    let tree = await openActivity(gui)
    expect(rowHeadGroup(tree, "task:t1").children[0].text).toBe("chevron-down")
    expect(rowHeadGroup(tree, "team").children[0].text).toBe("chevron-down")
    expect(activityRows(tree).map((r: any) => r.props.key)).toEqual(["a3", "a2", "a1"])

    const fires = gui.changedFires
    rowHeadGroup(tree, "task:t1").props.onPress()
    expect(gui.changedFires).toBeGreaterThan(fires)
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(rowHeadGroup(tree, "task:t1").children[0].text).toBe("chevron-right")
    expect(rowHeadGroup(tree, "task:t1").props.label).toContain("已折叠，点击展开")
    expect(byKey(tree, "activity-group:task:t1").children.length).toBe(1)
    expect(byKey(tree, "a1")).toBeUndefined()
    expect(byKey(tree, "a2")).toBeUndefined()
    expect(byKey(tree, "a3")).toBeTruthy()
    expect(rowHeadGroup(tree, "team").children[0].text).toBe("chevron-down")

    // 再次渲染仍保持折叠
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(rowHeadGroup(tree, "task:t1").children[0].text).toBe("chevron-right")
    expect(byKey(tree, "a2")).toBeUndefined()

    // 再点恢复展开
    rowHeadGroup(tree, "task:t1").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(rowHeadGroup(tree, "task:t1").children[0].text).toBe("chevron-down")
    expect(byKey(tree, "a1")).toBeTruthy()
    expect(byKey(tree, "a2")).toBeTruthy()

    // 折叠团队组不影响任务组；折叠全部后无可见行
    rowHeadGroup(tree, "team").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "a3")).toBeUndefined()
    expect(byKey(tree, "a2")).toBeTruthy()
    rowHeadGroup(tree, "task:t1").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(activityRows(tree).length).toBe(0)
  })

  const dotOf = (row: any) => row.children[0].children[0].children[0]

  const groupFlow = (tree: any, groupKey: string, rowCount: number) => {
    const track = byKey(tree, `activity-flow-track:${groupKey}`)
    const flow = byKey(tree, `activity-flow:${groupKey}`)
    expect(track).toBeTruthy()
    expect(flow).toBeTruthy()
    expect(track.props).toMatchObject({ w: 12, align: "center", justify: "start", clip: true })
    // 组内容 pt:4 + 槽中心 6 = 首行圆点中心 10（行无 pt）；底边对齐末行圆点中心（末行估算高 - 6）。
    expect(track.props.pin).toMatchObject({ left: 5, top: 10 })
    expect(track.props.pin.bottom).toBeGreaterThanOrEqual(26)
    expect(byKey(tree, `activity-group-body:${groupKey}`).props.pt).toBe(4)
    expect(track.props.loop).toBeUndefined()
    expect(track.children).toEqual([flow])
    // 宿主 ui.col 无 loop 契约：容器不带 loop，三层柔光层各自作为 in-flow ui.box 带相同 slide loop。
    expect(flow.kind).toBe("col")
    expect(flow.props.pin).toBeUndefined()
    expect(flow.props).toMatchObject({ key: `activity-flow:${groupKey}`, w: 1, align: "center", shrink: false })
    expect(flow.props.loop).toBeUndefined()
    // 光团由多层同色柔光自下而上叠加：亮核（不透明）+ 中层 + 渐隐拖尾。
    const layers = flow.children
    expect(layers.length).toBeGreaterThanOrEqual(3)
    const layerLoops: string[] = []
    for (const layer of layers) {
      expect(layer).toMatchObject({ kind: "box" })
      expect(layer.props).toMatchObject({ w: 1, fill: "#86efac", shrink: false })
      expect(layer.props.loop).toMatch(/^slide:\d+(\.\d+)?:0:\d+$/)
      expect(layer.props.pin).toBeUndefined()
      layerLoops.push(String(layer.props.loop))
    }
    expect(new Set(layerLoops).size).toBe(1)
    const parts = String(layerLoops[0]).split(":")
    const seconds = Number(parts[1])
    const dy = Number(parts[3])
    const opacities = layers.map((layer: any) => Number(layer.props.opacity))
    const heights = layers.map((layer: any) => Number(layer.props.h))
    expect(new Set(opacities).size).toBeGreaterThanOrEqual(2)
    expect(new Set(heights).size).toBeGreaterThanOrEqual(2)
    const core = layers.at(-1)
    expect(Number(core.props.opacity)).toBe(1)
    expect(core.props.radius).toBe(1)
    expect(Number(core.props.h)).toBeGreaterThanOrEqual(8)
    expect(Number(core.props.h)).toBeLessThanOrEqual(12)
    const tail = layers[0]
    expect(Number(tail.props.opacity)).toBeGreaterThanOrEqual(0.15)
    expect(Number(tail.props.opacity)).toBeLessThanOrEqual(0.25)
    expect(Number(tail.props.h)).toBeGreaterThanOrEqual(16)
    expect(Number(tail.props.h)).toBeLessThanOrEqual(24)
    for (const mid of layers.slice(1, -1)) {
      expect(Number(mid.props.opacity)).toBeGreaterThan(0.25)
      expect(Number(mid.props.opacity)).toBeLessThan(1)
      expect(Number(mid.props.h)).toBeGreaterThanOrEqual(10)
      expect(Number(mid.props.h)).toBeLessThanOrEqual(16)
    }
    expect(heights[0]).toBeGreaterThanOrEqual(heights.at(-1))
    const flowH = heights.reduce((sum: number, h: number) => sum + h, 0)
    expect(flowH).toBeGreaterThanOrEqual(36)
    expect(flowH).toBeLessThanOrEqual(52)
    // 放慢后的流光：下限 3 秒、上限 12 秒，精确符合 dy/30 映射且慢于旧公式（2–6 秒）。
    const oldSeconds = Math.max(2, Math.min(6, Math.round((dy / 60) * 10) / 10))
    const slowSeconds = Math.max(3, Math.min(12, Math.round((dy / 30) * 10) / 10))
    expect(seconds).toBe(slowSeconds)
    expect(seconds).toBeGreaterThanOrEqual(3)
    expect(seconds).toBeLessThanOrEqual(12)
    expect(seconds).toBeGreaterThan(oldSeconds)
    expect(dy).toBeGreaterThan(0)
    // activityFlowDistance 每行最少 28+4=32px（内容列 pt/pb 4），dy 覆盖 (行数-1) 个行高跨度 + 光团总高度
    expect(dy).toBeGreaterThanOrEqual(32 * (rowCount - 1) + flowH)
    expect(dy).toBeLessThanOrEqual(144 * (rowCount - 1) + flowH + 6)
    return { track, flow, seconds, dy, flowH, layers }
  }

  const assertNoLoops = (tree: any) => {
    const loops = walk(byKey(tree, "activity-body")).filter((n) => n.props?.loop)
    expect(loops.length).toBe(0)
    return loops
  }

  test("行与箭头中心对齐；运行中分组各仅一条组级向下连续流光、首行 blink 落在最靠上的可见运行中分组，折叠后顺延", async () => {
    const activity = [
      { id: "a1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
      { id: "a3", type: "team.message", text: "普通动态", at: 1700000002000, tone: "accent" },
      { id: "a2", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000003000, taskID: "t1", tone: "warning" },
      { id: "a4", type: "team.message", text: "计划待审批", at: 1700000004000, tone: "accent" },
    ]
    const gui = makeGui(makeTeam({
      status: "active",
      planStatus: "awaiting_approval",
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress", role: "docs" }],
      activity,
    }))
    let tree = await openActivity(gui)
    expect(activityRows(tree).map((r: any) => r.props.key)).toEqual(["a4", "a3", "a2", "a1"])

    // 行 px:5 + 12px gutter 中心 = 11，与组头 px:5 + 12px chevron 中心一致；轨道同列
    for (const row of activityRows(tree)) {
      expect(row.props.px).toBe(5)
      const gutter = row.children[0]
      expect(gutter.props).toMatchObject({ w: 12, align: "center", shrink: false })
      expect(5 + Number(gutter.props.w) / 2).toBe(11)
    }
    for (const head of [rowHeadGroup(tree, "team"), rowHeadGroup(tree, "task:t1")]) {
      expect(head.props.px).toBe(5)
      expect(head.children[0].props.size).toBe(12)
      expect(5 + Number(head.children[0].props.size) / 2).toBe(11)
    }
    expect(groupFlow(tree, "team", 2).track.props.pin.left).toBe(5)
    expect(groupFlow(tree, "task:t1", 2).track.props.pin.left).toBe(5)

    // 最靠上的可见运行中分组（团队组）首行 a4 为运行点；其余行静态
    expect(dotOf(byKey(tree, "a4")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
    for (const key of ["a3", "a2", "a1"]) expect(dotOf(byKey(tree, key)).props.loop).toBeUndefined()

    // 两个运行中分组各恰好一条组级流光轨道，行级仅静态连接线与尾段（不跨组）
    const flowNodes = walk(byKey(tree, "activity-body")).filter((n) => String(n.props?.key || "").startsWith("activity-flow"))
    expect(flowNodes.map((n) => n.props.key).sort()).toEqual(["activity-flow-track:task:t1", "activity-flow-track:team", "activity-flow:task:t1", "activity-flow:team"])
    groupFlow(tree, "team", 2)
    groupFlow(tree, "task:t1", 2)
    for (const key of ["a4", "a2"]) {
      const row = byKey(tree, key)
      const connector = byKey(row, `activity-connector:${key}`)
      expect(connector.props).toMatchObject({ w: 1, radius: 1, fill: "border-weak", grow: 1, clip: true, justify: "end" })
      expect(connector.props.loop).toBeUndefined()
      expect(connector.children.length).toBe(0)
      const tail = byKey(row, `activity-connector-tail:${key}`)
      expect(tail.props).toMatchObject({ w: 1, h: 3, fill: "border-weak" })
    }
    for (const key of ["a3", "a1"]) {
      const row = byKey(tree, key)
      expect(byKey(row, `activity-connector:${key}`)).toBeUndefined()
    }
    for (const key of ["a4", "a3", "a2", "a1"]) {
      expect(byKey(tree, `activity-flow:${key}`)).toBeUndefined()
      expect(byKey(tree, `activity-flow-track:${key}`)).toBeUndefined()
    }
    // 全树约束：loop 只出现在 in-flow 节点，不挂在 pin/image 上
    for (const node of walk(byKey(tree, "activity-body")).filter((n) => n.props?.loop)) {
      expect(node.kind).not.toBe("image")
      expect(node.props?.pin).toBeUndefined()
    }

    // 折叠最顶运行中组：其内部行与流光消失，运行点移到下一个可见运行中组（task:t1）首行 a2
    rowHeadGroup(tree, "team").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "a4")).toBeUndefined()
    expect(byKey(tree, "a3")).toBeUndefined()
    expect(byKey(tree, "activity-flow-track:team")).toBeUndefined()
    expect(byKey(tree, "activity-flow:team")).toBeUndefined()
    expect(dotOf(byKey(tree, "a2")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
    expect(dotOf(byKey(tree, "a1")).props.loop).toBeUndefined()
    groupFlow(tree, "task:t1", 2)
    expect(byKey(tree, "activity-flow:a2")).toBeUndefined()

    // 全部折叠：没有可见行，也不产生任何 loop
    rowHeadGroup(tree, "task:t1").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(activityRows(tree).length).toBe(0)
    assertNoLoops(tree)
  })

  test("最近动态间距优化：组头 py 4、组内容 pt 4、内容列 pt/pb 4（行无纵向 padding）、内容 gap 4、分割线 my 8，流光轨道对齐首末圆点中心", async () => {
    const activity = [
      { id: "s1", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000002000, taskID: "t1", tone: "warning" },
      { id: "s2", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
      { id: "s3", type: "team.message", text: "普通动态", at: 1700000003000, tone: "accent" },
    ]
    const gui = makeGui(makeTeam({
      status: "active",
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress", role: "docs" }],
      activity,
    }))
    let tree = await openActivity(gui)
    for (const head of [rowHeadGroup(tree, "team"), rowHeadGroup(tree, "task:t1")]) {
      expect(head.props).toMatchObject({ px: 5, py: 4 })
    }
    const body = byKey(tree, "activity-body")
    for (const node of body.children.filter((n: any) => String(n.props.key).startsWith("activity-group-divider:"))) {
      expect(node.props).toMatchObject({ mx: 5, my: 8 })
    }
    for (const key of ["activity-group-body:team", "activity-group-body:task:t1"]) {
      expect(byKey(tree, key).props).toMatchObject({ w: "full", pt: 4 })
    }
    for (const row of activityRows(tree)) {
      // 行容器无纵向 padding，gutter 的 connector+tail 撑满整行接到下一行圆点；间距移到内容列内部。
      expect(row.props).toMatchObject({ px: 5, gap: 6, align: "stretch", w: "full" })
      expect(row.props.pt).toBeUndefined()
      expect(row.props.pb).toBeUndefined()
      expect(row.children[1].props).toMatchObject({ key: `activity-content:${row.props.key}`, gap: 4, pt: 4, pb: 4 })
    }
    // 首行圆点中心 = 组内容 pt 4 + 槽中心 6 = 10；
    // 末行紧凑估算高 32（内容列 pt/pb 4），末行圆点中心距底 32 - 6 = 26。
    const track = byKey(tree, "activity-flow-track:task:t1")
    expect(track.props.pin).toEqual({ left: 5, top: 10, bottom: 26 })

    // 折叠/展开后间距与轨道对齐保持一致，折叠无流光
    const head = rowHeadGroup(tree, "task:t1")
    head.props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-flow-track:task:t1")).toBeUndefined()
    expect(byKey(tree, "activity-group-body:task:t1")).toBeUndefined()
    expect(byKey(tree, "activity-group-head:task:t1").props.py).toBe(4)
    head.props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-flow-track:task:t1").props.pin).toEqual({ left: 5, top: 10, bottom: 26 })
    expect(byKey(tree, "activity-group-body:task:t1").props.pt).toBe(4)
  })

  test("已完成/取消分组与常态团队组不产生流光或闪烁；非活跃团队全树静态", async () => {
    const activity = [
      { id: "a1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
      { id: "a2", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000002000, taskID: "t1", tone: "warning" },
      { id: "a3", type: "team.message", text: "普通动态", at: 1700000003000, tone: "accent" },
      { id: "a5", type: "team.message", text: "另一条普通动态", at: 1700000004000, tone: "accent" },
    ]
    const cases = [
      makeTeam({ status: "completed", tasks: [{ id: "t1", title: "内容规划", status: "done" }], activity }),
      makeTeam({ status: "awaiting_acceptance", tasks: [{ id: "t1", title: "内容规划", status: "done" }], activity }),
      makeTeam({ status: "active", tasks: [{ id: "t1", title: "内容规划", status: "done" }], activity }),
      makeTeam({ status: "active", tasks: [{ id: "t1", title: "内容规划", status: "cancelled" }], activity }),
      makeTeam({ status: "cancelled", tasks: [{ id: "t1", title: "内容规划", status: "cancelled" }], activity }),
    ]
    for (const team of cases) {
      const gui = makeGui(team)
      const tree = await openActivity(gui)
      assertNoLoops(tree)
      expect(byKey(tree, "activity-flow-track:team")).toBeUndefined()
      expect(byKey(tree, "activity-flow-track:task:t1")).toBeUndefined()
      expect(dotOf(byKey(tree, "a5")).props.loop).toBeUndefined()
      expect(dotOf(byKey(tree, "a1")).props.loop).toBeUndefined()
      const connector = byKey(tree, "activity-connector:a2")
      expect(connector).toBeTruthy()
      expect(connector.children.length).toBe(0)
      expect(byKey(byKey(tree, "a1"), "activity-connector:a1")).toBeUndefined()
      expect(byKey(byKey(tree, "a3"), "activity-connector:a3")).toBeUndefined()
      expect(byKey(byKey(tree, "a5"), "activity-connector:a5")).toBeTruthy()
    }
  })

  test("活跃团队等待计划审批时首行 blink；单条动态分组无流光，展开/收起正文时组级流光 dy 与时长自适应", async () => {
    const activity = [
      { id: "a1", type: "team.plan", text: "计划等待批准", at: 1700000000000, tone: "accent" },
    ]
    const awaiting = makeGui(makeTeam({ status: "active", planStatus: "awaiting_approval", tasks: [], activity }))
    const awaitingTree = await openActivity(awaiting)
    expect(dotOf(byKey(awaitingTree, "a1")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
    expect(byKey(awaitingTree, "activity-flow-track:team")).toBeUndefined()
    expect(byKey(awaitingTree, "activity-flow:team")).toBeUndefined()

    const longText = "这是一条很长的动态正文，用于展开后验证流光高度估算会随内容增长。".repeat(4)
    const bodyTeam = makeTeam({
      status: "active",
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress" }],
      activity: [
        { id: "b0", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000000000, taskID: "t1", tone: "success" },
        { id: "b1", type: "message", text: `消息：${longText}`, at: 1700000060000, taskID: "t1", tone: "accent" },
        { id: "b2", type: "team.message", text: "普通动态", at: 1700000070000, tone: "accent" },
      ],
    })
    const gui = makeGui(bodyTeam)
    const tree = await openActivity(gui)
    // 单条动态的团队组保持静态；运行中且两行的 task:t1 组有一条组级流光
    expect(byKey(tree, "activity-flow-track:team")).toBeUndefined()
    expect(dotOf(byKey(tree, "b2")).props.loop).toBeUndefined()
    expect(dotOf(byKey(tree, "b1")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
    const before = groupFlow(tree, "task:t1", 2)
    const toggle = byKey(tree, "activity-toggle:b1")
    expect(toggle).toBeTruthy()
    toggle.props.onPress()
    const expandedTree = gui.renderPanel({ sessionId: ROOT })
    const after = groupFlow(expandedTree, "task:t1", 2)
    expect(after.dy).toBeGreaterThan(before.dy)
    expect(after.seconds).toBeGreaterThanOrEqual(before.seconds)
    expect(byKey(byKey(expandedTree, "b1"), "activity-flow:b1")).toBeUndefined()
  })

  test("运行中分组判定：任务仅 in_progress/review/rework 有流光，团队组仅待审批计划或待确认门禁有流光", async () => {
    const activity = [
      { id: "c1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
      { id: "c2", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000002000, taskID: "t1", tone: "warning" },
      { id: "c3", type: "team.message", text: "普通动态一", at: 1700000003000, tone: "accent" },
      { id: "c4", type: "team.message", text: "普通动态二", at: 1700000004000, tone: "accent" },
    ]
    for (const status of ["in_progress", "review", "rework"]) {
      const gui = makeGui(makeTeam({ status: "active", tasks: [{ id: "t1", title: "内容规划", status }], activity }))
      const tree = await openActivity(gui)
      groupFlow(tree, "task:t1", 2)
      expect(byKey(tree, "activity-flow-track:team")).toBeUndefined()
      expect(dotOf(byKey(tree, "c2")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
      expect(dotOf(byKey(tree, "c4")).props.loop).toBeUndefined()
    }
    for (const status of ["done", "cancelled", "pending"]) {
      const gui = makeGui(makeTeam({ status: "active", tasks: [{ id: "t1", title: "内容规划", status }], activity }))
      const tree = await openActivity(gui)
      assertNoLoops(tree)
    }
    for (const needs of [{ awaitingPlan: true }, { pendingGates: [{ taskID: "t1" }] }]) {
      const gui = makeGui(makeTeam({ status: "active", tasks: [{ id: "t1", title: "内容规划", status: "done" }], needs, activity }))
      const tree = await openActivity(gui)
      groupFlow(tree, "team", 2)
      expect(byKey(tree, "activity-flow-track:task:t1")).toBeUndefined()
      expect(dotOf(byKey(tree, "c4")).props.loop).toMatch(/^blink:1\.2:0\.25$/)
      expect(dotOf(byKey(tree, "c2")).props.loop).toBeUndefined()
    }
  })

  test("取样上限为最近 24 条：hint 显示实际条数、超过 24 条只渲染最新 24 条；审查意见展开/收起与空态正常", async () => {
    const many = makeGui(makeTeam({
      activity: Array.from({ length: 30 }, (_, i) => ({
        id: `x${i}`,
        type: "plan.approved",
        text: "人类批准了计划，团队开始执行",
        at: 1700000000000 + i * 1000,
      })),
    }))
    let tree = await openActivity(many)
    expect(byText(tree, "来自任务板与成员会话 · 共 24 条").length).toBe(1)
    let rows = activityRows(tree)
    expect(rows.length).toBe(24)
    expect(rows[0].props.key).toBe("x29")
    expect(rows.at(-1).props.key).toBe("x6")
    expect(byKey(tree, "x5")).toBeUndefined()
    expect(byKey(tree, "activity-group-count:team").text).toBe("24 条")

    // 15 条不再被旧的 12 条截断，hint 显示实际 15 条
    const fifteen = makeGui(makeTeam({
      activity: Array.from({ length: 15 }, (_, i) => ({
        id: `y${i}`,
        type: "plan.approved",
        text: "人类批准了计划，团队开始执行",
        at: 1700000000000 + i * 1000,
      })),
    }))
    tree = await openActivity(fifteen)
    expect(byText(tree, "来自任务板与成员会话 · 共 15 条").length).toBe(1)
    expect(activityRows(tree).length).toBe(15)

    // 不足 24 条显示实际条数
    const three = makeGui(makeTeam({
      activity: [
        { id: "z1", type: "task.submitted", text: "任务 t1 提交结果（2 条证据），进入独立审查", at: 1700000001000, taskID: "t1", tone: "success" },
        { id: "z2", type: "task.rework", text: "任务 t1 退回返工（第 1 次）", at: 1700000002000, taskID: "t1", tone: "warning" },
        { id: "z3", type: "team.message", text: "普通动态", at: 1700000003000, tone: "accent" },
      ],
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress" }],
    }))
    tree = await openActivity(three)
    expect(byText(tree, "来自任务板与成员会话 · 共 3 条").length).toBe(1)
    expect(activityRows(tree).length).toBe(3)

    // 审查意见在分组内仍可展开/收起
    const reviewGui = makeGui(makeTeam({
      tasks: [{ id: "t1", title: "内容规划", status: "in_progress" }],
      activity: [
        { id: "rv1", type: "task.failed_review", taskID: "t1", tone: "danger", at: 1700000001000, text: "任务 t1 审查未通过（第 1 次返工）：仍需补齐测试与验收标准" },
      ],
    }))
    tree = await openActivity(reviewGui)
    expect(byKey(tree, "activity-body-text:rv1").props.maxLines).toBe(2)
    expect(byKey(tree, "activity-toggle:rv1").children[0].text).toBe("展开审查意见")
    byKey(tree, "activity-toggle:rv1").props.onPress()
    tree = reviewGui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-toggle:rv1").children[0].text).toBe("收起")
    expect(byKey(tree, "activity-body-text:rv1").props.maxLines).toBeUndefined()
    expect(byKey(tree, "activity-body-text:rv1").text).toContain("仍需补齐测试与验收标准")
    byKey(tree, "activity-toggle:rv1").props.onPress()
    tree = reviewGui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-toggle:rv1").children[0].text).toBe("展开审查意见")
    expect(byKey(tree, "activity-body-text:rv1").props.maxLines).toBe(2)

    // 空态保持不变
    const empty = makeGui(makeTeam({ messages: [], activity: [] }))
    tree = await openActivity(empty)
    expect(byKey(tree, "activity-body")).toBeTruthy()
    expect(byText(tree, "暂无动态。").length).toBe(1)
    expect(byText(tree, "来自任务板与成员会话").length).toBe(1)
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
