import { describe, expect, mock, test } from "bun:test"
import { readFileSync } from "node:fs"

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
const sidebarUI = await import("../gui/sidebar.ts")
const scenes = await import("../gui/member-scenes.ts")
const settingsUI = await import("../gui/sidebar-settings.ts")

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

function view() {
  return { Handler: (fn: any) => fn, Memo: (_key: string, _version: any, build: () => any) => build() }
}

function face(role = "builder", roleCount = 1, state = "working") {
  return {
    id: `team-scene:${role}`,
    teamId: "team-scene",
    teamName: "场景验收",
    teamStatus: "active",
    name: role,
    role,
    roleIndex: 1,
    roleCount,
    avatarId: "cat",
    material: "solid",
    color: "#14b3a5",
    state,
    description: "场景验收",
    news: null,
    sessionID: null,
    taskID: null,
    createdAt: 1,
    leader: false,
    master: false,
    pinned: false,
  } as any
}

function teamWith(role: string, status = "running", roleCount = 1) {
  const members = Array.from({ length: roleCount }, (_, index) => ({
    id: `m-${index}`,
    role,
    sessionID: `ses_scene_${index}`,
    status,
    createdAt: 10 + index,
  }))
  return {
    id: "team-scene-wall",
    rootSessionID: "ses_scene_root",
    title: "场景验收团队",
    status: "active",
    planStatus: "approved",
    revision: 1,
    updatedAt: 1000,
    members,
    tasks: [],
    activity: [],
    messages: [],
    needs: { awaitingPlan: false, pendingGates: [], awaitingAcceptance: false, blocked: false, dispatchPaused: false },
  }
}

function wallOf(team: any, extra: Record<string, any> = {}, width = 520) {
  return collect(sidebarUI.renderMemberAvatarWall(view(), {
    team,
    sidebar: model.normalizeSidebarSettings({}),
    memberAvatars: null,
    width,
    ...extra,
  }))
}

function faceFrame(nodes: Node[], teamId: string, memberId: string) {
  return nodes.find((n) => n.kind === "frame" && n.props?.key === `${teamId}:${memberId}`)
}

function artBoxOf(frame: Node) {
  return collect(frame).find((n) => n.props?.key === "art-box")!
}

describe("成员动作：auto 映射与规范化", () => {
  test("auto 默认映射覆盖 7 个角色，未知角色回退 typing", () => {
    const expected: Record<string, string> = {
      architect: "blueprint",
      backend: "terminal",
      frontend: "design",
      test: "testing",
      review: "review-paper",
      docs: "writing",
      builder: "typing",
    }
    for (const [role, action] of Object.entries(expected)) {
      expect(scenes.resolveMemberAction(role, null)).toBe(action as any)
      expect(scenes.resolveMemberAction(role, { [role]: "auto" } as any)).toBe(action as any)
    }
    expect(scenes.resolveMemberAction("unknown-role", null)).toBe("typing")
    expect(scenes.DEFAULT_MEMBER_ACTIONS).toEqual({
      architect: "auto",
      backend: "auto",
      frontend: "auto",
      test: "auto",
      review: "auto",
      docs: "auto",
      builder: "auto",
    })
  })

  test("显式动作覆盖 auto，非法值回退 auto，off 返回 off", () => {
    expect(scenes.resolveMemberAction("review", { review: "off" })).toBe("off")
    expect(scenes.resolveMemberAction("builder", { builder: "review-paper" })).toBe("review-paper")
    expect(scenes.resolveMemberAction("backend", { backend: "typing" })).toBe("typing")
    expect(scenes.resolveMemberAction("backend", { backend: "bogus" as any })).toBe("terminal")
    expect(scenes.resolveMemberAction("review", { review: 42 as any })).toBe("review-paper")
  })

  test("normalizeMemberActions 只保留 7 个角色键，非法值回退 auto，缺省补齐，未知角色丢弃", () => {
    const normalized = scenes.normalizeMemberActions({
      review: "off",
      builder: "terminal",
      backend: "nope",
      hacker: "typing",
    })
    expect(Object.keys(normalized).sort()).toEqual(Object.keys(scenes.DEFAULT_MEMBER_ACTIONS).sort())
    expect(normalized.review).toBe("off")
    expect(normalized.builder).toBe("terminal")
    expect(normalized.backend).toBe("auto")
    expect(normalized.architect).toBe("auto")
    expect((normalized as any).hacker).toBeUndefined()
    expect(scenes.normalizeMemberActions("bad")).toEqual(scenes.DEFAULT_MEMBER_ACTIONS)
  })
})

