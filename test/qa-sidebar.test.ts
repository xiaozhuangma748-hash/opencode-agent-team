import { afterEach, describe, expect, mock, test } from "bun:test"
import { readFileSync } from "node:fs"
import { TeamEngine } from "../src/engine.ts"
import {
  DEFAULT_ROLE_AVATARS,
  ROLES,
  SIDEBAR_LAYOUTS,
} from "../src/templates.ts"

// @opencode/ui 由 OpenCode GUI 宿主提供；测试中以轻量 UI 节点工厂桩替换，
// 以便 Bun 直接导入纯函数模块 gui/team-sidebar-model.ts。
mock.module("@opencode/ui", () => {
  const node = (kind: string) => (props: any, children: any = []) => ({ kind, props, children })
  const api = {
    row: node("row"),
    col: node("col"),
    box: node("box"),
    text: node("text"),
    button: node("button"),
    icon: node("icon"),
    iconButton: node("iconButton"),
    frame: node("frame"),
    image: node("image"),
  }
  // vendored sprite.js 使用 require("@opencode/ui")，同时需要具名导出与 default。
  return { ...api, default: api }
})

const model = await import("../gui/team-sidebar-model.ts")
const sidebarUI = await import("../gui/sidebar.ts")
const {
  DEFAULT_SIDEBAR,
  FACE_STATES,
  SIDEBAR_LAYOUT_IDS,
  buildTeamFaces,
  isBusy,
  needsYou,
  normalizeSidebarSettings,
  roleLabel,
  teamAlertCount,
  teamAlerts,
  teamNeedsUser,
} = model

const ROOT = "ses_root"
const OTHER_ROOT = "ses_other_root"

function member(id: string, role: string, extra: Record<string, any> = {}) {
  return { id, role, createdAt: 100, ...extra }
}

function team(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    rootSessionID: id === ROOT ? ROOT : OTHER_ROOT,
    title: `团队-${id}`,
    status: "active",
    planStatus: "approved",
    updatedAt: 100,
    members: [member(`${id}-arch`, "architect"), member(`${id}-be`, "backend")],
    needs: {
      awaitingPlan: false,
      pendingGates: [],
      awaitingAcceptance: false,
      blocked: false,
      dispatchPaused: false,
    },
    ...overrides,
  }
}

function facesOfTeam(faces: any[], teamId: string) {
  return faces.filter((face) => face.teamId === teamId)
}

function statesByRole(faces: any[]) {
  const out: Record<string, string> = {}
  for (const face of faces) {
    out[face.role + (face.roleCount > 1 ? `#${face.roleIndex}` : "")] = face.state
  }
  return out
}

