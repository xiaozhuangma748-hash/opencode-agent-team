import { describe, expect, mock, test } from "bun:test"
import { readFileSync } from "node:fs"

// @opencode/ui 由 OpenCode GUI 宿主提供；测试中以轻量 UI 节点工厂桩替换。
mock.module("@opencode/ui", () => {
  const node = (kind: string) => (props: any, children: any = []) => ({ kind, props, children })
  const api = {
    row: node("row"),
    col: node("col"),
    box: node("box"),
    button: node("button"),
    iconButton: node("iconButton"),
    frame: node("frame"),
    image: node("image"),
    text: (text: any, props: any = {}) => ({ kind: "text", text, props, children: [] }),
    shimmer: (text: any, props: any = {}) => ({ kind: "shimmer", text, props, children: [] }),
    icon: (name: any, props: any = {}) => ({ kind: "icon", text: name, props, children: [] }),
  }
  return { ...api, default: api }
})

const remindersUI = await import("../gui/sidebar-reminders.ts")
const uiStub: any = await import("@opencode/ui")
const { buildTeamReminders, buildReminderChips, renderTeamReminders, reminderSignature } = remindersUI

const ROOT = "ses_root"
const DIR = "/qa/work"
const GUI_URL = new URL("../gui/init.ts", import.meta.url)

const AVATARS = {
  architect: { avatarId: "brain", material: "solid", color: "#1f7cf2" },
  backend: { avatarId: "bloub:hexagon:neutral", material: "flat", color: "#14b3a5" },
  frontend: { avatarId: "bloub:squircle:happy", material: "flat", color: "#8b5cf6" },
  test: { avatarId: "magnifier", material: "glass", color: "#1fbf68" },
  review: { avatarId: "shield", material: "metal", color: "#ff6a1a" },
  docs: { avatarId: "book", material: "solid", color: "#f8a01c" },
  builder: { avatarId: "plush:nexo:own", material: "plush", color: "#14b3a5" },
}

function member(id: string, role: string, extra: Record<string, any> = {}) {
  return { id, role, status: "idle", createdAt: 1, ...extra }
}

function team(id: string, overrides: Record<string, any> = {}) {
  const base = {
    id,
    rootSessionID: `root_${id}`,
    title: `团队-${id}`,
    status: "active",
    planStatus: "approved",
    revision: 1,
    updatedAt: 100,
    tasksTotal: 4,
    tasksDone: 2,
    running: 2,
    members: [member(`${id}-m1`, "backend", { status: "running" }), member(`${id}-m2`, "review")],
    needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
  }
  return {
    ...base,
    ...overrides,
    needs: { ...base.needs, ...(overrides.needs || {}) },
  }
}

function walk(node: any): any[] {
  if (!node || typeof node !== "object") return []
  const out = [node]
  for (const child of node.children || []) out.push(...walk(child))
  return out
}

function makeView() {
  const versions: { key: string; version: string }[] = []
  const handlers: ((event?: unknown) => void)[] = []
  const view = {
    Memo: (key: string, version: string, render: () => any) => {
      versions.push({ key, version })
      return render()
    },
    Handler: (fn: (event?: unknown) => void) => {
      handlers.push(fn)
      return fn
    },
  }
  return { view, versions, handlers }
}