describe("成员动作场景库：节点结构与 loop/pin 约束", () => {
  const cases: Array<{
    action: any
    keys: string[]
    icons?: string[]
  }> = [
    { action: "typing", keys: ["desk", "keys", "hands", "key0", "hand-left", "hand-right"] },
    { action: "review-paper", keys: ["paper", "paper-check", "pen", "pen-body"], icons: ["check"] },
    { action: "terminal", keys: ["terminal", "term-prompt", "term-caret", "term-cursor"] },
    { action: "blueprint", keys: ["blueprint", "blueprint-blocks", "blueprint-block0", "blueprint-ruler"] },
    { action: "writing", keys: ["writing", "book", "book-page", "writing-pen", "writing-line1"], icons: ["file-document"] },
    { action: "testing", keys: ["testing-box", "checklist", "test-dots", "pass-dot0"], icons: ["checklist"] },
    { action: "design", keys: ["design-board", "design-monitor", "design-swatches", "swatch0"], icons: ["monitor"] },
    { action: "inspect", keys: ["lens", "lens-icon", "specks", "speck0"], icons: ["magnifying-glass"] },
  ]

  for (const item of cases) {
    test(`${item.action} 渲染道具叠层、loop 仅 in-flow 且只用 blink/slide、不越界`, () => {
      const scene = scenes.renderMemberScene(face("builder", 2), 48, item.action) as any[]
      expect(scene.length).toBeGreaterThan(0)
      const nodes = collect(scene)
      for (const key of item.keys) {
        expect(nodes.some((n) => n.props?.key === key)).toBe(true)
      }
      for (const icon of item.icons ?? []) {
        expect(nodes.some((n) => n.kind === "icon" && n.value === icon)).toBe(true)
      }
      let loops = 0
      for (const node of nodes) {
        if (node.props?.loop) {
          loops += 1
          expect(String(node.props.loop)).toMatch(/^(blink|slide):/)
          expect(node.props?.pin).toBeUndefined()
          expect(node.kind).not.toBe("image")
        }
        if (node.props?.pin) {
          expect(node.props?.loop).toBeUndefined()
          const pin = node.props.pin
          if (typeof pin.left === "number") {
            expect(pin.left).toBeGreaterThanOrEqual(0)
            const w = typeof node.props.w === "number" ? node.props.w : 0
            expect(pin.left + w).toBeLessThanOrEqual(48 + 6)
          }
          if (typeof pin.bottom === "number") {
            expect(pin.bottom).toBeGreaterThanOrEqual(0)
          }
        }
      }
      expect(loops).toBeGreaterThan(0)
      expect(nodes.some((n) => n.kind === "image")).toBe(false)
    })
  }

  test("off 返回空叠层，仅保留 working 姿态静帧", () => {
    expect(scenes.renderMemberScene(face(), 48, "off")).toEqual([])
    const team = teamWith("review")
    const nodes = wallOf(team, { memberActions: { review: "off" } })
    const frame = faceFrame(nodes, team.id, "m-0")!
    const box = artBoxOf(frame)
    const boxNodes = collect(box)
    expect(boxNodes.some((n) => n.props?.key === "paper")).toBe(false)
    expect(boxNodes.some((n) => typeof n.props?.loop === "string")).toBe(false)
    expect(boxNodes.find((n) => n.props?.key === "art")?.props?.src).toBeTruthy()
  })
})

