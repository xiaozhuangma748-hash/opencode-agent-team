import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const ROOT = "ses_root"
const DIR = "/qa/activity"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const DEFAULT_ROLES = [
  { id: "architect", label: "架构师", hat: "边界、接口、技术方案与风险" },
  { id: "backend", label: "后端", hat: "服务端逻辑、数据与接口实现" },
  { id: "frontend", label: "前端", hat: "界面、交互与客户端实现" },
  { id: "test", label: "测试/质量", hat: "验证策略、测试与质量门禁" },
  { id: "review", label: "审查与安全", hat: "独立审查、安全与交付把关" },
  { id: "docs", label: "文档", hat: "使用说明、变更记录与交付文档" },
]
const DEFAULT_TEMPLATES = [
  { id: "standard", label: "标准小队", roles: ["architect", "backend", "frontend", "test", "review", "docs"] },
]

const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5))
}

interface GuiHarness {
  changedFires: number
  renderPanel: (props: any) => any
  fireEvent: (payload: any) => void
  wait: () => Promise<void>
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
    tasks: [{ id: "content-plan", title: "内容规划", status: "in_progress", role: "docs" }],
    members: [{ id: "mem1", sessionID: "ses_member_1", role: "docs", status: "idle" }],
    messages: [],
    activity: [],
    metrics: { reworkRounds: 2 },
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
    renderPanel: null as any,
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
          : { ok: true }
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({ Connect: (fn: (event: any) => void) => { eventConnect = fn } }),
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
  const taskMock = { spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) }, wait: () => new Promise(() => {}) }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const panel = panels.find((p) => p.id === "team")
  expect(panel).toBeTruthy()
  const view = {
    Memo: (_key: string, _memoVersion: string, render: () => any) => render(),
    Handler: (fn: () => void) => fn,
  }
  state.renderPanel = (props: any) => panel.render(view, props)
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

const expandSection = (tree: any, title: string) => {
  const hit = byLabel(tree, `${title}，已折叠，点击展开`)[0]
  expect(hit).toBeTruthy()
  hit.props.onPress()
}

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

const groupHead = (tree: any, groupKey: string) => byKey(tree, `activity-group-head:${groupKey}`)

const textsOf = (node: any) => walk(node).filter((n) => n.kind === "text").map((n) => String(n.text ?? ""))

// 与 UI 预览截图同款数据：负责人↔成员 docs 消息、两次审查未通过、退回返工、派发审查与提交结果。
const MESSAGE_MODIFY_FULL = "V1.2 审查仍有 6 项，按下面口径一次改完（V1.3）：1）S1 尺寸改为 800×300 mm（8:3），中心 X=2.525 / Y=1.92；2）平台名称正文统一为「杭州数智殡」；3）补齐待确认清单；4）页脚版本一致；5）讲解要点逐页对应；6）禁用旧信息。以上全部改完后重新提交。"
const REVIEW_FAIL_2 = "已完成独立审查：13 项覆盖、统一口径、禁用旧信息、数据来源/待确认清单、V1.2 五项返工均核实通过，写入范围未越界。但仍 5 项实质性/一致性问题未解决，其中 2 项属于验收标准第 4 条，请逐项修正。"
const MESSAGE_DONE_FULL = "content-plan 已按 5 项审查意见完成 V1.2 返工：① 平台名称正文 4 处统一为“杭州数智殡”（无“杭州市数智殡”残留，来源对照同步）；② 7 页讲解要点已补齐；③ 尺寸材质安装位置与对照表一致；④ 待确认清单单独成页；⑤ 禁用旧信息已全量替换。"
const MESSAGE_REWORK_FULL = "content-plan 审查退回 5 项，请按以下口径返工后重新提交：1）【高】平台名称统一为「杭州数智殡」（与既有 12 号展板、2026 年 7-11 文件一致）；2）补齐缺漏讲解要点；3）统一页脚；4）修正 S1 尺寸；5）删除禁用旧信息。"
const REVIEW_FAIL_1 = "独立核验结果：13 项结构完整（每项含主副标题、正文模块、金句/自检、页脚、讲解要点、尺寸材质安装位置），R1 为 8 组忌语对照、R2 为 10 条“十不准”，但仍有口径与来源一致性问题，需返工。"

const SCREENSHOT_ACTIVITY = [
  { id: "a-rework-1", type: "task.rework", taskID: "content-plan", tone: "warning", at: 1700000000000, text: "任务 content-plan 退回返工（第 1 次）" },
  { id: "a-review-1", type: "task.failed_review", taskID: "content-plan", tone: "danger", at: 1700000060000, text: `任务 content-plan 审查未通过（第 1 次返工）：${REVIEW_FAIL_1}` },
  { id: "a-msg-rework", type: "team.message", taskID: "content-plan", tone: "info", at: 1700000120000, text: `负责人 → 成员 docs（任务 content-plan）：${MESSAGE_REWORK_FULL.slice(0, 80)}` },
  { id: "a-msg-done", type: "team.message", taskID: "content-plan", tone: "info", at: 1700000180000, text: `成员 docs（任务 content-plan） → 负责人：${MESSAGE_DONE_FULL.slice(0, 80)}` },
  { id: "a-submitted", type: "task.submitted", taskID: "content-plan", tone: "success", at: 1700000240000, text: "任务 content-plan 提交结果（2 条证据），进入独立审查" },
  { id: "a-review-dispatch", type: "review.dispatched", taskID: "content-plan", tone: "info", at: 1700000300000, text: "派发独立审查 content-plan 给审查与安全" },
  { id: "a-rework-2", type: "task.rework", taskID: "content-plan", tone: "warning", at: 1700000360000, text: "任务 content-plan 退回返工（第 2 次）" },
  { id: "a-review-2", type: "task.failed_review", taskID: "content-plan", tone: "danger", at: 1700000420000, text: `任务 content-plan 审查未通过（第 2 次返工）：${REVIEW_FAIL_2}` },
  { id: "a-msg-modify", type: "team.message", taskID: "content-plan", tone: "info", at: 1700000480000, text: `负责人 → 成员 docs（任务 content-plan）：${MESSAGE_MODIFY_FULL.slice(0, 80)}` },
]

const SCREENSHOT_MESSAGES = [
  { id: "m1", text: MESSAGE_MODIFY_FULL, fromRole: "lead", toRole: "docs", toTaskID: "content-plan", createdAt: 1700000480000 },
  { id: "m2", text: MESSAGE_DONE_FULL, fromRole: "docs", fromTaskID: "content-plan", toRole: "lead", createdAt: 1700000180000 },
  { id: "m3", text: MESSAGE_REWORK_FULL, fromRole: "lead", toRole: "docs", toTaskID: "content-plan", createdAt: 1700000120000 },
]

const DETAILED_IDS = ["a-msg-modify", "a-review-2", "a-msg-done", "a-msg-rework", "a-review-1"]
const COMPACT_IDS = ["a-rework-2", "a-review-dispatch", "a-submitted", "a-rework-1"]

