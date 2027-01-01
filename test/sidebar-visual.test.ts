import { afterEach, describe, expect, mock, test } from "bun:test"
import { readFileSync } from "node:fs"

// @opencode/ui 由 OpenCode GUI 宿主提供；测试中以轻量 UI 节点工厂桩替换，
// 便于 Bun 直接导入侧栏布局模块并检查渲染树与 Memo 版本。
mock.module("@opencode/ui", () => {
  const node = (kind: string) => (props: any, children: any = []) => ({ kind, props, children })
  const api = {
    row: node("row"),
    col: node("col"),
    box: node("box"),
    text: (value: any, props: any = {}) => ({ kind: "text", value, props, children: [] }),
    shimmer: (value: any, props: any = {}) => ({ kind: "shimmer", value, props, children: [] }),
    button: node("button"),
    icon: (value: any, props: any = {}) => ({ kind: "icon", value, props, children: [] }),
    iconButton: node("iconButton"),
    frame: node("frame"),
    image: node("image"),
    select: node("select"),
    switch: node("switch"),
    settingsList: node("settingsList"),
    settingsRow: node("settingsRow"),
  }
  return { ...api, default: api }
})

const model = await import("../gui/team-sidebar-model.ts")
const layouts = await import("../gui/sidebar-layouts.ts")
const sidebarUI = await import("../gui/sidebar.ts")
const settingsUI = await import("../gui/sidebar-settings.ts")
const uiStub = (await import("@opencode/ui")) as any

type Node = { kind?: string; key?: string; props?: any; value?: any; children?: any }

function collect(root: any, out: Node[] = []): Node[] {
  if (root == null || typeof root !== "object") return out
  if (Array.isArray(root)) {
    for (const item of root) collect(item, out)
    return out
  }
  out.push(root as Node)
  collect((root as Node).children, out)
  return out
}

/** 中文/全角为 2 个西文字符宽（与摘要气泡的排版预算一致）。 */
function visualWidth(text: string): number {
  return Array.from(text).reduce((sum, char) => sum + (char.codePointAt(0)! > 0x2e80 ? 2 : 1), 0)
}

function previewView() {
  const versions: Array<{ key: string; version: any }> = []
  const view = {
    Memo(key: string, version: any, build: () => any) {
      versions.push({ key, version })
      return build()
    },
    Handler(fn: any) {
      return fn
    },
  }
  return { view, versions }
}

afterEach(() => {
  mock.restore()
})

describe("侧栏预览排版与重绘稳定性", () => {
  test("侧栏预览包含需要你与休眠示例，固定 232 宽度上限", () => {
    const { view } = previewView()
    const tree = layouts.renderLayoutPreview(view, model.normalizeSidebarSettings({})) as Node
    expect(tree.props?.w).toBe(232)
    expect(tree.props?.maxW).toBe(232)

    const bigRows = collect(tree).filter((n) => typeof n.props?.key === "string" && n.props.key.startsWith("big"))
    expect(bigRows.length).toBeLessThanOrEqual(2)
    const texts = collect(tree).filter((n) => n.kind === "text").map((n) => String(n.value ?? n.props?.text ?? ""))
    expect(texts.some((text) => text.includes("休眠"))).toBe(true)
    expect(texts.some((text) => text.includes("全部团队"))).toBe(false)
    // 预览中的“需要你”示例进入需要你分组。
    expect(texts.some((text) => text.includes("需要你"))).toBe(true)
    expect(collect(tree).some((n) => n.props?.key === "needs-area")).toBe(true)
  })

  test("12 种布局的侧栏预览结构互不相同", () => {
    const { view } = previewView()
    const signatures = new Map<string, string>()
    for (const layout of layouts.SIDEBAR_LAYOUT_IDS) {
      const tree = layouts.renderLayoutPreview(view, model.normalizeSidebarSettings({ layout }))
      signatures.set(layout, JSON.stringify(tree))
    }
    expect(signatures.size).toBe(12)
    expect(new Set(signatures.values()).size).toBe(12)
  })

  test("预览会随新消息、填满、名称、需要你位置与尺寸、头像尺寸变化", () => {
    const { view } = previewView()
    const render = (overrides: any) => layouts.renderLayoutPreview(view, model.normalizeSidebarSettings(overrides)) as Node
    const nodesOf = (overrides: any) => collect(render(overrides))
    const textsOf = (overrides: any) => nodesOf(overrides)
      .filter((n) => n.kind === "text")
      .map((n) => String(n.value ?? n.props?.text ?? ""))
    const signature = (overrides: any) => JSON.stringify(render(overrides))

    const words = nodesOf({ layout: "spotlight", news: "words" })
    expect(words.some((n) => n.props?.key === "bubble")).toBe(true)
    const icon = nodesOf({ layout: "spotlight", news: "icon" })
    expect(icon.some((n) => n.props?.key === "news")).toBe(true)
    expect(icon.some((n) => n.props?.key === "bubble")).toBe(false)
    const off = nodesOf({ layout: "spotlight", news: "off" })
    expect(off.some((n) => n.props?.key === "news" || n.props?.key === "bubble")).toBe(false)

    expect(textsOf({ layout: "awake", fill: { awake: true } }).some((text) => text.includes("休眠 · 5"))).toBe(true)
    expect(textsOf({ layout: "awake", fill: { awake: false } }).some((text) => text.includes("休眠 · 6"))).toBe(true)

    expect(signature({ layout: "grid", names: { grid: true } })).not.toBe(signature({ layout: "grid", names: { grid: false } }))
    expect(signature({ layout: "awake", needsPlace: "above" })).not.toBe(signature({ layout: "awake", needsPlace: "below" }))
    expect(signature({ layout: "awake", needsSize: "small" })).not.toBe(signature({ layout: "awake", needsSize: "large" }))
    expect(signature({ layout: "awake", size: "small" })).not.toBe(signature({ layout: "awake", size: "large" }))
  })

  test("2 秒时钟推进不会重建头像节点或整个侧栏（消除频闪）", () => {
    const sidebar = model.normalizeSidebarSettings({})
    const face = { ...layouts.previewFaces(sidebar).faces[0], state: "idle" as const }
    const realNow = Date.now
    let fixed = 1_700_000_000_000
    Date.now = () => fixed
    const view0 = previewView()
    const env0 = layouts.createSidebarEnv({ sidebar, preview: false })
    try {
      layouts.faceTile(view0.view, env0, face, 48, [face.id], false, false)
      const tileVersion = () => view0.versions.filter((entry) => entry.key === "team:tile:" + face.id).at(-1)?.version
      const v0 = tileVersion()
      fixed += 2500
      layouts.faceTile(view0.view, env0, face, 48, [face.id], false, false)
      const v1 = tileVersion()
      expect(v0).toBe(v1)
    } finally {
      Date.now = realNow
    }

    const teams = [{
      id: "t1",
      rootSessionID: "t1",
      title: "团队 1",
      status: "active",
      planStatus: "approved",
      updatedAt: 100,
      members: [{ id: "m1", role: "architect", status: "running", createdAt: 1 }],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    }]
    fixed = 1_700_000_000_000
    const viewA = previewView()
    const props: any = { teams, sidebar, version: "stable" }
    try {
      sidebarUI.renderTeamSidebar(viewA.view, props)
      const rootA = viewA.versions.find((entry) => entry.key === "team-sidebar")?.version
      fixed += 2500
      sidebarUI.renderTeamSidebar(viewA.view, props)
      const rootB = viewA.versions.filter((entry) => entry.key === "team-sidebar").at(-1)?.version
      expect(rootA).toBe(rootB)
    } finally {
      Date.now = realNow
    }
  })

  test("侧栏静态渲染不包含指针跟随层，设置页预览正常渲染", () => {
    const initSource = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    // 左侧栏只挂载轻量提醒区（team-reminders），不再恢复旧的 Bots 风格团队分区。
    expect(initSource).toContain('id: "team-reminders"')
    expect(initSource).toContain('at: "sidebar.section"')
    expect(initSource).not.toContain('id: "team-sidebar"')

    const sidebar = model.normalizeSidebarSettings({})
    const env = layouts.createSidebarEnv({ sidebar, preview: false, staticFaces: true })
    expect("gazeFor" in env).toBe(false)
    expect("bandCells" in layouts).toBe(false)
    expect("setBand" in env).toBe(false)

    const { view } = previewView()
    const preview = layouts.renderLayoutPreview(view, sidebar) as Node
    expect(preview.kind).toBe("col")
    expect(preview.props?.w).toBe(232)
    const face = layouts.previewFaces(sidebar).faces[0]
    const tile = layouts.faceTile(view, env, face, 48, [face.id], false, false)
    expect(tile).toBeTruthy()
    expect(collect(tile).some((n) => n.props?.key === "cells" || n.props?.key === "band")).toBe(false)
  })
})

describe("侧栏设置页：填充与新消息", () => {
  test("填充开关只在 awake/pile 显示，按布局记忆并回写 sidebar.fill", () => {
    const patches: any[] = []
    const { view } = previewView()
    const render = (sidebar: any) => settingsUI.renderSidebarSettings(view, {
      sidebar,
      memberAvatars: null,
      onChangeSidebar: (patch: any) => patches.push(patch),
    })

    const awakeTree = render({ layout: "awake", fill: {}, news: "words" })
    const awakeRow = collect(awakeTree).find((n) => n.props?.id === "team.sidebar.fill")
    expect(awakeRow).toBeTruthy()
    const awakeSwitch = collect(awakeRow).find((n) => n.kind === "switch")
    expect(awakeSwitch?.props?.checked).toBe(true)
    expect(awakeSwitch?.props?.label).toBe("填充")
    awakeSwitch?.props?.onChange({ checked: false })
    expect(patches.at(-1)).toEqual({ fill: { awake: false } })

    const pileTree = render({ layout: "pile", fill: { awake: true }, news: "words" })
    const pileRow = collect(pileTree).find((n) => n.props?.id === "team.sidebar.fill")
    const pileSwitch = collect(pileRow).find((n) => n.kind === "switch")
    expect(pileSwitch?.props?.checked).toBe(false)
    pileSwitch?.props?.onChange({ checked: true })
    expect(patches.at(-1)).toEqual({ fill: { awake: true, pile: true } })

    const gridTree = render({ layout: "grid", fill: {}, news: "words" })
    expect(collect(gridTree).some((n) => n.props?.id === "team.sidebar.fill")).toBe(false)
  })

  test("新消息选择行读值并回写 sidebar.news，搜索入口含 fill 与 news", () => {
    const patches: any[] = []
    const { view } = previewView()
    const render = (sidebar: any) => settingsUI.renderSidebarSettings(view, {
      sidebar,
      memberAvatars: null,
      onChangeSidebar: (patch: any) => patches.push(patch),
    })

    const tree = render({ layout: "awake", fill: {}, news: "words" })
    const row = collect(tree).find((n) => n.props?.id === "team.sidebar.news")
    expect(row).toBeTruthy()
    const description = String(row?.props?.description ?? "")
    expect(description).toContain("头像上方")
    expect(description).toContain("自动降级为图标")
    const select = collect(row).find((n) => n.kind === "select")
    expect(select?.props?.value).toBe("words")
    expect(select?.props?.options).toEqual([
      { value: "words", label: "文字摘要" },
      { value: "icon", label: "仅图标" },
      { value: "off", label: "隐藏" },
    ])
    select?.props?.onChange({ value: "icon" })
    expect(patches.at(-1)).toEqual({ news: "icon" })
    select?.props?.onChange({ value: "off" })
    expect(patches.at(-1)).toEqual({ news: "off" })
    select?.props?.onChange({ value: "loud" })
    expect(patches.at(-1)).toEqual({ news: "words" })

    const storedTree = render({ layout: "awake", fill: {}, news: "icon" })
    const storedRow = collect(storedTree).find((n) => n.props?.id === "team.sidebar.news")
    const storedSelect = collect(storedRow).find((n) => n.kind === "select")
    expect(storedSelect?.props?.value).toBe("icon")

    const ids = sidebarUI.SIDEBAR_SETTINGS_ENTRIES.map((entry: any) => entry.id)
    expect(ids).toContain("team.sidebar.fill")
    expect(ids).toContain("team.sidebar.news")
    expect(sidebarUI.SIDEBAR_SETTINGS_ENTRIES.find((entry: any) => entry.id === "team.sidebar.fill")?.keywords).toContain("fill")
    const newsEntry = sidebarUI.SIDEBAR_SETTINGS_ENTRIES.find((entry: any) => entry.id === "team.sidebar.news")
    expect(newsEntry?.keywords).toContain("news")
    expect(String(newsEntry?.description ?? "")).toContain("头像上方")
    expect(String(newsEntry?.description ?? "")).toContain("自动降级为图标")
  })
})

describe("成员头像卡片布局与侧栏频闪回归", () => {
  function previewTeam() {
    return {
      id: "team-preview",
      rootSessionID: "ses_preview",
      title: "动效预览",
      status: "active",
      planStatus: "approved",
      revision: 1,
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_arch", status: "running", createdAt: 10 },
        { id: "m-owner", role: "backend", sessionID: "ses_owner", taskID: "t1", phase: "work", status: "running", createdAt: 20 },
        { id: "m-review", role: "review", sessionID: "ses_review", taskID: "t1", phase: "review", status: "running", createdAt: 30 },
        { id: "m-docs", role: "docs", sessionID: "ses_docs", status: "running", createdAt: 40 },
      ],
      tasks: [
        {
          id: "t1",
          title: "成员头像动效",
          role: "backend",
          reviewerRole: "review",
          status: "review",
          authorMemberID: "m-owner",
          ownerSessionID: "ses_owner",
          reviewerMemberID: "m-review",
          reviewerSessionID: "ses_review",
          reworkCount: 1,
          evidence: [{ kind: "test" }, { kind: "diff" }, { kind: "build" }],
        },
      ],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    }
  }

  function previewWallOf(row: Node | undefined) {
    return collect(row).find((node) => node.kind === "frame" && node.props?.key === "face-wall")
  }

  function previewFaceFrames(row: Node | undefined) {
    return collect(row).filter(
      (node) =>
        node.kind === "frame" &&
        node.props?.cursor === "default" &&
        typeof node.props?.label === "string" &&
        node.props?.pin &&
        typeof node.props.pin.left === "number" &&
        typeof node.props.pin.top === "number",
    )
  }

  test("左侧栏不挂载任何团队分区，侧栏版本稳定且使用静帧", () => {
    const initSource = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    expect(initSource).not.toContain('id: "team-sidebar-fx"')
    expect(initSource).not.toContain("sidebarFxFrameKey")
    expect(initSource).not.toContain("teamSidebarFxContribution")
    expect(initSource).not.toContain("flowPanelVisible")
    expect(initSource).not.toContain('id: "team-sidebar"')
    expect(initSource).not.toContain("team-sidebar-section")

    const teams = [{
      id: "t1",
      rootSessionID: "t1",
      title: "团队 1",
      status: "active",
      planStatus: "approved",
      updatedAt: 100,
      members: [{ id: "m1", role: "architect", status: "running", createdAt: 1 }],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    }]
    const sidebar = model.normalizeSidebarSettings({})
    const { view, versions } = previewView()
    const props: any = { teams, sidebar, routedSessionID: "t1", activeRootKey: "t1" }
    sidebarUI.renderTeamSidebar(view, props)
    const v1 = versions.filter((entry) => entry.key === "team-sidebar").at(-1)?.version
    sidebarUI.renderTeamSidebar(view, props)
    const v2 = versions.filter((entry) => entry.key === "team-sidebar").at(-1)?.version
    expect(v1).toBeTruthy()
    expect(v1).toBe(v2)

    const env = layouts.createSidebarEnv({ sidebar, preview: false, staticFaces: true })
    expect("gazeFor" in env).toBe(false)
    const rendered = sidebarUI.renderTeamSidebar(previewView().view, props) as Node
    const renderedNodes = collect(rendered)
    expect(renderedNodes.some((n) => n.props?.key === "band" || n.props?.key === "cells")).toBe(false)
    // 真实侧栏成员全部为静帧节点，不出现 8Hz 时钟版本。
    const { view: staticView, versions: staticVersions } = previewView()
    sidebarUI.renderTeamSidebar(staticView, props)
    expect(staticVersions.some((entry) => String(entry.key).startsWith("team:tile:"))).toBe(false)
  })

  test("团队面板头像卡片按设置布局排布静态头像", () => {
    const team = {
      id: "team-layout",
      rootSessionID: "ses_layout",
      title: "布局验收团队",
      status: "active",
      planStatus: "approved",
      revision: 12,
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_arch", status: "running", createdAt: 10 },
        { id: "m-owner", role: "backend", sessionID: "ses_owner", taskID: "t1", phase: "work", status: "running", createdAt: 20 },
        { id: "m-review", role: "review", sessionID: "ses_review", taskID: "t1", phase: "review", status: "running", createdAt: 30 },
        { id: "m-docs", role: "docs", sessionID: "ses_docs", status: "running", createdAt: 40 },
      ],
      tasks: [{
        id: "t1", title: "布局验收", role: "backend", reviewerRole: "review", status: "review",
        authorMemberID: "m-owner", ownerSessionID: "ses_owner",
        reviewerMemberID: "m-review", reviewerSessionID: "ses_review",
        evidence: [{ kind: "test" }],
      }],
      activity: [{ type: "task.submitted", text: "任务 t1 提交结果", at: 1_700_000_000_000 }],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    }
    const render = (sidebar: Record<string, unknown>) => {
      const { view } = previewView()
      return collect(sidebarUI.renderMemberFlowCard(view, {
        team,
        sidebar: model.normalizeSidebarSettings(sidebar),
        width: 320,
      }))
    }
    const facePins = (nodes: Node[]) =>
      nodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-layout:") && n.props?.pin)
        .map((n) => ({ key: n.props.key, x: n.props.pin.left, cx: n.props.pin.left + n.props.w / 2, y: n.props.pin.top, cy: n.props.pin.top + n.props.h / 2, w: n.props.w }))
    const dock = facePins(render({ layout: "dock", size: "small" }))
    const names = facePins(render({ layout: "names", size: "large" }))
    expect(dock.length).toBe(4)
    expect(names.length).toBe(4)
    // dock 横向一排：y 相同、x 递增；names 纵向列表：x 相同、y 递增。
    expect(new Set(dock.map((cell) => cell.cy)).size).toBe(1)
    expect(new Set(dock.map((cell) => cell.cx)).size).toBe(4)
    expect(new Set(names.map((cell) => cell.cx)).size).toBe(1)
    expect(new Set(names.map((cell) => cell.y)).size).toBe(4)
    expect(names[0].w).toBeGreaterThan(dock[0].w)
    // names 设置控制团队面板成员头像的名称显隐；隐藏名称时仍保留 label/help 全名。
    const nameTextsOf = (nodes: Node[]) => nodes
      .filter((n) => n.props?.key === "name" && Array.isArray(n.children) && n.children.length === 1 && n.children[0]?.props?.key === "t")
      .map((n) => String(n.children[0].value || ""))
    const awakeOff = render({ layout: "awake", size: "small", names: { awake: false } })
    expect(nameTextsOf(awakeOff)).toHaveLength(0)
    const offFrames = facePins(awakeOff)
    expect(offFrames).toHaveLength(4)
    for (const frame of awakeOff.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-layout:") && n.props?.pin)) {
      expect(String(frame.props?.help || "")).toContain(String(frame.props?.label || ""))
      expect(String(frame.props?.label || "").length).toBeGreaterThan(0)
    }
    const awakeOn = render({ layout: "awake", size: "small", names: { awake: true } })
    const nameTexts = nameTextsOf(awakeOn)
    expect(nameTexts).toHaveLength(4)
    expect(nameTexts.some((text) => text.includes("架构师"))).toBe(true)
    expect(nameTexts.some((text) => text.includes("审查与安全"))).toBe(true)
  })

  test("醒着与睡着布局：醒着成员放大，睡眠成员压暗并归入「休眠 · N」", () => {
    const team = {
      id: "team-sleep",
      rootSessionID: "ses_sleep",
      title: "睡眠验收团队",
      status: "active",
      planStatus: "approved",
      revision: 3,
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_arch", status: "running", createdAt: 10 },
        { id: "m-owner", role: "backend", sessionID: "ses_owner", status: "running", createdAt: 20 },
        { id: "m-done1", role: "frontend", sessionID: "ses_d1", status: "done", createdAt: 30 },
        { id: "m-done2", role: "docs", sessionID: "ses_d2", status: "done", createdAt: 40 },
      ],
      tasks: [],
      activity: [],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    }
    const { view } = previewView()
    const nodes = collect(sidebarUI.renderMemberFlowCard(view, {
      team,
      sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", fill: { awake: false } }),
      width: 320,
    }))
    const night = nodes.find((n) => n.props?.key === "night")
    expect(night).toBeTruthy()
    expect(collect(night).some((n) => n.kind === "text" && String(n.value ?? n.props?.text ?? "") === "休眠 · 2")).toBe(true)
    const faces = nodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-sleep:") && n.props?.pin)
    expect(faces).toHaveLength(4)
    const sleeping = faces.filter((n) => n.props?.opacity === 0.55)
    const awake = faces.filter((n) => n.props?.opacity !== 0.55)
    expect(sleeping).toHaveLength(2)
    expect(awake).toHaveLength(2)
    expect(awake[0].props.w).toBeGreaterThan(sleeping[0].props.w)
  })

  test("设置页不再渲染已移除的指针跟随行，文案统一指向团队面板成员头像", () => {
    const { view } = previewView()
    const tree = settingsUI.renderSidebarSettings(view, {
      sidebar: model.normalizeSidebarSettings({ layout: "awake" }),
      memberAvatars: null,
      onChangeSidebar: () => {},
    })
    const nodes = collect(tree)
    const removedId = "team.sidebar." + "follow"
    expect(nodes.some((n) => n.props?.id === removedId)).toBe(false)
    expect(JSON.stringify(tree)).not.toContain("眼睛" + "跟随指针")
    expect(sidebarUI.SIDEBAR_SETTINGS_ENTRIES.some((entry) => entry.id === removedId)).toBe(false)
    expect(sidebarUI.SIDEBAR_SETTINGS_ENTRIES.some((entry) => entry.title.includes("眼睛" + "跟随"))).toBe(false)
    for (const id of ["team.sidebar.fill", "team.sidebar.needsPlace", "team.sidebar.needsSize", "team.sidebar.news", "team.sidebar.names"]) {
      const row = nodes.find((n) => n.props?.id === id)
      expect(row).toBeTruthy()
      const description = String(row?.props?.description ?? "")
      expect(description).toContain("团队面板成员头像")
      expect(description).not.toContain("仅左侧栏")
    }
    const newsRow = nodes.find((n) => n.props?.id === "team.sidebar.news")
    const newsDescription = String(newsRow?.props?.description ?? "")
    expect(newsDescription).toContain("头像上方")
    expect(newsDescription).toContain("自动降级为图标")
  })
})