describe("成员动作接入头像墙", () => {
  test("review 默认 review-paper，builder 切到 terminal，非 working 与 <32px 不画道具", () => {
    const reviewTeam = teamWith("review")
    const nodes = wallOf(reviewTeam)
    const frame = faceFrame(nodes, reviewTeam.id, "m-0")!
    const artNodes = collect(artBoxOf(frame))
    expect(artNodes.some((n) => n.props?.key === "paper")).toBe(true)
    expect(artNodes.some((n) => n.kind === "icon" && n.value === "check")).toBe(true)
    for (const node of nodes) {
      if (node.props?.loop) {
        expect(node.props?.pin).toBeUndefined()
        expect(node.kind).not.toBe("image")
      }
    }

    const builderTeam = teamWith("builder")
    const terminalNodes = wallOf(builderTeam, { memberActions: { builder: "terminal" } })
    const terminalFrame = faceFrame(terminalNodes, builderTeam.id, "m-0")!
    expect(collect(artBoxOf(terminalFrame)).some((n) => n.props?.key === "terminal")).toBe(true)

    const doneTeam = teamWith("review", "done")
    const doneNodes = wallOf(doneTeam)
    const doneBox = artBoxOf(faceFrame(doneNodes, doneTeam.id, "m-0")!)
    const doneChildren = collect(doneBox)
    expect(doneChildren.some((n) => n.props?.key === "paper")).toBe(false)
    expect(doneChildren.some((n) => typeof n.props?.loop === "string")).toBe(false)

    const smallTeam = teamWith("review")
    const smallNodes = wallOf(smallTeam, {}, 200)
    const smallFrame = faceFrame(smallNodes, smallTeam.id, "m-0")!
    expect(smallFrame.props.w - 12).toBeLessThan(32)
    const smallBox = artBoxOf(smallFrame)
    expect(collect(smallBox).some((n) => n.props?.key === "paper")).toBe(false)
    expect(collect(smallBox).some((n) => typeof n.props?.loop === "string")).toBe(false)
  })

  test("道具为右下角序号徽标留白，不遮挡名字行，保留 news 角标", () => {
    const team = teamWith("review", "running", 2)
    team.messages = [{ fromRole: "review", text: "审查已完成" }] as any
    const nodes = wallOf(team, { layoutAware: true, sidebar: model.normalizeSidebarSettings({ layout: "grid", names: { grid: true }, news: "icon" }) })
    const frame = faceFrame(nodes, team.id, "m-0")!
    const box = artBoxOf(frame)
    const boxW = Number(box.props.w)
    const artNodes = collect(box)
    const badge = artNodes.find((n) => n.props?.key === "roleNo")!
    expect(badge).toBeTruthy()
    const badgeLeft = boxW - Number(badge.props.w)
    const paper = artNodes.find((n) => n.props?.key === "paper")!
    expect(Number(paper.props.pin.left) + Number(paper.props.w)).toBeLessThan(badgeLeft)
    const name = collect(frame).find((n) => n.props?.key === "name")!
    expect(Number(name.props.pin.top)).toBeGreaterThanOrEqual(Number(box.props.h))
    expect(artNodes.some((n) => n.props?.key === "news")).toBe(true)
    expect(artNodes.some((n) => n.props?.key === "paper")).toBe(true)
  })
})

describe("设置页「成员动作」分组", () => {
  test("渲染 7 行角色下拉，选项含自动/全部动作/关闭，并能触发回调保存", () => {
    const calls: Array<[string, string]> = []
    const tree = settingsUI.renderSidebarSettings(view(), {
      sidebar: model.normalizeSidebarSettings({}),
      memberAvatars: null,
      memberActions: { review: "off", builder: "review-paper" },
      onChangeSidebar: () => {},
      onChangeMemberAction: (roleId: string, actionId: string) => calls.push([roleId, actionId]),
    })
    const nodes = collect(tree)
    const groups = nodes.filter((n) => n.kind === "settingsList")
    expect(groups.some((n) => n.props?.title === "成员动作")).toBe(true)

    const roles = ["architect", "backend", "frontend", "test", "review", "docs", "builder"]
    for (const role of roles) {
      const row = nodes.find((n) => n.props?.id === `team.memberAction.${role}`)
      expect(row).toBeTruthy()
      const select = collect(row).find((n) => n.kind === "select")!
      expect(select).toBeTruthy()
      expect(select.props.options[0]).toEqual({ value: "auto", label: "自动（按角色默认）" })
      expect(select.props.options.map((o: any) => o.value)).toEqual([
        "auto",
        "typing",
        "review-paper",
        "terminal",
        "blueprint",
        "writing",
        "testing",
        "design",
        "inspect",
        "off",
      ])
      expect(select.props.options.find((o: any) => o.value === "off")).toEqual({ value: "off", label: "关闭" })
    }
    const reviewRow = nodes.find((n) => n.props?.id === "team.memberAction.review")!
    const reviewSelect = collect(reviewRow).find((n) => n.kind === "select")!
    expect(reviewSelect.props.value).toBe("off")
    reviewSelect.props.onChange({ value: "review-paper" })
    expect(calls.at(-1)).toEqual(["review", "review-paper"])
    reviewSelect.props.onChange({ value: "not-an-action" })
    expect(calls.at(-1)).toEqual(["review", "auto"])

    const builderRow = nodes.find((n) => n.props?.id === "team.memberAction.builder")!
    const builderSelect = collect(builderRow).find((n) => n.kind === "select")!
    expect(builderSelect.props.value).toBe("review-paper")

    const defaultRow = nodes.find((n) => n.props?.id === "team.memberAction.backend")!
    expect(collect(defaultRow).find((n) => n.kind === "select")!.props.value).toBe("auto")
  })

  test("init.ts 接线：规范化字段、回调写回 setSettings、头像墙与设置页传入 memberActions", () => {
    const source = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    expect(source).toContain("function normalizeMemberActionsGUI")
    expect(source).toContain("memberActions: normalizeMemberActionsGUI(source.memberActions)")
    expect(source).toContain("function updateMemberAction")
    expect(source).toContain("onChangeMemberAction: updateMemberAction")
    expect(source).toContain("memberActions: s.memberActions")
    expect(source).toContain("JSON.stringify(s.memberActions)")
  })
})
