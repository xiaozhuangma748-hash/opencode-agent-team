import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const OTHER_ROOT = "ses_other_root"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const EXPECTED_OPTIONS = [
  ["all", "全部"],
  ["open", "未完成"],
  ["pending", "待办"],
  ["active", "进行中"],
  ["review", "审查中"],
  ["blocked", "已阻塞"],
  ["done", "已完成"],
  ["cancelled", "已取消"],
]

function makeTeam(overrides: any = {}) {
  return {
    id: "team-1",
    title: "状态筛选测试团队",
    brief: "验证任务看板状态筛选",
    status: "active",
    revision: 3,
    rootSessionID: ROOT,
    template: "standard",
    concurrency: 4,
    planStatus: "approved",
    tasks: [
      { id: "t1", title: "待办任务", status: "pending", role: "frontend" },
      { id: "t2", title: "进行中任务", status: "in_progress", role: "backend" },
      { id: "t3", title: "返工任务", status: "rework", role: "backend" },
      { id: "t4", title: "审查中任务", status: "review", role: "review" },
      { id: "t5", title: "已阻塞任务", status: "blocked", role: "frontend" },
      { id: "t6", title: "已完成任务一", status: "done", role: "frontend" },
      { id: "t7", title: "已完成任务二", status: "done", role: "docs" },
      { id: "t8", title: "已取消任务", status: "cancelled", role: "test" },
    ],
    members: [{ sessionID: "ses_member_1", role: "frontend", status: "idle" }],
    messages: [],
    activity: [],
    metrics: { reworkRounds: 0 },
    ...overrides,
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

function textItems(root: any, needle: string) {
  return walk(root).filter((n) => n.kind === "text" && String(n.text || "").includes(needle))
}

function columnIds(root: any) {
  return walk(root)
    .filter((n) => typeof n.props?.key === "string" && n.props.key.startsWith("col:"))
    .map((n) => String(n.props.key).slice(4))
}

function columnTasks(root: any, columnId: string) {
  const column = byKey(root, `col:${columnId}`)
  expect(column).toBeTruthy()
  const list = column.children.find((n: any) => n.props?.key === "col-list")
  expect(list).toBeTruthy()
  return list.children.filter((n: any) => n.props?.key !== "empty").map((n: any) => JSON.stringify(n))
}

function makeGui(options: any = {}) {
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
  const rpcCalls: { method: string; input: any }[] = []
  const teams = options.teams || [{ rootSessionID: ROOT, team: makeTeam() }]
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
        rpcCalls.push({ method: name, input })
        const team = options.team === undefined
          ? (input.sessionID === OTHER_ROOT ? teams[1]?.team || null : teams[0]?.team || null)
          : typeof options.team === "function" ? options.team(input) : options.team
        const output = name === "snapshot"
          ? { ok: true, team, settings: {}, now: Date.now(), teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: true, defaultEnabled: true } }
          : name === "listTeams"
            ? { ok: true, teams, settings: {} }
            : { ok: true }
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: noop }),
    },
    Toast: { Success: noop, Error: noop, Info: noop },
    Layout: {
      SideWidth: () => 720,
      TogglePanel: noop,
      OpenPanel: noop,
      PanelState: () => "closed",
    },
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
    AddSlot: () => ({ Withdraw: noop, Refresh: noop }),
    AddPanel: (panel: any) => panels.push(panel),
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
        : { kind: name, props: first || {}, children: rest.flat() },
  })
  const taskMock = {
    spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) },
    wait: () => new Promise(() => {}),
  }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const board = panels.find((p) => p.id === "team-board")
  expect(board).toBeTruthy()

  let memoCache = new Map<string, any>()
  const memoVersions = new Map<string, string>()
  const view = {
    Memo: (key: string, memoVersion: string, render: () => any) => {
      memoVersions.set(key, memoVersion)
      const ck = `${key}|${memoVersion}`
      if (!memoCache.has(ck)) memoCache.set(ck, render())
      return memoCache.get(ck)
    },
    Handler: (fn: (event?: any) => void) => fn,
  }
  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 5))
  }
  const panel = panels.find((p) => p.id === "team")
  expect(panel).toBeTruthy()
  const renderPanel = (props: any) => panel.render(view, props)
  const renderBoard = (props: any = { width: 720, height: 900 }) => board.render(view, props)
  renderPanel({ sessionId: ROOT })
  return {
    source,
    rpcCalls,
    memoVersions,
    fireCalls: () => signal.Version(),
    flush,
    renderPanel,
    renderBoard,
    clearMemoCache: () => { memoCache = new Map() },
    changeFilter: (tree: any, value: string) => {
      const select = byKey(tree, "board-status-filter")
      expect(select).toBeTruthy()
      expect(select.kind).toBe("select")
      select.props.onChange({ value })
      return renderBoard()
    },
  }
}