describe("成员头像卡片视觉增强：流光 / 桌前打字 / 左右分栏", () => {
  function cardTeam(overrides: Record<string, any> = {}) {
    return {
      id: "team-polish",
      rootSessionID: "ses_polish",
      title: "视觉增强验收团队",
      status: "active",
      planStatus: "approved",
      revision: 1,
      members: [
        { id: "m1", role: "backend", sessionID: "ses_m1", status: "running", createdAt: 10 },
        { id: "m2", role: "review", sessionID: "ses_m2", status: "running", createdAt: 20 },
      ],
      tasks: [{ id: "t-polish", title: "成员卡片视觉增强", status: "review" }],
      activity: [{ type: "task.dispatched", text: "派发任务", at: 1_700_000_000_000, taskID: "t-polish" }],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
      ...overrides,
    }
  }

  test("表头移除「纯展示 · 不可点击」标签，保留标题与右侧统计", () => {
    const { view } = previewView()
    const nodes = collect(sidebarUI.renderMemberFlowCard(view, {
      team: cardTeam(),
      sidebar: model.normalizeSidebarSettings({}),
      width: 340,
    }))
    const texts = nodes.filter((n) => n.kind === "text").map((n) => String(n.value ?? n.props?.text ?? ""))
    expect(texts).toContain("成员头像")
    expect(texts).not.toContain("纯展示 · 不可点击")
    expect(nodes.some((n) => n.props?.key === "display-only")).toBe(false)
    expect(texts.some((text) => text.includes("1 任务") && text.includes("2 成员") && text.includes("1 条动态"))).toBe(true)
  })

  test("进行中/审查中/返工中任务条的 id、标题与状态均用 ui.shimmer 流光，布局属性保留", () => {
    for (const status of ["in_progress", "review", "rework"]) {
      const { view } = previewView()
      const team = cardTeam({ tasks: [{ id: "t-polish", title: "流光任务", status }] })
      const nodes = collect(sidebarUI.renderMemberFlowCard(view, {
        team,
        sidebar: model.normalizeSidebarSettings({}),
        width: 340,
      }))
      const chip = nodes.find((n) => n.props?.key === "task-chip")
      expect(chip).toBeTruthy()
      const parts = collect(chip).filter((n) => ["id", "name", "status"].includes(String(n.props?.key)))
      expect(parts.map((n) => n.kind)).toEqual(["shimmer", "shimmer", "shimmer"])
      const name = parts.find((n) => n.props?.key === "name")
      const state = parts.find((n) => n.props?.key === "status")
      expect(name?.props?.truncate).toBe(true)
      expect(name?.props?.grow).toBe(1)
      expect(state?.props?.noWrap).toBe(true)
    }
  })

  test("非活动状态沿用普通 ui.text，不触发流光", () => {
    for (const status of ["pending", "blocked", "done", "cancelled"]) {
      const { view } = previewView()
      const team = cardTeam({ tasks: [{ id: "t-polish", title: "普通任务", status }] })
      const nodes = collect(sidebarUI.renderMemberFlowCard(view, {
        team,
        sidebar: model.normalizeSidebarSettings({}),
        width: 340,
      }))
      const chip = nodes.find((n) => n.props?.key === "task-chip")
      const parts = collect(chip).filter((n) => ["id", "name", "status"].includes(String(n.props?.key)))
      expect(parts.map((n) => n.kind)).toEqual(["text", "text", "text"])
    }
  })

  test("宿主/测试桩缺少 ui.shimmer 时安全降级为普通 ui.text 并保留颜色", () => {
    const api = uiStub.default ?? uiStub
    const saved = api.shimmer
    delete api.shimmer
    try {
      const { view } = previewView()
      const team = cardTeam({ tasks: [{ id: "t-polish", title: "降级任务", status: "review" }] })
      const nodes = collect(sidebarUI.renderMemberFlowCard(view, {
        team,
        sidebar: model.normalizeSidebarSettings({}),
        width: 340,
      }))
      const chip = nodes.find((n) => n.props?.key === "task-chip")
      const parts = collect(chip).filter((n) => ["id", "name", "status"].includes(String(n.props?.key)))
      expect(parts.map((n) => n.kind)).toEqual(["text", "text", "text"])
      expect(parts.find((n) => n.props?.key === "status")?.props?.color).toBe("text-weak")
    } finally {
      api.shimmer = saved
    }
  })

  function wallOf(team: any, width: number, extra: Record<string, any> = {}) {
    const { view } = previewView()
    return collect(sidebarUI.renderMemberAvatarWall(view, {
      team,
      sidebar: model.normalizeSidebarSettings({}),
      width,
      ...extra,
    }))
  }

  function faceFrame(nodes: Node[], teamId: string, memberId: string) {
    return nodes.find((n) => n.kind === "frame" && n.props?.key === `${teamId}:${memberId}`)
  }

  test("working 成员显示 working 姿态、桌板、闪烁键帽与两侧小手，loop 仅用于 in-flow 键帽/小手", () => {
    const team = cardTeam({
      members: [
        { id: "m-work", role: "backend", sessionID: "ses_work", status: "running", createdAt: 10 },
        { id: "m-idle", role: "backend", sessionID: "ses_idle", status: "done", createdAt: 20 },
      ],
    })
    const nodes = wallOf(team, 520, { memberActions: { backend: "typing" } })
    const work = faceFrame(nodes, team.id, "m-work")
    const idle = faceFrame(nodes, team.id, "m-idle")
    expect(work).toBeTruthy()
    expect(idle).toBeTruthy()
    expect(work!.props.w).toBeGreaterThanOrEqual(44)

    const workNodes = collect(work)
    const idleNodes = collect(idle)
    const workArtBox = workNodes.find((n) => n.props?.key === "art-box")
    const idleArtBox = idleNodes.find((n) => n.props?.key === "art-box")
    const workArt = workNodes.find((n) => n.props?.key === "art")
    const idleArt = idleNodes.find((n) => n.props?.key === "art")
    expect(workArt?.kind).toBe("image")
    expect(workArt?.props?.loop).toBeUndefined()
    expect(idleArt?.kind).toBe("image")
    expect(idleArt?.props?.loop).toBeUndefined()
    // working 与 idle 头像结构一致：ui.image 直接作为 art-box 子节点并 pin 在 (3, 3)，无 art-bob 包装帧。
    expect(workArtBox?.children).toContain(workArt)
    expect(idleArtBox?.children).toContain(idleArt)
    expect(workArt?.props?.pin).toEqual({ left: 3, top: 3 })
    expect(idleArt?.props?.pin).toEqual({ left: 3, top: 3 })
    expect(workArt?.props?.w).toBe(idleArt?.props?.w)
    expect(workArt?.props?.h).toBe(idleArt?.props?.h)
    expect(workArt?.props?.src).not.toBe(idleArt?.props?.src)
    expect(nodes.some((n) => n.props?.key === "art-bob")).toBe(false)

    expect(workNodes.some((n) => n.props?.key === "desk")).toBe(true)
    const keys = workNodes.filter((n) => typeof n.props?.key === "string" && /^key\d+$/.test(n.props.key))
    expect(keys.length).toBeGreaterThanOrEqual(2)
    for (const key of keys) {
      expect(key.props?.pin).toBeUndefined()
    }
    const keysRow = workNodes.find((n) => n.props?.key === "keys")
    expect(keysRow?.kind).toBe("row")
    expect(keysRow?.props?.pin).toBeTruthy()
    for (const key of keys) {
      expect(keysRow?.children).toContain(key)
      expect(String(key.props?.loop || "").startsWith("blink:")).toBe(true)
    }
    const leftHand = workNodes.find((n) => n.props?.key === "hand-left")
    const rightHand = workNodes.find((n) => n.props?.key === "hand-right")
    const handsRow = workNodes.find((n) => n.props?.key === "hands")
    expect(handsRow?.kind).toBe("row")
    expect(handsRow?.props?.pin?.left).toBeDefined()
    expect(handsRow?.props?.pin?.right).toBeDefined()
    expect(handsRow?.props?.pin?.bottom).toBeDefined()
    expect(handsRow?.props?.justify).toBe("between")
    expect(handsRow?.children).toContain(leftHand)
    expect(handsRow?.children).toContain(rightHand)
    for (const hand of [leftHand, rightHand]) {
      expect(hand?.props?.pin).toBeUndefined()
      const loop = String(hand?.props?.loop || "")
      expect(loop === "" || loop.startsWith("blink:")).toBe(true)
    }
    const faces = model.buildTeamFaces([team], model.normalizeSidebarSettings({}), null)
    const faceColor = faces.find((face: any) => face.id === `${team.id}:m-work`)?.color
    expect(typeof faceColor).toBe("string")
    for (const node of [workNodes.find((n) => n.props?.key === "desk"), ...keys, leftHand, rightHand]) {
      expect(node?.props?.fill).toBe(faceColor)
    }
    // 全文件不再对带 pin 的节点或 ui.image 施加 loop。
    for (const node of workNodes) {
      if (node.props?.loop) {
        expect(node.props?.pin).toBeUndefined()
        expect(node.kind).not.toBe("image")
      }
    }
    // 桌板场景位于头像画框底部范围内，名字在其下方，互不遮挡。
    const artBox = workArtBox
    const name = workNodes.find((n) => n.props?.key === "name")
    expect(name?.props?.pin?.top).toBeGreaterThanOrEqual(artBox!.props?.h ?? 0)
    const artBoxH = Number(artBox?.props?.h) || 0
    const desk = workNodes.find((n) => n.props?.key === "desk")
    expect(Number(desk?.props?.pin?.bottom) + Number(desk?.props?.h)).toBeLessThanOrEqual(artBoxH)
    for (const row of [keysRow, handsRow]) {
      expect(Number(row?.props?.pin?.bottom)).toBeGreaterThanOrEqual(0)
      expect(Number(row?.props?.pin?.bottom)).toBeLessThanOrEqual(artBoxH)
    }

    // 非 working 成员保持静帧：无桌板/键帽/手，也无 loop。
    expect(idleNodes.some((n) => n.props?.key === "desk")).toBe(false)
    expect(idleNodes.some((n) => n.props?.key === "hand-left")).toBe(false)
    expect(idleNodes.some((n) => typeof n.props?.loop === "string")).toBe(false)
  })

  test("working 场景为右下角序号徽标留白不重叠；小于 32px 只换 working 姿态不叠桌板", () => {
    const team = cardTeam({
      members: [
        { id: "m-a", role: "backend", sessionID: "ses_a", status: "running", createdAt: 10 },
        { id: "m-b", role: "backend", sessionID: "ses_b", status: "running", createdAt: 20 },
      ],
    })
    const bigNodes = wallOf(team, 520, { memberActions: { backend: "typing" } })
    const bigWork = faceFrame(bigNodes, team.id, "m-a")!
    const artBox = collect(bigWork).find((n) => n.props?.key === "art-box")!
    const desk = collect(bigWork).find((n) => n.props?.key === "desk")!
    const badge = collect(bigWork).find((n) => n.props?.key === "roleNo")!
    expect(badge).toBeTruthy()
    const artW = Number(artBox.props?.w) || 0
    const sceneRight = Number(desk.props?.pin?.left) + Number(desk.props?.w)
    const badgeLeft = artW - Number(badge.props?.w)
    expect(sceneRight).toBeLessThan(badgeLeft)

    const smallTeam = cardTeam({
      members: [
        { id: "m-work", role: "backend", sessionID: "ses_w", status: "running", createdAt: 10 },
        { id: "m-idle", role: "backend", sessionID: "ses_i", status: "done", createdAt: 20 },
      ],
    })
    const smallNodes = wallOf(smallTeam, 200)
    const smallWork = faceFrame(smallNodes, smallTeam.id, "m-work")!
    const smallIdle = faceFrame(smallNodes, smallTeam.id, "m-idle")!
    expect(smallWork.props.w - 12).toBeLessThan(32)
    expect(collect(smallWork).some((n) => n.props?.key === "desk")).toBe(false)
    expect(collect(smallWork).some((n) => n.props?.key === "hand-left")).toBe(false)
    expect(collect(smallWork).some((n) => n.props?.key === "art-bob")).toBe(false)
    const smallArt = collect(smallWork).find((n) => n.props?.key === "art")!
    const smallIdleArt = collect(smallIdle).find((n) => n.props?.key === "art")!
    expect(smallArt.props?.loop).toBeUndefined()
    expect(smallArt.props?.src).not.toBe(smallIdleArt.props?.src)
  })

  function awakeTeam() {
    return cardTeam({
      members: [
        { id: "m-a1", role: "backend", sessionID: "ses_a1", status: "running", createdAt: 10 },
        { id: "m-a2", role: "review", sessionID: "ses_a2", status: "running", createdAt: 20 },
        { id: "m-s1", role: "frontend", sessionID: "ses_s1", status: "done", createdAt: 30 },
        { id: "m-s2", role: "docs", sessionID: "ses_s2", status: "done", createdAt: 40 },
        { id: "m-s3", role: "test", sessionID: "ses_s3", status: "done", createdAt: 50 },
      ],
    })
  }

  function assertNoOverlapNoOverflow(nodes: Node[], wall: Node, teamID = "team-polish") {
    const width = Number(wall.props?.w) || 0
    const height = Number(wall.props?.h) || 0
    const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith(teamID + ":") && n.props?.pin)
    for (const frame of frames) {
      expect(frame.props.pin.left).toBeGreaterThanOrEqual(0)
      expect(frame.props.pin.top).toBeGreaterThanOrEqual(0)
      expect(frame.props.pin.left + frame.props.w).toBeLessThanOrEqual(width)
      expect(frame.props.pin.top + frame.props.h).toBeLessThanOrEqual(height)
    }
    for (let i = 0; i < frames.length; i++) {
      for (let j = i + 1; j < frames.length; j++) {
        const a = frames[i].props
        const b = frames[j].props
        const overlapX = a.pin.left < b.pin.left + b.w && b.pin.left < a.pin.left + a.w
        const overlapY = a.pin.top < b.pin.top + b.h && b.pin.top < a.pin.top + a.h
        expect(overlapX && overlapY).toBe(false)
      }
    }
    // 名字行（pin left/right）的几何边界：仅对显示名字的成员断言（头像-only 单格不显示名字）。
    const nameRects: Array<{ left: number; right: number; top: number; bottom: number }> = []
    for (const frame of frames) {
      const name = collect(frame).find((n) => n.props?.key === "name")
      if (!name) continue
      const pin = name.props?.pin || {}
      nameRects.push({
        left: frame.props.pin.left + Number(pin.left || 0),
        right: frame.props.pin.left + frame.props.w - Number(pin.right || 0),
        top: frame.props.pin.top + Number(pin.top || 0),
        bottom: frame.props.pin.top + frame.props.h,
      })
    }
    for (const rect of nameRects) {
      expect(rect.left).toBeGreaterThanOrEqual(0)
      expect(rect.right).toBeLessThanOrEqual(width)
      expect(rect.top).toBeGreaterThanOrEqual(0)
      expect(rect.bottom).toBeLessThanOrEqual(height)
    }
    for (let i = 0; i < nameRects.length; i++) {
      for (let j = i + 1; j < nameRects.length; j++) {
        const a = nameRects[i]
        const b = nameRects[j]
        const overlapX = a.left < b.right && b.left < a.right
        const overlapY = a.top < b.bottom && b.top < a.bottom
        expect(overlapX && overlapY).toBe(false)
      }
    }
  }

  /** 休眠弱化卡片契约：无裸竖线、卡片样式与内边距、标题与网格在卡片内、左区与卡片间距 ≥8。 */
  function assertSleepCard(nodes: Node[], stage: Node, teamID = "team-polish") {
    expect(nodes.some((n) => n.props?.key === "awake-divider")).toBe(false)
    const card = nodes.find((n) => n.props?.key === "sleep-rail-card")!
    expect(card).toBeTruthy()
    expect(card.props).toMatchObject({ fill: "surface-2", border: "border-weak", radius: 10 })
    const stageW = Number(stage.props.w)
    const stageH = Number(stage.props.h)
    const left = Number(card.props.pin.left)
    const top = Number(card.props.pin.top)
    const w = Number(card.props.w)
    const h = Number(card.props.h)
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(left + w).toBeLessThanOrEqual(stageW)
    expect(top + h).toBeLessThanOrEqual(stageH)
    const night = nodes.find((n) => n.props?.key === "night")!
    expect(night).toBeTruthy()
    expect(Number(night.props.pin.left) - left).toBeGreaterThanOrEqual(8)
    expect(Number(night.props.pin.top) - top).toBeGreaterThanOrEqual(8)
    expect(left + w - (Number(night.props.pin.left) + Number(night.props.w))).toBeGreaterThanOrEqual(8)
    expect(Number(night.props.pin.top) + Number(night.props.h)).toBeLessThanOrEqual(top + h - 8)
    // 休眠标题行已去掉右侧横线，只保留标题文字。
    expect(collect(night).some((n) => n.kind === "box" && n.props?.key === "line")).toBe(false)
    expect(collect(night).some((n) => n.kind === "box" && n.props?.grow === 1)).toBe(false)
    expect(collect(night).some((n) => n.kind === "text")).toBe(true)
    const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith(teamID + ":") && n.props?.pin)
    const awake = frames.filter((n) => n.props.opacity !== 0.55)
    const asleep = frames.filter((n) => n.props.opacity === 0.55)
    for (const frame of asleep) {
      expect(frame.props.pin.left).toBeGreaterThanOrEqual(left + 8)
      expect(frame.props.pin.top).toBeGreaterThanOrEqual(top + 8)
      expect(frame.props.pin.left + frame.props.w).toBeLessThanOrEqual(left + w - 8)
      expect(frame.props.pin.top + frame.props.h).toBeLessThanOrEqual(top + h - 8)
    }
    for (const frame of awake) expect(frame.props.pin.left + frame.props.w).toBeLessThanOrEqual(left - 8)
    const xs = [...new Set(asleep.map((f) => Number(f.props.pin.left)))].sort((a, b) => a - b)
    for (let i = 1; i < xs.length; i++) {
      const prevW = asleep.find((f) => Number(f.props.pin.left) === xs[i - 1])!.props.w
      expect(xs[i] - xs[i - 1] - prevW).toBeGreaterThanOrEqual(6)
      expect(xs[i] - xs[i - 1] - prevW).toBeLessThanOrEqual(8)
    }
    const named = asleep.some((f) => collect(f).some((n) => n.props?.key === "name"))
    if (!named) {
      const ys = [...new Set(asleep.map((f) => Number(f.props.pin.top)))].sort((a, b) => a - b)
      for (let i = 1; i < ys.length; i++) {
        const prevH = asleep.find((f) => Number(f.props.pin.top) === ys[i - 1])!.props.h
        expect(ys[i] - ys[i - 1] - prevH).toBeGreaterThanOrEqual(6)
        expect(ys[i] - ys[i - 1] - prevH).toBeLessThanOrEqual(8)
      }
    }
    return { card, night, awake, asleep }
  }

  test("awake 左右分栏：活跃成员在左区居中，休眠成员在独立弱化卡片内且间距 ≥8，不重叠不溢出", () => {
    for (const size of ["medium", "large"]) {
      for (const width of [200, 320, 520]) {
        const { view } = previewView()
        const wall = sidebarUI.renderMemberFlowCard(view, {
          team: awakeTeam(),
          sidebar: model.normalizeSidebarSettings({ layout: "awake", size, names: { awake: true }, fill: { awake: false } }),
          width,
        }) as Node
        const nodes = collect(wall)
        const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
        const { card, night, awake, asleep } = assertSleepCard(nodes, stage)
        expect(collect(night).some((n) => n.kind === "text" && String(n.value ?? n.props?.text ?? "") === "休眠 · 3")).toBe(true)
        expect(awake).toHaveLength(2)
        expect(asleep).toHaveLength(3)
        const cardLeft = Number(card.props.pin.left)
        const avgAwakeX = awake.reduce((sum, frame) => sum + frame.props.pin.left + frame.props.w / 2, 0) / awake.length
        expect(Math.abs(avgAwakeX - (cardLeft - 8) / 2)).toBeLessThanOrEqual(6)
        assertNoOverlapNoOverflow(nodes, stage)
      }
    }
  })

  test("awake 休眠卡片顶部与活跃摘要气泡外框/活跃 cell 顶部对齐，标题行无横线（含 news off/icon）", () => {
    const team = cardTeam({
      id: "team-sleep-align",
      members: [
        { id: "m-a", role: "backend", sessionID: "ses_sa", status: "running", taskID: "t-align", createdAt: 10 },
        { id: "m-s1", role: "frontend", sessionID: "ses_ss1", status: "done", createdAt: 30 },
        { id: "m-s2", role: "docs", sessionID: "ses_ss2", status: "done", createdAt: 40 },
      ],
      tasks: [{ id: "t-align", title: "对齐验证", status: "in_progress" }],
      activity: [{ type: "task.dispatched", text: "派发任务", at: 2, taskID: "t-align" }],
    })
    for (const news of ["words", "icon", "off"] as const) {
      const { view } = previewView()
      const wall = sidebarUI.renderMemberFlowCard(view, {
        team,
        sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", names: { awake: true }, fill: { awake: false }, news }),
        width: 520,
      }) as Node
      const nodes = collect(wall)
      const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
      const card = nodes.find((n) => n.props?.key === "sleep-rail-card")!
      const night = nodes.find((n) => n.props?.key === "night")!
      const activeFrames = nodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-sleep-align:") && n.props?.pin && n.props.opacity !== 0.55)
      expect(activeFrames).toHaveLength(1)
      const activeTop = Number(activeFrames[0].props.pin.top)
      const cardTop = Number(card.props.pin.top)
      expect(cardTop).toBe(activeTop)
      const summary = collect(activeFrames[0]).find((n) => n.props?.key === "summary")
      if (news === "words") {
        expect(summary).toBeTruthy()
        expect(Number(summary!.props.pin.top)).toBe(0)
        expect(cardTop).toBe(activeTop + Number(summary!.props.pin.top))
      } else {
        expect(summary).toBeUndefined()
      }
      // 标题行只有文字，无横线节点；night 位于卡片内顶部 padding。
      expect(collect(night).some((n) => n.kind === "box" && n.props?.key === "line")).toBe(false)
      expect(collect(night).some((n) => n.kind === "box" && n.props?.grow === 1)).toBe(false)
      expect(collect(night).some((n) => n.kind === "text" && String(n.value ?? "") === "休眠 · 2")).toBe(true)
      expect(Number(night.props.pin.top)).toBe(cardTop + 8)
      expect(cardTop + Number(card.props.h)).toBeLessThanOrEqual(Number(stage.props.h))
      assertNoOverlapNoOverflow(nodes, stage, "team-sleep-align")
    }
  })

  test("awake 右栏：宽裕时 2 列带完整名字，列宽不足或休眠 >6 时切为 3/4 列头像-only（无截断名字）", () => {
    const manyAsleepTeam = cardTeam({
      members: [
        { id: "m-a1", role: "backend", sessionID: "ses_a1", status: "running", createdAt: 10 },
        { id: "m-a2", role: "review", sessionID: "ses_a2", status: "running", createdAt: 20 },
        { id: "m-s1", role: "frontend", sessionID: "ses_s1", status: "done", createdAt: 30 },
        { id: "m-s2", role: "docs", sessionID: "ses_s2", status: "done", createdAt: 40 },
        { id: "m-s3", role: "test", sessionID: "ses_s3", status: "done", createdAt: 50 },
        { id: "m-s4", role: "architect", sessionID: "ses_s4", status: "done", createdAt: 60 },
      ],
    })
    for (const size of ["medium", "large"]) {
      for (const width of [200, 320, 360, 520]) {
        const { view } = previewView()
        const wall = sidebarUI.renderMemberFlowCard(view, {
          team: manyAsleepTeam,
          sidebar: model.normalizeSidebarSettings({ layout: "awake", size, names: { awake: true }, fill: { awake: false } }),
          width,
        }) as Node
        const nodes = collect(wall)
        const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
        const night = nodes.find((n) => n.props?.key === "night")!
        const railLeft = Number(night.props?.pin?.left)
        const railRight = railLeft + Number(night.props?.w)
        const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith("team-polish:") && n.props?.pin)
        const sleeping = frames.filter((n) => n.props.opacity === 0.55)
        expect(sleeping).toHaveLength(4)
        const withNames = sleeping.filter((frame) => collect(frame).some((n) => n.props?.key === "name"))
        if (width >= 360) {
          // 宽裕且休眠 <=6：2 列带完整名字（名字宽度按文本像素宽完整容纳）。
          expect(withNames).toHaveLength(4)
          expect(new Set(sleeping.map((frame) => frame.props.pin.left)).size).toBe(2)
        } else {
          // 列宽不足：3 列头像-only，不显示任何被截断的名字，但保留全名 tooltip。
          expect(withNames).toHaveLength(0)
          expect(new Set(sleeping.map((frame) => frame.props.pin.left)).size).toBe(3)
          for (const frame of sleeping) {
            expect(frame.props.label).toBeTruthy()
            expect(String(frame.props.help || "")).toContain(String(frame.props.label))
          }
        }
        const byId = new Map(model.buildTeamFaces([manyAsleepTeam as any], model.normalizeSidebarSettings({ layout: "awake", size }), null).map((face) => [face.id, face]))
        for (const frame of withNames) {
          const face = byId.get(String(frame.props.key))!
          const name = collect(frame).find((n) => n.props?.key === "name")!
          const text = collect(name).find((n) => n.kind === "text")!
          const value = String(text.value ?? text.props?.text ?? "")
          expect(value).toBe(face.name)
          expect(visualWidth(value) * 10 / 2).toBeLessThanOrEqual(Number(frame.props.w))
          const pin = name.props?.pin || {}
          const left = frame.props.pin.left + Number(pin.left || 0)
          const right = frame.props.pin.left + frame.props.w - Number(pin.right || 0)
          expect(left).toBeGreaterThanOrEqual(railLeft)
          expect(right).toBeLessThanOrEqual(railRight)
          expect(right).toBeLessThanOrEqual(Number(stage.props?.w))
        }
        assertNoOverlapNoOverflow(nodes, stage)
      }
    }

    // 休眠 >6 时即使宽度宽裕也切为头像-only（宽裕时 4 列控制高度）。
    const manySleeping = cardTeam({
      members: [
        { id: "m-a1", role: "backend", sessionID: "ses_a1", status: "running", createdAt: 10 },
        ...Array.from({ length: 7 }, (_, index) => ({
          id: `m-s${index}`, role: ["frontend", "docs", "test", "architect", "builder", "backend", "review"][index],
          sessionID: `ses_s${index}`, status: "done", createdAt: 20 + index,
        })),
      ],
    })
    const { view } = previewView()
    const wall = sidebarUI.renderMemberFlowCard(view, {
      team: manySleeping,
      sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", names: { awake: true }, fill: { awake: false } }),
      width: 520,
    }) as Node
    const nodes = collect(wall)
    const stage = nodes.find((n) => n.props?.key === "face-wall")!
    const sleeping = nodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-polish:") && n.props?.opacity === 0.55)
    expect(sleeping).toHaveLength(7)
    expect(sleeping.some((frame) => collect(frame).some((n) => n.props?.key === "name"))).toBe(false)
    expect(new Set(sleeping.map((frame) => frame.props.pin.left)).size).toBe(4)
    assertNoOverlapNoOverflow(nodes, stage)
  })

  test("awake 无休眠成员时活跃区占满整宽并按宽度换行：4/5/6+ 成员在窄面板下不重叠不溢出", () => {
    const countTeam = (count: number) => cardTeam({
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-${index}`,
        role: index % 2 === 0 ? "backend" : "review",
        sessionID: `ses_${index}`,
        status: "running",
        createdAt: 10 + index,
      })),
    })
    for (const count of [4, 5, 6, 8, 10]) {
      for (const width of [280, 300, 340, 520]) {
        const { view } = previewView()
        const wall = sidebarUI.renderMemberFlowCard(view, {
          team: countTeam(count),
          sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium" }),
          width,
        }) as Node
        const nodes = collect(wall)
        const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
        expect(nodes.some((n) => n.props?.key === "awake-divider")).toBe(false)
        expect(nodes.some((n) => n.props?.key === "night")).toBe(false)
        const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith("team-polish:") && n.props?.pin)
        expect(frames).toHaveLength(count)
        assertNoOverlapNoOverflow(frames, stage)
      }
    }

    // 5+ 活跃成员在标准宽度下应换行并增高舞台，而不是单行溢出。
    const heightAt = (count: number) => {
      const { view } = previewView()
      const wall = sidebarUI.renderMemberFlowCard(view, {
        team: countTeam(count),
        sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", names: { awake: true } }),
        width: 340,
      }) as Node
      const nodes = collect(wall)
      return {
        height: Number(nodes.find((n) => n.props?.key === "face-wall")!.props.h),
        rowTops: new Set(nodes
          .filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-polish:") && n.props?.pin)
          .map((n) => n.props.pin.top)).size,
      }
    }
    // 成员超出列容量时换行并增高舞台，而不是单行溢出。
    const three = heightAt(3)
    const four = heightAt(4)
    expect(three.rowTops).toBe(1)
    expect(four.rowTops).toBe(2)
    expect(four.height).toBeGreaterThan(three.height)
  })

  test("awake 无休眠成员时活跃区占满整宽；无活跃成员时沿用原整宽休眠排布", () => {
    const { view: viewAllAwake } = previewView()
    const allAwakeTeam = cardTeam({
      members: [
        { id: "m-a1", role: "backend", sessionID: "ses_a1", status: "running", createdAt: 10 },
        { id: "m-a2", role: "review", sessionID: "ses_a2", status: "running", createdAt: 20 },
      ],
    })
    const allAwakeWall = sidebarUI.renderMemberFlowCard(viewAllAwake, {
      team: allAwakeTeam,
      sidebar: model.normalizeSidebarSettings({ layout: "awake", names: { awake: true } }),
      width: 320,
    }) as Node
    const allAwakeNodes = collect(allAwakeWall)
    expect(allAwakeNodes.some((n) => n.props?.key === "awake-divider")).toBe(false)
    expect(allAwakeNodes.some((n) => n.props?.key === "night")).toBe(false)
    const allAwakeFrames = allAwakeNodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-polish:") && n.props?.pin)
    expect(allAwakeFrames).toHaveLength(2)
    const stageW = Number(allAwakeNodes.find((n) => n.props?.key === "face-wall")!.props.w)
    expect(Math.max(...allAwakeFrames.map((n) => n.props.pin.left + n.props.w))).toBeGreaterThan(stageW * 0.8)

    const { view: viewAllAsleep } = previewView()
    const allAsleepTeam = cardTeam({
      members: [
        { id: "m-s1", role: "frontend", sessionID: "ses_s1", status: "done", createdAt: 10 },
        { id: "m-s2", role: "docs", sessionID: "ses_s2", status: "done", createdAt: 20 },
      ],
    })
    const allAsleepWall = sidebarUI.renderMemberFlowCard(viewAllAsleep, {
      team: allAsleepTeam,
      sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", fill: { awake: false } }),
      width: 320,
    }) as Node
    const allAsleepNodes = collect(allAsleepWall)
    const stage2 = allAsleepNodes.find((n) => n.props?.key === "face-wall")!
    const { card, asleep: allAsleepFrames } = assertSleepCard(allAsleepNodes, stage2)
    expect(card.props.pin.left).toBe(4)
    expect(card.props.w).toBe(Number(stage2.props.w) - 8)
    expect(allAsleepFrames).toHaveLength(2)
    assertNoOverlapNoOverflow(allAsleepNodes, stage2)
  })

  test("awake 全部成员休眠时舞台高度随休眠卡片增长，不溢出并给后续动态与步骤留出位置", () => {
    const asleepTeam = (count: number) => cardTeam({
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-sleep-${index}`,
        role: ["architect", "backend", "review", "frontend", "test", "docs", "builder"][index % 7],
        sessionID: `ses_sleep_${index}`,
        status: index % 2 === 0 ? "done" : "idle",
        createdAt: 10 + index,
      })),
      tasks: [{ id: "t-polish", title: "全部休眠验收", status: "done" }],
      activity: [{ type: "task.submitted", text: "全部成员已休眠", at: 1_700_000_000_000, taskID: "t-polish" }],
    })
    for (const count of [2, 10]) {
      for (const width of [340, 520, 800]) {
        const { view } = previewView()
        const card = sidebarUI.renderMemberFlowCard(view, {
          team: asleepTeam(count),
          sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", names: { awake: false }, fill: { awake: false } }),
          width,
        }) as Node
        const nodes = collect(card)
        const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
        const rail = nodes.find((n) => n.props?.key === "sleep-rail-card")!
        expect(rail).toBeTruthy()
        const stageH = Number(stage.props.h)
        const stageW = Number(stage.props.w)
        const cardBottom = Number(rail.props.pin.top) + Number(rail.props.h)
        // 舞台高度必须覆盖休眠卡片底部并保留与其他布局一致的 8px 底部留白。
        expect(stageH).toBeGreaterThanOrEqual(cardBottom + 8)
        expect(Number(rail.props.pin.top) + Number(rail.props.h)).toBeLessThanOrEqual(stageH)
        const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith("team-polish:") && n.props?.pin)
        expect(frames).toHaveLength(count)
        expect(frames.every((frame) => frame.props.opacity === 0.55)).toBe(true)
        for (const frame of frames) {
          expect(frame.props.pin.left).toBeGreaterThanOrEqual(0)
          expect(frame.props.pin.top).toBeGreaterThanOrEqual(0)
          expect(frame.props.pin.left + frame.props.w).toBeLessThanOrEqual(stageW)
          expect(frame.props.pin.top + frame.props.h).toBeLessThanOrEqual(stageH)
        }
        assertNoOverlapNoOverflow(nodes, stage)
        // 后续「真实动态」与步骤轨位于 face-wall 之后，不再被休眠卡片覆盖。
        const rootChildren = (card as Node).children || []
        const wallIndex = rootChildren.findIndex((n: Node) => n?.props?.key === "face-wall")
        const activityIndex = rootChildren.findIndex((n: Node) => n?.props?.key === "activity")
        const stepsIndex = rootChildren.findIndex((n: Node) => n?.props?.key === "steps")
        expect(wallIndex).toBeGreaterThanOrEqual(0)
        expect(activityIndex).toBeGreaterThan(wallIndex)
        expect(stepsIndex).toBeGreaterThan(activityIndex)
        expect(collect(rootChildren[activityIndex]).some((n) => n.kind === "text" && String(n.value ?? n.props?.text ?? "") === "真实动态")).toBe(true)
      }
    }
  })

  test("awake 舞台宽度约束：face-wall 落在卡片内容区内，右栏横线/分隔线/头像均不越界且左区顶部对齐", () => {
    const ROLES = ["architect", "backend", "review", "frontend", "test", "docs", "builder"]
    const makeTeam = (activeCount: number, asleepCount: number) => cardTeam({
      id: "team-awake-geom",
      members: [
        ...Array.from({ length: activeCount }, (_, index) => ({
          id: `a${index}`, role: ROLES[index % ROLES.length], sessionID: `ses_a_${index}`, status: "running", createdAt: 10 + index,
        })),
        ...Array.from({ length: asleepCount }, (_, index) => ({
          id: `s${index}`, role: ROLES[(index + 2) % ROLES.length], sessionID: `ses_s_${index}`, status: "done", createdAt: 100 + index,
        })),
      ],
    })
    const combos: Array<[number, number]> = []
    for (const active of [1, 2, 3, 4]) {
      for (const asleep of [1, 6, 7, 13, 16]) combos.push([active, asleep])
    }
    combos.push([1, 20])
    for (const [activeCount, asleepCount] of combos) {
      for (const width of [280, 320, 340, 360, 520]) {
        for (const size of ["small", "medium", "large"]) {
          const { view } = previewView()
          const team = makeTeam(activeCount, asleepCount)
          const root = sidebarUI.renderMemberFlowCard(view, {
            team,
            sidebar: model.normalizeSidebarSettings({ layout: "awake", size, names: { awake: true }, fill: { awake: false } }),
            width,
          }) as Node
          const nodes = collect(root)
          const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
          const stageW = Number(stage.props?.w)
          const stageH = Number(stage.props?.h)
          // 卡片水平 padding 20 + 外层团队面板根 padding 24 = 44。
          expect(stageW).toBe(sidebarUI.flowStageWidth(width - 20))
          expect(stageW).toBeLessThanOrEqual(width - 44)
          expect(stage.props?.clip).toBeUndefined()
          const { card, night } = assertSleepCard(nodes, stage, "team-awake-geom")
          const nightTop = Number(night.props?.pin?.top)
          const railLeft = Number(card.props.pin.left)
          const cardRight = railLeft + Number(card.props.w)
          expect(cardRight).toBeLessThanOrEqual(stageW - 4)
          expect(Number(card.props.pin.top) + Number(card.props.h)).toBeLessThanOrEqual(stageH)
          expect(night.props?.pin?.right).toBeUndefined()

          const frames = nodes.filter((n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith("team-awake-geom:") && n.props?.pin)
          expect(frames).toHaveLength(activeCount + asleepCount)
          const activeFrames = frames.filter((n) => n.props.opacity !== 0.55)
          const asleepFrames = frames.filter((n) => n.props.opacity === 0.55)
          expect(activeFrames).toHaveLength(activeCount)
          expect(asleepFrames).toHaveLength(asleepCount)
          for (const frame of frames) {
            const left = Number(frame.props.pin.left)
            const top = Number(frame.props.pin.top)
            const w = Number(frame.props.w)
            const h = Number(frame.props.h)
            expect(left).toBeGreaterThanOrEqual(0)
            expect(top).toBeGreaterThanOrEqual(0)
            expect(left + w).toBeLessThanOrEqual(stageW - 4)
            expect(top + h).toBeLessThanOrEqual(stageH)
            const name = collect(frame).find((n) => n.props?.key === "name")
            if (name) {
              const pin = name.props?.pin || {}
              const nameTop = top + Number(pin.top || 0)
              expect(left + Number(pin.left || 0)).toBeGreaterThanOrEqual(0)
              expect(left + w - Number(pin.right || 0)).toBeLessThanOrEqual(stageW - 4)
              expect(nameTop).toBeGreaterThanOrEqual(0)
              expect(nameTop).toBeLessThanOrEqual(stageH)
            }
          }
          for (let i = 0; i < frames.length; i++) {
            for (let j = i + 1; j < frames.length; j++) {
              const a = frames[i].props
              const b = frames[j].props
              const overlapX = a.pin.left < b.pin.left + b.w && b.pin.left < a.pin.left + a.w
              const overlapY = a.pin.top < b.pin.top + b.h && b.pin.top < a.pin.top + a.h
              expect(overlapX && overlapY).toBe(false)
            }
          }
          // 休眠卡片顶部与左区活跃摘要气泡/活跃 cell 顶部对齐；标题行在卡片内向下留 8px；水平在左区内居中。
          const activeTop = Math.min(...activeFrames.map((n) => Number(n.props.pin.top)))
          expect(Number(card.props.pin.top)).toBe(activeTop)
          expect(nightTop).toBe(Number(card.props.pin.top) + 8)
          const activeLeft = Math.min(...activeFrames.map((n) => Number(n.props.pin.left)))
          const activeRight = Math.max(...activeFrames.map((n) => Number(n.props.pin.left) + Number(n.props.w)))
          expect(activeRight).toBeLessThanOrEqual(railLeft - 8)
          const leftCenterTarget = (2 + (railLeft - 8)) / 2
          expect(Math.abs((activeLeft + activeRight) / 2 - leftCenterTarget)).toBeLessThanOrEqual(6)
          for (const frame of asleepFrames) {
            expect(Number(frame.props.pin.left)).toBeGreaterThanOrEqual(railLeft + 8)
            expect(Number(frame.props.pin.left) + Number(frame.props.w)).toBeLessThanOrEqual(cardRight - 8)
          }
        }
      }
    }
  })

  test("awake 右栏宽度按实际网格自适应：2 列带名字 / 4 列与 3 列头像-only，窄栏不固定 42%", () => {
    const ROLES = ["architect", "backend", "review", "frontend", "test", "docs", "builder"]
    const makeTeam = (asleepCount: number) => cardTeam({
      id: "team-awake-rail",
      members: [
        { id: "a0", role: "backend", sessionID: "ses_ra", status: "running", createdAt: 1 },
        ...Array.from({ length: asleepCount }, (_, index) => ({
          id: `s${index}`, role: ROLES[(index + 1) % ROLES.length], sessionID: `ses_rs_${index}`, status: "done", createdAt: 10 + index,
        })),
      ],
    })
    const measure = (asleepCount: number, width: number) => {
      const { view } = previewView()
      const root = sidebarUI.renderMemberFlowCard(view, {
        team: makeTeam(asleepCount),
        sidebar: model.normalizeSidebarSettings({ layout: "awake", size: "medium", names: { awake: true }, fill: { awake: false } }),
        width,
      }) as Node
      const nodes = collect(root)
      const stage = nodes.find((n) => n.props?.key === "face-wall")!
      const night = nodes.find((n) => n.props?.key === "night")!
      const frames = nodes.filter((n) => n.kind === "frame" && String(n.props?.key).startsWith("team-awake-rail:") && n.props?.pin)
      const sleeping = frames.filter((n) => n.props.opacity === 0.55)
      const named = sleeping.filter((n) => collect(n).some((c) => c.props?.key === "name"))
      const cols = new Set(sleeping.map((n) => Number(n.props.pin.left))).size
      const rows = new Set(sleeping.map((n) => Number(n.props.pin.top))).size
      const card = nodes.find((n) => n.props?.key === "sleep-rail-card")!
      return {
        stageW: Number(stage.props.w),
        cardLeft: Number(card.props.pin.left),
        cardW: Number(card.props.w),
        nightLeft: Number(night.props.pin.left),
        nightW: Number(night.props.w),
        sleeping,
        named,
        cols,
        rows,
        cellW: Number(sleeping[0]?.props.w),
      }
    }
    // 宽裕（520）：休眠 ≤6 → 2 列带名字，卡片宽 = 2*cellW + gap(7) + 2*pad(8)，标题在卡片内。
    for (const count of [1, 6]) {
      const m = measure(count, 520)
      expect(m.cols).toBe(Math.min(2, count))
      expect(m.named).toHaveLength(count)
      expect(m.nightW).toBe(2 * m.cellW + 7)
      expect(m.cardW).toBe(m.nightW + 16)
      expect(m.cardLeft + m.cardW).toBe(m.stageW - 4)
      expect(m.cardW).toBeLessThan(m.stageW * 0.42)
    }
    // 宽裕（520）：休眠 7/13/16/20 → 4 列头像-only，卡片宽 = 4*(mini+6) + 3*7 + 2*8。
    for (const count of [7, 13, 16, 20]) {
      const m = measure(count, 520)
      expect(m.cols).toBe(4)
      expect(m.named).toHaveLength(0)
      expect(m.cellW).toBe(28)
      expect(m.cardW).toBe(4 * 28 + 3 * 7 + 2 * 8)
      expect(m.rows).toBe(Math.ceil(count / 4))
      expect(m.cardLeft + m.cardW).toBe(m.stageW - 4)
      expect(m.cardW).toBeLessThan(m.stageW * 0.42)
      for (const frame of m.sleeping) {
        expect(String(frame.props.help || "")).toContain(String(frame.props.label))
      }
    }
    // 窄栏（280，舞台 236）：放不下 2 列带名字/4 列，回落 3 列头像-only，卡片宽 = 3*28 + 2*7 + 16。
    for (const count of [6, 7, 13, 16]) {
      const m = measure(count, 280)
      expect(m.stageW).toBe(236)
      expect(m.cols).toBe(3)
      expect(m.named).toHaveLength(0)
      expect(m.cellW).toBe(28)
      expect(m.cardW).toBe(3 * 28 + 2 * 7 + 2 * 8)
      expect(m.rows).toBe(Math.ceil(count / 3))
      expect(m.cardLeft + m.cardW).toBe(m.stageW - 4)
      expect(m.cardLeft - 8).toBeGreaterThanOrEqual(110)
    }
    // 宽度边界：320（舞台 276）2 列名字放不下 → 3 列头像-only；卡片内边距加大后 380（舞台 356）→ 2 列带名字。
    const at320 = measure(6, 320)
    expect(at320.stageW).toBe(276)
    expect(at320.cols).toBe(3)
    expect(at320.named).toHaveLength(0)
    expect(at320.cardLeft - 8).toBeGreaterThanOrEqual(140)
    const at360 = measure(6, 360)
    expect(at360.stageW).toBe(316)
    expect(at360.cols).toBe(3)
    expect(at360.named).toHaveLength(0)
    const at380 = measure(6, 380)
    expect(at380.stageW).toBe(336)
    expect(at380.cols).toBe(2)
    expect(at380.named).toHaveLength(6)
    expect(at380.nightW).toBe(2 * at380.cellW + 7)
    expect(at380.cardLeft - 8).toBeGreaterThanOrEqual(160)
  })

  test("派发动效徽标：带 pin 的容器与 ui.image 均不携带 loop，loop 仅下移到 in-flow 图标/文字", () => {
    const team = cardTeam({
      rootSessionID: "ses_fx",
      members: [{ id: "m-fx", role: "backend", sessionID: "ses_fx", status: "running", createdAt: 10 }],
    })
    const sidebar = model.normalizeSidebarSettings({})
    const faces = model.buildTeamFaces([team], sidebar, null)
    const env = layouts.createSidebarEnv({
      sidebar,
      preview: false,
      staticFaces: false,
      fxOf: (sessionID: string | null | undefined) =>
        sessionID === "ses_fx" ? { elapsed: 0.2, label: "已派发任务", kind: "dispatch" } : null,
    })
    const { view } = previewView()
    const rendered = layouts.faceTile(view, env, faces[0], 48, [faces[0].id], false, false)
    const nodes = collect(rendered)
    const fx = nodes.find((n) => n.props?.key === "fx")
    expect(fx).toBeTruthy()
    expect(fx?.props?.pin).toBeTruthy()
    expect(fx?.props?.loop).toBeUndefined()
    expect(fx?.children?.some((child: any) => child?.props?.loop)).toBe(true)
    for (const node of nodes) {
      if (node.props?.loop) {
        expect(node.props?.pin).toBeUndefined()
        expect(node.kind).not.toBe("image")
      }
    }
    for (const node of nodes) {
      if (node.kind === "image") expect(node.props?.loop).toBeUndefined()
    }
  })

  test("侧栏不引入 JS 定时器/帧循环，导出名保持不变", () => {
    const source = readFileSync(new URL("../gui/sidebar.ts", import.meta.url), "utf8")
    expect(source).not.toMatch(/setInterval|setTimeout|requestAnimationFrame/)
    expect(typeof sidebarUI.renderMemberFlowCard).toBe("function")
    expect(typeof sidebarUI.renderMemberAvatarWall).toBe("function")
  })
})