describe("sidebar-reminders: buildTeamReminders 分类与排序", () => {
  test("待验收 > 待处理 > 进行中，已完成/已取消不进入提醒区", () => {
    const teams = [
      team("done", { status: "completed", updatedAt: 999 }),
      team("cancel", { status: "cancelled", updatedAt: 998 }),
      team("run-active", { status: "active", running: 2, updatedAt: 40 }),
      team("run-integration", { status: "integration_ready", running: 0, updatedAt: 30 }),
      team("att-plan", { status: "planning", planStatus: "awaiting_approval", needs: { awaitingPlan: true }, updatedAt: 90 }),
      team("att-gate", { status: "active", needs: { pendingGates: [{ taskID: "t3", title: "高风险改动" }] }, updatedAt: 80 }),
      team("att-blocked", { status: "blocked", needs: { blocked: true }, updatedAt: 70 }),
      team("att-paused", { status: "active", needs: { dispatchPaused: true }, updatedAt: 60 }),
      team("acc", { status: "awaiting_acceptance", tasksDone: 4, tasksTotal: 4, needs: { awaitingAcceptance: true }, updatedAt: 50 }),
    ]
    const items = buildTeamReminders(teams as any, AVATARS)
    expect(items.map((item) => item.id)).toEqual([
      "acc",
      "att-plan",
      "att-gate",
      "att-blocked",
      "att-paused",
      "run-active",
      "run-integration",
    ])
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    expect(byId.acc).toMatchObject({
      kind: "acceptance",
      detail: "待你接受交付 · 4/4 任务完成",
      sub: "待你接受交付 · 4/4",
      dot: "status-success",
      role: "backend",
      memberName: "后端",
      running: 0,
      members: 0,
    })
    expect(byId.acc.avatar).toMatchObject({ avatarId: "bloub:hexagon:neutral", material: "flat", color: "#14b3a5" })
    expect(byId["att-plan"]).toMatchObject({
      kind: "attention",
      detail: "计划待你批准",
      sub: "计划待你审批",
      dot: "status-warning",
    })
    expect(byId["att-gate"]).toMatchObject({
      kind: "attention",
      detail: "高风险任务 #t3 待确认",
      sub: "高风险任务 #t3 待确认",
      dot: "status-warning",
    })
    expect(byId["att-blocked"]).toMatchObject({
      kind: "attention",
      detail: "团队已阻塞，等待处理",
      sub: "团队已阻塞，等待处理",
      dot: "status-danger",
    })
    expect(byId["att-paused"]).toMatchObject({ kind: "attention", detail: "派发已暂停，等待继续", sub: "派发已暂停", dot: "status-warning" })
    expect(byId["run-active"]).toMatchObject({
      kind: "running",
      detail: "2/2 成员运行中",
      sub: "",
      dot: "accent",
      running: 2,
      members: 2,
    })
    expect(byId["run-integration"]).toMatchObject({
      kind: "running",
      detail: "待集成回写",
      sub: "",
      dot: "accent",
      running: 0,
      members: 2,
    })
  })

  test("待处理文案细节：计划+多门禁、多门禁、阻塞优先于暂停", () => {
    const items = buildTeamReminders([
      team("plan-gates", {
        status: "planning",
        planStatus: "awaiting_approval",
        needs: {
          awaitingPlan: true,
          pendingGates: [
            { taskID: "t1", title: "A" },
            { taskID: "t2", title: "B" },
          ],
        },
        updatedAt: 90,
      }),
      team("gates-only", {
        status: "active",
        needs: { pendingGates: [{ taskID: "t1", title: "A" }, { taskID: "t2", title: "B" }] },
        updatedAt: 80,
      }),
      team("blocked-paused", { status: "blocked", needs: { blocked: true, dispatchPaused: true }, updatedAt: 70 }),
    ] as any)
    expect(items.map((item) => item.detail)).toEqual([
      "计划待你批准 · 2 个高风险任务待确认",
      "2 个高风险任务待确认",
      "团队已阻塞，等待处理",
    ])
    expect(items.map((item) => item.sub)).toEqual([
      "计划待你审批 · 2 项待确认",
      "2 个高风险任务待确认",
      "团队已阻塞，等待处理",
    ])
    expect(items.map((item) => item.dot)).toEqual(["status-warning", "status-warning", "status-danger"])
  })

  test("进行中文案回退：任务进度 / 规划中 / 等待派发；待验收无任务不拼进度", () => {
    const items = buildTeamReminders([
      team("progress", { running: 0, tasksTotal: 4, tasksDone: 3, updatedAt: 40 }),
      team("planning", { status: "planning", running: 0, tasksTotal: 0, tasksDone: 0, updatedAt: 30 }),
      team("idle", { status: "active", running: 0, tasksTotal: 0, tasksDone: 0, updatedAt: 20 }),
      team("acc", { status: "awaiting_acceptance", tasksTotal: 0, tasksDone: 0, needs: { awaitingAcceptance: true }, updatedAt: 10 }),
    ] as any)
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    expect(byId.progress.detail).toBe("3/4 任务完成")
    expect(byId.progress.sub).toBe("")
    expect(byId.progress).toMatchObject({ kind: "running", running: 0, members: 2 })
    expect(byId.planning.detail).toBe("规划中")
    expect(byId.planning).toMatchObject({ kind: "running", running: 0 })
    expect(byId.idle.detail).toBe("等待派发")
    expect(byId.acc.detail).toBe("待你接受交付")
    expect(byId.acc.sub).toBe("待你接受交付")
    expect(byId.acc).toMatchObject({ kind: "acceptance", dot: "status-success" })
  })

  test("仅按 status 判定待验收也生效；rootSessionID 缺失时回退团队 id；无成员时无头像；非法输入返回空", () => {
    const items = buildTeamReminders([
      { id: "acc", title: "验收队", status: "awaiting_acceptance", updatedAt: 1 },
      null,
      { foo: 1 },
    ] as any, AVATARS)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: "acceptance",
      rootSessionID: "acc",
      title: "验收队",
      detail: "待你接受交付",
      role: "",
      memberName: "",
      avatar: null,
    })
    expect(buildTeamReminders([])).toEqual([])
    expect(buildTeamReminders(null)).toEqual([])
    expect(buildTeamReminders(undefined)).toEqual([])
  })
})