describe("QA board-status-filter-dropdown: 任务看板状态筛选下拉框", () => {
  test("看板顶部渲染状态筛选下拉框，包含全部中文选项，默认全部显示六列", async () => {
    const gui = makeGui()
    await gui.flush()
    const tree = gui.renderBoard()
    const select = byKey(tree, "board-status-filter")
    expect(select).toBeTruthy()
    expect(select.kind).toBe("select")
    expect(select.props.value).toBe("all")
    expect(select.props.w).toBeGreaterThanOrEqual(120)
    expect(select.props.w).toBeLessThanOrEqual(140)
    expect(select.props.options).toEqual(EXPECTED_OPTIONS.map(([value, label]) => ({ value, label })))

    expect(columnIds(tree)).toEqual(["pending", "active", "review", "blocked", "done", "cancelled"])
    expect(textItems(tree, "待办任务").length).toBeGreaterThan(0)
    expect(textItems(tree, "已完成任务一").length).toBeGreaterThan(0)
    expect(textItems(tree, "已取消任务").length).toBeGreaterThan(0)
    expect(gui.source).not.toContain("Symbol(")
  })

  test("切换 done/open/all：单状态只显示对应列与任务并启用列内滚动，未完成显示四列", async () => {
    const gui = makeGui()
    await gui.flush()
    const all = gui.renderBoard()
    expect(gui.memoVersions.get("team-board")).toContain('"statusFilter":"all"')
    const firesAfterAll = gui.fireCalls()

    const done = gui.changeFilter(all, "done")
    expect(gui.fireCalls()).toBeGreaterThan(firesAfterAll)
    expect(gui.memoVersions.get("team-board")).toContain('"statusFilter":"done"')
    expect(columnIds(done)).toEqual(["done"])
    expect(byKey(done, "col:pending")).toBeUndefined()
    expect(byKey(done, "col:active")).toBeUndefined()
    expect(byKey(done, "col:review")).toBeUndefined()
    expect(byKey(done, "col:blocked")).toBeUndefined()
    expect(byKey(done, "col:cancelled")).toBeUndefined()
    expect(byKey(done, "col:done").props.h).toBe("full")
    expect(byKey(done, "col-list").props.scrollY).toBe(true)
    expect(done.props.scrollY).toBe(false)
    const doneText = columnTasks(done, "done").join("|")
    expect(doneText).toContain("已完成任务一")
    expect(doneText).toContain("已完成任务二")
    expect(doneText).not.toContain("待办任务")
    expect(doneText).not.toContain("已取消任务")
    // 进度条与团队汇总保持全团队统计，不受筛选影响
    expect(textItems(done, "2/7 已完成").length).toBeGreaterThan(0)
    expect(textItems(done, "显示 2 / 总 8 个任务").length).toBeGreaterThan(0)
    const countLabel = textItems(done, "显示 2 / 总 8 个任务")[0]
    expect(countLabel.props.textAlign).toBe("end")
    expect(countLabel.props.grow).toBe(1)

    const open = gui.changeFilter(done, "open")
    expect(gui.memoVersions.get("team-board")).toContain('"statusFilter":"open"')
    expect(columnIds(open)).toEqual(["pending", "active", "review", "blocked"])
    expect(byKey(open, "col:done")).toBeUndefined()
    expect(byKey(open, "col:cancelled")).toBeUndefined()
    expect(columnTasks(open, "active").join("|")).toContain("进行中任务")
    expect(columnTasks(open, "active").join("|")).toContain("返工任务")
    expect(textItems(open, "已完成任务一").length).toBe(0)
    expect(textItems(open, "已取消任务").length).toBe(0)
    expect(textItems(open, "显示 5 / 总 8 个任务").length).toBeGreaterThan(0)
    expect(open.props.scrollY).toBe(true)

    const restored = gui.changeFilter(open, "all")
    expect(columnIds(restored)).toEqual(["pending", "active", "review", "blocked", "done", "cancelled"])
    expect(textItems(restored, "已完成任务一").length).toBeGreaterThan(0)
    expect(textItems(restored, "已取消任务").length).toBeGreaterThan(0)
  })

  test("每个单状态仅展示自身列；空列仍显示暂无任务；非法值回退全部", async () => {
    const gui = makeGui()
    await gui.flush()
    let tree = gui.renderBoard()
    for (const [value, label] of EXPECTED_OPTIONS.slice(2)) {
      tree = gui.changeFilter(tree, value)
      expect(columnIds(tree)).toEqual([value])
      expect(byKey(tree, `col:${value}`)).toBeTruthy()
      expect(byKey(tree, "col-head").children.find((n: any) => n.kind === "text")?.text).toBe(label)
    }
    expect(columnTasks(tree, "cancelled").join("|")).toContain("已取消任务")

    tree = gui.changeFilter(tree, "unknown-status")
    expect(byKey(tree, "board-status-filter").props.value).toBe("all")
    expect(columnIds(tree)).toEqual(["pending", "active", "review", "blocked", "done", "cancelled"])

    // 单列且该列无任务时，仍显示“暂无任务”
    const emptyGui = makeGui({ team: makeTeam({ tasks: [{ id: "t1", title: "待办任务", status: "pending" }] }) })
    await emptyGui.flush()
    const single = emptyGui.changeFilter(emptyGui.renderBoard(), "done")
    expect(columnIds(single)).toEqual(["done"])
    expect(textItems(single, "暂无任务").length).toBe(1)
  })

  test("筛选状态按团队 chosenKey 独立记忆，切换团队不串且不改变既有看板区块", async () => {
    const other = makeTeam({
      id: "team-2",
      title: "第二个团队",
      status: "completed",
      rootSessionID: OTHER_ROOT,
      revision: 1,
      tasks: [{ id: "o1", title: "其他团队已完成", status: "done" }],
    })
    const first = makeTeam()
    const gui = makeGui({
      teams: [
        { rootSessionID: ROOT, team: first },
        { rootSessionID: OTHER_ROOT, team: other },
      ],
      team: (input: any) => (input.sessionID === OTHER_ROOT ? other : first),
    })
    gui.renderBoard()
    await gui.flush()
    const picker = byKey(gui.renderBoard(), "team-board-picker")
    expect(picker).toBeTruthy()

    const firstFiltered = gui.changeFilter(gui.renderBoard(), "done")
    expect(byKey(firstFiltered, "board-status-filter").props.value).toBe("done")

    picker.props.onChange({ value: OTHER_ROOT })
    const secondTree = gui.renderBoard()
    expect(byKey(secondTree, "board-status-filter").props.value).toBe("all")
    expect(columnIds(secondTree)).toEqual(["pending", "active", "review", "blocked", "done", "cancelled"])
    expect(textItems(secondTree, "其他团队已完成").length).toBeGreaterThan(0)
    expect(textItems(secondTree, "状态筛选").length).toBeGreaterThan(0)
    expect(byKey(secondTree, "progress")).toBeTruthy()

    const secondFiltered = gui.changeFilter(secondTree, "pending")
    expect(columnIds(secondFiltered)).toEqual(["pending"])
    picker.props.onChange({ value: ROOT })
    const firstAgain = gui.renderBoard()
    expect(byKey(firstAgain, "board-status-filter").props.value).toBe("done")
    expect(columnIds(firstAgain)).toEqual(["done"])

    expect(gui.source).not.toContain("ctx.AddWindow(")
    expect(gui.source).not.toContain("section:messages")
  })
})