function renderExpanded(gui: GuiHarness) {
  gui.renderPanel({ sessionId: ROOT })
  let tree = gui.renderPanel({ sessionId: ROOT })
  expandSection(tree, "最近动态")
  tree = gui.renderPanel({ sessionId: ROOT })
  expect(byKey(tree, "activity-body")).toBeTruthy()
  return tree
}

describe("activity-timeline-redesign: 时间线事件排版（OpenCode token）", () => {
  test("截图同款数据：事件全量保留、消息/审查两行摘要与组头任务徽标，例行事件压缩单行", async () => {
    const gui = makeGui(makeTeam({ activity: SCREENSHOT_ACTIVITY, messages: SCREENSHOT_MESSAGES }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = renderExpanded(gui)
    const body = byKey(tree, "activity-body")
    expect(body.props).toMatchObject({ gap: 0, w: "full" })
    expect(byText(tree, "来自任务板与成员会话 · 共 9 条").length).toBe(1)
    // 同 taskID 聚合为单组，组头展示徽标 / 任务标题 / 条数 / 最新时间 / 折叠箭头
    const rows = activityRows(tree)
    expect(rows.length).toBe(SCREENSHOT_ACTIVITY.length)
    expect(rows.map((r: any) => r.props.key)).toEqual([
      "a-msg-modify", "a-review-2", "a-rework-2", "a-review-dispatch",
      "a-submitted", "a-msg-done", "a-msg-rework", "a-review-1", "a-rework-1",
    ])
    const headRow = groupHead(tree, "task:content-plan")
    expect(headRow).toBeTruthy()
    expect(headRow.children[0]).toMatchObject({ kind: "icon", text: "chevron-down" })
    expect(headRow.children[1].props).toMatchObject({ text: "#content-plan", variant: "subtle" })
    expect(byKey(headRow, "activity-group-title:task:content-plan").text).toBe("内容规划")
    expect(byKey(headRow, "activity-group-title:task:content-plan").props.help).toBe("内容规划")
    expect(byKey(headRow, "activity-group-count:task:content-plan").text).toBe("9 条")
    expect(byKey(headRow, "activity-group-time:task:content-plan").text).toMatch(/^\d{2}:\d{2}$/)

    // 分组仍用现有 renderCollapsibleSection，12px gutter 与标题文字 23px 对齐
    const head = byKey(tree, "section-head:activity")
    expect(head.children[1].props).toMatchObject({ size: 12, weight: "medium", color: "text-weak" })
    expect(head.children[2].props).toMatchObject({ size: 11, color: "text-faint" })
    expect(byKey(tree, "section-body:activity").props.px).toBe(5)
    rows.forEach((row: any, index: number) => {
      expect(row.props).toMatchObject({ px: 5, gap: 6, align: "stretch", w: "full" })
      expect(row.props.pt).toBeUndefined()
      expect(row.props.pb).toBeUndefined()
      const gutter = row.children[0]
      expect(gutter.props).toMatchObject({ w: 12, align: "center", shrink: false })
      expect(gutter.children[0].props).toMatchObject({ w: 12, h: 12, align: "center", justify: "center", shrink: false })
      expect(gutter.children[0].children[0].props).toMatchObject({ w: 6, h: 6, radius: 3 })
      expect(row.children[1].props).toMatchObject({
        key: `activity-content:${row.props.key}`, grow: 1, shrink: true, minW: 0, gap: 4, pt: 4, pb: 4,
      })
      const connector = byKey(gutter, `activity-connector:${row.props.key}`)
      const tail = byKey(gutter, `activity-connector-tail:${row.props.key}`)
      if (index < rows.length - 1) {
        expect(connector.props).toMatchObject({ w: 1, fill: "border-weak", grow: 1 })
        expect(tail.props).toMatchObject({ w: 1, h: 3, fill: "border-weak" })
      } else {
        expect(connector).toBeUndefined()
        expect(tail).toBeUndefined()
      }
    })
    // 动态行内不引入白色粗体大标题、彩色大卡片、额外背景卡片或左侧粗色条（组头仅用 12px medium 标题）
    const activityNodes = rows.flatMap((row: any) => walk(row))
    expect(activityNodes.filter((n) => n.props?.weight === "bold").length).toBe(0)
    expect(activityNodes.filter((n) => n.props?.weight === "medium" && n.props?.size === 12).length).toBe(0)
    expect(activityNodes.filter((n) => n.props?.fill === "surface-1" || n.props?.fill === "surface-2").length).toBe(0)
    expect(activityNodes.filter((n) => n.props?.borderWidth === 1 && n.props?.px >= 6).length).toBe(0)

    // 5 条消息/审查类：12px regular 主行 + 11px 元信息 + 2 行正文 + 展开操作
    const expectedHeads: Record<string, [string, string]> = {
      "a-msg-modify": ["负责人 → 成员 docs", ""],
      "a-review-2": ["审查未通过", "第 2 次返工"],
      "a-msg-done": ["成员 docs → 负责人", ""],
      "a-msg-rework": ["负责人 → 成员 docs", ""],
      "a-review-1": ["审查未通过", "第 1 次返工"],
    }
    const expectedBodies: Record<string, string> = {
      "a-msg-modify": MESSAGE_MODIFY_FULL,
      "a-review-2": REVIEW_FAIL_2,
      "a-msg-done": MESSAGE_DONE_FULL,
      "a-msg-rework": MESSAGE_REWORK_FULL,
      "a-review-1": REVIEW_FAIL_1,
    }
    for (const id of DETAILED_IDS) {
      const row = byKey(body, id)
      const headline = byKey(row, `activity-head:${id}`)
      expect(headline.children[0].text).toBe(expectedHeads[id][0])
      expect(headline.children[0].props).toMatchObject({ size: 12, weight: "regular", color: "text-base" })
      if (expectedHeads[id][1]) {
        expect(textsOf(headline)).toContain(expectedHeads[id][1])
      }
      expect(headline.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
      expect(headline.children.at(-1).props).toMatchObject({ size: 11, color: "text-faint", tabular: true })

      const meta = byKey(row, `activity-meta:${id}`)
      expect(walk(meta).filter((n) => n.kind === "badge").length).toBe(0)
      expect(meta.children.filter((n: any) => n.kind === "text").every((n: any) => n.props.size === 11)).toBe(true)

      const bodyText = byKey(row, `activity-body-text:${id}`)
      expect(bodyText.text).toBe(expectedBodies[id])
      expect(bodyText.props).toMatchObject({ size: 12, weight: "regular", color: "text-weak", wrap: true, maxLines: 2 })
      expect(bodyText.text).not.toContain("任务 content-plan")

      const toggle = byKey(row, `activity-toggle:${id}`)
      expect(toggle.props).toMatchObject({ role: "button", cursor: "pointer" })
      expect(toggle.children[0].props).toMatchObject({ size: 11, color: "text-interactive" })
      expect(toggle.children[0].text).toBe(id.startsWith("a-review") ? "展开审查意见" : "展开全文")
    }

    // 元信息状态摘要与克制语义色
    expect(textsOf(byKey(body, "a-msg-modify"))).toContain("要求修改")
    expect(byKey(body, "activity-meta-text:a-msg-modify:1").props.color).toBe("status-warning")
    expect(textsOf(byKey(body, "a-msg-rework"))).toContain("要求返工")
    expect(textsOf(byKey(body, "a-msg-done"))).toContain("V1.2 返工完成")
    expect(byKey(body, "activity-meta-text:a-msg-done:1").props.color).toBe("status-success")
    expect(textsOf(byKey(body, "a-review-2"))).toContain("审查与安全")
    expect(textsOf(byKey(body, "a-review-2"))).toContain("5 项问题待处理")
    expect(byKey(body, "activity-meta-text:a-review-2:1").props.color).toBe("status-danger")
    expect(byKey(body, "a-review-2").children[0].children[0].children[0].props.fill).toBe("status-danger")
    expect(byKey(body, "a-rework-2").children[0].children[0].children[0].props.fill).toBe("status-warning")

    // 4 条例行事件：单行标题 + 11px 说明 + subtle badge + 右侧时间，无正文与展开按钮
    const expectedCompact: Record<string, [string, string]> = {
      "a-rework-2": ["退回返工", "第 2 次"],
      "a-review-dispatch": ["派发独立审查", "→ 审查与安全"],
      "a-submitted": ["提交结果", "2 条证据 · 进入独立审查"],
      "a-rework-1": ["退回返工", "第 1 次"],
    }
    for (const id of COMPACT_IDS) {
      const row = byKey(body, id)
      const compact = byKey(row, `activity-compact:${id}`)
      expect(compact.children[0].text).toBe(expectedCompact[id][0])
      expect(compact.children[0].props).toMatchObject({ size: 12, weight: "regular", color: "text-base" })
      expect(compact.children[1].text).toBe(expectedCompact[id][1])
      expect(compact.children[1].props).toMatchObject({ size: 11, color: "text-weak" })
      expect(walk(compact).filter((n) => n.kind === "badge").length).toBe(0)
      expect(compact.children.at(-1).text).toMatch(/^\d{2}:\d{2}$/)
      expect(compact.children.at(-1).props).toMatchObject({ size: 11, color: "text-faint", tabular: true })
      expect(row.children[1].children.length).toBe(1)
      expect(byKey(row, `activity-body-text:${id}`)).toBeUndefined()
      expect(byKey(row, `activity-toggle:${id}`)).toBeUndefined()
      expect(byKey(row, `activity-meta:${id}`)).toBeUndefined()
    }

    // 全文无 undefined、无重复任务前缀
    const allText = textsOf(body).join("\n")
    expect(allText).not.toContain("undefined")
    expect(allText.match(/任务 content-plan 审查未通过/g)).toBeNull()
    expect(allText.match(/任务 content-plan 退回返工/g)).toBeNull()
  })

  test("点击展开/收起显示完整正文并记忆状态，其它条目与会话互不干扰", async () => {
    const gui = makeGui(makeTeam({ activity: SCREENSHOT_ACTIVITY, messages: SCREENSHOT_MESSAGES }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = renderExpanded(gui)
    const fires = gui.changedFires

    for (const id of DETAILED_IDS) {
      const toggle = byKey(tree, `activity-toggle:${id}`)
      expect(toggle.children[0].text).toMatch(/^展开/)
      toggle.props.onPress()
      tree = gui.renderPanel({ sessionId: ROOT })
      expect(byKey(tree, `activity-toggle:${id}`).children[0].text).toBe("收起")
      expect(byKey(tree, `activity-body-text:${id}`).text).toBe(
        id === "a-msg-modify" ? MESSAGE_MODIFY_FULL
          : id === "a-review-2" ? REVIEW_FAIL_2
          : id === "a-msg-done" ? MESSAGE_DONE_FULL
          : id === "a-msg-rework" ? MESSAGE_REWORK_FULL
          : REVIEW_FAIL_1,
      )
      expect(byKey(tree, `activity-body-text:${id}`).props.maxLines).toBeUndefined()
      // 未点击的其它条目仍折叠
      for (const other of DETAILED_IDS.filter((x) => x !== id)) {
        const hit = byKey(tree, `activity-toggle:${other}`)
        if (hit) expect(hit.children[0].text).not.toBe("收起")
      }
      byKey(tree, `activity-toggle:${id}`).props.onPress()
      tree = gui.renderPanel({ sessionId: ROOT })
      expect(byKey(tree, `activity-toggle:${id}`).children[0].text).toMatch(/^展开/)
      expect(byKey(tree, `activity-body-text:${id}`).props.maxLines).toBe(2)
    }
    expect(gui.changedFires).toBeGreaterThan(fires)

    // 展开状态按 root/session + item key 记忆
    byKey(tree, "activity-toggle:a-msg-modify").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(byKey(tree, "activity-toggle:a-msg-modify").children[0].text).toBe("收起")
    expect(byKey(tree, "activity-body-text:a-msg-modify").text).toBe(MESSAGE_MODIFY_FULL)
    expect(byKey(tree, "activity-toggle:a-review-2").children[0].text).toBe("展开审查意见")

    // 切换会话不串状态
    tree = gui.renderPanel({ sessionId: "ses_other" })
    if (byKey(tree, "activity-toggle:a-msg-modify")) {
      expect(byKey(tree, "activity-toggle:a-msg-modify").children[0].text).toBe("展开全文")
    }
  })

  test("全部 activity.type 兼容：中文括号、双向箭头、无 taskID/无正文、未知类型与终态均不丢事件", async () => {
    const activity = [
      { id: "t1", type: "task.created", text: "动态正文", at: 1700000000000 },
      { id: "t2", type: "team.created", text: "创建团队「QA」· 标准小队 · 并发 4", at: 1700000001000 },
      { id: "t3", type: "plan.proposed", text: "提交计划 r1：6 个任务，等待人类批准", at: 1700000002000 },
      { id: "t4", type: "plan.approved", text: "人类批准了计划，团队开始执行", at: 1700000003000 },
      { id: "t5", type: "plan.rejected", text: "人类退回了计划：任务范围与验收标准不一致，请重提", at: 1700000004000 },
      { id: "t6", type: "task.added", text: "追加任务 content-plan：内容规划（复用同一团队重新激活）", taskID: "content-plan", at: 1700000005000 },
      { id: "t7", type: "task.dispatched", text: "派发任务 content-plan 给文档（内容规划）", taskID: "content-plan", at: 1700000006000 },
      { id: "t8", type: "task.gate", taskID: "content-plan", text: "人类批准高风险任务 content-plan 开始执行", at: 1700000007000 },
      { id: "t9", type: "task.submitted", taskID: "content-plan", text: "任务 content-plan 提交结果（2 条证据），进入独立审查", at: 1700000008000 },
      { id: "t10", type: "review.dispatched", taskID: "content-plan", text: "派发独立审查 content-plan 给审查与安全", at: 1700000009000 },
      { id: "t11", type: "task.passed", taskID: "content-plan", text: "任务 content-plan 独立审查通过（首次通过）", at: 1700000010000 },
      { id: "t12", type: "task.failed_review", taskID: "content-plan", tone: "danger", text: "任务 content-plan 返工次数耗尽并阻塞：连续 3 次未通过", at: 1700000011000 },
    ]
    const gui = makeGui(makeTeam({ activity }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = renderExpanded(gui)
    let body = byKey(tree, "activity-body")
    expect(activityRows(tree).length).toBe(activity.length)
    expect(byText(tree, "来自任务板与成员会话 · 共 12 条").length).toBe(1)

    // 全量事件文本无 undefined、无重复任务前缀
    expect(textsOf(body).join("\n")).not.toContain("undefined")
    expect(textsOf(body).join("\n")).not.toContain("任务 content-plan 审查未通过")
    expect(byKey(body, "activity-compact:t4").children[0].text).toBe("计划已批准")
    expect(byKey(body, "activity-compact:t4").children[1].text).toBe("团队开始执行")
    expect(byKey(body, "activity-compact:t7").children[1].text).toContain("→ 文档 · 内容规划")
    expect(byKey(body, "activity-compact:t10").children[1].text).toBe("→ 审查与安全")
    expect(byKey(body, "activity-head:t12").children[0].text).toBe("审查未通过")
    expect(textsOf(byKey(body, "t12"))).toContain("返工次数耗尽并阻塞")
    expect(textsOf(byKey(body, "t12"))).toContain("返工次数耗尽")
    // 说明性事件折叠展示完整正文
    expect(byKey(body, "activity-body-text:t5").text).toBe("任务范围与验收标准不一致，请重提")
    expect(byKey(body, "activity-body-text:t5").props.maxLines).toBe(2)
    // 无正文、无 taskID 的未知类型回退为单行原文
    expect(byKey(body, "activity-compact:t1").children[0].text).toBe("动态正文")
    expect(byKey(body, "activity-compact:t1").children[1].kind).toBe("box")

    // 第二批：半角括号、-> 箭头、无正文、未知长文本、总数不超过 limit 12
    const edgeActivity = [
      { id: "e1", type: "task.failed_review", taskID: "content-plan", tone: "danger", text: "任务 content-plan 审查未通过(第 2 次返工):发现 3 项一致性问题" },
      { id: "e2", type: "team.message", taskID: "content-plan", text: "负责人 -> 成员 docs(任务 content-plan)：请按要求修改正文" },
      { id: "e3", type: "team.message", text: "" },
      { id: "e4", type: "unknown.long_event", text: "未识别事件类型的长正文".repeat(12) },
      { id: "e5", type: "task.blocked", taskID: "content-plan", tone: "danger", text: "任务 content-plan 阻塞：成员会话已删除，等待人工处理" },
      { id: "e6", type: "team.cancelled", text: "根会话已删除，团队取消" },
      { id: "e7", type: "final.accepted", text: "人类接受最终交付，团队完成" },
    ]
    const edgeGui = makeGui(makeTeam({ activity: edgeActivity }))
    edgeGui.renderPanel({ sessionId: ROOT })
    await edgeGui.wait()
    tree = renderExpanded(edgeGui)
    body = byKey(tree, "activity-body")
    expect(activityRows(tree).length).toBe(edgeActivity.length)
    expect(textsOf(body).join("\n")).not.toContain("undefined")
    expect(textsOf(byKey(body, "e1"))).toContain("第 2 次返工")
    expect(textsOf(byKey(body, "e1"))).toContain("3 项问题待处理")
    expect(byKey(body, "activity-head:e2").children[0].text).toBe("负责人 → 成员 docs")
    expect(byKey(body, "activity-body-text:e2").text).toBe("请按要求修改正文")
    expect(byKey(body, "activity-body-text:e4").text).toBe("未识别事件类型的长正文".repeat(12))
    expect(byKey(body, "activity-toggle:e4").children[0].text).toBe("展开全文")
    expect(byKey(body, "activity-compact:e3").children[0].text).toBe("消息")
    expect(byKey(body, "activity-compact:e6").children[0].text).toBe("取消团队")
    expect(byKey(body, "activity-compact:e7").children[0].text).toBe("接受最终交付")

    // 超过 24 条时仅渲染最近 24 条，事件不丢失在数据层（slice(-limit)）
    const many = makeGui(makeTeam({ activity: Array.from({ length: 30 }, (_, i) => ({ id: `x${i}`, type: "plan.approved", text: "人类批准了计划，团队开始执行", at: 1700000000000 + i })) }))
    many.renderPanel({ sessionId: ROOT })
    await many.wait()
    const manyTree = renderExpanded(many)
    expect(activityRows(manyTree).length).toBe(24)
    expect(activityRows(manyTree)[0].props.key).toBe("x29")
    expect(byText(manyTree, "来自任务板与成员会话 · 共 24 条").length).toBe(1)
  })

  test("engine 真实文案回归：不裁掉冒号前阶段说明、不破坏多任务与句中「任务 <id>」、不重复句首任务前缀", async () => {
    const cases: Array<{
      id: string
      type: string
      taskID?: string
      tone?: string
      text: string
      title?: string
      mustKeep: string[]
    }> = [
      // task.blocked 多种失败阶段：冒号前原因必须保留
      { id: "b-merge-conflict", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 审查通过但合并冲突：主工作区存在未提交改动", title: "任务阻塞", mustKeep: ["审查通过但合并冲突", "主工作区存在未提交改动"] },
      { id: "b-merge-failed", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 审查通过但合并失败：rebase 冲突", title: "任务阻塞", mustKeep: ["审查通过但合并失败", "rebase 冲突"] },
      { id: "b-sandbox", type: "task.blocked", tone: "danger", text: "沙箱不可用，相关任务已阻塞（fail-closed）：sandbox-exec 缺失", title: "任务阻塞", mustKeep: ["沙箱不可用，相关任务已阻塞（fail-closed）：sandbox-exec 缺失"] },
      { id: "b-rework-wt", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 返工准备工作树失败：旧 worktree 残留", title: "任务阻塞", mustKeep: ["返工准备工作树失败", "旧 worktree 残留"] },
      { id: "b-dispatch", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 派发失败：成员会话创建失败", title: "任务阻塞", mustKeep: ["派发失败", "成员会话创建失败"] },
      { id: "b-review-dispatch", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 审查派发失败：审查会话创建失败", title: "任务阻塞", mustKeep: ["审查派发失败", "审查会话创建失败"] },
      { id: "b-review-prompt", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 审查提示失败", title: "任务阻塞", mustKeep: ["审查提示失败"] },
      { id: "b-dispatch-prompt", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 派发后提示失败", title: "任务阻塞", mustKeep: ["派发后提示失败"] },
      { id: "b-member-deleted", type: "task.blocked", taskID: "t1", tone: "danger", text: "任务 t1 阻塞：成员会话已删除", title: "任务阻塞", mustKeep: ["成员会话已删除"] },
      // team.blocked 冒号前阶段说明
      { id: "b-parallel", type: "team.blocked", tone: "danger", text: "并行写入准备失败：git worktree 不可用", title: "团队阻塞", mustKeep: ["并行写入准备失败", "git worktree 不可用"] },
      // 多任务取消：不得按单 taskID 做全局子串删除
      { id: "c-multi", type: "task.cancelled", taskID: "t1", tone: "warning", text: "已取消任务 t1、t2：范围变更需要取消", title: "取消任务", mustKeep: ["已取消任务 t1、t2：范围变更需要取消"] },
      // member.reminder：不得与 #taskID badge 重复句首「任务 t1」
      { id: "r-member", type: "member.reminder", taskID: "t1", tone: "warning", text: "任务 t1 的实现者会话结束但未提交，发送一次提醒", title: "提醒成员提交", mustKeep: ["实现者会话结束但未提交，发送一次提醒"] },
      { id: "r-reviewer", type: "member.reminder", taskID: "t1", tone: "warning", text: "任务 t1 的审查者会话结束但未提交，发送一次提醒", title: "提醒成员提交", mustKeep: ["审查者会话结束但未提交，发送一次提醒"] },
      // task.retried 三种变体：句中「任务 <id>」完整保留，无悬挂空格/虚词
      { id: "rt-conflict", type: "task.retried", taskID: "t1", tone: "warning", text: "人类要求重试合并冲突任务 t1", title: "重试任务", mustKeep: ["重试合并冲突任务 t1"] },
      { id: "rt-review", type: "task.retried", taskID: "t1", tone: "warning", text: "人类要求重新派发任务 t1 的独立审查", title: "重试任务", mustKeep: ["重新派发任务 t1 的独立审查"] },
      { id: "rt-plain", type: "task.retried", taskID: "t1", tone: "warning", text: "人类要求重试任务 t1", title: "重试任务", mustKeep: ["重试任务"] },
      // task.gate / task.reassigned / task.edited：句中的任务短语完整保留
      { id: "g-gate", type: "task.gate", taskID: "t1", tone: "warning", text: "人类批准高风险任务 t1 开始执行", title: "批准高风险任务", mustKeep: ["高风险任务 t1 开始执行"] },
      { id: "ra-role", type: "task.reassigned", taskID: "t1", tone: "warning", text: "改派任务 t1 的角色：docs → backend", title: "重新指派", mustKeep: ["改派任务 t1 的角色：docs → backend"] },
      { id: "ra-owner", type: "task.reassigned", taskID: "t1", tone: "warning", text: "改派任务 t1 实现者：docs → backend（第 2 轮）", title: "重新指派", mustKeep: ["改派任务 t1 实现者：docs → backend（第 2 轮）"] },
      { id: "ra-reviewer", type: "task.reassigned", taskID: "t1", tone: "warning", text: "改派任务 t1 审查者：review → review", title: "重新指派", mustKeep: ["改派任务 t1 审查者：review → review"] },
      { id: "ra-review-role", type: "task.reassigned", taskID: "t1", tone: "warning", text: "任务 t1 更新审查角色：review → review", title: "重新指派", mustKeep: ["更新审查角色：review → review"] },
      { id: "ed-fields", type: "task.edited", taskID: "t1", tone: "warning", text: "已编辑任务 t1 的字段：writeScopes", title: "编辑任务", mustKeep: ["已编辑任务 t1 的字段：writeScopes"] },
      // 其余 engine 真实文案
      { id: "o-plan-reject", type: "plan.rejected", tone: "warning", text: "人类退回了计划：范围与验收标准不一致", title: "计划已退回", mustKeep: ["范围与验收标准不一致"] },
      { id: "o-final-reject", type: "final.rejected", tone: "warning", text: "人类退回了最终交付：缺少证据", title: "退回最终交付", mustKeep: ["缺少证据"] },
      { id: "o-apply-failed", type: "team.apply_failed", tone: "danger", text: "回写主工作区失败：git apply 冲突", title: "主工作区回写失败", mustKeep: ["git apply 冲突"] },
      { id: "o-no-deliverable", type: "team.no_deliverable", tone: "danger", text: "全部任务均已取消，没有可交付的已完成任务；团队进入阻塞，不能提交最终报告", title: "无可交付内容", mustKeep: ["全部任务均已取消", "不能提交最终报告"] },
      { id: "o-team-cancelled", type: "team.cancelled", tone: "danger", text: "根会话已删除，团队取消", title: "取消团队", mustKeep: ["根会话已删除，团队取消"] },
      { id: "o-integration", type: "team.integration_ready", tone: "success", text: "主工作区回写成功，等待负责人集成并提交最终报告", title: "回写完成", mustKeep: ["等待负责人集成并提交最终报告"] },
      { id: "o-lead-nudge", type: "lead.nudged", text: "提醒负责人处理阻塞任务", title: "提醒负责人", mustKeep: ["处理阻塞任务"] },
      { id: "o-task-added", type: "task.added", taskID: "t1", text: "追加任务 t1：回归测试（复用同一团队重新激活）", title: "追加任务", mustKeep: ["回归测试（复用同一团队重新激活）"] },
      { id: "o-task-dispatched", type: "task.dispatched", taskID: "t1", text: "派发任务 t1 给文档（回归测试）", title: "派发任务", mustKeep: ["→ 文档 · 回归测试"] },
      { id: "o-submitted", type: "task.submitted", taskID: "t1", text: "任务 t1 提交结果（2 条证据），进入独立审查", title: "提交结果", mustKeep: ["2 条证据 · 进入独立审查"] },
      { id: "o-passed", type: "task.passed", taskID: "t1", text: "任务 t1 独立审查通过（首次通过）", title: "审查通过", mustKeep: ["首次通过"] },
      { id: "o-rework", type: "task.rework", taskID: "t1", tone: "warning", text: "任务 t1 退回返工（第 2 次）", title: "退回返工", mustKeep: ["第 2 次"] },
      // 数字开头合法 taskID（与 src/engine.ts TASK_ID /^[a-z0-9][a-z0-9_-]{0,31}$/ 一致）
      { id: "n-failed-review", type: "task.failed_review", taskID: "123", tone: "danger", text: "任务 123 审查未通过（第 1 次返工）：审查意见", title: "审查未通过", mustKeep: ["第 1 次返工", "审查意见"] },
      { id: "n-blocked", type: "task.blocked", taskID: "123", tone: "danger", text: "任务 123 阻塞：原因", title: "任务阻塞", mustKeep: ["原因"] },
      { id: "n-dispatch-failed", type: "task.blocked", taskID: "1a", tone: "danger", text: "任务 1a 派发失败：worktree 残留", title: "任务阻塞", mustKeep: ["派发失败", "worktree 残留"] },
      { id: "n-rework", type: "task.rework", taskID: "123", tone: "warning", text: "任务 123 退回返工（第 2 次）", title: "退回返工", mustKeep: ["第 2 次"] },
      { id: "n-submitted", type: "task.submitted", taskID: "123", tone: "success", text: "任务 123 提交结果（2 条证据），进入独立审查", title: "提交结果", mustKeep: ["2 条证据 · 进入独立审查"] },
      { id: "n-review-dispatch", type: "review.dispatched", taskID: "123", text: "派发独立审查 123 给审查与安全", title: "派发独立审查", mustKeep: ["→ 审查与安全"] },
    ]

    const rows = new Map<string, any>()
    for (let start = 0; start < cases.length; start += 10) {
      const batch = cases.slice(start, start + 10)
      const gui = makeGui(makeTeam({
        activity: batch.map((c, i) => ({ id: c.id, type: c.type, taskID: c.taskID, tone: c.tone, at: 1700000000000 + i * 1000, text: c.text })),
      }))
      gui.renderPanel({ sessionId: ROOT })
      await gui.wait()
      const tree = renderExpanded(gui)
      const activity = byKey(tree, "activity-body")
      expect(activityRows(tree).length).toBe(batch.length)
      for (const c of batch) {
        const row = byKey(activity, c.id)
        expect(row).toBeTruthy()
        rows.set(c.id, row)
        const rowText = textsOf(row).join(" ")
        for (const phrase of c.mustKeep) {
          expect(rowText).toContain(phrase)
        }
        expect(rowText).not.toContain("undefined")
        expect(rowText).not.toMatch(/ {2,}/)
        expect(rowText).not.toMatch(/^\s*的|的[：:，,。]/m)
        const head = byKey(row, `activity-head:${c.id}`) || byKey(row, `activity-compact:${c.id}`)
        expect(head.children[0].text).toBe(c.title)
        expect(walk(row).filter((n) => n.kind === "badge").length).toBe(0)
        if (c.taskID) {
          expect(byKey(tree, `activity-group-badge:task:${c.taskID}`).props.text).toBe(`#${c.taskID}`)
        }
      }
    }

    // member.reminder 的句首任务前缀已剥离，仅组头徽标展示 #t1
    const reminder = rows.get("r-member")
    expect(byKey(reminder, "activity-compact:r-member").children[0].text).toBe("提醒成员提交")
    expect(textsOf(reminder).join("\n")).not.toContain("任务 t1")
    expect(textsOf(reminder).join("\n")).not.toContain("的会话")

    // task.blocked 冒号前阶段短语出现在 detail 或正文，完整可展开
    const conflict = rows.get("b-merge-conflict")
    expect(textsOf(byKey(conflict, "activity-head:b-merge-conflict")).join(" ")).toContain("审查通过但合并冲突")
    expect(byKey(conflict, "activity-body-text:b-merge-conflict").text).toBe("主工作区存在未提交改动")
    const sandbox = rows.get("b-sandbox")
    expect(byKey(sandbox, "activity-body-text:b-sandbox").text).toBe("沙箱不可用，相关任务已阻塞（fail-closed）：sandbox-exec 缺失")
    const parallel = rows.get("b-parallel")
    expect(textsOf(byKey(parallel, "activity-head:b-parallel")).join(" ")).toContain("并行写入准备失败")
    expect(byKey(parallel, "activity-body-text:b-parallel").text).toBe("git worktree 不可用")

    // task.retried 纯文本不再渲染裸任务 ID，仅由组头 #taskID 徽标展示
    const plainRetried = byKey(rows.get("rt-plain"), "activity-compact:rt-plain")
    expect(plainRetried.children[0].text).toBe("重试任务")
    expect(plainRetried.children[1].kind).toBe("box")
    expect(plainRetried.children[2].text).toMatch(/^\d{2}:\d{2}$/)
    expect(walk(plainRetried).filter((n) => n.kind === "badge").length).toBe(0)
    expect(textsOf(plainRetried).join(" ")).not.toMatch(/(?:^|\s)t1(?:\s|$)/)

    // 数字开头 taskID 的前缀已剥离，不与组头徽标重复
    const numReview = rows.get("n-failed-review")
    expect(walk(numReview).filter((n) => n.kind === "badge").length).toBe(0)
    expect(textsOf(byKey(numReview, "activity-head:n-failed-review")).join(" ")).toContain("第 1 次返工")
    expect(textsOf(byKey(numReview, "activity-head:n-failed-review")).join(" ")).not.toContain("任务 123")
    expect(byKey(numReview, "activity-body-text:n-failed-review").text).toBe("审查意见")
    const numBlocked = rows.get("n-blocked")
    expect(textsOf(byKey(numBlocked, "activity-head:n-blocked")).join(" ")).toMatch(/^任务阻塞 \d{2}:\d{2}$/)
    expect(byKey(numBlocked, "activity-body-text:n-blocked").text).toBe("原因")
    const numDispatch = rows.get("n-dispatch-failed")
    expect(textsOf(byKey(numDispatch, "activity-head:n-dispatch-failed")).join(" ")).toContain("派发失败")
    expect(byKey(numDispatch, "activity-body-text:n-dispatch-failed").text).toBe("worktree 残留")
    expect(byKey(numReview, "activity-body-text:n-failed-review").text).not.toContain("任务 123")
  })

  test("同前缀消息按 80 字符片段 + 时间精确回填，不串正文", async () => {
    const prefix = "收到，已按审查意见完成全部修改并重新提交，本次共修改以下内容："
    const shared = `${prefix}${"按口径逐项核对并补齐来源对照表，".repeat(4)}`
    const a = `${shared}版本A`
    const b = `${shared}版本B，并追加更多说明`
    expect(a.slice(0, 80)).toBe(b.slice(0, 80))
    expect(a.length).toBeGreaterThan(80)
    const longPrefix = "甲".repeat(80)
    const c = `${longPrefix}版本C`
    const d = `${longPrefix}版本D，并追加更多说明`
    const messages = [
      { id: "m-a", text: a, fromRole: "docs", fromTaskID: "content-plan", toRole: "lead", createdAt: 1700000100000 },
      { id: "m-b", text: b, fromRole: "docs", fromTaskID: "content-plan", toRole: "lead", createdAt: 1700000200000 },
      { id: "m-c", text: c, fromRole: "docs", fromTaskID: "content-plan", toRole: "lead", createdAt: 1700000300000 },
      { id: "m-d", text: d, fromRole: "docs", fromTaskID: "content-plan", toRole: "lead", createdAt: 1700000400000 },
    ]
    const activity = [
      { id: "a-a", type: "team.message", taskID: "content-plan", at: 1700000100000, text: `成员 docs（任务 content-plan） → 负责人：${a.slice(0, 80)}` },
      { id: "a-b", type: "team.message", taskID: "content-plan", at: 1700000200000, text: `成员 docs（任务 content-plan） → 负责人：${b.slice(0, 80)}` },
      { id: "a-c", type: "team.message", taskID: "content-plan", at: 1700000300000, text: `成员 docs（任务 content-plan） → 负责人：${c.slice(0, 80)}` },
      { id: "a-d", type: "team.message", taskID: "content-plan", at: 1700000400000, text: `成员 docs（任务 content-plan） → 负责人：${d.slice(0, 80)}` },
    ]
    // 逆序：a-d 最新在前
    const gui = makeGui(makeTeam({ activity, messages }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = renderExpanded(gui)
    const body = byKey(tree, "activity-body")
    expect(activityRows(tree).map((r: any) => r.props.key)).toEqual(["a-d", "a-c", "a-b", "a-a"])
    expect(byKey(body, "activity-body-text:a-a").text).toBe(a)
    expect(byKey(body, "activity-body-text:a-b").text).toBe(b)
    expect(byKey(body, "activity-body-text:a-c").text).toBe(c)
    expect(byKey(body, "activity-body-text:a-d").text).toBe(d)
    expect(byKey(body, "activity-body-text:a-a").text).not.toContain("版本B")
    expect(byKey(body, "activity-body-text:a-b").text).not.toContain("版本A")
  })

  test("已知类型语义优先：正文含「审查未通过/返工次数耗尽」不误判为审查失败，仅未知类型兜底", async () => {
    const activity = [
      { id: "known-final", type: "final.rejected", tone: "warning", at: 1700000010000, text: "人类退回了最终交付：审查未通过项仍存在，请补充" },
      { id: "known-plan", type: "plan.rejected", tone: "warning", at: 1700000020000, text: "人类退回了计划：返工次数耗尽场景也要写入计划" },
      { id: "known-blocked", type: "task.blocked", taskID: "t1", tone: "danger", at: 1700000030000, text: "任务 t1 阻塞：审查未通过且返工次数耗尽，需人工处理" },
      { id: "legacy-failed", type: "legacy.failed", taskID: "t2", tone: "danger", at: 1700000040000, text: "任务 t2 审查未通过（第 1 次返工）：遗留事件文本" },
    ]
    const gui = makeGui(makeTeam({ activity }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = renderExpanded(gui)
    // final.rejected 保留原事件语义
    expect(activityRows(tree).map((r: any) => r.props.key)).toEqual(["legacy-failed", "known-blocked", "known-plan", "known-final"])
    const finalText = JSON.stringify(tree)
    expect(finalText).toContain("退回最终交付")
    expect(finalText).toContain("审查未通过项仍存在")
    expect(finalText).toContain("计划已退回")
    expect(finalText).toContain("返工次数耗尽场景也要写入计划")
    expect(finalText).toContain("任务阻塞")
    expect(finalText).toContain("审查未通过且返工次数耗尽，需人工处理")
    // 未知类型兜底仍识别为审查未通过
    const legacyRow = activityRows(tree)[0]
    expect(byKey(legacyRow, "activity-head:legacy-failed")).toBeTruthy()
    expect(JSON.stringify(legacyRow)).toContain("审查未通过")
    expect(JSON.stringify(legacyRow)).toContain("遗留事件文本")
  })

  test("运行中分组单条连续流光与箭头中心对齐：行 px:5、组级 pin 轨道、正 dy 随展开自适应、折叠后无 loop", async () => {
    const gui = makeGui(makeTeam({ activity: SCREENSHOT_ACTIVITY, messages: SCREENSHOT_MESSAGES }))
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    let tree = renderExpanded(gui)

    const head = groupHead(tree, "task:content-plan")
    expect(head.props.px).toBe(5)
    expect(head.children[0].props.size).toBe(12)
    const headCenter = Number(head.props.px) + Number(head.children[0].props.size) / 2
    expect(headCenter).toBe(11)
    const rows = activityRows(tree)
    expect(rows.length).toBe(9)
    for (const row of rows) {
      expect(row.props.px).toBe(5)
      expect(Number(row.props.px) + Number(row.children[0].props.w) / 2).toBe(headCenter)
      expect(row.props.pt).toBeUndefined()
      expect(row.props.pb).toBeUndefined()
      expect(row.children[1].props).toMatchObject({ key: `activity-content:${row.props.key}`, pt: 4, pb: 4 })
    }

    const track = byKey(tree, "activity-flow-track:task:content-plan")
    const flow = byKey(tree, "activity-flow:task:content-plan")
    expect(track).toBeTruthy()
    expect(flow).toBeTruthy()
    expect(track.props).toMatchObject({ w: 12, align: "center", justify: "start", clip: true })
    expect(track.props.pin).toEqual({ left: 5, top: 10, bottom: 26 })
    expect(track.props.loop).toBeUndefined()
    expect(track.children).toEqual([flow])
    // 宿主 ui.col 无 loop：容器 col 不带 loop，三层柔光层各自作为 in-flow ui.box 带相同 slide loop。
    expect(flow.kind).toBe("col")
    expect(flow.props).toMatchObject({ key: "activity-flow:task:content-plan", w: 1, align: "center", shrink: false })
    expect(flow.props.pin).toBeUndefined()
    expect(flow.props.loop).toBeUndefined()
    const layers = flow.children
    expect(layers.length).toBeGreaterThanOrEqual(3)
    const layerOpacities = layers.map((layer: any) => Number(layer.props.opacity))
    const layerHeights = layers.map((layer: any) => Number(layer.props.h))
    expect(new Set(layerOpacities).size).toBeGreaterThanOrEqual(2)
    expect(new Set(layerHeights).size).toBeGreaterThanOrEqual(2)
    const layerLoops: string[] = []
    for (const layer of layers) {
      expect(layer.kind).toBe("box")
      expect(layer.props).toMatchObject({ w: 1, fill: "#86efac", shrink: false })
      expect(layer.props.loop).toMatch(/^slide:\d+(\.\d+)?:0:\d+$/)
      expect(layer.props.pin).toBeUndefined()
      layerLoops.push(String(layer.props.loop))
    }
    expect(new Set(layerLoops).size).toBe(1)
    const flowParts = String(layerLoops[0]).split(":")
    const dyBefore = Number(flowParts[3])
    const secondsBefore = Number(flowParts[1])
    const coreLayer = layers.at(-1)
    expect(Number(coreLayer.props.opacity)).toBe(1)
    expect(coreLayer.props.radius).toBe(1)
    expect(Number(coreLayer.props.h)).toBeGreaterThanOrEqual(8)
    expect(Number(coreLayer.props.h)).toBeLessThanOrEqual(12)
    const tailLayer = layers[0]
    expect(Number(tailLayer.props.opacity)).toBeGreaterThanOrEqual(0.15)
    expect(Number(tailLayer.props.opacity)).toBeLessThanOrEqual(0.25)
    expect(Number(tailLayer.props.h)).toBeGreaterThanOrEqual(16)
    expect(Number(tailLayer.props.h)).toBeLessThanOrEqual(24)
    const flowHeightBefore = layerHeights.reduce((sum: number, h: number) => sum + h, 0)
    expect(flowHeightBefore).toBeGreaterThanOrEqual(36)
    expect(flowHeightBefore).toBeLessThanOrEqual(52)
    expect(dyBefore).toBeGreaterThanOrEqual(32 * (rows.length - 1) + flowHeightBefore)
    const oldSecondsBefore = Math.max(2, Math.min(6, Math.round((dyBefore / 60) * 10) / 10))
    const slowSecondsBefore = Math.max(3, Math.min(12, Math.round((dyBefore / 30) * 10) / 10))
    expect(secondsBefore).toBe(slowSecondsBefore)
    expect(secondsBefore).toBeGreaterThanOrEqual(3)
    expect(secondsBefore).toBeLessThanOrEqual(12)
    expect(secondsBefore).toBeGreaterThan(oldSecondsBefore)
    // 无行级 flow，也无任何 loop 挂在 pin / image 上
    expect(walk(byKey(tree, "activity-body")).filter((n) => String(n.props?.key || "").startsWith("activity-flow"))).toHaveLength(2)
    for (const node of walk(byKey(tree, "activity-body")).filter((n) => n.props?.loop)) {
      expect(node.kind).not.toBe("image")
      expect(node.props?.pin).toBeUndefined()
    }
    // 最靠上可见运行中分组首行圆点闪烁
    expect(rows[0].children[0].children[0].children[0].props.loop).toBe("blink:1.2:0.25")
    expect(rows[1].children[0].children[0].children[0].props.loop).toBeUndefined()

    // 展开正文后按 activityFlowDistance 重算 dy / 时长，依然为正且不越过组跨度
    byKey(tree, "activity-toggle:a-msg-modify").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    const expandedFlow = byKey(tree, "activity-flow:task:content-plan")
    expect(expandedFlow.props.loop).toBeUndefined()
    const expandedLoops = expandedFlow.children.map((layer: any) => String(layer.props.loop))
    expect(expandedLoops.every((loop: string) => /^slide:\d+(\.\d+)?:0:\d+$/.test(loop))).toBe(true)
    expect(new Set(expandedLoops).size).toBe(1)
    const expandedParts = String(expandedLoops[0]).split(":")
    expect(Number(expandedParts[3])).toBeGreaterThan(dyBefore)
    expect(Number(expandedParts[1])).toBeGreaterThanOrEqual(secondsBefore)
    expect(byKey(tree, "activity-flow-track:task:content-plan").children).toEqual([expandedFlow])

    // 折叠组头后组内行和流光都消失，全树无 loop
    groupHead(tree, "task:content-plan").props.onPress()
    tree = gui.renderPanel({ sessionId: ROOT })
    expect(activityRows(tree).length).toBe(0)
    expect(byKey(tree, "activity-flow-track:task:content-plan")).toBeUndefined()
    expect(walk(byKey(tree, "activity-body")).filter((n) => n.props?.loop).length).toBe(0)
  })

  test("时间线竖线连续几何：行无纵向 padding、内容列承担 pt/pb 4，gutter 满高且流光轨道对齐首末圆点中心", async () => {
    const team = makeTeam({
      tasks: [{ id: "content-plan", title: "内容规划", status: "in_progress", role: "docs" }],
      activity: [
        { id: "v1", type: "task.rework", taskID: "content-plan", tone: "warning", at: 1700000001000, text: "任务 content-plan 退回返工（第 1 次）" },
        { id: "v2", type: "task.submitted", taskID: "content-plan", tone: "success", at: 1700000002000, text: "任务 content-plan 提交结果（2 条证据）" },
      ],
    })
    const gui = makeGui(team)
    gui.renderPanel({ sessionId: ROOT })
    await gui.wait()
    const tree = renderExpanded(gui)
    const rows = activityRows(tree)
    expect(rows).toHaveLength(2)
    rows.forEach((row: any, index: number) => {
      // 行容器去掉 pt/pb，gutter（dot+connector+tail）在 stretch 行中撑满整行并接到下一行圆点。
      expect(row.props).toMatchObject({ px: 5, gap: 6, align: "stretch", w: "full" })
      expect(row.props.pt).toBeUndefined()
      expect(row.props.pb).toBeUndefined()
      const gutter = row.children[0]
      expect(gutter.props).toMatchObject({ w: 12, align: "center", shrink: false })
      expect(gutter.children[0].props).toMatchObject({ w: 12, h: 12, shrink: false })
      if (index < rows.length - 1) {
        expect(gutter.children).toHaveLength(3)
        expect(gutter.children[1].props).toMatchObject({ w: 1, fill: "border-weak", grow: 1, shrink: false })
        expect(gutter.children[2].props).toMatchObject({ w: 1, h: 3, fill: "border-weak", shrink: false })
      } else {
        expect(gutter.children).toHaveLength(1)
      }
      const content = row.children[1]
      expect(content.props).toMatchObject({
        key: `activity-content:${row.props.key}`, pt: 4, pb: 4, grow: 1, shrink: true, minW: 0,
      })
    })
    // 组内容 pt 4 + 槽中心 6 = 首行圆点中心 10；末行紧凑行高估算 28+4=32，距底 32-6=26。
    const track = byKey(tree, "activity-flow-track:task:content-plan")
    const flow = byKey(tree, "activity-flow:task:content-plan")
    expect(track.props.pin).toEqual({ left: 5, top: 10, bottom: 26 })
    // 轨道两端分别与首行/末行圆点中心重合：top = body pt + 6，bottom = lastH - 6。
    expect(track.props.pin.top).toBe(byKey(tree, "activity-group-body:task:content-plan").props.pt + 6)
    expect(track.props.pin.bottom).toBe((28 + 4) - 6)
    expect(flow.kind).toBe("col")
    expect(flow.props.loop).toBeUndefined()
    expect(flow.children.every((layer: any) => layer.kind === "box" && layer.props.fill === "#86efac")).toBe(true)
    const flowLoops = flow.children.map((layer: any) => String(layer.props.loop))
    expect(flowLoops.every((loop: string) => /^slide:\d+(\.\d+)?:0:\d+$/.test(loop))).toBe(true)
    expect(new Set(flowLoops).size).toBe(1)
    expect(new Set(flow.children.map((layer: any) => Number(layer.props.opacity))).size).toBeGreaterThanOrEqual(2)
    expect(Number(flow.children.at(-1).props.opacity)).toBe(1)
    const totalFlowH = flow.children.reduce((sum: number, layer: any) => sum + Number(layer.props.h), 0)
    expect(totalFlowH).toBeGreaterThanOrEqual(36)
    expect(totalFlowH).toBeLessThanOrEqual(52)
    const flowParts = String(flowLoops[0]).split(":")
    const seconds = Number(flowParts[1])
    const dy = Number(flowParts[3])
    expect(dy).toBeGreaterThanOrEqual(24 + totalFlowH)
    expect(seconds).toBe(Math.max(3, Math.min(12, Math.round((dy / 30) * 10) / 10)))
    expect(seconds).toBeGreaterThanOrEqual(3)
    expect(seconds).toBeLessThanOrEqual(12)
  })
})