describe("sidebar-reminders: 责任成员与头像选择", () => {
  test("计划审批/验收/派发暂停用负责人（架构师优先），无架构师取首位在职成员", () => {
    const withArch = team("plan", {
      status: "planning",
      planStatus: "awaiting_approval",
      needs: { awaitingPlan: true },
      members: [member("p1", "backend"), member("p2", "architect")],
    })
    const noArch = team("acc", {
      status: "awaiting_acceptance",
      needs: { awaitingAcceptance: true },
      members: [member("a1", "backend"), member("a2", "review")],
    })
    const items = buildTeamReminders([withArch, noArch] as any, AVATARS)
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    expect(byId.plan).toMatchObject({ role: "architect", memberName: "架构师" })
    expect(byId.plan.avatar).toMatchObject({ avatarId: "brain" })
    expect(byId.acc).toMatchObject({ role: "backend", memberName: "后端" })
    expect(byId.acc.avatar).toMatchObject({ avatarId: "bloub:hexagon:neutral" })
  })

  test("高风险门禁按 taskID 或 role 匹配对应成员头像（如审查成员用审查头像）", () => {
    const byRole = team("gate-role", {
      needs: { pendingGates: [{ taskID: "t9", title: "审查", role: "review" }] },
      members: [member("g1", "architect"), member("g2", "backend"), member("g3", "review")],
    })
    const byTask = team("gate-task", {
      needs: { pendingGates: [{ taskID: "t7", title: "文档" }] },
      members: [member("h1", "architect"), member("h2", "docs", { taskID: "t7" })],
    })
    const fallback = team("gate-fallback", {
      needs: { pendingGates: [{ taskID: "t8", title: "未知" }] },
      members: [member("f1", "architect"), member("f2", "backend")],
    })
    const items = buildTeamReminders([byRole, byTask, fallback] as any, AVATARS)
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    expect(byId["gate-role"]).toMatchObject({ role: "review", memberName: "审查与安全" })
    expect(byId["gate-role"].avatar).toMatchObject({ avatarId: "shield", material: "metal", color: "#ff6a1a" })
    expect(byId["gate-task"]).toMatchObject({ role: "docs", memberName: "文档" })
    expect(byId["gate-task"].avatar).toMatchObject({ avatarId: "book" })
    expect(byId["gate-fallback"]).toMatchObject({ role: "architect", memberName: "架构师" })
  })

  test("阻塞团队优先用 blocked/error 成员头像；退休成员不参与选择；缺省头像回退默认配置", () => {
    const blocked = team("blocked", {
      status: "blocked",
      needs: { blocked: true },
      members: [member("b1", "architect"), member("b2", "test", { status: "blocked" })],
    })
    const retiredArch = team("retired", {
      needs: { pendingGates: [{ taskID: "t1", title: "A" }] },
      members: [member("r1", "architect", { retiredAt: 99 }), member("r2", "frontend")],
    })
    const items = buildTeamReminders([blocked, retiredArch] as any, AVATARS)
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    expect(byId.blocked).toMatchObject({ role: "test", memberName: "测试/质量" })
    expect(byId.blocked.avatar).toMatchObject({ avatarId: "magnifier" })
    expect(byId.retired).toMatchObject({ role: "frontend", memberName: "前端" })
    expect(byId.retired.avatar).toMatchObject({ avatarId: "bloub:squircle:happy" })

    // 未提供 memberAvatars 时回退 avatar-picker 的默认头像配置（非空对象）。
    const fallback = buildTeamReminders([team("t1")] as any)
    expect(fallback[0].role).toBe("backend")
    expect(fallback[0].avatar).toMatchObject({ avatarId: expect.any(String), material: expect.any(String), color: expect.any(String) })
  })
})

