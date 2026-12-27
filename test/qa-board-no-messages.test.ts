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

function makeTeam() {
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
    messages: Array.from({ length: 16 }, (_, i) => ({
      id: `m${i}`,
      text: `团队消息正文 ${i}`,
      fromRole: "backend",
      toRole: "review",
      createdAt: 1700000000000 + i,
    })),
    activity: [],
    metrics: { reworkRounds: 0 },
  }
}

function makeGui(team: any) {
  const source = readFileSync(GUI_URL, "utf8")
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const noop = () => {}
  let version = 0
  const signal = {
    Fire() { version += 1 },
    Version() { return version },
  }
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
      OnEvent: () => ({ Connect: noop }),
    },
    Toast: { Success: noop, Error: noop, Info: noop },
    Layout: { SideWidth: () => 360, TogglePanel: noop, OpenPanel: noop, PanelState: () => "closed" },
    Tabs: { Open: noop },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const panels: any[] = []
  const windows: any[] = []
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    AddSlot: () => ({ Withdraw: noop, Refresh: noop }),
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
  let cache = new Map<string, any>()
  const view = {
    Memo: (key: string, memoVersion: string, render: () => any) => {
      const ck = `${key}|${memoVersion}`
      if (!cache.has(ck)) cache.set(ck, render())
      return cache.get(ck)
    },
    Handler: (fn: () => void) => fn,
  }
  return {
    source,
    renderPanel: (props: any) => panel.render(view, props),
    renderBoard: (props: any) => {
      cache = new Map()
      return board.render(view, props)
    },
  }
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

describe("board-remove-team-messages: 仅任务看板移除团队消息分区", () => {
  test("看板不渲染团队消息标题、最近条数、折叠头或消息内容，进度条与任务列间距连续", async () => {
    const gui = makeGui(makeTeam())
    gui.renderPanel({ sessionId: ROOT })
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))

    const board = gui.renderBoard({ width: 1040, height: 720 })
    expect(board.props.gap).toBe(12)
    expect(byKey(board, "section:messages")).toBeUndefined()
    expect(byKey(board, "section-body:messages")).toBeUndefined()
    expect(byKey(board, "section-head:messages")).toBeUndefined()
    expect(byKey(board, "messages-body")).toBeUndefined()
    expect(byText(board, "团队消息").length).toBe(0)
    expect(byText(board, "最近 5 / 16 条").length).toBe(0)
    expect(byText(board, "团队消息正文").length).toBe(0)
    expect(byLabel(board, "团队消息").length).toBe(0)

    const progressIndex = board.children.findIndex((n: any) => n.props?.key === "progress")
    const columnsIndex = board.children.findIndex((n: any) => typeof n.props?.key === "string" && n.props.key.startsWith("columns:"))
    expect(progressIndex).toBeGreaterThanOrEqual(0)
    expect(columnsIndex).toBeGreaterThan(progressIndex)
    // 进度条与任务列之间只保留卡片（如有），不再插入团队消息分区
    expect(board.children.slice(progressIndex + 1, columnsIndex).length).toBe(0)
  })

  test("团队侧边面板仍保留团队消息分区与折叠逻辑，renderMessagesSection 实现保留", async () => {
    const gui = makeGui(makeTeam())
    let tree = gui.renderPanel({ sessionId: ROOT })
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))
    tree = gui.renderPanel({ sessionId: ROOT })

    expect(byKey(tree, "section:messages")).toBeTruthy()
    expect(byText(tree, "团队消息").length).toBe(1)
    expect(byText(tree, "最近 5 / 16 条").length).toBe(1)
    expect(byLabel(tree, "团队消息，已折叠，点击展开").length).toBe(1)
    expect(byKey(tree, "messages-body")).toBeUndefined()
    byLabel(tree, "团队消息，已折叠，点击展开")[0].props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "messages-body")).toBeTruthy()
    expect(byText(tree, "团队消息正文 15").length).toBe(1)
    expect(byText(tree, "团队消息正文 0").length).toBe(0)

    // 看板渲染分支不再调用 renderMessagesSection，但实现与 renderPanel 中调用都保留
    expect(gui.source).toContain("function renderMessagesSection(view, team, limit, entry, sectionSessionID)")
    expect(gui.source.match(/renderMessagesSection\(/g)?.length).toBe(2)
    const renderBoardStart = gui.source.indexOf("function renderBoard(")
    const boardCall = gui.source.indexOf("renderMessagesSection(", renderBoardStart)
    expect(boardCall).toBe(-1)
    const renderPanelStart = gui.source.indexOf("function renderPanel(")
    expect(gui.source.indexOf("renderMessagesSection(", renderPanelStart)).toBeGreaterThan(renderPanelStart)
  })
})
