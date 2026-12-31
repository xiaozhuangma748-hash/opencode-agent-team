// 成员动作场景库：为团队面板成员头像的「进行中（working）」状态渲染可选道具叠层。
// 约束：所有叠层挂在 art-box 内；loop 动画只用 blink/slide 且只施加在 in-flow 子节点上，
// 定位节点（带 pin）与 ui.image 绝不带 loop；不越出画框、不遮挡名字/序号徽标/新消息角标。
// 纯函数模块：不读全局状态、不发 RPC、不使用 JS 定时器或帧循环。

import ui from "@opencode/ui"
import type { TeamFace } from "./team-sidebar-model"

export const MEMBER_ACTION_ROLE_IDS = ["architect", "backend", "frontend", "test", "review", "docs", "builder"] as const

export type MemberActionRole = (typeof MEMBER_ACTION_ROLE_IDS)[number]

export const MEMBER_ACTION_IDS = [
  "typing",
  "review-paper",
  "terminal",
  "blueprint",
  "writing",
  "testing",
  "design",
  "inspect",
  "off",
] as const

export type MemberActionId = (typeof MEMBER_ACTION_IDS)[number]
export type MemberActionChoice = "auto" | MemberActionId
export type MemberActionMap = Partial<Record<string, MemberActionChoice>>

export const MEMBER_ACTION_CHOICES: readonly MemberActionChoice[] = ["auto", ...MEMBER_ACTION_IDS]

export const MEMBER_ACTION_LABELS: Record<MemberActionChoice, string> = {
  auto: "自动（按角色默认）",
  typing: "桌前打字",
  "review-paper": "审卷打勾",
  terminal: "终端敲命令",
  blueprint: "蓝图搭积木",
  writing: "翻书写字",
  testing: "跑测试清单",
  design: "调色盘与小屏幕",
  inspect: "放大镜巡查",
  off: "关闭",
}

/** auto 默认映射：按角色给出最贴合职责的动作场景；未知角色回退 typing。 */
export const DEFAULT_ROLE_ACTIONS: Record<MemberActionRole, MemberActionId> = {
  architect: "blueprint",
  backend: "terminal",
  frontend: "design",
  test: "testing",
  review: "review-paper",
  docs: "writing",
  builder: "typing",
}

/** 默认配置：7 个角色全部 auto。 */
export const DEFAULT_MEMBER_ACTIONS: Record<MemberActionRole, MemberActionChoice> = {
  architect: "auto",
  backend: "auto",
  frontend: "auto",
  test: "auto",
  review: "auto",
  docs: "auto",
  builder: "auto",
}

function pickChoice(value: unknown): MemberActionChoice {
  return typeof value === "string" && (MEMBER_ACTION_CHOICES as readonly string[]).includes(value)
    ? (value as MemberActionChoice)
    : "auto"
}

/** GUI 侧规范化：仅保留 7 个角色键，非法值回退 auto，缺省补齐。 */
export function normalizeMemberActions(input: unknown): Record<MemberActionRole, MemberActionChoice> {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  const out = {} as Record<MemberActionRole, MemberActionChoice>
  for (const role of MEMBER_ACTION_ROLE_IDS) out[role] = pickChoice(raw[role])
  return out
}

/**
 * 解析某角色最终生效的动作场景：
 * - 显式选择（非 auto）直接生效，off 表示关闭道具；
 * - auto 走按角色默认映射；未知角色回退 typing。
 */
export function resolveMemberAction(role: string, memberActions?: MemberActionMap | null): MemberActionId {
  const raw = memberActions && typeof memberActions === "object" && !Array.isArray(memberActions)
    ? (memberActions as Record<string, unknown>)[role]
    : undefined
  const choice = pickChoice(raw)
  if (choice !== "auto") return choice
  return DEFAULT_ROLE_ACTIONS[role as MemberActionRole] ?? "typing"
}

type SceneGeom = {
  left: number
  width: number
  artW: number
  artH: number
}

/** 叠层几何：底部场景为右下角序号徽标留白，所有节点 pin 在画框内。 */
function sceneGeom(face: TeamFace, size: number): SceneGeom {
  const hasBadge = (face.roleCount ?? 1) > 1
  const badge = size >= 60 ? 15 : size >= 40 ? 13 : 11
  const reserve = hasBadge ? badge + 5 : 0
  const left = 4
  const width = Math.max(10, size + 6 - 8 - reserve)
  return { left, width, artW: size + 6, artH: size + 6 }
}