describe("sidebar-reminders: buildReminderChips 状态胶囊", () => {
  test("进行中胶囊聚合：运行成员/总成员，无运行成员时显示团队数", () => {
    const running = buildTeamReminders([
      team("a", { running: 2, updatedAt: 2, members: [member("a1", "backend", { status: "running" }), member("a2", "review", { status: "running" }), member("a3", "docs"), member("a4", "test"), member("a5", "frontend")] }),
      team("b", { running: 1, updatedAt: 1, members: [member("b1", "backend", { status: "running" }), member("b2", "review"), member("b3", "docs")] }),
      team("c", { status: "integration_ready", running: 0, updatedAt: 0 }),
    ] as any)
    const chip = buildReminderChips(running).find((item) => item.kind === "running")
    expect(chip).toMatchObject({
      icon: "activity",
      color: "status-info",
      fill: "status-info-bg",
      text: "3",
      sub: "/8",
      count: 3,
      label: "进行中：3/8 成员运行中，3 个团队",
    })

    const noRunning = buildReminderChips(
      buildTeamReminders([team("integ", { status: "integration_ready", running: 0 })] as any),
    )
    expect(noRunning[0]).toMatchObject({ kind: "running", text: "1", sub: "", label: "进行中 1 个团队：团队-integ" })
    expect(buildReminderChips([])).toEqual([])
  })

  test("待验收/待处理胶囊保留聚合：团队数、危险色与提示文案", () => {
    const items = buildTeamReminders([
      team("acc", { title: "验收队", status: "awaiting_acceptance", tasksDone: 4, tasksTotal: 4, needs: { awaitingAcceptance: true }, updatedAt: 50 }),
      team("blocked", { title: "阻塞队", status: "blocked", needs: { blocked: true }, updatedAt: 40 }),
    ] as any)
    const chips = buildReminderChips(items)
    expect(chips.map((chip) => chip.kind)).toEqual(["acceptance", "attention"])
    expect(chips[0]).toMatchObject({ text: "1", color: "status-success", fill: "status-success-bg", label: "待验收 1 个团队：验收队" })
    expect(chips[1]).toMatchObject({
      text: "1",
      icon: "circle-exclamation",
      color: "status-danger",
      fill: "status-danger-bg",
      label: "待处理 1 个团队：阻塞队",
    })
  })
})