describe("成员头像墙 12 种布局：name-aware 网格与布局语义", () => {
  const ROLES = ["architect", "backend", "review", "frontend", "test", "docs", "builder"]
  const STATUSES = ["running", "done", "blocked", "idle"]

  function matrixTeam(count: number, overrides: Record<string, any> = {}) {
    return {
      id: "team-matrix",
      rootSessionID: "ses_matrix_root",
      title: "布局矩阵团队",
      status: "active",
      planStatus: "approved",
      revision: 3,
      updatedAt: 1000,
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-${index}`,
        role: ROLES[index % ROLES.length],
        sessionID: `ses_m_${index}`,
        status: STATUSES[index % STATUSES.length],
        taskID: `task-${index}`,
        createdAt: 10 + index,
      })),
      tasks: [],
      activity: [],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
      ...overrides,
    }
  }

  function renderWall(team: any, layout: string, stageWidth: number, extra: Record<string, any> = {}) {
    const { view } = previewView()
    // 第三个参数是目标舞台宽度；flowStageWidth 默认左右内边距为 24，因此面板宽度传 stageWidth + 24。
    const root = sidebarUI.renderMemberAvatarWall(view, {
      team,
      sidebar: model.normalizeSidebarSettings({ layout, size: "medium", ...(extra.sidebar ?? {}) }),
      memberAvatars: null,
      width: stageWidth + 24,
      layoutAware: true,
      ...(extra.props ?? {}),
    }) as Node
    const nodes = collect(root)
    const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
    const frames = nodes.filter(
      (n) =>
        n.kind === "frame" &&
        typeof n.props?.key === "string" &&
        n.props.key.startsWith(team.id + ":") &&
        n.props?.pin &&
        typeof n.props.pin.left === "number" &&
        typeof n.props.pin.top === "number",
    )
    return { root, nodes, stage, frames }
  }

  function textPx(value: string): number {
    return Math.ceil(Array.from(value).reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) > 0x2e80 ? 10 : 5.8), 0))
  }

  function nameRect(frame: Node) {
    const name = collect(frame).find((n) => n.props?.key === "name")
    if (!name) return null
    const pin = name.props?.pin || {}
    const text = collect(name).find((n) => n.kind === "text")!
    const value = String(text?.value ?? text?.props?.text ?? "")
    const left = frame.props.pin.left + Number(pin.left || 0)
    const right = frame.props.pin.left + frame.props.w - Number(pin.right || 0)
    const top = frame.props.pin.top + Number(pin.top || 0)
    const bottom = frame.props.pin.top + frame.props.h
    return { name, text, value, left, right, top, bottom }
  }

  function rect(frame: Node) {
    return {
      left: frame.props.pin.left,
      top: frame.props.pin.top,
      right: frame.props.pin.left + frame.props.w,
      bottom: frame.props.pin.top + frame.props.h,
    }
  }

  function overlaps(a: { left: number; top: number; right: number; bottom: number }, b: { left: number; top: number; right: number; bottom: number }) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  }

  test("全部 12 布局 × 成员数 1/7/12/20 × 宽度 280/320/360/520：不越界、不重叠、名字要么完整要么隐藏", () => {
    for (const layout of layouts.SIDEBAR_LAYOUT_IDS) {
      for (const count of [1, 7, 12, 20]) {
        for (const width of [280, 320, 360, 520]) {
          const team = matrixTeam(count)
          const { nodes, stage, frames } = renderWall(team, layout, width)
          const stageW = Number(stage.props?.w)
          const stageH = Number(stage.props?.h)
          expect(stageW).toBe(width)
          const needsCount = team.members.filter((member) => member.status === "blocked").length
          const mainCount = count - needsCount
          const pileMainFrames = mainCount > 0 ? 1 + Math.min(5, mainCount - 1) : 0
          const expectedFrames = layout === "pile" ? needsCount + pileMainFrames : count
          expect(frames).toHaveLength(expectedFrames)
          if (layout === "pile" && mainCount - 1 > 5) {
            const more = nodes.find((n) => n.props?.key === "pile-more")
            expect(more).toBeTruthy()
            expect(collect(more!).some((n) => n.kind === "text" && String(n.value ?? "") === `+${mainCount - 1 - 5}`)).toBe(true)
          } else if (layout === "pile") {
            expect(nodes.some((n) => n.props?.key === "pile-more")).toBe(false)
          }

          for (const frame of frames) {
            const box = rect(frame)
            expect(box.left).toBeGreaterThanOrEqual(0)
            expect(box.top).toBeGreaterThanOrEqual(0)
            expect(box.right).toBeLessThanOrEqual(stageW)
            expect(box.bottom).toBeLessThanOrEqual(stageH)
            expect(typeof frame.props.label).toBe("string")
            expect(frame.props.label.length).toBeGreaterThan(0)
            expect(String(frame.props.help || "")).toContain(String(frame.props.label))

            const info = nameRect(frame)
            if (!info) {
              // 头像-only：必须保留全名 tooltip。
              expect(String(frame.props.label)).toBeTruthy()
              continue
            }
            // 名字完整显示：单行、不截断，文字像素宽不超过可用名宽，并带 help 全名。
            expect(info.value).not.toContain("…")
            expect(textPx(info.value)).toBeLessThanOrEqual(info.right - info.left)
            expect(String(info.name.props?.help || "")).toBe(String(frame.props.label))
            expect(String(info.text.props?.help || "")).toBe(String(frame.props.label))
            expect(frame.props.w).toBeGreaterThanOrEqual(56)
            expect(info.left).toBeGreaterThanOrEqual(box.left)
            expect(info.right).toBeLessThanOrEqual(box.right)
            expect(info.top).toBeGreaterThanOrEqual(box.top)
            expect(info.bottom).toBeLessThanOrEqual(box.bottom)
            expect(info.left).toBeGreaterThanOrEqual(0)
            expect(info.right).toBeLessThanOrEqual(stageW)
            expect(info.top).toBeGreaterThanOrEqual(0)
            expect(info.bottom).toBeLessThanOrEqual(stageH)
          }

          // 成员 cell 两两不重叠（pile 重叠堆叠语义下仅允许堆叠成员之间有意重叠）。
          const mainKey = `${team.id}:m-0`
          for (let i = 0; i < frames.length; i++) {
            for (let j = i + 1; j < frames.length; j++) {
              const a = frames[i]
              const b = frames[j]
              const asideStack = layout === "pile" && a.props.key !== mainKey && b.props.key !== mainKey
                && !nameRect(a) && !nameRect(b)
              if (asideStack) continue
              expect(overlaps(rect(a), rect(b))).toBe(false)
            }
          }

          // 名字矩形两两不重叠，且不压到其他成员的 cell。
          const named = frames.map((frame) => ({ frame, info: nameRect(frame) })).filter((entry) => entry.info !== null)
          for (let i = 0; i < named.length; i++) {
            for (let j = i + 1; j < named.length; j++) {
              const a = named[i].info!
              const b = named[j].info!
              expect(overlaps(a, b)).toBe(false)
            }
            for (const frame of frames) {
              if (frame === named[i].frame) continue
              expect(overlaps(named[i].info!, rect(frame))).toBe(false)
            }
          }

          // 组标题 / 团队标题 / +N / 休眠标题都在舞台内。
          for (const node of nodes) {
            const key = String(node.props?.key ?? "")
            if (!(key === "night" || key === "team-title-row" || key === "pile-more" || key === "needs-title" || key.startsWith("group:"))) continue
            const pin = node.props?.pin || {}
            expect(Number(pin.left)).toBeGreaterThanOrEqual(0)
            expect(Number(pin.top)).toBeGreaterThanOrEqual(0)
            if (typeof node.props?.w === "number") {
              expect(Number(pin.left) + node.props.w).toBeLessThanOrEqual(stageW)
            }
            const h = typeof node.props?.h === "number" ? node.props.h : 16
            expect(Number(pin.top) + h).toBeLessThanOrEqual(stageH)
          }
        }
      }
    }
  })

  test("grid / dock / chats / names：等大网格、换行不压扁、行结构与最近动态摘要", () => {
    const needsKeys = (team: any) => new Set(
      team.members.filter((member: any) => member.status === "blocked").map((member: any) => `${team.id}:${member.id}`),
    )
    // grid：等大、4 列上限、人多加行；names 开启显示完整名字。
    {
      const team = matrixTeam(12)
      const { frames, stage } = renderWall(team, "grid", 280, { sidebar: { names: { grid: true } } })
      expect(frames).toHaveLength(12)
      const main = frames.filter((f) => !needsKeys(team).has(String(f.props.key)))
      expect(main).toHaveLength(9)
      const sizes = main.map((f) => collect(f).find((n) => n.props?.key === "art")!.props.w)
      expect(new Set(sizes).size).toBe(1)
      expect(sizes[0]).toBeGreaterThanOrEqual(40)
      expect(sizes[0]).toBeLessThanOrEqual(48)
      expect(new Set(main.map((f) => f.props.w)).size).toBe(1)
      expect(new Set(main.map((f) => f.props.pin.top)).size).toBeGreaterThan(1)
      expect(main.every((f) => nameRect(f) !== null)).toBe(true)
      const wideTeam = matrixTeam(20)
      const wide = renderWall(wideTeam, "grid", 520, { sidebar: { names: { grid: true } } })
      const wideMain = wide.frames.filter((f) => !needsKeys(wideTeam).has(String(f.props.key)))
      expect(wideMain).toHaveLength(15)
      // 4 列上限：top 行数 = ceil(15/4) = 4
      expect(new Set(wideMain.map((f) => f.props.pin.top)).size).toBe(4)
      expect(Number(wide.stage.props.h)).toBeGreaterThan(Number(stage.props.h))
    }
    // dock：最小 28px，按列宽自动换行，保留名字，不压扁。
    {
      const team = matrixTeam(12)
      const { frames } = renderWall(team, "dock", 280, { sidebar: { names: { dock: true } } })
      expect(frames).toHaveLength(12)
      const main = frames.filter((f) => !needsKeys(team).has(String(f.props.key)))
      expect(main).toHaveLength(9)
      const sizes = main.map((f) => collect(f).find((n) => n.props?.key === "art")!.props.w)
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(28)
      expect(new Set(main.map((f) => f.props.w)).size).toBe(1)
      expect(new Set(main.map((f) => f.props.pin.top)).size).toBeGreaterThan(1)
      expect(main.every((f) => nameRect(f) !== null)).toBe(true)
    }
    // chats：行布局 = 小头像 + 名字 + 最近动态摘要（活动优先，角色/状态兜底）。
    {
      const team = matrixTeam(7, {
        activity: [{ type: "task.submitted", text: "提交了审查结果", at: 500, sessionID: "ses_m_3" }],
      })
      const { frames } = renderWall(team, "chats", 320)
      expect(frames).toHaveLength(7)
      const main = frames.filter((f) => !needsKeys(team).has(String(f.props.key)))
      expect(main).toHaveLength(5)
      expect(new Set(main.map((f) => f.props.w)).size).toBe(1)
      expect(new Set(main.map((f) => f.props.pin.top)).size).toBe(5)
      for (const frame of main) {
        const summary = collect(frame).find((n) => n.props?.key === "summary")
        const artBox = collect(frame).find((n) => n.props?.key === "art-box")
        expect(summary).toBeTruthy()
        expect(artBox).toBeTruthy()
        // chats 行有 words 时气泡在头像上方（与预览 spokenRow 一致），名称仍在行内不重叠。
        expect(Number(summary!.props?.pin?.top)).toBeLessThan(Number(artBox!.props?.pin?.top))
        expect(summary!.props?.h).toBe(17)
        expect(summary!.props?.fill).toBe("surface-2")
        expect(summary!.props?.border).toBe("border-weak")
        expect(summary!.props?.radius).toBe(6)
        expect(summary!.props?.role).toBeUndefined()
        const summaryText = collect(summary!).find((n) => n.kind === "text")!
        expect(String(summaryText.value ?? "")).not.toBe("")
        expect(summaryText.props?.truncate).toBe(true)
        expect(summaryText.props?.noWrap).toBe(true)
        expect(summaryText.props?.color).toBe("text-strong")
        expect(collect(frame).find((n) => n.props?.key === "name")).toBeTruthy()
      }
      const matched = main.find((f) => f.props.key === `${team.id}:m-3`)!
      expect(collect(matched).find((n) => n.props?.key === "s")?.value).toBe("提交了审查结果")
      const fallback = main.find((f) => f.props.key === `${team.id}:m-1`)!
      const fallbackText = String(collect(fallback).find((n) => n.props?.key === "s")?.value ?? "")
      expect(fallbackText).toContain("后端")
      expect(fallbackText).toContain("已完成")
    }
    // names：紧凑列表，一行一人，18px 小头像 + 名字，纵向增长；列表布局恒显名称。
    {
      const team = matrixTeam(12)
      const { frames } = renderWall(team, "names", 280)
      expect(frames).toHaveLength(12)
      const main = frames.filter((f) => !needsKeys(team).has(String(f.props.key)))
      expect(main).toHaveLength(9)
      expect(new Set(main.map((f) => f.props.pin.top)).size).toBe(9)
      expect(new Set(main.map((f) => f.props.pin.left)).size).toBe(1)
      expect(main.every((f) => collect(f).find((n) => n.props?.key === "art")!.props.w === 18)).toBe(true)
      expect(main.every((f) => nameRect(f) !== null)).toBe(true)
    }
  })

  test("status 分组：进行中（working）与最近（done/idle）两组标题与网格，需要你成员另组", () => {
    const team = matrixTeam(7)
    const { nodes, frames } = renderWall(team, "status", 320)
    const activeLabel = nodes.find((n) => n.props?.key === "group:active")!
    const recentLabel = nodes.find((n) => n.props?.key === "group:recent")!
    expect(activeLabel).toBeTruthy()
    expect(recentLabel).toBeTruthy()
    expect(collect(activeLabel).some((n) => n.kind === "text" && String(n.value ?? "").includes("进行中"))).toBe(true)
    expect(collect(recentLabel).some((n) => n.kind === "text" && String(n.value ?? "").includes("最近"))).toBe(true)
    expect(Number(activeLabel.props.pin.top)).toBeLessThan(Number(recentLabel.props.pin.top))
    expect(frames).toHaveLength(7)
    const needsKeys = new Set(team.members.filter((m) => m.status === "blocked").map((m) => `${team.id}:${m.id}`))
    const main = frames.filter((f) => !needsKeys.has(String(f.props.key)))
    expect(main).toHaveLength(5)
    // 需要你（blocked）成员从主布局分离到 needs 组；主布局 active = running 成员 2 位。
    const activeFrames = main.filter((f) => f.props.pin.top < Number(recentLabel.props.pin.top))
    expect(activeFrames.length).toBe(2)
    expect(main.every((f) => nameRect(f) !== null)).toBe(true)
    expect(nodes.some((n) => n.props?.key === "needs-title")).toBe(true)

    const allDoneTeam = matrixTeam(3, {
      members: Array.from({ length: 3 }, (_, index) => ({
        id: `m-${index}`, role: ROLES[index], sessionID: `ses_d_${index}`, status: "done", createdAt: 10 + index,
      })),
    })
    const doneRender = renderWall(allDoneTeam, "status", 320)
    expect(doneRender.nodes.some((n) => n.props?.key === "group:active")).toBe(false)
    expect(doneRender.nodes.some((n) => n.props?.key === "group:recent")).toBe(true)
  })

  test("awake：休眠右栏 2 列带名字 / 3 列头像-only 切换、>6 强制头像-only、无活跃与无休眠分支", () => {
    // 宽裕且休眠 <= 6：names 开启时 2 列完整名字（休眠 3 位需要 fill 关闭以免被提升）。
    const awakeNamed = { names: { awake: true }, fill: { awake: false } }
    const wideSmallSleep = renderWall(matrixTeam(7), "awake", 520, { sidebar: awakeNamed })
    const wideSleep = wideSmallSleep.frames.filter((f) => f.props.opacity === 0.55)
    expect(wideSleep).toHaveLength(3)
    expect(wideSleep.every((f) => nameRect(f) !== null)).toBe(true)
    expect(new Set(wideSleep.map((f) => f.props.pin.left)).size).toBe(2)
    expect(wideSmallSleep.nodes.some((n) => n.props?.key === "sleep-rail-card")).toBe(true)
    expect(wideSmallSleep.nodes.some((n) => n.props?.key === "night" && collect(n).some((c) => String(c.value ?? "") === "休眠 · 3"))).toBe(true)

    // 窄宽度：3 列头像-only（无名字、保留 tooltip）。
    const narrowSmallSleep = renderWall(matrixTeam(7), "awake", 280, { sidebar: awakeNamed })
    const narrowSleep = narrowSmallSleep.frames.filter((f) => f.props.opacity === 0.55)
    expect(narrowSleep).toHaveLength(3)
    expect(narrowSleep.every((f) => nameRect(f) === null)).toBe(true)
    expect(narrowSleep.every((f) => String(f.props.help || "").includes(String(f.props.label)))).toBe(true)
    expect(new Set(narrowSleep.map((f) => f.props.pin.left)).size).toBe(3)

    // 休眠 > 6：宽裕也切头像-only，并按可用宽度用 4 列控制高度（窄栏回落 3 列）。
    const manySleep = renderWall(matrixTeam(20), "awake", 520, { sidebar: { names: { awake: true } } })
    const manySleepFrames = manySleep.frames.filter((f) => f.props.opacity === 0.55)
    expect(manySleepFrames).toHaveLength(10)
    expect(manySleepFrames.every((f) => nameRect(f) === null)).toBe(true)
    expect(new Set(manySleepFrames.map((f) => f.props.pin.left)).size).toBe(4)
    expect(Number(manySleep.stage.props.h)).toBeGreaterThanOrEqual(Number(wideSmallSleep.stage.props.h))

    // 无休眠：活跃区满宽，无分隔线/休眠标题。
    const allAwake = renderWall(matrixTeam(1), "awake", 320, { sidebar: { names: { awake: true } } })
    expect(allAwake.nodes.some((n) => n.props?.key === "sleep-rail-card" || n.props?.key === "night" || n.props?.key === "awake-divider")).toBe(false)
    expect(allAwake.frames).toHaveLength(1)
    expect(nameRect(allAwake.frames[0])).toBeTruthy()

    // 无活跃且 fill 关闭：整宽休眠弱化卡片，标题在卡片内，名称完整。
    const allDoneTeam = matrixTeam(5, {
      members: Array.from({ length: 5 }, (_, index) => ({
        id: `m-${index}`, role: ROLES[index], sessionID: `ses_z_${index}`, status: "done", createdAt: 10 + index,
      })),
    })
    const allAsleep = renderWall(allDoneTeam, "awake", 320, {
      sidebar: { names: { awake: true }, fill: { awake: false } },
    })
    expect(allAsleep.nodes.some((n) => n.props?.key === "awake-divider")).toBe(false)
    const card = allAsleep.nodes.find((n) => n.props?.key === "sleep-rail-card")!
    expect(card.props).toMatchObject({ fill: "surface-2", border: "border-weak", radius: 10 })
    expect(card.props.pin.left).toBe(4)
    expect(card.props.w).toBe(Number(allAsleep.stage.props.w) - 8)
    const night = allAsleep.nodes.find((n) => n.props?.key === "night")!
    expect(night.props.pin.left).toBe(12)
    expect(night.props.pin.right).toBeUndefined()
    expect(allAsleep.frames).toHaveLength(5)
    expect(allAsleep.frames.every((f) => f.props.opacity === 0.55 && nameRect(f) !== null)).toBe(true)
  })

  test("pile：主成员大头像 + 最多 5 个重叠堆叠 + 剩余「+N」", () => {
    const pileTeam = (count: number) => matrixTeam(count, {
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-${index}`,
        role: ROLES[index % ROLES.length],
        sessionID: `ses_p_${index}`,
        status: index === 0 ? "running" : "done",
        createdAt: 10 + index,
      })),
    })
    const seven = renderWall(pileTeam(7), "pile", 320, { sidebar: { names: { pile: true } } })
    expect(seven.frames).toHaveLength(6)
    const main7 = seven.frames.find((f) => f.props.key === "team-matrix:m-0")!
    expect(nameRect(main7)).toBeTruthy()
    const mainSize = collect(main7).find((n) => n.props?.key === "art")!.props.w
    const stack7 = seven.frames.filter((f) => f !== main7 && nameRect(f) === null)
    expect(stack7).toHaveLength(5)
    for (const frame of stack7) {
      expect(collect(frame).find((n) => n.props?.key === "art")!.props.w).toBeLessThan(mainSize)
      expect(String(frame.props.help || "")).toContain(String(frame.props.label))
    }
    const more7 = seven.nodes.find((n) => n.props?.key === "pile-more")!
    expect(more7).toBeTruthy()
    expect(collect(more7).some((n) => n.kind === "text" && String(n.value ?? "") === "+1")).toBe(true)

    const twenty = renderWall(pileTeam(20), "pile", 320, { sidebar: { names: { pile: true } } })
    expect(twenty.frames).toHaveLength(6)
    const more20 = twenty.nodes.find((n) => n.props?.key === "pile-more")!
    expect(collect(more20).some((n) => n.kind === "text" && String(n.value ?? "") === "+14")).toBe(true)
    // 高度可控：20 人与 7 人高度一致，不随堆叠溢出增长。
    expect(Number(twenty.stage.props.h)).toBe(Number(seven.stage.props.h))

    const three = renderWall(pileTeam(3), "pile", 320)
    expect(three.frames).toHaveLength(3)
    expect(three.nodes.some((n) => n.props?.key === "pile-more")).toBe(false)
  })

  test("starters / recent / spotlight / orbit / teams 布局语义", () => {
    const needsKeys = (team: any) => new Set(
      team.members.filter((member: any) => member.status === "blocked").map((member: any) => `${team.id}:${member.id}`),
    )
    // starters：中间主成员 + 左右各 1 首发 + 其余下方替补网格。
    {
      const team = matrixTeam(7)
      const { frames } = renderWall(team, "starters", 320, { sidebar: { names: { starters: true } } })
      expect(frames).toHaveLength(7)
      const main = frames.find((f) => f.props.key === "team-matrix:m-0")!
      const mainSize = collect(main).find((n) => n.props?.key === "art")!.props.w
      const mainCenter = main.props.pin.left + main.props.w / 2
      expect(mainSize).toBeGreaterThanOrEqual(56)
      expect(Math.abs(mainCenter - 320 / 2)).toBeLessThanOrEqual(20)
      const left = frames.find((f) => f.props.key === "team-matrix:m-1")!
      const right = frames.find((f) => f.props.key === "team-matrix:m-3")!
      expect(left.props.pin.left + left.props.w).toBeLessThanOrEqual(main.props.pin.left)
      expect(right.props.pin.left).toBeGreaterThanOrEqual(main.props.pin.left + main.props.w)
      for (const frame of [left, right]) {
        expect(collect(frame).find((n) => n.props?.key === "art")!.props.w).toBeLessThan(mainSize)
        expect(nameRect(frame)).toBeTruthy()
      }
      const mainRest = frames.filter((f) => !needsKeys(team).has(String(f.props.key)) && f !== main && f !== left && f !== right)
      expect(mainRest).toHaveLength(2)
      for (const sub of mainRest) {
        expect(sub.props.pin.top).toBeGreaterThanOrEqual(main.props.pin.top + main.props.h)
        expect(nameRect(sub)).toBeTruthy()
      }
      const one = renderWall(matrixTeam(1), "starters", 320)
      expect(one.frames).toHaveLength(1)
      expect(Math.abs(one.frames[0].props.pin.left + one.frames[0].props.w / 2 - Number(one.stage.props.w) / 2)).toBeLessThanOrEqual(2)
    }
    // recent：左主 + 右侧最近最多 4 人 + 其余下方网格。
    {
      const team = matrixTeam(7)
      const { frames } = renderWall(team, "recent", 320, { sidebar: { names: { recent: true } } })
      expect(frames).toHaveLength(7)
      const main = frames.find((f) => f.props.key === "team-matrix:m-0")!
      expect(main.props.pin.left).toBeLessThanOrEqual(6)
      const mainSize = collect(main).find((n) => n.props?.key === "art")!.props.w
      const recentKeys = ["m-5", "m-4", "m-3", "m-1"].map((id) => `team-matrix:${id}`)
      const recentFrames = frames.filter((f) => recentKeys.includes(String(f.props.key)))
      expect(recentFrames).toHaveLength(4)
      for (const frame of recentFrames) {
        expect(frame.props.pin.left).toBeGreaterThan(main.props.pin.left + main.props.w)
        expect(collect(frame).find((n) => n.props?.key === "art")!.props.w).toBeLessThan(mainSize)
        expect(nameRect(frame)).toBeTruthy()
      }
      const mainFrames = frames.filter((f) => !needsKeys(team).has(String(f.props.key)))
      expect(mainFrames).toHaveLength(5)
      const nine = matrixTeam(9)
      const nineRender = renderWall(nine, "recent", 320, { sidebar: { names: { recent: true } } })
      const nineMain = nineRender.frames.filter((f) => !needsKeys(nine).has(String(f.props.key)))
      expect(nineMain).toHaveLength(7)
      const nineMainFace = nineMain.find((f) => f.props.key === "team-matrix:m-0")!
      const nineRecent = nineMain.filter((f) => ["team-matrix:m-8", "team-matrix:m-7", "team-matrix:m-5", "team-matrix:m-4"].includes(String(f.props.key)))
      expect(nineRecent).toHaveLength(4)
      const others = nineMain.filter((f) => f !== nineMainFace && !nineRecent.includes(f))
      expect(others).toHaveLength(2)
      const blockBottom = Math.max(
        nineMainFace.props.pin.top + nineMainFace.props.h,
        ...nineRecent.map((f) => f.props.pin.top + f.props.h),
      )
      for (const other of others) {
        expect(other.props.pin.top).toBeGreaterThanOrEqual(blockBottom)
        expect(nameRect(other)).toBeTruthy()
      }
      const one = renderWall(matrixTeam(1), "recent", 320)
      expect(one.frames).toHaveLength(1)
    }
    // spotlight：working 优先，其次主成员；焦点居中大头像，其余 22px 头像-only。
    {
      const team = matrixTeam(7)
      const { frames, stage } = renderWall(team, "spotlight", 320)
      expect(frames).toHaveLength(7)
      const focus = frames.find((f) => f.props.key === "team-matrix:m-0")!
      const focusSize = collect(focus).find((n) => n.props?.key === "art")!.props.w
      expect(focusSize).toBeGreaterThanOrEqual(56)
      expect(Math.abs(focus.props.pin.left + focus.props.w / 2 - Number(stage.props.w) / 2)).toBeLessThanOrEqual(2)
      expect(nameRect(focus)).toBeTruthy()
      const mainOthers = frames.filter((f) => f !== focus && !needsKeys(team).has(String(f.props.key)))
      expect(mainOthers).toHaveLength(4)
      for (const other of mainOthers) {
        expect(collect(other).find((n) => n.props?.key === "art")!.props.w).toBe(22)
        expect(nameRect(other)).toBeNull()
        expect(String(other.props.help || "")).toContain(String(other.props.label))
      }
      expect(new Set(mainOthers.map((f) => f.props.pin.top)).size).toBe(1)
      // 全员非 working 时焦点回退主成员（架构师 m-0）。
      const idleTeam = matrixTeam(4, {
        members: Array.from({ length: 4 }, (_, index) => ({
          id: `m-${index}`, role: ROLES[index], sessionID: `ses_i_${index}`, status: "done", createdAt: 10 + index,
        })),
      })
      const idle = renderWall(idleTeam, "spotlight", 320)
      const idleFocus = idle.frames.find((f) => f.props.key === "team-matrix:m-0")!
      expect(collect(idleFocus).find((n) => n.props?.key === "art")!.props.w).toBeGreaterThanOrEqual(56)
    }
    // orbit：主成员居中 + 最多 6 人椭圆轨道（头像-only）+ 超出进下方小网格。
    {
      const team = matrixTeam(7)
      const seven = renderWall(team, "orbit", 320)
      expect(seven.frames).toHaveLength(7)
      const main = seven.frames.find((f) => f.props.key === "team-matrix:m-0")!
      const mainSize = collect(main).find((n) => n.props?.key === "art")!.props.w
      expect(Math.abs(main.props.pin.left + main.props.w / 2 - Number(seven.stage.props.w) / 2)).toBeLessThanOrEqual(2)
      expect(nameRect(main)).toBeTruthy()
      const ring = seven.frames.filter((f) => f !== main && !needsKeys(team).has(String(f.props.key)))
      expect(ring).toHaveLength(4)
      for (const frame of ring) {
        expect(collect(frame).find((n) => n.props?.key === "art")!.props.w).toBe(22)
        expect(nameRect(frame)).toBeNull()
        expect(String(frame.props.help || "")).toContain(String(frame.props.label))
      }
      const mainCy = main.props.pin.top + main.props.h / 2
      const mainCx = main.props.pin.left + main.props.w / 2
      expect(ring.some((f) => f.props.pin.top + f.props.h / 2 < mainCy)).toBe(true)
      expect(ring.some((f) => f.props.pin.top + f.props.h / 2 > mainCy)).toBe(true)
      expect(ring.some((f) => f.props.pin.left + f.props.w / 2 < mainCx)).toBe(true)
      expect(ring.some((f) => f.props.pin.left + f.props.w / 2 > mainCx)).toBe(true)
      for (const frame of ring) {
        expect(collect(frame).find((n) => n.props?.key === "art")!.props.w).toBeLessThan(mainSize)
      }

      const twelveTeam = matrixTeam(12)
      const twelve = renderWall(twelveTeam, "orbit", 360)
      expect(twelve.frames).toHaveLength(12)
      const ring12 = twelve.frames.filter((f) => nameRect(f) === null)
      expect(ring12).toHaveLength(6)
      const overflow = twelve.frames.filter((f) => nameRect(f) !== null && f.props.key !== "team-matrix:m-0" && !needsKeys(twelveTeam).has(String(f.props.key)))
      expect(overflow).toHaveLength(2)
      const ringBottom = Math.max(...ring12.map((f) => f.props.pin.top + f.props.h))
      for (const frame of overflow) {
        expect(frame.props.pin.top).toBeGreaterThanOrEqual(ringBottom)
        expect(nameRect(frame)).toBeTruthy()
      }

      const twentyTeam = matrixTeam(20)
      const twenty = renderWall(twentyTeam, "orbit", 360)
      const overflow20 = twenty.frames.filter((f) =>
        nameRect(f) !== null && f.props.key !== "team-matrix:m-0" && !needsKeys(twentyTeam).has(String(f.props.key)))
      expect(overflow20).toHaveLength(8)
      expect(new Set(overflow20.map((f) => f.props.pin.top)).size).toBeGreaterThan(1)
    }
    // teams：团队标题行 + 成员 name-aware 网格。
    {
      const { nodes, frames } = renderWall(matrixTeam(7), "teams", 320)
      const title = nodes.find((n) => n.props?.key === "team-title-row")!
      expect(title).toBeTruthy()
      expect(collect(title).some((n) => n.kind === "text" && String(n.value ?? "") === "布局矩阵团队")).toBe(true)
      expect(frames).toHaveLength(7)
      expect(new Set(frames.map((f) => f.props.pin.top)).size).toBeGreaterThan(1)
      expect(frames.every((f) => nameRect(f) !== null)).toBe(true)
    }
  })

  test("旧 cards 值回退为 grid、非法 layout 回退 awake；flowStageWidth 与设置页描述同步", () => {
    expect(sidebarUI.flowStageWidth(304)).toBe(280)
    expect(sidebarUI.flowStageWidth(344)).toBe(320)
    expect(sidebarUI.flowStageWidth(384)).toBe(360)
    expect(sidebarUI.flowStageWidth(544)).toBe(520)
    expect(sidebarUI.flowStageWidth(300, true)).toBe(280)
    expect(sidebarUI.flowStageWidth()).toBe(316)
    expect(sidebarUI.flowStageWidth(100)).toBe(200)
    expect(sidebarUI.flowStageWidth(900)).toBe(876)
    expect(sidebarUI.flowStageWidth(824)).toBe(800)
    expect(sidebarUI.flowStageWidth(1224)).toBe(1200)

    const team = matrixTeam(7)
    const grid = renderWall(team, "grid", 320)
    const awake = renderWall(team, "awake", 320)
    const { view } = previewView()
    const cards = collect(sidebarUI.renderMemberAvatarWall(view, {
      team,
      sidebar: { layout: "cards" },
      memberAvatars: null,
      width: 344,
      layoutAware: true,
    }) as Node)
    expect(JSON.stringify(cards)).toBe(JSON.stringify(grid.nodes))
    expect(model.normalizeSidebarSettings({ layout: "unknown-layout" }).layout).toBe("awake")
    expect(layouts.layoutOf(model.normalizeSidebarSettings({ layout: "unknown-layout" }))[0]).toBe("awake")
    const unknown = collect(sidebarUI.renderMemberAvatarWall(view, {
      team,
      sidebar: { layout: "unknown-layout" },
      memberAvatars: null,
      width: 344,
      layoutAware: true,
    }) as Node)
    expect(JSON.stringify(unknown)).toBe(JSON.stringify(awake.nodes))

    const about = layouts.LAYOUT_ABOUT
    expect(about.awake).toContain("右侧栏")
    expect(about.awake).toContain("弱化卡片")
    expect(about.awake).toContain("8px 内边距")
    expect(about.awake).not.toContain("竖线")
    expect(about.awake).not.toContain("标题横线不超出右栏")
    expect(about.awake).not.toContain("下方")
    expect(about.awake).not.toContain("休眠在下方")
    expect(about.chats).toContain("最近动态")
    expect(about.names).toContain("一行")
    expect(about.status).toContain("进行中")
    expect(about.status).toContain("最近")
    expect(about.grid).toContain("名字宽度")
    expect(about.grid).toContain("4 列上限")
    expect(about.grid).toContain("6–8 列")
    expect(about.dock).toContain("换行")
    expect(about.pile).toContain("堆叠")
    expect(about.pile).toContain("+N")
    expect(about.starters).toContain("两侧")
    expect(about.starters).toContain("替补")
    expect(about.recent).toContain("最多 4")
    expect(about.spotlight).toContain("焦点")
    expect(about.orbit).toContain("椭圆")
    expect(about.teams).toContain("团队标题")

    for (const layout of layouts.SIDEBAR_LAYOUT_IDS) {
      const { view: settingsView } = previewView()
      const tree = settingsUI.renderSidebarSettings(settingsView, {
        sidebar: model.normalizeSidebarSettings({ layout }),
        memberAvatars: null,
        onChangeSidebar: () => {},
      })
      const row = collect(tree).find((n) => n.props?.id === "team.sidebar.layout")
      expect(String(row?.props?.description)).toBe(about[layout])
      const namesRow = collect(tree).find((n) => n.props?.id === "team.sidebar.names")
      if (namesRow) {
        const description = String(namesRow.props?.description ?? "")
        expect(description).toContain("团队面板成员头像")
        expect(description).toContain("列宽不足")
        expect(description).toContain("tooltip")
        expect(description).not.toContain("仅左侧栏")
        expect(description).not.toContain("团队面板头像下方始终显示名称")
      }
    }
  })
})