/** 1. 桌前打字：迷你桌板 + 闪烁键帽 + 两侧小手；loop 仅施加在 in-flow 键帽/小手上。 */
function typingScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const hasBadge = (face.roleCount ?? 1) > 1
  const badge = size >= 60 ? 15 : size >= 40 ? 13 : 11
  const reserve = hasBadge ? badge + 5 : 0
  const keyW = Math.max(3, Math.round(size / 12))
  const keyH = Math.max(2, Math.round(size / 18))
  const keyGap = 2
  const keyCount = Math.max(2, Math.min(4, Math.floor((width - 4 + keyGap) / (keyW + keyGap))))
  const keysW = keyCount * keyW + (keyCount - 1) * keyGap
  const keysLeft = left + Math.max(0, Math.round((width - keysW) / 2))
  const durations = [0.62, 0.86, 0.74, 0.96]
  const lows = [0.25, 0.35, 0.2, 0.3]
  const keys: unknown[] = []
  for (let i = 0; i < keyCount; i++) {
    keys.push(ui.box({
      key: "key" + i, w: keyW, h: keyH, radius: 1, fill: face.color,
      loop: `blink:${durations[i % 4]}:${lows[i % 4]}`,
    }))
  }
  const hand = Math.max(3, Math.round(size / 14))
  const handBottom = Math.max(2, Math.round(size / 20))
  return [
    ui.box({
      key: "desk", pin: { left, bottom: 1 }, w: width, h: Math.max(2, Math.round(size / 16)),
      radius: 2, fill: face.color,
    }),
    ui.row({
      key: "keys", pin: { left: keysLeft, bottom: Math.max(4, Math.round(size / 14)) },
      gap: keyGap, align: "center",
    }, keys),
    ui.row({
      key: "hands", pin: { left: Math.max(0, left - 1), right: 3 + reserve, bottom: handBottom },
      justify: "between",
    }, [
      ui.box({
        key: "hand-left", w: hand, h: hand, radius: hand / 2, fill: face.color,
        loop: "blink:0.48:0.35",
      }),
      ui.box({
        key: "hand-right", w: hand, h: hand, radius: hand / 2, fill: face.color,
        loop: "blink:0.56:0.3",
      }),
    ]),
  ]
}

/** 2. 审卷打勾：小卷子贴在头像右下，清单行 + 绿色 ✓ 闪烁，笔在上方小幅滑动。 */
function reviewPaperScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const paperW = Math.max(10, Math.min(width, Math.round(size * 0.46)))
  const paperH = Math.max(11, Math.round(size * 0.4))
  const lineW = Math.max(4, paperW - 4)
  const paper = ui.col({
    key: "paper", pin: { left, bottom: 1 }, w: paperW, h: paperH,
    gap: 1, px: 2, py: 1, radius: 2, fill: "surface-3", border: "border-weak", justify: "center",
  }, [
    ui.box({ key: "paper-line1", w: lineW, h: 1, radius: 1, fill: face.color }),
    ui.box({ key: "paper-line2", w: Math.max(3, lineW - 2), h: 1, radius: 1, fill: face.color }),
    ui.icon("check", {
      key: "paper-check", size: Math.max(6, Math.round(size * 0.18)), color: "status-success",
      loop: "blink:0.72:0.2",
    }),
  ])
  const penLeft = Math.min(left + Math.max(0, width - 3), left + paperW + 2)
  const pen = ui.row({
    key: "pen", pin: { left: penLeft, bottom: Math.max(5, Math.round(size * 0.28)) },
  }, [
    ui.box({
      key: "pen-body", w: Math.max(2, Math.round(size / 16)), h: Math.max(4, Math.round(size / 7)),
      radius: 1, fill: face.color, loop: "slide:0.9:0:1",
    }),
  ])
  return [paper, pen]
}