describe("sidebar-reminders: renderTeamReminders 渲染（方案 I）", () => {
  test("空列表整块隐藏（返回 null，不调用 Memo）", () => {
    const { view, versions } = makeView()
    expect(renderTeamReminders(view, { teams: [] })).toBeNull()
    expect(renderTeamReminders(view, { teams: [team("done", { status: "completed" })] } as any)).toBeNull()
    expect(versions).toHaveLength(0)
  })

  test("需要你卡片：成员头像 logo + 团队名 + 短状态文案 + 圆形 ✓；进行中为胶囊行", () => {
    const { view, versions, handlers } = makeView()
    const opened: any[] = []
    const teams = [
      team("run", { title: "进行队", updatedAt: 20 }),
      team("acc", {
        title: "验收队",
        status: "awaiting_acceptance",
        tasksDone: 4,
        tasksTotal: 4,
        needs: { awaitingAcceptance: true },
        members: [member("acc-arch", "architect", { status: "waiting" })],
        updatedAt: 10,
      }),
      team("plan", {
        title: "计划队",
        status: "planning",
        planStatus: "awaiting_approval",
        needs: { awaitingPlan: true },
        members: [member("plan-be", "backend", { status: "running" })],
        updatedAt: 30,
      }),
    ]
    const tree: any = renderTeamReminders(view, {
      teams: teams as any,
      memberAvatars: AVATARS,
      onOpen: (item: any) => opened.push(item),
    })
    expect(tree.kind).toBe("col")
    expect(tree.props.key).toBe("team-reminders")
    // 外层与标题行不加水平内边距：与宿主侧栏导航项左对齐。
    expect(tree.props.px).toBe(0)
    const nodes = walk(tree)

    // 标题行：团队图标 + 「智能体团队」，字号与导航项（自动化）一致为 14px。
    const headerIcon = nodes.find((n) => n.kind === "icon" && n.props?.key === "icon" && n.text === "team")
    expect(headerIcon).toBeTruthy()
    expect(headerIcon.props).toMatchObject({ size: 16, color: "text-weak" })
    const titleRow = nodes.find((n) => n.props?.key === "team-reminders-title")
    expect(titleRow.props).toMatchObject({ px: 0, gap: 8 })
    const titleLabel = nodes.find((n) => n.kind === "text" && n.props?.key === "label")
    expect(titleLabel?.text).toBe("智能体团队")
    expect(titleLabel?.props).toMatchObject({ size: 14, weight: "medium", color: "text-base" })

    // 需要你卡片：待验收在前、待处理在后；不再有逐团队状态胶囊。
    const cards = nodes.filter((n) => typeof n.props?.key === "string" && n.props.key.startsWith("reminder-card:"))
    expect(cards.map((card) => card.props.key)).toEqual(["reminder-card:acc", "reminder-card:plan"])
    expect(nodes.some((n) => n.props?.key === "reminder-chip:acceptance")).toBe(false)
    expect(nodes.some((n) => n.props?.key === "reminder-chip:attention")).toBe(false)

    expect(cards[0].props).toMatchObject({
      fill: "status-success-bg",
      role: "button",
      cursor: "pointer",
      label: "验收队，待你接受交付 · 4/4 任务完成",
      help: "验收队：待你接受交付 · 4/4 任务完成（架构师）",
    })
    expect(cards[1].props).toMatchObject({
      fill: "status-warning-bg",
      label: "计划队，计划待你批准",
      help: "计划队：计划待你批准（后端）",
    })

    // 前置 logo = 责任成员头像（Sprite 节点：frame key=avatar，label 为角色名）。
    const accAvatar = cards[0].children[0]
    expect(accAvatar.kind).toBe("frame")
    expect(accAvatar.props.key).toBe("avatar")
    expect(accAvatar.props.label).toBe("架构师")
    expect(accAvatar.props.help).toBe("架构师：待你接受交付 · 4/4 任务完成")
    expect(accAvatar.props.w).toBe(32) // 26 + pad 3*2
    const planAvatar = cards[1].children[0]
    expect(planAvatar.props.key).toBe("avatar")
    expect(planAvatar.props.label).toBe("后端")

    // 文案列：团队名 + 短状态文案（颜色取状态色）。
    const accText = cards[0].children[1]
    expect(accText.kind).toBe("col")
    expect(accText.children.map((c: any) => `${c.kind}:${c.text}`)).toEqual(["text:验收队", "text:待你接受交付 · 4/4"])
    expect(accText.children[1].props.color).toBe("status-success")
    const planText = cards[1].children[1]
    expect(planText.children.map((c: any) => `${c.kind}:${c.text}`)).toEqual(["text:计划队", "text:计划待你审批"])
    expect(planText.children[1].props.color).toBe("status-warning")

    // 右侧圆形 ✓ 按钮（静态视觉，整卡可点）。
    const accGo = cards[0].children[2]
    expect(accGo.kind).toBe("box")
    expect(accGo.props).toMatchObject({ key: "go", w: 26, h: 26, radius: 13, fill: "status-success" })
    expect(accGo.children[0]).toMatchObject({ kind: "icon", text: "check" })
    expect(cards[1].children[2].props.fill).toBe("status-warning")

    // 进行中行：蓝色胶囊 + 团队名进行中；左边界与标题行一致（px 0），数字合并为 2/2。
    const runRow = nodes.find((n) => n.props?.key === "reminder-running")
    expect(runRow).toBeTruthy()
    expect(runRow.props.px).toBe(0)
    const runChip = runRow.children.find((c: any) => c.props?.key === "reminder-chip:running")
    expect(runChip).toBeTruthy()
    expect(runChip.props).toMatchObject({ fill: "status-info-bg", role: "button", cursor: "pointer" })
    expect(runChip.children.map((c: any) => `${c.kind}:${c.text}`)).toEqual(["icon:activity", "text:2/2"])
    expect(runChip.children[1].props).toMatchObject({ key: "count", tabular: true, color: "status-info" })
    // 进行中团队名文字用宿主原生 ui.shimmer 流光，布局属性保持不变。
    const runNames = runRow.children[1]
    expect(runNames).toMatchObject({ kind: "shimmer", text: "进行队 进行中" })
    expect(runNames.props).toMatchObject({
      key: "names",
      size: 11,
      color: "text-weaker",
      grow: 1,
      minW: 0,
      noWrap: true,
      truncate: true,
    })

    // 点击：两张卡片 + 进行中胶囊，回调对应条目。
    expect(handlers).toHaveLength(3)
    cards[0].props.onPress()
    cards[1].props.onPress()
    runChip.props.onPress()
    expect(opened.map((item) => item.id)).toEqual(["acc", "plan", "run"])
    expect(opened[0]).toMatchObject({ kind: "acceptance", rootSessionID: "root_acc", role: "architect" })
    expect(opened[2]).toMatchObject({ kind: "running", rootSessionID: "root_run" })
    expect(versions.at(-1)).toMatchObject({ key: "team-reminders" })
  })

  test("无成员团队的回退 logo：显示团队图标而非头像", () => {
    const { view } = makeView()
    const tree: any = renderTeamReminders(view, {
      teams: [{ id: "empty", title: "空队", status: "awaiting_acceptance", needs: { awaitingAcceptance: true }, updatedAt: 1 }] as any,
      memberAvatars: AVATARS,
    })
    const card = walk(tree).find((n) => n.props?.key === "reminder-card:empty")
    expect(card).toBeTruthy()
    const lead = card.children[0]
    expect(lead.kind).toBe("box")
    expect(lead.props.key).toBe("avatar-fallback")
    expect(lead.children[0]).toMatchObject({ kind: "icon", text: "team", props: { color: "status-success" } })
  })

  test("宿主缺少 ui.shimmer 时进行中团队名安全降级为 ui.text 并保留颜色与截断属性", () => {
    const api = uiStub.default ?? uiStub
    const saved = api.shimmer
    delete api.shimmer
    try {
      const { view } = makeView()
      const tree: any = renderTeamReminders(view, {
        teams: [team("run", { title: "进行队" })] as any,
        memberAvatars: AVATARS,
      })
      const runRow = walk(tree).find((n) => n.props?.key === "reminder-running")
      const names = runRow.children[1]
      expect(names).toMatchObject({ kind: "text", text: "进行队 进行中" })
      expect(names.props).toMatchObject({ key: "names", size: 11, color: "text-weaker", grow: 1, minW: 0, noWrap: true, truncate: true })
    } finally {
      api.shimmer = saved
    }
  })

  test("版本签名随条目、运行数与责任成员头像变化；更新时间变化不触发重绘", () => {
    const a = buildTeamReminders([team("t1", { updatedAt: 1 })] as any, AVATARS)
    const b = buildTeamReminders([team("t1", { updatedAt: 999 })] as any, AVATARS)
    expect(reminderSignature(a)).toBe(reminderSignature(b))

    const c = buildTeamReminders([team("t1", { running: 1 })] as any, AVATARS)
    expect(reminderSignature(a)).not.toBe(reminderSignature(c))

    const custom = { ...AVATARS, backend: { avatarId: "rocket", material: "solid", color: "#123456" } }
    const d = buildTeamReminders([team("t1")] as any, custom)
    expect(reminderSignature(a)).not.toBe(reminderSignature(d))

    const { view, versions } = makeView()
    renderTeamReminders(view, { teams: [team("t1")] as any, memberAvatars: AVATARS })
    renderTeamReminders(view, { teams: [team("t1", { updatedAt: 500 })] as any, memberAvatars: AVATARS })
    const [v1, v2] = versions.map((entry) => entry.version)
    expect(v1).toBe(v2)
    renderTeamReminders(view, { teams: [team("t1")] as any, memberAvatars: custom })
    expect(versions.at(-1)?.version).not.toBe(v1)
  })
})