describe("团队面板成员头像：names / fill / needs / news 设置", () => {
  const ROLES = ["architect", "backend", "review", "frontend", "test", "docs", "builder"]

  function makeTeam(overrides: Record<string, any> = {}) {
    return {
      id: "team-settings",
      rootSessionID: "ses_settings",
      title: "设置验收团队",
      status: "active",
      planStatus: "approved",
      revision: 1,
      updatedAt: 1000,
      members: [],
      tasks: [],
      activity: [],
      messages: [],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
      ...overrides,
    }
  }

  function renderSettingsWall(team: any, sidebar: Record<string, any>, stageWidth = 320, extra: Record<string, any> = {}) {
    const { view } = previewView()
    const root = sidebarUI.renderMemberAvatarWall(view, {
      team,
      sidebar: model.normalizeSidebarSettings(sidebar),
      memberAvatars: null,
      width: stageWidth + 24,
      layoutAware: true,
      ...extra,
    }) as Node
    const nodes = collect(root)
    const stage = nodes.find((n) => n.kind === "frame" && n.props?.key === "face-wall")!
    const frames = nodes.filter(
      (n) =>
        n.kind === "frame" &&
        typeof n.props?.key === "string" &&
        n.props.key.startsWith(team.id + ":") &&
        n.props?.pin &&
        typeof n.props.pin.left === "number" &&
        typeof n.props.pin.top === "number",
    )
    return { root, nodes, stage, frames }
  }

  function nameRowOf(frame: Node) {
    return collect(frame).find((n) => n.props?.key === "name") ?? null
  }

  function summaryTextOf(frame: Node): string | null {
    const row = collect(frame).find((n) => n.props?.key === "summary")
    if (!row) return null
    const text = collect(row).find((n) => n.kind === "text")
    return String(text?.value ?? text?.props?.text ?? "")
  }

  function assertBubbleAboveArt(frame: Node) {
    const summary = collect(frame).find((n) => n.props?.key === "summary")
    const artBox = collect(frame).find((n) => n.props?.key === "art-box")
    const name = nameRowOf(frame)
    expect(summary).toBeTruthy()
    expect(artBox).toBeTruthy()
    const summaryTop = Number(summary!.props?.pin?.top ?? 0)
    const artTop = Number(artBox!.props?.pin?.top ?? 0)
    expect(summaryTop).toBeLessThan(artTop)
    expect(summaryTop + Number(summary!.props?.h ?? 0)).toBeLessThanOrEqual(artTop)
    expect(summary!.props?.h).toBe(17)
    expect(summary!.props?.px).toBe(5)
    expect(summary!.props?.radius).toBe(6)
    expect(summary!.props?.fill).toBe("surface-2")
    expect(summary!.props?.border).toBe("border-weak")
    expect(summary!.props?.role).toBeUndefined()
    expect(summary!.props?.onPress).toBeUndefined()
    const text = collect(summary!).find((n) => n.props?.key === "s")!
    expect(text.props?.size).toBe(10)
    expect(text.props?.color).toBe("text-strong")
    expect(text.props?.noWrap).toBe(true)
    expect(text.props?.truncate).toBe(true)
    if (name) {
      expect(Number(name.props?.pin?.top)).toBeGreaterThan(artTop + Number(artBox!.props?.h))
    }
  }

  function artSizeOf(frame: Node): number {
    return Number(collect(frame).find((n) => n.props?.key === "art")!.props.w)
  }

  function frameRect(frame: Node) {
    return {
      left: Number(frame.props?.pin?.left),
      top: Number(frame.props?.pin?.top),
      right: Number(frame.props?.pin?.left) + Number(frame.props?.w),
      bottom: Number(frame.props?.pin?.top) + Number(frame.props?.h),
    }
  }

  function assertNoOverlapNoOverflow(nodes: Node[], stage: Node, teamId: string, allowPileStackOverlap = false) {
    const width = Number(stage.props?.w)
    const height = Number(stage.props?.h)
    const frames = nodes.filter(
      (n) => n.kind === "frame" && typeof n.props?.key === "string" && n.props.key.startsWith(teamId + ":") && n.props?.pin,
    )
    for (const frame of frames) {
      const box = frameRect(frame)
      expect(box.left).toBeGreaterThanOrEqual(0)
      expect(box.top).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(width)
      expect(box.bottom).toBeLessThanOrEqual(height)
    }
    if (allowPileStackOverlap) return
    for (let i = 0; i < frames.length; i++) {
      for (let j = i + 1; j < frames.length; j++) {
        const a = frameRect(frames[i])
        const b = frameRect(frames[j])
        const overlapX = a.left < b.right && b.left < a.right
        const overlapY = a.top < b.bottom && b.top < a.bottom
        expect(overlapX && overlapY).toBe(false)
      }
    }
  }

  test("names：非列表布局按 sidebar.names[layout] 控制名称显隐并重算尺寸；列表布局恒显", () => {
    const team = makeTeam({
      id: "team-names",
      members: ROLES.map((role, index) => ({
        id: `m-${index}`,
        role,
        sessionID: `ses_names_${index}`,
        status: index % 2 === 0 ? "running" : "done",
        createdAt: 10 + index,
      })),
    })
    const listLayouts = new Set(["chats", "names", "status"])
    for (const layout of layouts.SIDEBAR_LAYOUT_IDS) {
      const base: Record<string, any> = { layout, size: "medium", fill: { awake: false, pile: false } }
      const off = renderSettingsWall(team, { ...base, names: { [layout]: false } }, 520)
      const on = renderSettingsWall(team, { ...base, names: { [layout]: true } }, 520)
      const offNames = off.nodes.filter((n) => n.props?.key === "name")
      const onNames = on.nodes.filter((n) => n.props?.key === "name")
      if (listLayouts.has(layout)) {
        expect(offNames.length).toBeGreaterThan(0)
        expect(onNames.length).toBe(offNames.length)
        expect(JSON.stringify(off.root)).toBe(JSON.stringify(on.root))
      } else {
        expect(offNames).toHaveLength(0)
        expect(onNames.length).toBeGreaterThan(0)
        expect(JSON.stringify(on.root)).not.toBe(JSON.stringify(off.root))
        const maxH = (frames: Node[]) => Math.max(...frames.map((frame) => Number(frame.props?.h)))
        expect(maxH(on.frames)).toBeGreaterThan(maxH(off.frames))
        for (const frame of off.frames) {
          expect(String(frame.props?.label || "").length).toBeGreaterThan(0)
          expect(String(frame.props?.help || "")).toContain(String(frame.props?.label || ""))
        }
      }
      assertNoOverlapNoOverflow(on.nodes, on.stage, team.id, layout === "pile")
      assertNoOverlapNoOverflow(off.nodes, off.stage, team.id, layout === "pile")
    }
  })

  test("fill：awake/pile 在 fill 开启且主位不足 3 时按 faces 顺序提升睡眠成员，关闭保持现状", () => {
    const team = makeTeam({
      id: "team-fill",
      members: [
        { id: "m-run", role: "architect", sessionID: "ses_f_run", status: "running", createdAt: 1 },
        { id: "m-s1", role: "backend", sessionID: "ses_f_s1", status: "done", createdAt: 2 },
        { id: "m-s2", role: "review", sessionID: "ses_f_s2", status: "done", createdAt: 3 },
        { id: "m-s3", role: "frontend", sessionID: "ses_f_s3", status: "done", createdAt: 4 },
        { id: "m-s4", role: "docs", sessionID: "ses_f_s4", status: "done", createdAt: 5 },
      ],
    })
    const byKey = (frames: Node[]) => new Map(frames.map((frame) => [String(frame.props.key), frame]))

    // awake fill=true：活跃 1 < 3，提升 faces 顺序中最靠前的 2 位睡眠成员（仍保持压暗原状态）。
    const awakeOn = renderSettingsWall(team, { layout: "awake", size: "medium", fill: { awake: true }, names: { awake: false } }, 520)
    expect(awakeOn.frames).toHaveLength(5)
    const awakeOnMap = byKey(awakeOn.frames)
    expect(artSizeOf(awakeOnMap.get("team-fill:m-run")!)).toBe(60)
    expect(artSizeOf(awakeOnMap.get("team-fill:m-s1")!)).toBe(60)
    expect(artSizeOf(awakeOnMap.get("team-fill:m-s2")!)).toBe(60)
    expect(artSizeOf(awakeOnMap.get("team-fill:m-s3")!)).toBe(22)
    expect(artSizeOf(awakeOnMap.get("team-fill:m-s4")!)).toBe(22)
    for (const id of ["m-s1", "m-s2", "m-s3", "m-s4"]) {
      expect(awakeOnMap.get(`team-fill:${id}`)!.props.opacity).toBe(0.55)
    }
    expect(awakeOn.nodes.some((n) => n.props?.key === "night" && collect(n).some((c) => String(c.value ?? "") === "休眠 · 2"))).toBe(true)
    expect(new Set(awakeOn.frames.map((f) => f.props.key)).size).toBe(5)
    assertNoOverlapNoOverflow(awakeOn.nodes, awakeOn.stage, team.id)

    // awake fill=false：不提升，4 位睡眠成员全在休眠栏。
    const awakeOff = renderSettingsWall(team, { layout: "awake", size: "medium", fill: { awake: false }, names: { awake: false } }, 520)
    const awakeOffMap = byKey(awakeOff.frames)
    expect(artSizeOf(awakeOffMap.get("team-fill:m-s1")!)).toBe(22)
    expect(artSizeOf(awakeOffMap.get("team-fill:m-s2")!)).toBe(22)
    expect(awakeOff.nodes.some((n) => n.props?.key === "night" && collect(n).some((c) => String(c.value ?? "") === "休眠 · 4"))).toBe(true)

    // 已有 3 个活跃成员时不再提升。
    const threeActive = makeTeam({
      id: "team-fill3",
      members: [
        { id: "a1", role: "architect", sessionID: "ses_a1", status: "running", createdAt: 1 },
        { id: "a2", role: "backend", sessionID: "ses_a2", status: "running", createdAt: 2 },
        { id: "a3", role: "review", sessionID: "ses_a3", status: "running", createdAt: 3 },
        { id: "s1", role: "frontend", sessionID: "ses_s1", status: "done", createdAt: 4 },
        { id: "s2", role: "docs", sessionID: "ses_s2", status: "done", createdAt: 5 },
      ],
    })
    const full = renderSettingsWall(threeActive, { layout: "awake", size: "medium", fill: { awake: true }, names: { awake: false } }, 520)
    expect(full.nodes.some((n) => n.props?.key === "night" && collect(n).some((c) => String(c.value ?? "") === "休眠 · 2"))).toBe(true)
    const fullMap = byKey(full.frames)
    expect(artSizeOf(fullMap.get("team-fill3:a1")!)).toBe(60)
    expect(artSizeOf(fullMap.get("team-fill3:s1")!)).toBe(22)

    // pile fill=false：只有主成员大头像，其余重叠堆叠。
    const pileOff = renderSettingsWall(team, { layout: "pile", size: "medium", fill: { pile: false } }, 320)
    const pileOffMap = byKey(pileOff.frames)
    expect(pileOff.frames).toHaveLength(5)
    expect(artSizeOf(pileOffMap.get("team-fill:m-run")!)).toBe(60)
    expect(artSizeOf(pileOffMap.get("team-fill:m-s1")!)).toBe(36)
    expect(artSizeOf(pileOffMap.get("team-fill:m-s2")!)).toBe(36)
    assertNoOverlapNoOverflow(pileOff.nodes, pileOff.stage, team.id, true)

    // pile fill=true：主成员 + 提升的 2 位睡眠成员进入大头像区，剩余继续堆叠。
    const pileOn = renderSettingsWall(team, { layout: "pile", size: "medium", fill: { pile: true } }, 320)
    const pileOnMap = byKey(pileOn.frames)
    expect(pileOn.frames).toHaveLength(5)
    expect(artSizeOf(pileOnMap.get("team-fill:m-run")!)).toBe(60)
    expect(artSizeOf(pileOnMap.get("team-fill:m-s1")!)).toBe(60)
    expect(artSizeOf(pileOnMap.get("team-fill:m-s2")!)).toBe(60)
    expect(artSizeOf(pileOnMap.get("team-fill:m-s3")!)).toBe(36)
    expect(artSizeOf(pileOnMap.get("team-fill:m-s4")!)).toBe(36)
    expect(pileOnMap.get("team-fill:m-s1")!.props.opacity).toBe(0.55)
    expect(new Set(pileOn.frames.map((f) => f.props.key)).size).toBe(5)
    expect(pileOn.nodes.some((n) => n.props?.key === "pile-more")).toBe(false)
    assertNoOverlapNoOverflow(pileOn.nodes, pileOn.stage, team.id, true)
  })

  test("needs：above/below × small/large × 多个需要你成员，name-aware 换行且从主布局分离", () => {
    const team = makeTeam({
      id: "team-needs",
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_n_arch", status: "running", createdAt: 1 },
        { id: "m-be", role: "backend", sessionID: "ses_n_be", status: "blocked", taskID: "t1", createdAt: 2 },
        { id: "m-re", role: "review", sessionID: "ses_n_re", status: "blocked", taskID: "t2", createdAt: 3 },
        { id: "m-fe", role: "frontend", sessionID: "ses_n_fe", status: "running", createdAt: 4 },
        { id: "m-test", role: "test", sessionID: "ses_n_test", status: "done", createdAt: 5 },
        { id: "m-docs", role: "docs", sessionID: "ses_n_docs", status: "done", createdAt: 6 },
        { id: "m-build", role: "builder", sessionID: "ses_n_build", status: "running", createdAt: 7 },
      ],
      needs: { awaitingPlan: true, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    })
    const needsIds = new Set(["m-arch", "m-be", "m-re"])
    const mainIds = new Set(["m-fe", "m-test", "m-docs", "m-build"])

    for (const place of ["above", "below"] as const) {
      for (const size of ["small", "large"] as const) {
        const rendered = renderSettingsWall(team, {
          layout: "grid",
          size: "medium",
          names: { grid: true },
          needsPlace: place,
          needsSize: size,
          news: "off",
        }, 320)
        expect(rendered.nodes.some((n) => n.props?.key === "needs-title" && collect(n).some((c) => String(c.value ?? "").includes("需要你 · 3")))).toBe(true)
        const needsFrames = rendered.frames.filter((f) => needsIds.has(String(f.props.key).split(":")[1]))
        const mainFrames = rendered.frames.filter((f) => mainIds.has(String(f.props.key).split(":")[1]))
        expect(needsFrames).toHaveLength(3)
        expect(mainFrames).toHaveLength(4)
        for (const frame of needsFrames) {
          expect(artSizeOf(frame)).toBe(size === "small" ? 32 : 60)
          expect(nameRowOf(frame)).toBeTruthy()
        }
        for (const frame of mainFrames) {
          expect(artSizeOf(frame)).toBe(48)
        }
        const needsBottom = Math.max(...needsFrames.map((f) => frameRect(f).bottom))
        const mainTop = Math.min(...mainFrames.map((f) => frameRect(f).top))
        const mainBottom = Math.max(...mainFrames.map((f) => frameRect(f).bottom))
        const needsTop = Math.min(...needsFrames.map((f) => frameRect(f).top))
        const title = rendered.nodes.find((n) => n.props?.key === "needs-title")!
        if (place === "above") {
          expect(Number(title.props?.pin?.top)).toBe(0)
          expect(mainTop).toBeGreaterThan(needsBottom)
        } else {
          expect(needsTop).toBeGreaterThan(mainBottom)
          expect(Number(title.props?.pin?.top)).toBeGreaterThan(mainBottom)
        }
        assertNoOverlapNoOverflow(rendered.nodes, rendered.stage, team.id)
      }
    }

    // small 为基准 2/3（下限 22）；large 与主位大头像一致（40–60）。
    for (const [base, smallSize, largeSize] of [["small", 22, 40], ["medium", 32, 60], ["large", 40, 60]] as const) {
      const small = renderSettingsWall(team, { layout: "grid", size: base, names: { grid: false }, needsSize: "small", news: "off" }, 320)
      expect(small.frames.filter((f) => needsIds.has(String(f.props.key).split(":")[1])).every((f) => artSizeOf(f) === smallSize)).toBe(true)
      const large = renderSettingsWall(team, { layout: "grid", size: base, names: { grid: false }, needsSize: "large", news: "off" }, 320)
      expect(large.frames.filter((f) => needsIds.has(String(f.props.key).split(":")[1])).every((f) => artSizeOf(f) === largeSize)).toBe(true)
    }

    // names 关闭时“需要你”组内也不显示名称，但保留完整 help/label。
    const namesOff = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: false }, needsSize: "small", news: "off" }, 320)
    for (const frame of namesOff.frames) {
      expect(nameRowOf(frame)).toBeNull()
      expect(String(frame.props?.help || "")).toContain(String(frame.props?.label || ""))
    }

    // 多个需要你成员在窄宽度下自动换行，不重叠不溢出。
    const manyNeeds = makeTeam({
      id: "team-many-needs",
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_mn_arch", status: "running", createdAt: 1 },
        { id: "m-builder", role: "builder", sessionID: "ses_mn_builder", status: "running", createdAt: 2 },
        { id: "m-be", role: "backend", sessionID: "ses_mn_be", status: "blocked", createdAt: 3 },
        { id: "m-fe", role: "frontend", sessionID: "ses_mn_fe", status: "blocked", createdAt: 4 },
        { id: "m-test", role: "test", sessionID: "ses_mn_test", status: "blocked", createdAt: 5 },
        { id: "m-docs", role: "docs", sessionID: "ses_mn_docs", status: "blocked", createdAt: 6 },
        { id: "m-re", role: "review", sessionID: "ses_mn_re", status: "blocked", createdAt: 7 },
      ],
    })
    const wrapped = renderSettingsWall(manyNeeds, {
      layout: "grid",
      size: "medium",
      names: { grid: true },
      needsPlace: "above",
      needsSize: "large",
      news: "off",
    }, 220)
    const mainKeys = new Set(["team-many-needs:m-arch", "team-many-needs:m-builder"])
    const needsWrapped = wrapped.frames.filter((f) => !mainKeys.has(String(f.props.key)))
    expect(needsWrapped).toHaveLength(5)
    expect(new Set(needsWrapped.map((f) => f.props.pin.top)).size).toBeGreaterThan(1)
    assertNoOverlapNoOverflow(wrapped.nodes, wrapped.stage, manyNeeds.id)
  })

  test("实际头像墙需要你成员名称下方显示状态文字（waiting 黄色「需要你」/ blocked 红色「已阻塞」），几何不重叠不越界", () => {
    const team = makeTeam({
      id: "team-needs-status",
      members: [
        { id: "m-wait", role: "architect", sessionID: "ses_ns_wait", status: "running", createdAt: 1 },
        { id: "m-block", role: "backend", sessionID: "ses_ns_block", status: "blocked", createdAt: 2 },
        { id: "m-run", role: "frontend", sessionID: "ses_ns_run", status: "running", createdAt: 3 },
      ],
      needs: { awaitingPlan: true, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    })
    for (const showNames of [true, false]) {
      for (const place of ["above", "below"] as const) {
        for (const size of ["small", "large"] as const) {
          const rendered = renderSettingsWall(team, {
            layout: "grid",
            size: "medium",
            names: { grid: showNames },
            needsPlace: place,
            needsSize: size,
            news: "off",
          }, 320)
          assertNoOverlapNoOverflow(rendered.nodes, rendered.stage, team.id)
          expect(rendered.nodes.some((n) => n.props?.key === "needs-title" && collect(n).some((c) => String(c.value ?? "") === "需要你 · 2"))).toBe(true)
          const stageW = Number(rendered.stage.props.w)
          const stageH = Number(rendered.stage.props.h)
          for (const [id, expectedText, expectedColor] of [
            ["m-wait", "需要你", "status-warning"],
            ["m-block", "已阻塞", "status-danger"],
          ] as const) {
            const frame = rendered.frames.find((f) => f.props.key === `${team.id}:${id}`)!
            expect(frame).toBeTruthy()
            expect(collect(frame).some((n) => n.props?.key === "needs")).toBe(true)
            const status = collect(frame).find((n) => n.props?.key === "status")
            expect(status).toBeTruthy()
            const statusText = collect(status).find((n) => n.kind === "text")!
            expect(String(statusText.value)).toBe(expectedText)
            expect(statusText.props?.color).toBe(expectedColor)
            expect(statusText.props?.size).toBe(10)
            const statusTop = Number(status!.props?.pin?.top)
            const frameBox = frameRect(frame)
            const statusBottom = frameBox.top + statusTop + 13
            expect(statusTop).toBeGreaterThanOrEqual(0)
            expect(statusBottom).toBeLessThanOrEqual(frameBox.bottom)
            expect(statusBottom).toBeLessThanOrEqual(stageH)
            expect(frameBox.left).toBeGreaterThanOrEqual(0)
            expect(frameBox.right).toBeLessThanOrEqual(stageW)
            const artBox = collect(frame).find((n) => n.props?.key === "art-box")!
            expect(statusTop).toBeGreaterThanOrEqual(Number(artBox.props?.pin?.top ?? 0) + Number(artBox.props?.h ?? 0))
            const name = nameRowOf(frame)
            if (showNames) {
              expect(name).toBeTruthy()
              expect(statusTop).toBeGreaterThan(Number(name!.props?.pin?.top ?? 0))
            } else {
              expect(name).toBeNull()
            }
          }
          const runFrame = rendered.frames.find((f) => f.props.key === `${team.id}:m-run`)!
          expect(collect(runFrame).some((n) => n.props?.key === "status")).toBe(false)
        }
      }
    }
  })

  test("news：消息优先 / 动态按 taskID / 任务兜底；words/icon/off、窄列降级与需要你隐藏", () => {
    const longMessage = "任务 t1 已完成接口实现并等待审查，这条消息比较长需要被截断到四十个字左右以便测试摘要截断逻辑是否正确"
    const team = makeTeam({
      id: "team-news",
      members: [
        { id: "m-arch", role: "architect", sessionID: "ses_nw_arch", status: "running", createdAt: 1 },
        { id: "m-backend", role: "backend", sessionID: "ses_nw_be", taskID: "t1", phase: "work", status: "running", createdAt: 2 },
        { id: "m-docs", role: "docs", sessionID: "ses_nw_docs", taskID: "t3", phase: "work", status: "running", createdAt: 3 },
        { id: "m-test", role: "test", sessionID: "ses_nw_test", taskID: "t4", phase: "review", status: "running", createdAt: 4 },
        { id: "m-builder", role: "builder", sessionID: "ses_nw_builder", taskID: "t5", status: "running", createdAt: 5 },
        { id: "m-frontend", role: "frontend", sessionID: "ses_nw_fe", taskID: "t6", status: "running", createdAt: 6 },
        { id: "m-review", role: "review", sessionID: "ses_nw_re", taskID: "t7", phase: "review", status: "blocked", createdAt: 7 },
      ],
      tasks: [
        { id: "t1", title: "接口", status: "in_progress" },
        { id: "t3", title: "文档", status: "in_progress" },
        { id: "t4", title: "测试", status: "review" },
        { id: "t5", title: "构建", status: "rework", reworkCount: 2 },
        { id: "t6", title: "前端", status: "done" },
        { id: "t7", title: "审查", status: "review" },
      ],
      messages: [
        { id: "msg1", fromRole: "backend", toRole: "lead", fromTaskID: "t1", text: longMessage, createdAt: 200 },
        { id: "msg2", fromRole: "lead", toRole: "review", fromTaskID: "t7", toTaskID: "t7", text: "请优先审查这个任务", createdAt: 300 },
      ],
      activity: [
        { type: "task.submitted", taskID: "t1", text: "任务 t1 这是一条较旧的动态", at: 100 },
        { type: "task.submitted", taskID: "t3", text: "任务 t3 补充了文档说明", at: 500 },
      ],
    })
    const expectedLong = sidebarUI.cleanMemberNewsText(longMessage)
    expect(expectedLong.length).toBeLessThanOrEqual(41)
    expect(expectedLong.endsWith("…")).toBe(true)
    expect(expectedLong.startsWith("已完成接口实现")).toBe(true)
    expect(sidebarUI.cleanMemberNewsText("任务 t1 提交结果")).toBe("提交结果")
    expect(sidebarUI.cleanMemberNewsText("任务审查通过")).toBe("任务审查通过")

    const faces = model.buildTeamFaces([team as any], model.normalizeSidebarSettings({ layout: "grid" }), null)
    const faceOf = (id: string) => faces.find((f) => f.id === `${team.id}:${id}`)!
    expect(sidebarUI.memberNewsText({ ...faceOf("m-backend"), state: "blocked" }, team as any)).toBeNull()
    expect(sidebarUI.memberNewsText(faceOf("m-backend"), team as any)).toBe(expectedLong)
    expect(sidebarUI.memberNewsText(faceOf("m-docs"), team as any)).toBe("补充了文档说明")
    expect(sidebarUI.memberNewsText(faceOf("m-test"), team as any)).toBe("审查中 · 等待审查")
    expect(sidebarUI.memberNewsText(faceOf("m-builder"), team as any)).toBe("返工第 2 次")
    expect(sidebarUI.memberNewsText(faceOf("m-frontend"), team as any)).toBe("已完成")
    expect(sidebarUI.memberNewsText(faceOf("m-arch"), team as any)).toBeNull()

    // words：头像上方圆角气泡单行 10px 摘要（truncate + help），名称仍在头像下方，格高包含 +19px 气泡带。
    const words = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: true }, news: "words", needsPlace: "above", needsSize: "small" }, 520)
    const wordsMap = new Map(words.frames.map((f) => [String(f.props.key), f]))
    const backend = wordsMap.get("team-news:m-backend")!
    expect(summaryTextOf(backend)).toBe(expectedLong)
    assertBubbleAboveArt(backend)
    const summaryText = collect(backend).find((n) => n.props?.key === "summary")!
    const summaryChild = collect(summaryText).find((n) => n.kind === "text")!
    expect(summaryChild.props?.truncate).toBe(true)
    expect(summaryChild.props?.noWrap).toBe(true)
    expect(summaryChild.props?.help).toBe(expectedLong)
    expect(summaryChild.props?.size).toBe(10)
    for (const id of ["m-docs", "m-test", "m-builder", "m-frontend"]) {
      assertBubbleAboveArt(wordsMap.get(`team-news:${id}`)!)
    }
    expect(summaryTextOf(wordsMap.get("team-news:m-docs")!)).toBe("补充了文档说明")
    expect(summaryTextOf(wordsMap.get("team-news:m-test")!)).toBe("审查中 · 等待审查")
    expect(summaryTextOf(wordsMap.get("team-news:m-builder")!)).toBe("返工第 2 次")
    expect(summaryTextOf(wordsMap.get("team-news:m-frontend")!)).toBe("已完成")
    expect(summaryTextOf(wordsMap.get("team-news:m-arch")!)).toBeNull()
    // 需要你成员不显示摘要或图标。
    const review = wordsMap.get("team-news:m-review")!
    expect(summaryTextOf(review)).toBeNull()
    expect(collect(review).some((n) => n.props?.key === "news")).toBe(false)
    assertNoOverlapNoOverflow(words.nodes, words.stage, team.id)

    // icon：仅头像左上角成员色圆形 speech-bubble 角标 + help，不占布局空间、不加高。
    const icon = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: true }, news: "icon" }, 520)
    const iconMap = new Map(icon.frames.map((f) => [String(f.props.key), f]))
    const iconBackend = iconMap.get("team-news:m-backend")!
    expect(summaryTextOf(iconBackend)).toBeNull()
    const badge = collect(iconBackend).find((n) => n.props?.key === "news")!
    expect(badge).toBeTruthy()
    const backendFace = model.buildTeamFaces([team], model.normalizeSidebarSettings({ layout: "grid", news: "icon" }), null)
      .find((face) => face.id === "team-news:m-backend")!
    expect(badge.props?.fill).toBe(backendFace.color)
    expect(badge.props?.pin).toEqual({ top: 0, left: 0 })
    expect(badge.props?.help).toBe(expectedLong)
    expect(Number(badge.props?.radius) * 2).toBe(Number(badge.props?.w))
    expect(collect(badge).some((n) => n.kind === "icon" && n.value === "speech-bubble")).toBe(true)
    expect(collect(iconMap.get("team-news:m-review")!).some((n) => n.props?.key === "news")).toBe(false)
    const off = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: true }, news: "off" }, 520)
    const offMap = new Map(off.frames.map((f) => [String(f.props.key), f]))
    expect(Number(icon.stage.props?.h)).toBe(Number(off.stage.props?.h))
    expect(Number(iconBackend.props?.h)).toBe(Number(offMap.get("team-news:m-backend")!.props?.h))
    expect(Number(words.stage.props?.h)).toBeGreaterThan(Number(off.stage.props?.h))
    expect(Number(backend.props?.h)).toBe(Number(offMap.get("team-news:m-backend")!.props?.h) + 19)
    // off：不显示任何摘要/图标。
    for (const frame of off.frames) {
      expect(summaryTextOf(frame)).toBeNull()
      expect(collect(frame).some((n) => n.props?.key === "news")).toBe(false)
    }

    // names 隐藏时 words 气泡仍在头像上方，并计入格高。
    const noNames = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: false }, news: "words" }, 520)
    const noNamesBackend = noNames.frames.find((f) => f.props.key === "team-news:m-backend")!
    expect(nameRowOf(noNamesBackend)).toBeNull()
    expect(summaryTextOf(noNamesBackend)).toBe(expectedLong)
    assertBubbleAboveArt(noNamesBackend)
    expect(Number(noNamesBackend.props?.h)).toBe(48 + 8 + 19)

    // 窄列（cellW < 72）words 降级为图标。
    const narrow = renderSettingsWall(team, { layout: "grid", size: "medium", names: { grid: false }, news: "words" }, 200)
    const narrowBackend = narrow.frames.find((f) => f.props.key === "team-news:m-backend")!
    expect(summaryTextOf(narrowBackend)).toBeNull()
    const narrowBadge = collect(narrowBackend).find((n) => n.props?.key === "news")!
    expect(narrowBadge).toBeTruthy()
    expect(narrowBadge.props?.help).toBe(expectedLong)
    assertNoOverlapNoOverflow(narrow.nodes, narrow.stage, team.id)

    // 头像过小（22px spotlight 非焦点成员）words 降级为图标；焦点大头像仍显示 words。
    const spotlightTeam = makeTeam({
      ...team,
      id: "team-spot",
      members: team.members.map((m: any) => (m.id === "m-arch" ? { ...m, status: "done" } : m)),
    })
    const spotlight = renderSettingsWall(spotlightTeam, {
      layout: "spotlight",
      size: "medium",
      names: { spotlight: true },
      news: "words",
    }, 520)
    const spotMap = new Map(spotlight.frames.map((f) => [String(f.props.key), f]))
    const spotFocus = spotMap.get("team-spot:m-backend")!
    expect(summaryTextOf(spotFocus)).toBe(expectedLong)
    const spotSmall = spotMap.get("team-spot:m-docs")!
    expect(artSizeOf(spotSmall)).toBe(22)
    expect(summaryTextOf(spotSmall)).toBeNull()
    expect(collect(spotSmall).find((n) => n.props?.key === "news")?.props?.help).toBe("补充了文档说明")

    // icon 角标与同角色序号徽标（右下角）不重叠。
    const badgeTeam = makeTeam({
      id: "team-badge",
      members: [
        { id: "b1", role: "backend", sessionID: "ses_b1", taskID: "t1", status: "running", createdAt: 1 },
        { id: "b2", role: "backend", sessionID: "ses_b2", taskID: "t2", status: "running", createdAt: 2 },
      ],
      messages: [{ id: "m", fromRole: "backend", toRole: "lead", fromTaskID: "t1", text: "接口已完成", createdAt: 1 }],
    })
    const badgeWall = renderSettingsWall(badgeTeam, { layout: "grid", size: "medium", names: { grid: true }, news: "icon" }, 320)
    const badgeFrame = badgeWall.frames.find((f) => f.props.key === "team-badge:b1")!
    const roleNo = collect(badgeFrame).find((n) => n.props?.key === "roleNo")!
    const newsBadge = collect(badgeFrame).find((n) => n.props?.key === "news")!
    expect(roleNo).toBeTruthy()
    expect(newsBadge).toBeTruthy()
    const artBox = collect(badgeFrame).find((n) => n.props?.key === "art-box")!
    const boxSize = Number(artBox.props?.w)
    const newsLeft = Number(newsBadge.props?.pin?.left ?? 0)
    const newsTop = Number(newsBadge.props?.pin?.top ?? 0)
    const newsSide = Number(newsBadge.props?.w)
    const roleW = Number(roleNo.props?.w)
    const roleH = Number(roleNo.props?.h)
    const roleLeft = boxSize - Number(roleNo.props?.pin?.right ?? 0) - roleW
    const roleTop = Number(artBox.props?.h) - Number(roleNo.props?.pin?.bottom ?? 0) - roleH
    const overlaps = newsLeft < roleLeft + roleW && roleLeft < newsLeft + newsSide
      && newsTop < roleTop + roleH && roleTop < newsTop + newsSide
    expect(overlaps).toBe(false)
  })

  test("orbit：开启 names 与 news=words 时主卡片（含名称与摘要行）与轨道成员不重叠不溢出", () => {
    for (const count of [3, 5]) {
      const team = makeTeam({
        id: `team-orbit-${count}`,
        members: Array.from({ length: count }, (_, index) => ({
          id: `m-${index}`,
          role: ROLES[index % ROLES.length],
          sessionID: `ses_orbit_${count}_${index}`,
          taskID: `t-${index}`,
          phase: "work",
          status: index === 0 ? "running" : "done",
          createdAt: 10 + index,
        })),
        tasks: Array.from({ length: count }, (_, index) => ({
          id: `t-${index}`,
          title: `任务 ${index}`,
          status: "review",
        })),
      })
      for (const stageWidth of [280, 320, 360, 520]) {
        const rendered = renderSettingsWall(team, {
          layout: "orbit",
          size: "medium",
          names: { orbit: true },
          news: "words",
        }, stageWidth)
        expect(rendered.frames).toHaveLength(count)
        const main = rendered.frames.find((f) => f.props.key === `${team.id}:m-0`)!
        expect(nameRowOf(main)).toBeTruthy()
        expect(summaryTextOf(main)).toBe("审查中 · 等待审查")
        assertBubbleAboveArt(main)
        expect(Number(main.props?.h)).toBeGreaterThanOrEqual(41 + 24 + 19)
        assertNoOverlapNoOverflow(rendered.nodes, rendered.stage, team.id)
      }
    }
  })

  test("news：有 taskID 的成员只按任务匹配消息，同角色多成员不串消息；无 taskID 时仍按角色匹配", () => {
    const team = makeTeam({
      id: "team-msg-iso",
      members: [
        { id: "lead", role: "architect", sessionID: "ses_iso_lead", status: "running", createdAt: 1 },
        { id: "b1", role: "backend", sessionID: "ses_iso_b1", taskID: "t1", phase: "work", status: "running", createdAt: 2 },
        { id: "b2", role: "backend", sessionID: "ses_iso_b2", taskID: "t2", phase: "work", status: "running", createdAt: 3 },
        { id: "b3", role: "backend", sessionID: "ses_iso_b3", taskID: "t3", phase: "work", status: "running", createdAt: 4 },
        { id: "b4", role: "backend", sessionID: "ses_iso_b4", status: "running", createdAt: 5 },
      ],
      tasks: [
        { id: "t1", title: "任务一", status: "in_progress" },
        { id: "t2", title: "任务二", status: "in_progress" },
        { id: "t3", title: "任务三", status: "done" },
      ],
      messages: [
        { id: "m1", fromRole: "backend", toRole: "lead", fromTaskID: "t1", text: "t1 的消息", createdAt: 10 },
        { id: "m2", fromRole: "lead", toRole: "backend", toTaskID: "t2", text: "t2 的审查意见", createdAt: 20 },
        { id: "m3", fromRole: "lead", toRole: "architect", text: "给架构师的消息", createdAt: 30 },
      ],
    })
    const faces = model.buildTeamFaces([team as any], model.normalizeSidebarSettings({ layout: "orbit" }), null)
    const faceOf = (id: string) => faces.find((f) => f.id === `${team.id}:${id}`)!
    expect(sidebarUI.memberNewsText(faceOf("b1"), team as any)).toBe("t1 的消息")
    expect(sidebarUI.memberNewsText(faceOf("b2"), team as any)).toBe("t2 的审查意见")
    // b3 的 t3 没有消息：回退到任务状态，而不是同角色 b1 的 t1 消息。
    expect(sidebarUI.memberNewsText(faceOf("b3"), team as any)).toBe("已完成")
    expect(sidebarUI.memberNewsText(faceOf("b4"), team as any)).toBe("t2 的审查意见")
    expect(sidebarUI.memberNewsText(faceOf("lead"), team as any)).toBe("给架构师的消息")

    // 渲染层同样隔离：b3 不出现 b1 的消息摘要。
    const rendered = renderSettingsWall(team, {
      layout: "grid",
      size: "medium",
      names: { grid: true },
      news: "words",
    }, 520)
    const map = new Map(rendered.frames.map((f) => [String(f.props.key), f]))
    expect(summaryTextOf(map.get("team-msg-iso:b1")!)).toBe("t1 的消息")
    expect(summaryTextOf(map.get("team-msg-iso:b2")!)).toBe("t2 的审查意见")
    expect(summaryTextOf(map.get("team-msg-iso:b3")!)).toBe("已完成")
    assertNoOverlapNoOverflow(rendered.nodes, rendered.stage, team.id)
  })

  test("words 摘要气泡统一位于头像上方：卡片布局、网格布局、chats 行与混合 words/icon 同行", () => {
    const team = makeTeam({
      id: "team-bubble",
      members: [
        { id: "m-1", role: "architect", sessionID: "ses_b1", taskID: "t1", status: "running", createdAt: 1 },
        { id: "m-2", role: "backend", sessionID: "ses_b2", taskID: "t2", status: "running", createdAt: 2 },
        { id: "m-3", role: "review", sessionID: "ses_b3", status: "done", createdAt: 3 },
        { id: "m-4", role: "docs", sessionID: "ses_b4", status: "idle", createdAt: 4 },
      ],
      tasks: [
        { id: "t1", title: "架构", status: "in_progress" },
        { id: "t2", title: "接口", status: "review" },
      ],
      messages: [
        { id: "msg1", fromRole: "architect", toRole: "lead", fromTaskID: "t1", text: "架构方案已更新", createdAt: 10 },
        { id: "msg2", fromRole: "backend", toRole: "lead", fromTaskID: "t2", text: "接口实现已提交", createdAt: 20 },
      ],
    })
    for (const layout of ["starters", "recent", "spotlight", "grid", "dock", "status", "awake", "teams", "orbit", "pile"]) {
      const rendered = renderSettingsWall(team, { layout, news: "words", names: { [layout]: true } }, 520)
      const withBubble = rendered.frames.filter((f) => summaryTextOf(f) !== null)
      expect(withBubble.length).toBeGreaterThan(0)
      for (const frame of withBubble) assertBubbleAboveArt(frame)
      assertNoOverlapNoOverflow(rendered.nodes, rendered.stage, team.id, layout === "pile")
      for (const summary of collect(rendered.root).filter((n) => n.props?.key === "summary")) {
        expect(summary.props?.role).toBeUndefined()
        expect(summary.props?.onPress).toBeUndefined()
      }
    }
    // chats 行：气泡在头像上方，名称仍在行内，行步进随气泡增高。
    const chats = renderSettingsWall(team, { layout: "chats", news: "words" }, 320)
    const chatWithBubble = chats.frames.filter((f) => summaryTextOf(f) !== null)
    expect(chatWithBubble.length).toBeGreaterThan(0)
    for (const frame of chatWithBubble) {
      const summary = collect(frame).find((n) => n.props?.key === "summary")!
      const artBox = collect(frame).find((n) => n.props?.key === "art-box")!
      expect(Number(summary.props?.pin?.top)).toBeLessThan(Number(artBox.props?.pin?.top))
      expect(summary.props?.h).toBe(17)
      expect(summary.props?.radius).toBe(6)
      expect(summary.props?.role).toBeUndefined()
      expect(collect(frame).find((n) => n.props?.key === "name")).toBeTruthy()
    }
    assertNoOverlapNoOverflow(chats.nodes, chats.stage, team.id)
    // 同一网格内混有 words / icon / 无摘要成员时，同行头像顶部对齐且不越界。
    const mixed = renderSettingsWall(team, { layout: "grid", news: "words", names: { grid: true } }, 520)
    const artTops = mixed.frames.map((frame) =>
      Number(collect(frame).find((n) => n.props?.key === "art-box")!.props?.pin?.top),
    )
    expect(new Set(artTops).size).toBe(1)
    assertNoOverlapNoOverflow(mixed.nodes, mixed.stage, team.id)
  })

  test("消息角标使用成员头像色：不同成员不同 fill，face.color 缺失回退 accent（实际头像墙与设置预览）", () => {
    const team = makeTeam({
      id: "team-news-color",
      members: [
        { id: "m-1", role: "backend", sessionID: "ses_nc_1", status: "done", createdAt: 1 },
        { id: "m-2", role: "frontend", sessionID: "ses_nc_2", status: "done", createdAt: 2 },
      ],
      tasks: [{ id: "t-1", title: "接口", status: "in_progress" }, { id: "t-2", title: "页面", status: "review" }],
      messages: [
        { id: "msg-1", fromRole: "backend", toRole: "lead", text: "接口已提交", createdAt: 10 },
        { id: "msg-2", fromRole: "frontend", toRole: "lead", text: "页面已提交", createdAt: 20 },
      ],
    })
    const memberAvatars = {
      backend: { avatarId: "cat", material: "solid", color: "#ff5533" },
      frontend: { avatarId: "bunny", material: "solid", color: "#22bb99" },
    }
    const sidebar = model.normalizeSidebarSettings({ layout: "grid", news: "icon" })
    const faces = model.buildTeamFaces([team as any], sidebar, memberAvatars)
    const expected = new Map(faces.map((face) => [face.id, face.color]))
    expect(expected.get("team-news-color:m-1")).toBe("#ff5533")
    expect(expected.get("team-news-color:m-2")).toBe("#22bb99")
    const rendered = renderSettingsWall(team, { layout: "grid", news: "icon" }, 320, { memberAvatars })
    const fills: string[] = []
    for (const frame of rendered.frames) {
      const badge = collect(frame).find((n) => n.props?.key === "news")!
      expect(badge).toBeTruthy()
      expect(badge.props.fill).toBe(expected.get(String(frame.props.key)))
      expect(collect(badge).find((n) => n.kind === "icon")?.props?.color).toBe("bg-base")
      fills.push(String(badge.props.fill))
    }
    expect(new Set(fills).size).toBe(2)
    // 设置页预览同样使用成员色（不再固定 accent）：pile 预览角标覆盖不同角色成员
    const { view } = previewView()
    const previewSidebar = model.normalizeSidebarSettings({ layout: "pile", news: "icon" })
    const previewBadges = collect(layouts.renderLayoutPreview(view, previewSidebar, {
      ...memberAvatars,
      test: { avatarId: "star", material: "solid", color: "#3344ff" },
    })).filter((n) => n.props?.key === "news")
    expect(previewBadges.length).toBeGreaterThanOrEqual(2)
    const previewFills = new Set(previewBadges.map((n) => String(n.props.fill)))
    expect(previewFills.has("#ff5533")).toBe(true)
    expect(previewFills.has("#3344ff")).toBe(true)
    expect(previewFills.has("accent")).toBe(false)
    // face.color 缺失时回退 accent（设置预览布局引擎）
    const env = layouts.createSidebarEnv({ sidebar: previewSidebar, preview: true })
    const baseFaces = layouts.previewFaces(previewSidebar).faces
    const craftedBadges = (color: string) => {
      const crafted = baseFaces.map((face: any) => ({
        ...face,
        color,
        previewState: "idle",
        previewNews: "摘要测试",
      }))
      const body = layouts.renderLayoutBody(view, env, crafted as any, {
        layout: "pile", names: false, size: 48, order: [],
      })
      return collect(body).filter((n) => n.props?.key === "news")
    }
    const fallbackBadges = craftedBadges("")
    expect(fallbackBadges.length).toBeGreaterThan(0)
    expect(fallbackBadges.every((n) => n.props.fill === "accent")).toBe(true)
    const coloredBadges = craftedBadges("#abcdef")
    expect(coloredBadges.length).toBeGreaterThan(0)
    expect(coloredBadges.every((n) => n.props.fill === "#abcdef")).toBe(true)
  })

  test("宽屏自适应：800/1200 面板无 520 上限，awake 活跃头像放大、休眠卡片/列数增长，grid 列数 >4 且不越界不重叠", () => {
    const WIDE_ROLES = ["architect", "backend", "review", "frontend", "test", "docs", "builder"]
    const wideTeam = (count: number) => makeTeam({
      id: "team-wide",
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-${index}`,
        role: WIDE_ROLES[index % WIDE_ROLES.length],
        sessionID: `ses_w_${index}`,
        status: index < 3 ? "running" : "done",
        createdAt: 10 + index,
      })),
    })
    const measure = (panel: number, count: number, layout: string, extra: Record<string, any> = {}) => {
      const rendered = renderSettingsWall(wideTeam(count), {
        layout, size: "medium", ...extra,
      }, sidebarUI.flowStageWidth(panel - 20))
      return rendered
    }
    const avatarSize = (frame: Node) => Number(collect(frame).find((n) => n.props?.key === "art")!.props.w)
    for (const panel of [800, 1200]) {
      for (const count of [12, 16]) {
        const expectedStageW = panel - 44
        expect(sidebarUI.flowStageWidth(panel - 20)).toBe(expectedStageW)
        expect(expectedStageW).toBeGreaterThan(520)
        const awake = measure(panel, count, "awake", { names: { awake: true }, fill: { awake: false } })
        expect(Number(awake.stage.props.w)).toBe(expectedStageW)
        const card = awake.nodes.find((n) => n.props?.key === "sleep-rail-card")!
        const cardW = Number(card.props.w)
        expect(cardW / expectedStageW).toBeGreaterThanOrEqual(0.28)
        expect(cardW / expectedStageW).toBeLessThanOrEqual(0.35)
        const asleep = awake.frames.filter((f) => f.props.opacity === 0.55)
        const active = awake.frames.filter((f) => f.props.opacity !== 0.55)
        const sleepCols = new Set(asleep.map((f) => Number(f.props.pin.left))).size
        expect(sleepCols).toBe(panel >= 1200 ? 6 : 5)
        expect(avatarSize(asleep[0])).toBeGreaterThanOrEqual(28)
        const narrow = measure(520, count, "awake", { names: { awake: true }, fill: { awake: false } })
        expect(avatarSize(active[0])).toBeGreaterThan(avatarSize(narrow.frames.find((f) => f.props.opacity !== 0.55)!))
        expect(active.every((f) => Number(f.props.pin.left) + Number(f.props.w) <= Number(card.props.pin.left) - 8)).toBe(true)
        assertNoOverlapNoOverflow(awake.nodes, awake.stage, "team-wide")
        const grid = measure(panel, count, "grid", { names: { grid: true } })
        const firstTop = Number(grid.frames[0].props.pin.top)
        const gridCols = new Set(grid.frames.filter((f) => Number(f.props.pin.top) === firstTop).map((f) => Number(f.props.pin.left))).size
        expect(gridCols).toBeGreaterThan(4)
        assertNoOverlapNoOverflow(grid.nodes, grid.stage, "team-wide")
        for (const layout of ["teams", "dock", "starters", "recent", "orbit"]) {
          const other = measure(panel, count, layout)
          assertNoOverlapNoOverflow(other.nodes, other.stage, "team-wide")
        }
      }
    }
  })
})