describe("team-sidebar-model: 成员与头像映射", () => {
  test("7 个角色席位按默认头像配置映射，缺失配置时回退安全默认", () => {
    const roles = Object.keys(ROLES)
    expect(roles.length).toBe(7)
    const summary = team("t1", {
      members: roles.map((role, index) => member(`m${index}`, role)),
    })

    const configured = buildTeamFaces([summary], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(configured.length).toBe(7)
    for (const face of configured) {
      const expected = (DEFAULT_ROLE_AVATARS as any)[face.role]
      expect(face.avatarId).toBe(expected.avatarId)
      expect(face.material).toBe(expected.material)
      expect(face.color).toBe(expected.color)
      expect(face.name).toBe(ROLES[face.role as keyof typeof ROLES].label)
      expect(face.roleIndex).toBe(1)
      expect(face.roleCount).toBe(1)
    }
    expect(new Set(configured.map((f) => f.avatarId)).size).toBe(7)
    expect(configured.find((f) => f.role === "architect")?.leader).toBe(true)

    const fallback = buildTeamFaces([summary], null, null)
    expect(fallback.length).toBe(7)
    for (const face of fallback) {
      expect(face.avatarId).toBe("cat")
      expect(face.material).toBe("solid")
      expect(/^#[0-9a-f]{6}$/i.test(face.color)).toBe(true)
    }

    const unknown = buildTeamFaces(
      [team("t1", { members: [member("m-x", "custom-role")] })],
      DEFAULT_SIDEBAR,
      DEFAULT_ROLE_AVATARS,
    )
    expect(unknown[0].name).toBe("custom-role")
    expect(roleLabel("architect")).toBe("架构师")
    expect(roleLabel("")).toBe("成员")
  })

  test("同角色成员按原始顺序编号 1..N，退休成员不计入", () => {
    const summary = team("t1", {
      members: [
        member("m-arch", "architect"),
        member("m-be-1", "backend"),
        member("m-be-2", "backend", { status: "done", taskID: "task-a" }),
        member("m-be-retired", "backend", { retiredAt: 42, retiredReason: "done" }),
        member("m-be-3", "backend", { status: "running", taskID: "task-b" }),
      ],
    })

    const faces = buildTeamFaces([summary], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(faces.map((f) => f.id)).toEqual([
      "t1:m-arch", "t1:m-be-1", "t1:m-be-2", "t1:m-be-3",
    ])
    const backends = faces.filter((f) => f.role === "backend")
    expect(backends.map((f) => f.name)).toEqual(["后端 1", "后端 2", "后端 3"])
    expect(backends.map((f) => f.roleIndex)).toEqual([1, 2, 3])
    expect(backends.every((f) => f.roleCount === 3)).toBe(true)
    expect(faces.find((f) => f.id === "t1:m-be-2")?.description).toBe("任务 #task-a")
    expect(faces.find((f) => f.id === "t1:m-arch")?.description).toContain("边界")
  })

  test("跨团队同角色编号互不影响", () => {
    const teams = [
      team("team-a", {
        updatedAt: 200,
        members: [member("a-be-1", "backend"), member("a-be-2", "backend")],
      }),
      team("team-b", {
        updatedAt: 100,
        members: [member("b-be-1", "backend"), member("b-arch", "architect")],
      }),
    ]
    const faces = buildTeamFaces(teams, DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    const a = facesOfTeam(faces, "team-a").filter((f) => f.role === "backend")
    const b = facesOfTeam(faces, "team-b").filter((f) => f.role === "backend")
    expect(a.map((f) => f.name)).toEqual(["后端 1", "后端 2"])
    expect(a.map((f) => f.roleCount)).toEqual([2, 2])
    expect(b.map((f) => f.name)).toEqual(["后端"])
    expect(b.map((f) => f.roleIndex)).toEqual([1])
    expect(b.map((f) => f.roleCount)).toEqual([1])
  })

  test("侧栏设置清洗映射旧 cards → grid 并校验布局白名单", () => {
    expect(normalizeSidebarSettings({ layout: "cards" }).layout).toBe("grid")
    expect(normalizeSidebarSettings({ layout: "dock" }).layout).toBe("dock")
    expect(normalizeSidebarSettings({ layout: "unknown" }).layout).toBe("awake")
    expect(normalizeSidebarSettings({ layout: "grid", names: { grid: true, bogus: "yes", off: false } }).names).toEqual({ grid: true, off: false })
    expect(SIDEBAR_LAYOUT_IDS).toEqual(SIDEBAR_LAYOUTS)
    expect(FACE_STATES).toEqual(["idle", "thinking", "working", "waiting", "blocked", "done"])
  })
})

describe("team-sidebar-model: 状态、需要你分组与审批提示", () => {
  test("awaiting_approval 让负责人进入 waiting，并生成待你批准 · N 与门禁行", () => {
    const summary = team("t1", {
      planStatus: "awaiting_approval",
      needs: {
        awaitingPlan: true,
        pendingGates: [
          { taskID: "g1", title: "高风险一", role: "backend" },
          { taskID: "g2", title: "高风险二", role: "frontend" },
        ],
        awaitingAcceptance: false,
        blocked: false,
      },
      members: [
        member("m-arch", "architect"),
        member("m-be", "backend", { taskID: "task-1", status: "idle" }),
        member("m-fe", "frontend", { taskID: "task-2", status: "idle" }),
      ],
    })

    expect(teamNeedsUser(summary)).toBe(true)
    expect(teamAlertCount(summary)).toBe(3)
    const alerts = teamAlerts(summary)
    expect(alerts[0]).toEqual({ kind: "plan", text: "待你批准 · 3" })
    expect(alerts.slice(1).map((a) => a.text)).toEqual([
      "高风险任务 #g1 待确认",
      "高风险任务 #g2 待确认",
    ])

    const faces = buildTeamFaces([summary], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(statesByRole(faces)).toEqual({
      architect: "waiting",
      backend: "blocked",
      frontend: "blocked",
    })
    expect(faces.filter((f) => needsYou(f.state)).map((f) => f.role)).toEqual([
      "architect", "backend", "frontend",
    ])
  })

  test("pendingGates > 0 单独触发高风险门禁提示并阻塞对应角色", () => {
    const summary = team("t1", {
      needs: {
        awaitingPlan: false,
        pendingGates: [{ taskID: "gate-9", title: "迁移数据库", role: "backend" }],
        awaitingAcceptance: false,
        blocked: false,
      },
      members: [
        member("m-arch", "architect"),
        member("m-be", "backend", { taskID: "task-1" }),
        member("m-fe", "frontend"),
      ],
    })

    expect(teamNeedsUser(summary)).toBe(true)
    expect(teamAlertCount(summary)).toBe(1)
    expect(teamAlerts(summary)).toEqual([
      { kind: "gate", taskID: "gate-9", title: "迁移数据库", text: "高风险任务 #gate-9 待确认" },
    ])
    const faces = buildTeamFaces([summary], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(statesByRole(faces)).toEqual({
      architect: "idle",
      backend: "blocked",
      frontend: "idle",
    })
    expect(faces.filter((f) => needsYou(f.state)).map((f) => f.role)).toEqual(["backend"])
  })

  test("awaiting_acceptance 让负责人等待并进入需要你分组", () => {
    const summary = team("t1", {
      status: "awaiting_acceptance",
      needs: {
        awaitingPlan: false,
        pendingGates: [],
        awaitingAcceptance: true,
        blocked: false,
      },
    })
    expect(teamNeedsUser(summary)).toBe(true)
    expect(teamAlertCount(summary)).toBe(1)
    expect(teamAlerts(summary)).toEqual([{ kind: "acceptance", text: "待最终验收 · 1" }])
    const faces = buildTeamFaces([summary], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(statesByRole(faces)).toEqual({ architect: "waiting", backend: "idle" })
    expect(needsYou(faces[0].state)).toBe(true)
  })

  test("blocked 团队与成员异常状态全部进入 blocked/needs", () => {
    const blockedTeam = team("t1", {
      status: "blocked",
      needs: {
        awaitingPlan: false,
        pendingGates: [],
        awaitingAcceptance: false,
        blocked: true,
      },
    })
    expect(teamNeedsUser(blockedTeam)).toBe(true)
    expect(teamAlertCount(blockedTeam)).toBe(0)
    expect(teamAlerts(blockedTeam)).toEqual([{ kind: "blocked", text: "团队已阻塞 · 等待处理" }])
    const faces = buildTeamFaces([blockedTeam], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(faces.every((f) => f.state === "blocked" && needsYou(f.state))).toBe(true)

    const memberStates = buildTeamFaces(
      [team("t2", {
        members: [
          member("m1", "architect", { status: "running" }),
          member("m2", "backend", { status: "waiting" }),
          member("m3", "frontend", { status: "done" }),
          member("m4", "test", { status: "blocked" }),
          member("m5", "docs", { status: "error" }),
          member("m6", "builder", { status: "idle" }),
        ],
      })],
      DEFAULT_SIDEBAR,
      DEFAULT_ROLE_AVATARS,
    )
    expect(statesByRole(memberStates)).toEqual({
      architect: "working",
      backend: "working",
      frontend: "done",
      test: "blocked",
      docs: "blocked",
      builder: "idle",
    })
    expect(memberStates.filter((f) => needsYou(f.state)).map((f) => f.role)).toEqual(["test", "docs"])
    expect(memberStates.filter((f) => isBusy(f.state)).map((f) => f.role)).toEqual(["architect", "backend"])
  })

  test("completed 团队休眠，cancelled 团队不展示", () => {
    const completed = team("t-done", {
      status: "completed",
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false },
      members: [
        member("d-arch", "architect", { status: "done" }),
        member("d-be", "backend", { status: "running" }),
      ],
    })
    const cancelled = team("t-cancel", {
      status: "cancelled",
      needs: { awaitingPlan: true, pendingGates: [{ taskID: "x", title: "已取消" }], awaitingAcceptance: true, blocked: true },
    })
    expect(teamNeedsUser(completed)).toBe(false)
    expect(teamAlerts(completed)).toEqual([])
    const faces = buildTeamFaces([completed, cancelled], DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS)
    expect(facesOfTeam(faces, "t-cancel")).toEqual([])
    const done = facesOfTeam(faces, "t-done")
    expect(statesByRole(done)).toEqual({ architect: "done", backend: "idle" })
    expect(done.every((f) => !needsYou(f.state))).toBe(true)
  })

  test("当前会话团队标记 master 并置顶；无架构师时首位成员担任代表", () => {
    const teams = [
      team("t-other", { updatedAt: 300, members: [member("o-arch", "architect"), member("o-be", "backend")] }),
      team("t-current", {
        rootSessionID: ROOT,
        updatedAt: 50,
        members: [member("c-be", "backend", { sessionID: "ses_member_current" }), member("c-fe", "frontend")],
      }),
    ]
    const byRoot = buildTeamFaces(teams, DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS, { activeRootKey: ROOT })
    expect(byRoot[0].teamId).toBe("t-current")
    expect(byRoot.filter((f) => f.master).map((f) => f.id)).toEqual(["t-current:c-be"])
    expect(byRoot.filter((f) => f.leader).map((f) => f.id)).toEqual(["t-current:c-be", "t-other:o-arch"])
    expect(byRoot.find((f) => f.id === "t-current:c-be")?.pinned).toBe(false)
    expect(byRoot.filter((f) => f.teamId === "t-other").every((f) => !f.master)).toBe(true)

    const byRouted = buildTeamFaces(teams, DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS, { routedSessionID: "ses_member_current" })
    expect(byRouted[0].teamId).toBe("t-current")
    expect(byRouted.filter((f) => f.master).map((f) => f.id)).toEqual(["t-current:c-be"])

    const byExplicit = buildTeamFaces(teams, DEFAULT_SIDEBAR, DEFAULT_ROLE_AVATARS, { activeTeamId: "t-other" })
    expect(byExplicit[0].teamId).toBe("t-other")
    expect(byExplicit.filter((f) => f.master).map((f) => f.id)).toEqual(["t-other:o-arch"])
  })
})

describe("侧栏与头像资产静态契约", () => {
  test("12 种布局 id 均在 gui/sidebar-layouts.ts 中，许可文件随 vendored 引擎提供", () => {
    const layouts = readFileSync(new URL("../gui/sidebar-layouts.ts", import.meta.url), "utf8")
    for (const id of SIDEBAR_LAYOUT_IDS) {
      expect(layouts).toContain(`${id}:`)
    }
    expect(layouts).toContain('cards: "grid"')
    const license = readFileSync(new URL("../gui/vendor/bots-avatar/LICENSE", import.meta.url), "utf8")
    const notices = readFileSync(new URL("../gui/vendor/bots-avatar/THIRD_PARTY_NOTICES.md", import.meta.url), "utf8")
    expect(license).toContain("MIT License")
    expect(notices).toContain("MIT")
    expect(notices).toContain("Bots")
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe("侧栏分区渲染与 12 种布局", () => {
  const view = {
    Handler: (fn: any) => fn,
    Memo: (_key: string, _version: string, build: () => unknown) => build(),
  }

  function walk(node: any): any[] {
    if (!node || typeof node !== "object") return []
    const children = Array.isArray(node.children) ? node.children : [node.children]
    return [node, ...children.flatMap(walk)]
  }

  function texts(nodes: any[]): string[] {
    return nodes
      .filter((n) => n.kind === "text")
      .map((n) => (typeof n.props === "string" ? n.props : String(n.props?.text ?? "")))
  }

  test("需要你分组渲染待你批准 · N、门禁行与批准/退回快捷按钮", () => {
    const calls: string[] = []
    const summary = team("t1", {
      status: "planning",
      planStatus: "awaiting_approval",
      needs: {
        awaitingPlan: true,
        pendingGates: [{ taskID: "g1", title: "高风险迁移", role: "backend" }],
        awaitingAcceptance: false,
        blocked: false,
      },
    })
    const tree = sidebarUI.renderTeamSidebar(view, {
      teams: [summary],
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      activeRootKey: ROOT,
      onApprovePlan: () => calls.push("approve-plan"),
      onRejectPlan: () => calls.push("reject-plan"),
      onApproveGate: (teamId: string, taskID: string) => calls.push(`approve-gate:${teamId}:${taskID}`),
    })
    const nodes = walk(tree)
    expect(nodes.some((n) => n.props?.key === "needs-area")).toBe(true)
    expect(nodes.some((n) => n.props?.key === "alert:t1:plan:")).toBe(true)
    expect(nodes.some((n) => n.props?.key === "alert:t1:gate:g1")).toBe(true)
    const allText = texts(nodes)
    expect(allText.some((t) => t.includes("待你批准 · 2"))).toBe(true)
    expect(allText.some((t) => t.includes("高风险任务 #g1 待确认"))).toBe(true)
    const buttons = nodes.filter((n) => n.kind === "button")
    expect(buttons.map((n) => n.props.text)).toEqual(["批准计划", "退回修改", "批准"])
    for (const button of buttons) button.props.onPress?.()
    expect(calls).toEqual(["approve-plan", "reject-plan", "approve-gate:t1:g1"])
  })

  test("待最终验收行的“打开看板”按钮调用 onOpenBoard，而不是打开团队面板", () => {
    const calls: string[] = []
    const summary = team("t-accept", {
      status: "awaiting_acceptance",
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: true, blocked: false },
    })
    const tree = sidebarUI.renderTeamSidebar(view, {
      teams: [summary],
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      activeRootKey: OTHER_ROOT,
      callbacks: { onOpenTeam: (teamId: string) => calls.push("panel:" + teamId) },
      onOpenBoard: (teamId: string) => calls.push("board:" + teamId),
    })
    const nodes = walk(tree)
    const boardButton = nodes.find((n) => n.kind === "button" && n.props?.key === "open-board")
    expect(boardButton).toBeTruthy()
    expect(boardButton.props.text).toBe("打开看板")
    boardButton.props.onPress?.()
    expect(calls).toEqual(["board:t-accept"])
  })

  test("12 种布局与空态均可渲染", () => {
    expect(SIDEBAR_LAYOUT_IDS.length).toBe(12)
    for (const layout of SIDEBAR_LAYOUT_IDS) {
      const preview = sidebarUI.renderSidebarPreview(view, { layout })
      expect(walk(preview).length).toBeGreaterThan(0)
    }
    // 侧栏不再显示“暂无团队”之类的空态：没有运行中成员与审批行时整个分区不渲染。
    expect(sidebarUI.renderTeamSidebar(view, { teams: [], sidebar: DEFAULT_SIDEBAR })).toBeNull()
  })

  test("侧栏只显示当前团队正在运行的成员，结束任务的成员消失，无休眠/全部团队入口", () => {
    const current = team("t-cur", {
      rootSessionID: ROOT,
      updatedAt: 100,
      members: [
        member("c1", "architect", { status: "running" }),
        member("c2", "backend", { status: "done" }),
        member("c3", "frontend", { status: "done" }),
        member("c4", "test", { status: "waiting", sessionID: "ses_wait_member" }),
      ],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false },
    })
    const other = team("t-old", {
      rootSessionID: OTHER_ROOT,
      updatedAt: 900,
      members: [member("o1", "architect", { status: "running" })],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false },
    })
    const pending = team("t-wait", {
      rootSessionID: "ses_wait_root",
      updatedAt: 500,
      status: "planning",
      planStatus: "awaiting_approval",
      members: [member("w1", "architect")],
      needs: { awaitingPlan: true, pendingGates: [], awaitingAcceptance: false, blocked: false },
    })
    const calls: string[] = []
    const tree = sidebarUI.renderTeamSidebar(view, {
      teams: [current, other, pending],
      sidebar: { ...DEFAULT_SIDEBAR, layout: "names" },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      routedSessionID: ROOT,
      activeRootKey: ROOT,
      callbacks: { onOpenTeam: (teamId: string) => calls.push("open:" + teamId) },
    })
    const nodes = walk(tree)
    const allText = texts(nodes)
    // 只统计在运行的成员：running + waiting 共 2 个；done/idle 不再显示。
    expect(allText).toContain("2")
    expect(allText.some((t) => t.includes("休眠"))).toBe(false)
    expect(allText.some((t) => t.includes("全部团队"))).toBe(false)
    expect(nodes.some((n) => n.props?.key === "team-all")).toBe(false)
    const currentRows = nodes.filter((n) => typeof n.props?.key === "string" && n.props.key.startsWith("row:t-cur:"))
    expect(currentRows.some((n) => String(n.props.key).includes("c1"))).toBe(true)
    expect(currentRows.some((n) => String(n.props.key).includes("c4"))).toBe(true)
    expect(currentRows.some((n) => String(n.props.key).includes("c2"))).toBe(false)
    expect(currentRows.some((n) => String(n.props.key).includes("c3"))).toBe(false)
    expect(nodes.some((n) => String(n.props?.key ?? "").startsWith("row:t-old:"))).toBe(false)
    // 其他团队的待审批仍出现在全局“需要你”分组。
    expect(nodes.some((n) => n.props?.key === "alert:t-wait:plan:")).toBe(true)
    // 标题点击打开当前团队面板（不再跳消息）。
    const header = nodes.find((n) => n.props?.key === "team-header")
    header.props.onPress?.()
    expect(calls).toEqual(["open:t-cur"])
  })

  test("当前团队任务全部结束或没有团队时，侧栏分区不渲染", () => {
    const completed = team("t-done", {
      rootSessionID: ROOT,
      status: "completed",
      members: [member("d1", "architect", { status: "done" })],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false },
    })
    expect(sidebarUI.renderTeamSidebar(view, {
      teams: [completed],
      sidebar: DEFAULT_SIDEBAR,
      routedSessionID: ROOT,
      activeRootKey: ROOT,
    })).toBeNull()
    const idleOther = team("t-old", {
      rootSessionID: OTHER_ROOT,
      members: [member("o1", "architect", { status: "running" })],
    })
    expect(sidebarUI.renderTeamSidebar(view, {
      teams: [idleOther],
      sidebar: DEFAULT_SIDEBAR,
      routedSessionID: ROOT,
      activeRootKey: ROOT,
    })).toBeNull()
  })

  test("团队面板成员头像墙列出团队全部未退休成员（含已完成），空团队返回 null", () => {
    const full = team("t-wall", {
      rootSessionID: ROOT,
      members: [
        member("m1", "architect", { status: "running" }),
        member("m2", "backend", { status: "done" }),
        member("m3", "frontend", { status: "done", retiredAt: 123 }),
      ],
    })
    const wall = sidebarUI.renderMemberAvatarWall(view, {
      team: full,
      sidebar: { ...DEFAULT_SIDEBAR, layout: "grid" },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      routedSessionID: ROOT,
      activeRootKey: ROOT,
    })
    const wallNodes = walk(wall)
    expect(wallNodes.some((n) => String(n.props?.key ?? "").includes("wall"))).toBe(true)
    // 2 个未退休成员出现，已退休成员不出现。
    expect(wallNodes.some((n) => String(n.props?.key ?? "").includes("t-wall:m1"))).toBe(true)
    expect(wallNodes.some((n) => String(n.props?.key ?? "").includes("t-wall:m2"))).toBe(true)
    expect(wallNodes.some((n) => String(n.props?.key ?? "").includes("t-wall:m3"))).toBe(false)
    expect(sidebarUI.renderMemberAvatarWall(view, { team: null, sidebar: DEFAULT_SIDEBAR })).toBeNull()
  })

  test("团队面板成员头像墙只保留每个任务当前实现者/审查者，隐藏被返工替代的旧审查成员", () => {
    const full = {
      ...team("t-cur", {
        rootSessionID: ROOT,
        members: [
          member("m-owner", "backend", { status: "done", taskID: "t1", phase: "work", sessionID: "ses_owner", createdAt: 10 }),
          member("m-rev1", "review", { status: "done", taskID: "t1", phase: "review", sessionID: "ses_rev1", createdAt: 20 }),
          member("m-rev2", "review", { status: "running", taskID: "t1", phase: "review", sessionID: "ses_rev2", createdAt: 30 }),
          member("m-rev3", "review", { status: "done", taskID: "t1", phase: "review", sessionID: "ses_rev3", createdAt: 40, retiredAt: 50 }),
        ],
      }),
      tasks: [
        { id: "t1", status: "in_progress", authorMemberID: "m-owner", ownerSessionID: "ses_owner", reviewerMemberID: "m-rev2", reviewerSessionID: "ses_rev2" },
      ],
    }
    const wall = sidebarUI.renderMemberAvatarWall(view, {
      team: full as any,
      sidebar: { ...DEFAULT_SIDEBAR, layout: "grid" },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      routedSessionID: ROOT,
      activeRootKey: ROOT,
    })
    const nodes = walk(wall)
    const keys = nodes.map((n) => String(n.props?.key ?? ""))
    expect(keys.some((k) => k.includes("t-cur:m-owner"))).toBe(true)
    expect(keys.some((k) => k.includes("t-cur:m-rev2"))).toBe(true)
    // 被替代的旧审查者和已退休成员都不出现。
    expect(keys.some((k) => k.includes("t-cur:m-rev1"))).toBe(false)
    expect(keys.some((k) => k.includes("t-cur:m-rev3"))).toBe(false)
  })
})

describe("成员头像墙与成员头像卡片的静态能力", () => {
  const wallView = {
    Handler: (fn: any) => fn,
    Memo: (_key: string, _version: string, build: () => unknown) => build(),
  }

  function walk(node: any): any[] {
    if (!node || typeof node !== "object") return []
    const children = Array.isArray(node.children) ? node.children : [node.children]
    return [node, ...children.flatMap(walk)]
  }

  function textsOf(nodes: any[]): string[] {
    return nodes
      .filter((n) => n.kind === "text")
      .map((n) => (typeof n.props === "string" ? n.props : String(n.value ?? n.props?.text ?? "")))
  }

  function wallTeam(count: number, overrides: Record<string, any> = {}) {
    const roles = Object.keys(ROLES)
    return {
      id: "team-wall-static",
      rootSessionID: ROOT,
      title: "静态头像验收团队",
      status: "active",
      planStatus: "approved",
      updatedAt: 1000,
      revision: 42,
      members: Array.from({ length: count }, (_, index) => ({
        id: `m-${index}`,
        role: roles[index % roles.length],
        sessionID: `ses_m_${index}`,
        status: "running",
        createdAt: 10 + index,
      })),
      tasks: [],
      needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
      ...overrides,
    }
  }

  function frameOfWall(tree: any) {
    return walk(tree).find((n) => n.kind === "frame" && n.props?.key === "face-wall")
  }

  function faceFrames(tree: any) {
    return walk(tree).filter(
      (n) =>
        n.kind === "frame" &&
        typeof n.props?.key === "string" &&
        n.props.key !== "face-wall" &&
        typeof n.props?.label === "string" &&
        n.props?.pin &&
        typeof n.props.pin.left === "number" &&
        typeof n.props.pin.top === "number",
    )
  }

  test("0 成员紧凑空态：等待计划与计划待你批准文案，高度不超过 100", () => {
    const planning = wallTeam(0, { status: "planning", planStatus: "planning" })
    const planningWall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: planning,
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
    const planningTexts = textsOf(walk(planningWall))
    expect(planningTexts).toContain("等待计划")
    expect(planningTexts).toContain("团队已创建，成员尚未物化")
    expect(frameOfWall(planningWall).props.h).toBeLessThanOrEqual(100)

    const awaiting = wallTeam(0, {
      status: "planning",
      planStatus: "awaiting_approval",
      revision: 7,
      tasks: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
      needs: { awaitingPlan: true, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    })
    const awaitingWall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: awaiting,
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
    const awaitingTexts = textsOf(walk(awaitingWall))
    expect(awaitingTexts).toContain("计划待你批准")
    expect(awaitingTexts.some((text) => text.includes("计划 r7") && text.includes("3 个任务"))).toBe(true)
    expect(frameOfWall(awaitingWall).props.h).toBeLessThanOrEqual(100)
  })

  test("1–4 成员只占一行且高度一致，6/14 成员随行数递增", () => {
    const heights = new Map<number, number>()
    for (const count of [1, 2, 3, 4, 6, 14]) {
      const wall = sidebarUI.renderMemberAvatarWall(wallView, {
        team: wallTeam(count),
        sidebar: DEFAULT_SIDEBAR,
        memberAvatars: DEFAULT_ROLE_AVATARS,
        width: 340,
      })
      const h = frameOfWall(wall).props.h
      heights.set(count, h)
      const frames = faceFrames(wall)
      expect(frames).toHaveLength(count)
      expect(new Set(frames.map((frame) => frame.props.pin.top)).size).toBe(Math.ceil(count / 4))
      expect(new Set(frames.map((frame) => frame.props.pin.left)).size).toBe(Math.min(4, count))
      if (count <= 4) {
        expect(new Set(frames.map((frame) => frame.props.pin.top)).size).toBe(1)
      }
    }
    expect(heights.get(1)).toBe(heights.get(2))
    expect(heights.get(2)).toBe(heights.get(3))
    expect(heights.get(3)).toBe(heights.get(4))
    expect(heights.get(6)!).toBeGreaterThan(heights.get(4)!)
    expect(heights.get(14)!).toBeGreaterThan(heights.get(6)!)
  })

  test("working 头像直接挂在 art-box 下且无 art-bob；loop 不施加在带 pin 节点或 ui.image 上", () => {
    const wall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: wallTeam(1),
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      memberActions: { architect: "typing" },
      width: 520,
    })
    const nodes = walk(wall)
    expect(nodes.some((n) => n.props?.key === "art-bob")).toBe(false)
    const artBox = nodes.find((n) => n.props?.key === "art-box")!
    const art = nodes.find((n) => n.props?.key === "art")!
    expect(artBox).toBeTruthy()
    expect(art.kind).toBe("image")
    expect(artBox.children).toContain(art)
    expect(art.props?.pin).toEqual({ left: 3, top: 3 })
    expect(art.props?.loop).toBeUndefined()
    const desk = nodes.find((n) => n.props?.key === "desk")!
    expect(desk.props?.pin).toBeTruthy()
    expect(desk.props?.loop).toBeUndefined()
    for (const node of nodes) {
      if (node.props?.loop) {
        expect(node.props?.pin).toBeUndefined()
        expect(node.kind).not.toBe("image")
      }
    }
    const handsRow = nodes.find((n) => n.props?.key === "hands")!
    expect(handsRow?.kind).toBe("row")
    expect(handsRow?.props?.pin?.left).toBeDefined()
    expect(handsRow?.props?.pin?.right).toBeDefined()
    expect(handsRow?.props?.pin?.bottom).toBeDefined()
    expect(handsRow?.props?.justify).toBe("between")
    for (const key of ["hand-left", "hand-right"]) {
      const hand = handsRow.children.find((n: any) => n?.props?.key === key)
      expect(hand).toBeTruthy()
      expect(hand.props?.pin).toBeUndefined()
    }
  })

  test("完整卡片保留标题、统计、最近任务条、最近动态与六步进度轨，且为纯展示", () => {
    const full = wallTeam(4, {
      tasks: [
        { id: "t7-review", title: "独立审查：侧栏、设置与头像集成", status: "done" },
        { id: "t8-build", title: "构建验证", status: "review" },
      ],
      activity: [
        { type: "task.dispatched", text: "派发任务 t7-review", at: 1_700_000_000_000, taskID: "t7-review" },
        { type: "task.submitted", text: "任务 t7-review 提交结果", at: 1_700_000_060_000, taskID: "t7-review" },
        { type: "task.passed", text: "任务 t7-review 独立审查通过", at: 1_700_000_120_000, taskID: "t7-review" },
      ],
    })
    const card = sidebarUI.renderMemberFlowCard(wallView, {
      team: full,
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
    const nodes = walk(card)
    const texts = textsOf(nodes)
    expect(texts).toContain("成员头像")
    expect(texts).not.toContain("纯展示 · 不可点击")
    expect(nodes.some((n) => n.props?.key === "display-only")).toBe(false)
    expect(texts.some((text) => text.includes("2 任务") && text.includes("4 成员") && text.includes("3 条动态"))).toBe(true)
    expect(texts).toContain("静态头像验收团队")
    expect(nodes.some((n) => n.props?.key === "task-chip")).toBe(true)
    expect(texts).toContain("独立审查：侧栏、设置与头像集成")
    expect(nodes.some((n) => n.props?.key === "activity")).toBe(true)
    expect(texts).toContain("真实动态")
    expect(texts.some((text) => text.includes("任务 t7-review 独立审查通过"))).toBe(true)
    expect(nodes.some((n) => n.props?.key === "steps")).toBe(true)
    // 首次通过只显示已到达步骤：派发 — 提交审查 — 通过，隐藏返工/修订/重新提交。
    for (const label of ["派发", "提交审查", "通过"]) expect(texts).toContain(label)
    for (const label of ["返工", "修订", "重新提交"]) expect(texts).not.toContain(label)
    expect(nodes.some((n) => n.kind === "button")).toBe(false)
    expect(frameOfWall(card)).toBeTruthy()
    const frames = faceFrames(card)
    expect(frames).toHaveLength(4)
    for (const frame of frames) {
      expect(frame.props.cursor).toBe("default")
      expect(frame.props.onPress).toBeUndefined()
      expect(frame.props.role).toBeUndefined()
    }
  })

  const CARD_STEP_LABELS = ["派发", "提交审查", "返工", "修订", "重新提交", "通过"]

  function renderFlowCard(overrides: Record<string, any> = {}) {
    return sidebarUI.renderMemberFlowCard(wallView, {
      team: wallTeam(2, overrides),
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
  }

  function visibleStepRail(card: any) {
    const rail = walk(card).find((n) => n.props?.key === "steps") || null
    if (!rail) return null
    const rows = (rail.children || []).filter((n: any) => n?.kind === "row" && /^step\d+$/.test(String(n?.props?.key || "")))
    const separators = (rail.children || []).filter((n: any) => n.kind === "text" && n.props === "—")
    const entries = rows.map((row: any) => {
      const i = Number(String(row.props.key).slice(4))
      const dot = row.children.find((n: any) => n?.props?.key === "dot")
      const text = row.children.find((n: any) => n?.children?.key === "label")
      expect(dot.props.w).toBe(5)
      expect(dot.props.h).toBe(5)
      expect(text.children.size).toBe(10)
      return {
        i,
        label: CARD_STEP_LABELS[i],
        renderedLabel: text.props,
        dotFill: dot.props.fill,
        color: text.children?.color,
        weight: text.children?.weight,
      }
    })
    return { rail, entries, separators }
  }

  function visibleStepLabels(card: any): string[] {
    const visible = visibleStepRail(card)
    if (!visible) return []
    expect(visible.separators).toHaveLength(Math.max(0, visible.entries.length - 1))
    for (const entry of visible.entries) expect(entry.renderedLabel).toBe(entry.label)
    return visible.entries.map((entry) => entry.label)
  }

  function expectStepRail(card: any, expected: Array<"done" | "current" | "todo">) {
    const visibleIndices = expected.map((state, i) => (state !== "todo" ? i : -1)).filter((i) => i >= 0)
    const visible = visibleStepRail(card)
    if (visibleIndices.length === 0) {
      expect(visible).toBeNull()
      return
    }
    expect(visible).toBeTruthy()
    expect(visible!.entries.map((entry) => entry.i)).toEqual(visibleIndices)
    expect(visible!.entries.map((entry) => entry.label)).toEqual(visibleIndices.map((i) => CARD_STEP_LABELS[i]))
    expect(visible!.separators).toHaveLength(visibleIndices.length - 1)
    for (const entry of visible!.entries) {
      const state = expected[entry.i]
      const i = entry.i
      expect(entry.dotFill, `step${i} dot fill`).toBe(i === 5 ? "status-success" : "accent")
      expect(entry.color, `step${i} label color`).toBe(state === "done" ? "text-weak" : "text-base")
      expect(entry.weight, `step${i} label weight`).toBe(state === "current" ? "medium" : undefined)
    }
    for (let i = 0; i < expected.length; i++) {
      if (expected[i] === "todo") {
        expect(visible!.entries.some((entry) => entry.i === i)).toBe(false)
        expect(visible!.rail.children.some((n: any) => n?.props?.key === `step${i}`)).toBe(false)
      }
    }
  }

  const noisyActivity = [
    { type: "task.dispatched", text: "派发", at: 1, taskID: "t-rail" },
    { type: "task.submitted", text: "提交", at: 2, taskID: "t-rail" },
    { type: "task.failed_review", text: "审查未通过", at: 3, taskID: "t-rail" },
    { type: "team.message", text: "消息 1", at: 4, taskID: "t-rail" },
    { type: "team.message", text: "消息 2", at: 5, taskID: "t-rail" },
    { type: "team.message", text: "消息 3", at: 6, taskID: "t-rail" },
    { type: "task.passed", text: "通过", at: 7, taskID: "t-rail" },
  ]
  const noisyMessages = Array.from({ length: 5 }, (_, i) => ({
    id: `msg-${i}`, taskID: "t-rail", text: `消息 ${i}`,
  }))

  test("步骤轨只显示已到达步骤：各状态可见步骤集合与分隔符数（隐藏 todo）", () => {
    const cases: Array<[Record<string, any>, string[]]> = [
      [{ tasks: [] }, []],
      [{ tasks: [{ id: "t-rail", status: "pending" }] }, []],
      [{ tasks: [{ id: "t-rail", status: "cancelled" }] }, []],
      [{ tasks: [{ id: "t-rail", status: "in_progress" }] }, ["派发"]],
      [{ tasks: [{ id: "t-rail", status: "review" }] }, ["派发", "提交审查"]],
      [{ tasks: [{ id: "t-rail", status: "rework", reworkCount: 1 }] }, ["派发", "提交审查", "返工", "修订"]],
      [{ tasks: [{ id: "t-rail", status: "review", reworkCount: 1 }] }, ["派发", "提交审查", "返工", "修订", "重新提交"]],
      [{ tasks: [{ id: "t-rail", status: "done" }] }, ["派发", "提交审查", "通过"]],
      [{ tasks: [{ id: "t-rail", status: "done", reworkCount: 1 }] }, ["派发", "提交审查", "返工", "修订", "重新提交", "通过"]],
      [{ tasks: [{ id: "t-rail", status: "blocked", blockedStage: "work" }] }, ["派发"]],
      [{ tasks: [{ id: "t-rail", status: "blocked", blockedStage: "work", reworkCount: 1 }] }, ["派发", "提交审查", "返工", "修订"]],
      [{ tasks: [{ id: "t-rail", status: "blocked", blockedStage: "review" }] }, ["派发", "提交审查"]],
      [{ tasks: [{ id: "t-rail", status: "blocked", blockedStage: "merge", reworkCount: 1 }] }, ["派发", "提交审查", "返工", "修订", "重新提交"]],
    ]
    for (const [overrides, labels] of cases) {
      const card = renderFlowCard({ ...overrides, activity: noisyActivity, messages: noisyMessages })
      expect(visibleStepLabels(card)).toEqual(labels)
      if (labels.length === 0) {
        expect(walk(card).some((n) => n.props?.key === "steps")).toBe(false)
      } else {
        const visible = visibleStepRail(card)!
        expect(visible.separators).toHaveLength(labels.length - 1)
      }
    }
  })

  test("六步进度轨按当前展示任务真实状态：pending/cancelled/无任务全灰，in_progress 仅派发 current", () => {
    expectStepRail(renderFlowCard({ tasks: [], activity: noisyActivity, messages: noisyMessages }),
      ["todo", "todo", "todo", "todo", "todo", "todo"])
    for (const status of ["pending", "cancelled"]) {
      expectStepRail(renderFlowCard({
        tasks: [{ id: "t-rail", status }], activity: noisyActivity, messages: noisyMessages,
      }), ["todo", "todo", "todo", "todo", "todo", "todo"])
    }
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "in_progress" }], activity: noisyActivity, messages: noisyMessages,
    }), ["current", "todo", "todo", "todo", "todo", "todo"])
  })

  test("六步进度轨：首次 review 仅提交审查 current，rework 到修订 current，返工后 review 仅重新提交 current", () => {
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "review", reworkCount: 0 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "current", "todo", "todo", "todo", "todo"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "rework", reworkCount: 1 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "done", "done", "current", "todo", "todo"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "review", reworkCount: 1 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "done", "done", "done", "current", "todo"])
    // verdicts 含 fail 兜底同样视为已返工
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "review", verdicts: [{ decision: "fail" }] }],
      activity: [], messages: [],
    }), ["done", "done", "done", "done", "current", "todo"])
  })

  test("六步进度轨：首次通过返工三步保持灰色且不受 team.activity/team.messages 影响，返工后通过六步全亮", () => {
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "done", reworkCount: 0 }],
      activity: [], messages: [],
    }), ["done", "done", "todo", "todo", "todo", "done"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "done", reworkCount: 0 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "done", "todo", "todo", "todo", "done"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "done", reworkCount: 1 }],
      activity: [], messages: [],
    }), ["done", "done", "done", "done", "done", "done"])
  })

  test("六步进度轨：blocked 按阶段与返工史推导，且不显示绿色通过", () => {
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "blocked", blockedStage: "work", reworkCount: 0 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["current", "todo", "todo", "todo", "todo", "todo"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "blocked", blockedStage: "work", reworkCount: 1 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "done", "done", "current", "todo", "todo"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "blocked", blockedStage: "review", reworkCount: 0 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "current", "todo", "todo", "todo", "todo"])
    expectStepRail(renderFlowCard({
      tasks: [{ id: "t-rail", status: "blocked", blockedStage: "review", reworkCount: 1 }],
      activity: noisyActivity, messages: noisyMessages,
    }), ["done", "done", "done", "done", "current", "todo"])
    // 审查通过后合并阻塞：按审查阶段规则，不出现绿色通过
    for (const reworkCount of [0, 1]) {
      const card = renderFlowCard({
        tasks: [{ id: "t-rail", status: "blocked", blockedStage: "merge", reworkCount,
          verdicts: [{ decision: "pass" }] }],
        activity: noisyActivity, messages: noisyMessages,
      })
      expectStepRail(card, reworkCount
        ? ["done", "done", "done", "done", "current", "todo"]
        : ["done", "current", "todo", "todo", "todo", "todo"])
      const visible = visibleStepRail(card)!
      expect(visible.entries.some((entry) => entry.i === 5)).toBe(false)
      for (const entry of visible.entries) expect(entry.dotFill).not.toBe("status-success")
    }
  })

  test("六步进度轨跟随 lastFlow.taskID 指定的任务而非队内其它任务", () => {
    const card = renderFlowCard({
      tasks: [
        { id: "t-old", status: "done", reworkCount: 1 },
        { id: "t-cur", status: "in_progress", reworkCount: 0 },
      ],
      activity: [
        { type: "task.passed", text: "旧任务通过", at: 1, taskID: "t-old" },
        { type: "task.dispatched", text: "新任务派发", at: 2, taskID: "t-cur" },
      ],
    })
    expect(textsOf(walk(card))).toContain("t-cur")
    expectStepRail(card, ["current", "todo", "todo", "todo", "todo", "todo"])
  })

  test("测试桩缺少 ui.shimmer 时进行中任务条安全降级为 ui.text", () => {
    const active = wallTeam(2, {
      tasks: [{ id: "t-shimmer-fallback", title: "无 shimmer 宿主", status: "in_progress" }],
      activity: [{ type: "task.submitted", text: "提交结果", at: 1_700_000_000_000, taskID: "t-shimmer-fallback" }],
    })
    const card = sidebarUI.renderMemberFlowCard(wallView, {
      team: active,
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
    const nodes = walk(card)
    const chip = nodes.find((n) => n.props?.key === "task-chip")
    expect(chip).toBeTruthy()
    const parts = (chip.children || []).filter((n: any) => n && n.kind === "text")
    expect(parts).toHaveLength(3)
    for (const part of parts) {
      expect(part.kind).toBe("text")
      expect(typeof part.children?.color).toBe("string")
    }
    expect(parts[2].children?.key).toBe("status")
    expect(parts[2].children?.color).toBe("text-weak")
  })

  test("直接渲染头像墙默认纯展示，传入 onOpenFace 时仅成员帧可点击", () => {
    const staticWall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: wallTeam(6),
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
    })
    for (const node of walk(staticWall)) {
      const props = node.props || {}
      expect(Object.keys(props).some((key) => key.startsWith("on"))).toBe(false)
      expect(props.role).not.toBe("button")
      expect(props.cursor).not.toBe("pointer")
    }

    const opened: any[] = []
    const clickableWall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: wallTeam(4),
      sidebar: DEFAULT_SIDEBAR,
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 340,
      onOpenFace: (face: any) => opened.push(face),
    })
    const frames = faceFrames(clickableWall)
    expect(frames).toHaveLength(4)
    for (const frame of frames) {
      expect(frame.props.role).toBe("button")
      expect(frame.props.cursor).toBe("pointer")
      expect(frame.props.focusable).toBe(true)
      expect(typeof frame.props.onPress).toBe("function")
      expect(String(frame.props.help || "")).toContain(String(frame.props.label))
    }
    frames[2].props.onPress()
    expect(opened).toHaveLength(1)
    expect(opened[0].sessionID).toBe("ses_m_2")
    expect(opened[0].id).toBe("team-wall-static:m-2")
  })

  test("当前有效成员过滤旧审查者与退休/取消成员", () => {
    const full = team("t-cur", {
      members: [
        member("m-owner", "backend", { status: "done", taskID: "t1", phase: "work", sessionID: "ses_owner", createdAt: 10 }),
        member("m-rev1", "review", { status: "done", taskID: "t1", phase: "review", sessionID: "ses_rev1", createdAt: 20 }),
        member("m-rev2", "review", { status: "running", taskID: "t1", phase: "review", sessionID: "ses_rev2", createdAt: 30 }),
        member("m-rev3", "review", { status: "done", taskID: "t1", phase: "review", sessionID: "ses_rev3", createdAt: 40, retiredAt: 50 }),
        member("m-cancelled", "docs", { status: "cancelled", createdAt: 60 }),
      ],
      tasks: [
        { id: "t1", status: "in_progress", authorMemberID: "m-owner", ownerSessionID: "ses_owner", reviewerMemberID: "m-rev2", reviewerSessionID: "ses_rev2" },
      ],
    })
    const current = sidebarUI.selectCurrentTeamMembers(full as any)
    const ids = current.map((m: any) => m.id)
    expect(ids).toContain("m-owner")
    expect(ids).toContain("m-rev2")
    expect(ids).not.toContain("m-rev1")
    expect(ids).not.toContain("m-rev3")
    expect(ids).not.toContain("m-cancelled")
  })

  test("布局感知头像墙：12 布局均渲染且 awake 休眠 >6 切 3/4 列头像-only、chats 带摘要、teams 带标题", () => {
    const statuses = ["running", "done", "blocked", "idle"]
    const layoutTeam = (count: number, override: Record<string, any> = {}) => {
      const roles = Object.keys(ROLES)
      return wallTeam(count, {
        members: Array.from({ length: count }, (_, index) => ({
          id: `m-${index}`,
          role: roles[index % roles.length],
          sessionID: `ses_l_${index}`,
          status: statuses[index % statuses.length],
          createdAt: 10 + index,
        })),
        ...override,
      })
    }
    for (const layout of SIDEBAR_LAYOUT_IDS) {
      const teamNow = layoutTeam(7)
      const wall = sidebarUI.renderMemberAvatarWall(wallView, {
        team: teamNow,
        sidebar: { ...DEFAULT_SIDEBAR, layout },
        memberAvatars: DEFAULT_ROLE_AVATARS,
        width: 320,
        layoutAware: true,
      })
      const nodes = walk(wall)
      const stage = frameOfWall(wall)
      expect(stage).toBeTruthy()
      expect(Number(stage.props.h)).toBeGreaterThanOrEqual(76)
      // 成员 frame 数量：需要你（blocked）成员单独成组；pile 以主成员 + 最多 5 个堆叠呈现。
      const memberFrames = nodes.filter(
        (n) => n.kind === "frame" && String(n.props?.key ?? "").startsWith("team-wall-static:") && n.props?.pin,
      )
      const needsCount = teamNow.members.filter((m: any) => m.status === "blocked").length
      const mainCount = 7 - needsCount
      const expectedFrames = layout === "pile" ? needsCount + 1 + Math.min(5, mainCount - 1) : 7
      expect(memberFrames).toHaveLength(expectedFrames)
    }

    const manySleeping = layoutTeam(8, {
      members: [
        { id: "m-run", role: "architect", sessionID: "ses_run", status: "running", createdAt: 1 },
        ...Array.from({ length: 7 }, (_, index) => ({
          id: `m-s${index}`,
          role: Object.keys(ROLES)[index % Object.keys(ROLES).length],
          sessionID: `ses_s${index}`,
          status: "done",
          createdAt: 10 + index,
        })),
      ],
    })
    const awake = sidebarUI.renderMemberAvatarWall(wallView, {
      team: manySleeping,
      sidebar: { ...DEFAULT_SIDEBAR, layout: "awake", fill: { awake: false } },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 520,
      layoutAware: true,
    })
    const awakeNodes = walk(awake)
    const sleeping = awakeNodes.filter(
      (n) => n.kind === "frame" && String(n.props?.key ?? "").startsWith("team-wall-static:") && n.props?.opacity === 0.55,
    )
    expect(sleeping).toHaveLength(7)
    expect(new Set(sleeping.map((n) => n.props.pin.left)).size).toBe(4)
    for (const frame of sleeping) {
      expect(walk(frame).some((n) => n.props?.key === "name")).toBe(false)
      expect(String(frame.props.help || "")).toContain(String(frame.props.label))
    }

    const chats = sidebarUI.renderMemberAvatarWall(wallView, {
      team: layoutTeam(4, {
        activity: [{ type: "task.submitted", text: "提交了实现结果", at: 500, sessionID: "ses_l_1" }],
      }),
      sidebar: { ...DEFAULT_SIDEBAR, layout: "chats" },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 320,
      layoutAware: true,
    })
    const chatsNodes = walk(chats)
    expect(chatsNodes.some((n) => n.props?.key === "summary")).toBe(true)
    expect(chatsNodes.some((n) => n.kind === "text" && (n.children as any)?.key === "s" && String(n.props ?? "") === "提交了实现结果")).toBe(true)
    const chatsSummaryFrames = chatsNodes.filter(
      (n) => n.kind === "frame" && String(n.props?.key ?? "").startsWith("team-wall-static:") && walk(n).some((c) => c.props?.key === "summary"),
    )
    expect(chatsSummaryFrames.length).toBeGreaterThan(0)
    for (const frame of chatsSummaryFrames) {
      const summary = walk(frame).find((n) => n.props?.key === "summary")!
      const artBox = walk(frame).find((n) => n.props?.key === "art-box")!
      expect(Number(summary.props?.pin?.top)).toBeLessThan(Number(artBox.props?.pin?.top))
      expect(summary.props?.fill).toBe("surface-2")
      expect(summary.props?.role).toBeUndefined()
    }

    const teamsWall = sidebarUI.renderMemberAvatarWall(wallView, {
      team: layoutTeam(4),
      sidebar: { ...DEFAULT_SIDEBAR, layout: "teams" },
      memberAvatars: DEFAULT_ROLE_AVATARS,
      width: 320,
      layoutAware: true,
    })
    expect(walk(teamsWall).some((n) => n.props?.key === "team-title-row")).toBe(true)
  })

  test("团队面板头像墙消费 names/fill/needsPlace/needsSize/news 五个设置并随设置变化", () => {
    const settingsTeam = wallTeam(6, {
      id: "team-wall-settings",
      members: [
        { id: "m-run", role: "architect", sessionID: "ses_ws_run", status: "running", createdAt: 1 },
        { id: "m-done1", role: "backend", sessionID: "ses_ws_d1", taskID: "t1", status: "done", createdAt: 2 },
        { id: "m-done2", role: "review", sessionID: "ses_ws_d2", taskID: "t2", status: "done", createdAt: 3 },
        { id: "m-done3", role: "frontend", sessionID: "ses_ws_d3", status: "done", createdAt: 4 },
        { id: "m-blocked", role: "test", sessionID: "ses_ws_blk", taskID: "t3", status: "blocked", createdAt: 5 },
        { id: "m-run2", role: "docs", sessionID: "ses_ws_run2", taskID: "t4", status: "running", createdAt: 6 },
      ],
      tasks: [
        { id: "t1", title: "任务一", status: "done" },
        { id: "t2", title: "任务二", status: "review" },
        { id: "t3", title: "任务三", status: "review" },
        { id: "t4", title: "任务四", status: "rework", reworkCount: 1 },
      ],
      messages: [{ id: "msg", fromRole: "backend", toRole: "lead", fromTaskID: "t1", text: "任务 t1 接口已完成", createdAt: 100 }],
    })
    const render = (sidebar: Record<string, any>, width = 344) => {
      const tree = sidebarUI.renderMemberAvatarWall(wallView, {
        team: settingsTeam,
        sidebar: { ...DEFAULT_SIDEBAR, ...sidebar },
        memberAvatars: DEFAULT_ROLE_AVATARS,
        width,
        layoutAware: true,
      })
      return { tree, nodes: walk(tree), stage: frameOfWall(tree) }
    }
    const namesOff = render({ layout: "grid", names: { grid: false }, news: "off" })
    const namesOn = render({ layout: "grid", names: { grid: true }, news: "off" })
    expect(namesOff.nodes.some((n) => n.props?.key === "name")).toBe(false)
    expect(namesOn.nodes.some((n) => n.props?.key === "name")).toBe(true)
    expect(JSON.stringify(namesOff.tree)).not.toBe(JSON.stringify(namesOn.tree))

    const fillOff = render({ layout: "awake", fill: { awake: false }, news: "off" })
    const fillOn = render({ layout: "awake", fill: { awake: true }, news: "off" })
    expect(JSON.stringify(fillOff.tree)).not.toBe(JSON.stringify(fillOn.tree))
    const bigFaceCount = (nodes: any[]) => nodes.filter((n) => {
      if (n.kind !== "frame" || !String(n.props?.key ?? "").startsWith("team-wall-settings:")) return false
      return walk(n).some((c) => c.props?.key === "art" && c.props?.w === 60)
    }).length
    expect(bigFaceCount(fillOn.nodes)).toBe(3)
    expect(bigFaceCount(fillOff.nodes)).toBe(2)

    const above = render({ layout: "grid", needsPlace: "above", news: "off" })
    const below = render({ layout: "grid", needsPlace: "below", news: "off" })
    expect(JSON.stringify(above.tree)).not.toBe(JSON.stringify(below.tree))
    const small = render({ layout: "grid", needsSize: "small", news: "off" })
    const large = render({ layout: "grid", needsSize: "large", news: "off" })
    expect(JSON.stringify(small.tree)).not.toBe(JSON.stringify(large.tree))
    const needsFrame = (nodes: any[]) => nodes.find((n) => n.kind === "frame" && n.props?.key === "team-wall-settings:m-blocked")!
    const artSize = (frame: any) => walk(frame).find((n) => n.props?.key === "art")!.props.w
    expect(artSize(needsFrame(small.nodes))).toBe(32)
    expect(artSize(needsFrame(large.nodes))).toBe(60)

    const words = render({ layout: "grid", names: { grid: true }, news: "words" })
    const icon = render({ layout: "grid", names: { grid: true }, news: "icon" })
    const off = render({ layout: "grid", names: { grid: true }, news: "off" })
    expect(words.nodes.some((n) => n.props?.key === "summary")).toBe(true)
    const wordsFrames = words.nodes.filter(
      (n) => n.kind === "frame" && String(n.props?.key ?? "").startsWith("team-wall-settings:") && walk(n).some((c) => c.props?.key === "summary"),
    )
    expect(wordsFrames.length).toBeGreaterThan(0)
    for (const frame of wordsFrames) {
      const summary = walk(frame).find((n) => n.props?.key === "summary")!
      const artBox = walk(frame).find((n) => n.props?.key === "art-box")!
      const name = walk(frame).find((n) => n.props?.key === "name")!
      expect(Number(summary.props?.pin?.top)).toBeLessThan(Number(artBox.props?.pin?.top))
      expect(Number(name.props?.pin?.top)).toBeGreaterThan(Number(artBox.props?.pin?.top) + Number(artBox.props?.h))
      expect(summary.props?.h).toBe(17)
      expect(summary.props?.radius).toBe(6)
      expect(summary.props?.fill).toBe("surface-2")
      expect(summary.props?.border).toBe("border-weak")
      expect(summary.props?.role).toBeUndefined()
    }
    expect(icon.nodes.some((n) => n.props?.key === "summary")).toBe(false)
    expect(icon.nodes.some((n) => n.props?.key === "news")).toBe(true)
    expect(off.nodes.some((n) => n.props?.key === "summary" || n.props?.key === "news")).toBe(false)
    expect(JSON.stringify(words.tree)).not.toBe(JSON.stringify(icon.tree))
    expect(JSON.stringify(icon.tree)).not.toBe(JSON.stringify(off.tree))
    // 需要你成员不显示摘要或图标。
    const blockedWords = walk(needsFrame(words.nodes))
    const blockedIcon = walk(needsFrame(icon.nodes))
    expect(blockedWords.some((n) => n.props?.key === "summary" || n.props?.key === "news")).toBe(false)
    expect(blockedIcon.some((n) => n.props?.key === "summary" || n.props?.key === "news")).toBe(false)
  })

  test("实际头像墙需要你成员在名称下方显示状态行：waiting 黄色「需要你」，blocked 红色「已阻塞」，隐藏名称仍可见", () => {
    const team = wallTeam(3, {
      id: "team-needs-status",
      members: [
        { id: "m-wait", role: "architect", sessionID: "ses_ns_wait", status: "running", createdAt: 1 },
        { id: "m-block", role: "backend", sessionID: "ses_ns_block", status: "blocked", createdAt: 2 },
        { id: "m-run", role: "frontend", sessionID: "ses_ns_run", status: "running", createdAt: 3 },
      ],
      needs: { awaitingPlan: true, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
    })
    for (const showNames of [true, false]) {
      for (const needsPlace of ["above", "below"]) {
        for (const needsSize of ["small", "large"]) {
          const tree = sidebarUI.renderMemberAvatarWall(wallView, {
            team,
            sidebar: {
              ...DEFAULT_SIDEBAR,
              layout: "grid",
              names: { grid: showNames },
              needsPlace,
              needsSize,
              news: "off",
            },
            memberAvatars: DEFAULT_ROLE_AVATARS,
            width: 344,
            layoutAware: true,
          })
          const nodes = walk(tree)
          const stage = frameOfWall(tree)
          const stageW = Number(stage.props.w)
          const stageH = Number(stage.props.h)
          const frames = faceFrames(tree)
          expect(frames).toHaveLength(3)
          for (const frame of frames) {
            expect(frame.props.pin.left).toBeGreaterThanOrEqual(0)
            expect(frame.props.pin.top).toBeGreaterThanOrEqual(0)
            expect(frame.props.pin.left + frame.props.w).toBeLessThanOrEqual(stageW)
            expect(frame.props.pin.top + frame.props.h).toBeLessThanOrEqual(stageH)
          }
          for (let i = 0; i < frames.length; i++) {
            for (let j = i + 1; j < frames.length; j++) {
              const a = frames[i].props.pin
              const b = frames[j].props.pin
              const overlapX = a.left < b.left + frames[j].props.w && b.left < a.left + frames[i].props.w
              const overlapY = a.top < b.top + frames[j].props.h && b.top < a.top + frames[i].props.h
              expect(overlapX && overlapY).toBe(false)
            }
          }
          const needsFrame = (id: string) => frames.find((f) => f.props.key === `team-needs-status:${id}`)!
          for (const [id, expectedText, expectedColor] of [
            ["m-wait", "需要你", "status-warning"],
            ["m-block", "已阻塞", "status-danger"],
          ] as const) {
            const frame = needsFrame(id)
            const status = walk(frame).find((n) => n.props?.key === "status")
            expect(status).toBeTruthy()
            const statusText = walk(status).find((n) => n.kind === "text")!
            expect(statusText.props).toBe(expectedText)
            expect(statusText.children.color).toBe(expectedColor)
            expect(statusText.children.size).toBe(10)
            const statusTop = Number(status.props.pin.top)
            const name = walk(frame).find((n) => n.props?.key === "name")
            if (showNames) {
              expect(name).toBeTruthy()
              expect(statusTop).toBeGreaterThanOrEqual(Number(name.props.pin.top))
              expect(statusTop).toBeGreaterThan(Number(walk(frame).find((n) => n.props?.key === "art-box")!.props.h))
            } else {
              expect(name).toBeUndefined()
              const artBox = walk(frame).find((n) => n.props?.key === "art-box")!
              expect(statusTop).toBeGreaterThanOrEqual(Number(artBox.props.pin.top) + Number(artBox.props.h))
            }
            expect(statusTop + Number(status.props.h || 13)).toBeLessThanOrEqual(Number(frame.props.h))
          }
          // 非需要你成员不渲染状态行。
          expect(walk(needsFrame("m-run")).some((n) => n.props?.key === "status")).toBe(false)
          expect(nodes.some((n) => n.props?.key === "needs-title")).toBe(true)
        }
      }
    }
  })
})