/** 3. 终端敲命令：小终端窗口（标题栏点 + 几行横条 + › 提示行）；光标与提示符闪烁。 */
function terminalScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const winW = Math.max(14, Math.min(width, Math.round(size * 0.68)))
  const winH = Math.max(14, Math.round(size * 0.46))
  const lineW = Math.max(4, winW - 8)
  return [
    ui.col({
      key: "terminal", pin: { left, bottom: 1 }, w: winW, h: winH,
      gap: 1, px: 2, py: 1, radius: 3, fill: "surface-3", border: "border-weak", justify: "center",
    }, [
      ui.row({ key: "term-bar", w: "full", gap: 2, align: "center" }, [
        ui.box({ key: "term-dot0", w: 2, h: 2, radius: 1, fill: face.color }),
        ui.box({ key: "term-dot1", w: 2, h: 2, radius: 1, fill: face.color }),
      ]),
      ui.box({ key: "term-line1", w: lineW, h: 1, radius: 1, fill: face.color }),
      ui.row({ key: "term-prompt", gap: 1, align: "center" }, [
        ui.text("›", {
          key: "term-caret", size: Math.max(7, Math.round(size * 0.16)), color: "text-base",
          loop: "blink:0.66:0.2",
        }),
        ui.box({
          key: "term-cursor", w: Math.max(3, Math.round(size / 10)), h: Math.max(2, Math.round(size / 18)),
          radius: 1, fill: face.color, loop: "blink:0.52:0.1",
        }),
      ]),
    ]),
  ]
}

/** 4. 蓝图搭积木：小图纸网格 + 闪烁积木块 + 尺子/线条轻移。 */
function blueprintScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const sheetW = Math.max(14, Math.min(width, Math.round(size * 0.62)))
  const sheetH = Math.max(13, Math.round(size * 0.46))
  const block = Math.max(3, Math.round(size / 12))
  const lineW = Math.max(4, sheetW - 8)
  return [
    ui.col({
      key: "blueprint", pin: { left, bottom: 1 }, w: sheetW, h: sheetH,
      gap: 1, px: 2, py: 1, radius: 2, fill: "surface-3", border: "border-weak", justify: "center",
    }, [
      ui.box({ key: "blueprint-line1", w: lineW, h: 1, radius: 1, fill: face.color }),
      ui.row({ key: "blueprint-blocks", gap: 2, align: "center" }, [
        ui.box({ key: "blueprint-block0", w: block, h: block, radius: 1, fill: face.color, loop: "blink:0.62:0.2" }),
        ui.box({ key: "blueprint-block1", w: block, h: block, radius: 1, fill: face.color, loop: "blink:0.84:0.3" }),
        ui.box({ key: "blueprint-block2", w: block, h: block, radius: 1, fill: face.color, loop: "blink:0.74:0.25" }),
      ]),
      ui.box({
        key: "blueprint-ruler", w: lineW, h: 1, radius: 1, fill: face.color,
        loop: "slide:1.0:0:1",
      }),
    ]),
  ]
}

/** 5. 翻书写字：小本/书页 + 笔微动 + 文字行闪烁。 */
function writingScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const pageW = Math.max(10, Math.min(Math.max(10, width - 5), Math.round(size * 0.46)))
  const pageH = Math.max(13, Math.round(size * 0.44))
  const lineW = Math.max(4, pageW - 4)
  return [
    ui.row({ key: "writing", pin: { left, bottom: 1 }, gap: 2, align: "end" }, [
      ui.col({
        key: "book", w: pageW, h: pageH, gap: 1, px: 2, py: 1,
        radius: 2, fill: "surface-3", border: "border-weak", justify: "center",
      }, [
        ui.icon("file-document", {
          key: "book-page", size: Math.max(7, Math.round(size * 0.2)), color: face.color,
        }),
        ui.box({
          key: "writing-line1", w: lineW, h: 1, radius: 1, fill: face.color,
          loop: "blink:0.8:0.25",
        }),
        ui.box({
          key: "writing-line2", w: Math.max(3, lineW - 2), h: 1, radius: 1, fill: face.color,
          loop: "blink:0.95:0.2",
        }),
      ]),
      ui.box({
        key: "writing-pen", w: Math.max(2, Math.round(size / 16)), h: Math.max(5, Math.round(size / 8)),
        radius: 1, fill: face.color, loop: "slide:0.85:0:1",
      }),
    ]),
  ]
}