// ---------------------------------------------------------------------------
// GUI 接入：sidebar.section 插槽、点击跳转与待验收 Toast
// ---------------------------------------------------------------------------

const tick = async () => {
  for (let i = 0; i < 16; i++) await new Promise((r) => setTimeout(r, 8))
}

interface ReminderHarness {
  slots: any[]
  toasts: { type: string; args: any[] }[]
  panelCalls: any[]
  tabOpens: any[]
  teams: any[]
  setTeams: (teams: any[]) => Promise<void>
  renderReminders: () => any
}

function makeGui(initialTeams: any[] = []): ReminderHarness {
  const source = readFileSync(GUI_URL, "utf8")
  expect(source.startsWith('import plugin from "@opencode/plugin"\nimport ui from "@opencode/ui"')).toBe(true)
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const state: ReminderHarness = {
    slots: [],
    toasts: [],
    panelCalls: [],
    tabOpens: [],
    teams: [],
    setTeams: null as any,
    renderReminders: null as any,
  }
  let version = 0
  let eventConnect: ((event: any) => void) | null = null
  const noop = () => {}
  const signal = {
    Fire() {
      version += 1
    },
    Version() {
      return version
    },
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
        const output =
          name === "listTeams"
            ? { ok: true, teams: state.teams, settings: {} }
            : name === "snapshot"
              ? {
                  ok: true,
                  team: null,
                  settings: {},
                  now: Date.now(),
                  teamMode: { enabled: true, explicit: false, rootSessionID: ROOT, isRoot: true, defaultEnabled: true },
                }
              : name === "getSettings"
                ? { ok: true, settings: {} }
                : { ok: true }
        return { ok: true, json: { output } }
      },
      OnEvent: () => ({
        Connect: (fn: (event: any) => void) => {
          eventConnect = fn
        },
      }),
    },
    Toast: {
      Success(...args: any[]) {
        state.toasts.push({ type: "Success", args })
      },
      Error(...args: any[]) {
        state.toasts.push({ type: "Error", args })
      },
      Info(...args: any[]) {
        state.toasts.push({ type: "Info", args })
      },
    },
    Dialog: { SelectAsync: async () => undefined, PromptAsync: async () => undefined, ConfirmAsync: async () => undefined },
    Layout: {
      SideWidth: () => 240,
      Focus: noop,
      TogglePanel: noop,
      OpenPanel: (id: string, opts: any) => {
        state.panelCalls.push({ id, options: opts })
      },
      PanelState: () => "closed",
    },
    Composer: { Focus: noop },
    Tabs: {
      Open: (opts: any) => {
        state.tabOpens.push(opts)
      },
    },
    Windows: { IsOpen: () => false, Changed: { Connect: noop } },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    AddSlot: (slot: any) => {
      state.slots.push(slot)
      return { Withdraw: noop, Refresh: noop }
    },
    AddPanel: noop,
    AddWindow: noop,
    AddComposerPill: noop,
    AddSettingsPage: noop,
    AddMentionProvider: noop,
    AddCommand: noop,
  }
  const pluginMock = { defineWindow: (setup: (c: any) => void) => ({ setup }) }
  const uiMock = new Proxy({}, {
    get: (_t, name: string) => (first: any, ...rest: any[]) =>
      name === "text" || name === "icon" || name === "shimmer"
        ? { kind: name, text: first, props: rest[0] || {}, children: rest.slice(1).flat() }
        : { kind: name, props: first || {}, children: rest.flat() },
  })
  let pollTicks = 0
  let otherWaits = 0
  const taskMock = {
    spawn: (fn: any) => {
      void Promise.resolve().then(fn).catch(() => {})
    },
    wait: (seconds = 0) => {
      if (seconds >= 2 && pollTicks++ < 40) return new Promise((resolve) => setTimeout(() => resolve(seconds), 4))
      if (seconds < 2 && otherWaits++ < 80) return new Promise((resolve) => setTimeout(() => resolve(seconds), 1))
      return new Promise(() => {})
    },
  }

  // 仅暴露 sidebar-reminders 模块给 gui/init.ts 的 loadSidebarRemindersUI；其余模块按旧宿主降级为 null。
  const realRequire = (globalThis as any).require
  ;(globalThis as any).require = (id: string) => {
    if (id === "./sidebar-reminders.ts") return remindersUI
    throw new Error(`unexpected require: ${id}`)
  }
  let half: any
  try {
    half = factory(pluginMock, uiMock, taskMock)
  } finally {
    ;(globalThis as any).require = realRequire
  }
  half.setup(ctx)

  state.teams = initialTeams
  const view = {
    Memo: (_key: string, _version: string, render: () => any) => render(),
    Handler: (fn: () => void) => fn,
  }
  const slot = state.slots.find((s) => s.id === "team-reminders")
  state.renderReminders = () => slot?.render(view, { server: "local", directory: DIR })
  state.setTeams = async (teams: any[]) => {
    state.teams = teams
    // 触发宿主事件强制刷新 listTeams（reason=settings 走 refreshTeamsDirectory(true)）。
    eventConnect?.({ data: { reason: "settings" } })
    await tick()
  }
  return state
}