// 与 TeamEngine.listTeams 的集成：真实创建团队 → 提交计划 → 批准计划 → 门禁审批。

const ROOT_SESSION = ROOT

class MockEnv {
  lockPath = `/private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode-agent-team-qa-sidebar-${crypto.randomUUID()}.lock`
  store = new Map<string, any>()
  sessions = new Map<string, any>()
  counter = 0
  closed = false

  constructor() {
    this.sessions.set(ROOT_SESSION, {
      id: ROOT_SESSION,
      title: "Root",
      location: { directory: "/work" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      time: { created: 1, updated: 1 },
    })
  }

  close() {
    this.closed = true
  }

  ctx(): any {
    const env = this
    return {
      __teamLockPath: env.lockPath,
      location: { directory: "/work" },
      storage: {
        async get(key: string) {
          return env.store.has(key) ? JSON.parse(JSON.stringify(env.store.get(key))) : undefined
        },
        async set(key: string, value: any) {
          env.store.set(key, JSON.parse(JSON.stringify(value)))
        },
        async remove(key: string) {
          env.store.delete(key)
        },
        async scan(options: any) {
          const keys = [...env.store.keys()].filter((key) => key.startsWith(options?.prefix || "")).sort()
          let start = 0
          if (options?.after) start = keys.indexOf(options.after) + 1
          const limit = options?.limit || 100
          const page = keys.slice(start, start + limit)
          const entries = page.map((key) => ({ key, value: JSON.parse(JSON.stringify(env.store.get(key))) }))
          const next = start + limit < keys.length ? page[page.length - 1] : undefined
          return { entries, next }
        },
      },
      session: {
        async create(input: any) {
          const id = `ses_mem_${++env.counter}`
          const info = {
            id,
            parentID: input.parentID,
            title: input.title,
            agent: input.agent,
            location: input.location,
            permissions: input.permissions,
            metadata: input.metadata,
            model: input.model,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0,
            time: { created: Date.now(), updated: Date.now() },
          }
          env.sessions.set(id, info)
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async get(input: any) {
          const info = env.sessions.get(input.sessionID)
          if (!info) throw new Error("session not found")
          return { data: JSON.parse(JSON.stringify(info)) }
        },
        async prompt(input: any) {
          if (!env.sessions.has(input.sessionID)) throw new Error("session not found")
          return {}
        },
        async interrupt() {
          return {}
        },
      },
      event: {
        subscribe() {
          return { async *[Symbol.asyncIterator]() {} }
        },
      },
    }
  }
}

const cleanupEngines: TeamEngine[] = []
const cleanupEnvs: MockEnv[] = []

afterEach(async () => {
  for (const engine of cleanupEngines.splice(0)) {
    try {
      await engine.stop()
    } catch {
      // ignore
    }
  }
  for (const env of cleanupEnvs.splice(0)) env.close()
})

describe("listTeams 摘要配合侧栏头像", () => {
  test("计划审批与高风险门禁的 needs/members 摘要驱动侧栏头像与审批文案", async () => {
    const env = new MockEnv()
    cleanupEnvs.push(env)
    const engine = new TeamEngine(env.ctx(), { emitChanged: async () => {} })
    cleanupEngines.push(engine)
    await engine.start()

    const created = await engine.createTeam(ROOT_SESSION, {
      title: "侧栏集成团队",
      brief: "Verify sidebar model with real listTeams summary",
      acceptanceCriteria: ["listTeams returns members and needs"],
      template: "standard",
      concurrency: 2,
    })
    expect(created.ok).toBe(true)

    const proposed = await engine.proposePlan(ROOT_SESSION, {
      summary: "两步计划",
      tasks: [
        {
          id: "high",
          title: "高风险迁移",
          description: "需要人工确认",
          acceptanceCriteria: ["approved"],
          role: "backend",
          mode: "write",
          writeScopes: ["src/high"],
          requiredEvidence: ["test"],
          requiresApproval: true,
        },
        {
          id: "normal",
          title: "常规实现",
          description: "正常派发",
          acceptanceCriteria: ["done"],
          role: "backend",
          mode: "write",
          writeScopes: ["src/normal"],
          requiredEvidence: ["test"],
        },
      ],
    })
    expect(proposed.ok).toBe(true)

    let listed = await engine.listTeams()
    let summary = listed.teams.find((t) => t.id === ROOT_SESSION)
    expect(summary.needs.awaitingPlan).toBe(true)
    expect(summary.needs.pendingGates).toEqual([
      { taskID: "high", title: "高风险迁移", role: "backend" },
    ])
    expect(summary.members).toEqual([])
    expect(teamNeedsUser(summary)).toBe(true)
    expect(teamAlertCount(summary)).toBe(2)
    expect(teamAlerts(summary).map((a) => a.text)).toEqual([
      "待你批准 · 2",
      "高风险任务 #high 待确认",
    ])

    // 未批准计划时引擎尚未物化任何成员，侧栏仍通过 teamAlerts 显示审批行。
    expect(buildTeamFaces(listed.teams, listed.settings.sidebar, listed.settings.memberAvatars, {
      activeRootKey: ROOT_SESSION,
    })).toEqual([])

    const snap = await engine.snapshot(ROOT_SESSION)
    const approved = await engine.approvePlan(ROOT_SESSION, snap.team.revision)
    expect(approved.ok).toBe(true)

    const saved = await engine.setSettings({
      sidebar: { layout: "dock" },
      memberAvatars: {
        backend: { avatarId: "rocket", material: "metal", color: "#123abc" },
      },
    })
    expect(saved.ok).toBe(true)

    listed = await engine.listTeams()
    summary = listed.teams.find((t) => t.id === ROOT_SESSION)
    expect(summary.planStatus).toBe("approved")
    expect(summary.needs.awaitingPlan).toBe(false)
    expect(summary.needs.pendingGates).toEqual([
      { taskID: "high", title: "高风险迁移", role: "backend" },
    ])
    expect(summary.members.length).toBe(1)
    expect(summary.members[0]).toMatchObject({ role: "backend", status: "running", taskID: "normal" })
    expect(typeof summary.members[0].id).toBe("string")
    expect(typeof summary.members[0].sessionID).toBe("string")
    expect(listed.settings.sidebar.layout).toBe("dock")
    expect(listed.settings.memberAvatars.backend).toEqual({ avatarId: "rocket", material: "metal", color: "#123abc" })

    const faces = buildTeamFaces(listed.teams, listed.settings.sidebar, listed.settings.memberAvatars, {
      activeRootKey: ROOT_SESSION,
    })
    const backendFace = faces.find((f) => f.teamId === ROOT_SESSION && f.role === "backend")
    expect(backendFace).toMatchObject({
      avatarId: "rocket",
      material: "metal",
      color: "#123abc",
      state: "blocked",
      taskID: "normal",
      sessionID: summary.members[0].sessionID,
    })
    expect(needsYou(backendFace!.state)).toBe(true)
    expect(faces.filter((f) => f.master).map((f) => f.id)).toEqual([backendFace!.id])
    expect(faces.find((f) => f.master)?.avatarId).toBe("rocket")
    expect(faces[0].teamId).toBe(ROOT_SESSION)
    expect(teamAlerts(summary).map((a) => a.text)).toEqual(["高风险任务 #high 待确认"])

    const gated = await engine.approveTaskGate(ROOT_SESSION, "high")
    expect(gated.ok).toBe(true)
    listed = await engine.listTeams()
    summary = listed.teams.find((t) => t.id === ROOT_SESSION)
    expect(summary.needs.pendingGates).toEqual([])
    expect(teamNeedsUser(summary)).toBe(false)
    expect(teamAlertCount(summary)).toBe(0)
  })
})