/** 6. 跑测试/清单：小清单图标 + 数个通过点错落闪烁。 */
function testingScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const listW = Math.max(13, Math.min(width, Math.round(size * 0.52)))
  const listH = Math.max(13, Math.round(size * 0.44))
  const dot = Math.max(2, Math.round(size / 12))
  return [
    ui.col({
      key: "testing-box", pin: { left, bottom: 1 }, w: listW, h: listH,
      gap: 2, px: 2, py: 1, radius: 2, fill: "surface-3", border: "border-weak",
      align: "center", justify: "center",
    }, [
      ui.icon("checklist", {
        key: "checklist", size: Math.max(8, Math.round(size * 0.24)), color: face.color,
      }),
      ui.row({ key: "test-dots", gap: 2, align: "center" }, [
        ui.box({ key: "pass-dot0", w: dot, h: dot, radius: dot / 2, fill: "status-success", loop: "blink:0.6:0.2" }),
        ui.box({ key: "pass-dot1", w: dot, h: dot, radius: dot / 2, fill: "status-success", loop: "blink:0.78:0.25" }),
        ui.box({ key: "pass-dot2", w: dot, h: dot, radius: dot / 2, fill: "status-success", loop: "blink:0.92:0.3" }),
      ]),
    ]),
  ]
}

/** 7. 设计调色盘/小屏幕：小浏览器窗口（monitor 图标）+ 色块闪烁。 */
function designScene(face: TeamFace, size: number): unknown[] {
  const { left, width } = sceneGeom(face, size)
  const boardW = Math.max(14, Math.min(width, Math.round(size * 0.56)))
  const boardH = Math.max(13, Math.round(size * 0.44))
  const swatch = Math.max(3, Math.round(size / 10))
  return [
    ui.col({
      key: "design-board", pin: { left, bottom: 1 }, w: boardW, h: boardH,
      gap: 2, px: 2, py: 1, radius: 2, fill: "surface-3", border: "border-weak",
      align: "center", justify: "center",
    }, [
      ui.icon("monitor", {
        key: "design-monitor", size: Math.max(8, Math.round(size * 0.24)), color: face.color,
      }),
      ui.row({ key: "design-swatches", gap: 2, align: "center" }, [
        ui.box({ key: "swatch0", w: swatch, h: swatch, radius: 1, fill: face.color, loop: "blink:0.64:0.2" }),
        ui.box({ key: "swatch1", w: swatch, h: swatch, radius: 1, fill: face.color, loop: "blink:0.82:0.3" }),
        ui.box({ key: "swatch2", w: swatch, h: swatch, radius: 1, fill: face.color, loop: "blink:0.96:0.25" }),
      ]),
    ]),
  ]
}

/** 8. 放大镜巡查：放大镜在头像旁小幅滑动 + 闪烁点。 */
function inspectScene(face: TeamFace, size: number): unknown[] {
  const { left } = sceneGeom(face, size)
  return [
    ui.row({
      key: "lens", pin: { left, bottom: Math.max(5, Math.round(size * 0.24)) },
    }, [
      ui.icon("magnifying-glass", {
        key: "lens-icon", size: Math.max(9, Math.round(size * 0.26)), color: face.color,
        loop: "slide:1.15:1:1",
      }),
    ]),
    ui.row({
      key: "specks", pin: { left: left + Math.max(10, Math.round(size * 0.3)), bottom: 2 }, gap: 2, align: "center",
    }, [
      ui.box({ key: "speck0", w: 2, h: 2, radius: 1, fill: face.color, loop: "blink:0.58:0.2" }),
      ui.box({ key: "speck1", w: 2, h: 2, radius: 1, fill: face.color, loop: "blink:0.9:0.25" }),
    ]),
  ]
}

/** 按动作 id 渲染头像叠层节点数组；off 返回空数组（仅保留 working 姿态静帧）。 */
export function renderMemberScene(face: TeamFace, size: number, actionId: MemberActionId | MemberActionChoice): unknown[] {
  switch (actionId) {
    case "typing": return typingScene(face, size)
    case "review-paper": return reviewPaperScene(face, size)
    case "terminal": return terminalScene(face, size)
    case "blueprint": return blueprintScene(face, size)
    case "writing": return writingScene(face, size)
    case "testing": return testingScene(face, size)
    case "design": return designScene(face, size)
    case "inspect": return inspectScene(face, size)
    default: return []
  }
}