describe("sidebar-reminders: GUI 接入", () => {
  test("注册在 sidebar.section 且 order 尽量靠前；空团队时不渲染", async () => {
    const gui = makeGui([])
    const slot = gui.slots.find((s) => s.id === "team-reminders")
    expect(slot).toBeTruthy()
    expect(slot.at).toBe("sidebar.section")
    expect(slot.order).toBe(0)
    // 不再恢复旧的 Bots 风格团队分区。
    expect(gui.slots.some((s) => s.id === "team-sidebar")).toBe(false)
    expect(gui.renderReminders()).toBeNull()
    await gui.setTeams([team("done", { status: "completed" })] as any)
    expect(gui.renderReminders()).toBeNull()
  })

  test("卡片与胶囊点击：待验收/待处理切到该团队根会话并打开团队面板；进行中只打开面板", async () => {
    const gui = makeGui([])
    await gui.setTeams([
      team("run", { rootSessionID: ROOT, title: "进行中队" }),
      team("acc", {
        rootSessionID: "root_acc",
        title: "验收队",
        status: "awaiting_acceptance",
        tasksDone: 4,
        tasksTotal: 4,
        needs: { awaitingAcceptance: true },
        updatedAt: 200,
      }),
      team("plan", {
        rootSessionID: "root_plan",
        title: "计划队",
        status: "planning",
        planStatus: "awaiting_approval",
        needs: { awaitingPlan: true },
        updatedAt: 150,
      }),
    ] as any)
    const tree: any = gui.renderReminders()
    expect(tree).toBeTruthy()
    const nodes = walk(tree)
    const accCard = nodes.find((n) => n.props?.key === "reminder-card:acc")
    const planCard = nodes.find((n) => n.props?.key === "reminder-card:plan")
    const runChip = nodes.find((n) => n.props?.key === "reminder-chip:running")
    expect(accCard).toBeTruthy()
    expect(planCard).toBeTruthy()
    expect(runChip).toBeTruthy()
    // 卡片前置 logo 为成员头像 Sprite（非图标）。
    expect(accCard.children[0].kind).toBe("frame")
    expect(accCard.children[0].props.key).toBe("avatar")
    expect(planCard.children[0].props.key).toBe("avatar")

    // 待验收卡片：切会话 + 开团队面板。
    accCard.props.onPress()
    expect(gui.tabOpens).toEqual([{ sessionId: "root_acc", server: undefined, focus: true }])
    expect(gui.panelCalls.at(-1)).toEqual({ id: "team", options: { sessionId: "root_acc", mode: "open" } })

    // 待处理卡片：同样切会话 + 开团队面板。
    planCard.props.onPress()
    expect(gui.tabOpens).toEqual([
      { sessionId: "root_acc", server: undefined, focus: true },
      { sessionId: "root_plan", server: undefined, focus: true },
    ])
    expect(gui.panelCalls.at(-1)).toEqual({ id: "team", options: { sessionId: "root_plan", mode: "open" } })

    // 进行中胶囊：只开面板，不切会话。
    const before = gui.tabOpens.length
    runChip.props.onPress()
    expect(gui.tabOpens.length).toBe(before)
    expect(gui.panelCalls.at(-1)).toEqual({ id: "team", options: { sessionId: ROOT, mode: "open" } })
  })

  test("团队新进入待验收弹一次 Toast；同状态不重复；离开后再进入可重新提醒", async () => {
    const gui = makeGui([])
    await gui.setTeams([team("t1", { rootSessionID: ROOT, title: "交付小队" })] as any)
    expect(gui.toasts.some((t) => t.type === "Info" && String(t.args[0]).includes("接受交付"))).toBe(false)

    await gui.setTeams([
      team("t1", {
        rootSessionID: ROOT,
        title: "交付小队",
        status: "awaiting_acceptance",
        needs: { awaitingAcceptance: true },
      }),
    ] as any)
    let acceptanceToasts = gui.toasts.filter((t) => t.type === "Info" && String(t.args[0]).includes("接受交付"))
    expect(acceptanceToasts).toHaveLength(1)
    expect(String(acceptanceToasts[0].args[1])).toContain("交付小队")
    expect(String(acceptanceToasts[0].args[1])).toContain("接受交付")

    // 同状态再次刷新（例如任务进度变化）：不再重复弹 Toast。
    await gui.setTeams([
      team("t1", {
        rootSessionID: ROOT,
        title: "交付小队",
        status: "awaiting_acceptance",
        tasksDone: 4,
        tasksTotal: 4,
        needs: { awaitingAcceptance: true },
      }),
    ] as any)
    acceptanceToasts = gui.toasts.filter((t) => t.type === "Info" && String(t.args[0]).includes("接受交付"))
    expect(acceptanceToasts).toHaveLength(1)

    // 离开待验收后重新进入：再次提醒。
    await gui.setTeams([team("t1", { rootSessionID: ROOT, title: "交付小队", status: "active" })] as any)
    await gui.setTeams([
      team("t1", {
        rootSessionID: ROOT,
        title: "交付小队",
        status: "awaiting_acceptance",
        needs: { awaitingAcceptance: true },
      }),
    ] as any)
    acceptanceToasts = gui.toasts.filter((t) => t.type === "Info" && String(t.args[0]).includes("接受交付"))
    expect(acceptanceToasts).toHaveLength(2)
  })
})
