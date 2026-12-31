// 智能体团队设置页 · “侧栏”页签（移植 rune-bots/bots/view.js 的 sidebarTab + panel.js 的头像选择器）。
// 内容：Bots 风格布局预览（232 宽、9 位布局示意成员）、侧栏布局/名称/填充/需要你位置尺寸/新消息/尺寸，
// 以及 7 个角色席位的头像选择器（Open Bot Avatar + Bloub 全量：材质/表情/配色）。
// 组件不读全局状态：当前设置、成员头像与回调都来自 props；持久化由接入层（gui/init.ts）完成。

import ui from "@opencode/ui"
import { Avatar, renderAvatarPicker, avatarThumbnail, normalizeAvatarConfig, type AvatarConfig } from "./avatar-picker"
import {
  ROLE_HATS,
  ROLE_LABELS,
  normalizeSidebarSettings,
  type MemberAvatarMap,
  type SidebarSettings,
} from "./team-sidebar-model"
import {
  MEMBER_ACTION_CHOICES,
  MEMBER_ACTION_LABELS,
  normalizeMemberActions,
  type MemberActionChoice,
  type MemberActionMap,
} from "./member-scenes"
import {
  FILLS_DEFAULT,
  LAYOUT_ABOUT,
  LAYOUT_LABELS,
  NAMES_DEFAULT,
  NEEDS_PLACES,
  NEEDS_SIZES,
  NEWS_MODES,
  SIDEBAR_LAYOUT_IDS,
  layoutOf,
  renderLayoutPreview,
} from "./sidebar-layouts"

export const ROLE_IDS = Object.keys(ROLE_LABELS)

export type SidebarSettingsProps = {
  sidebar: SidebarSettings | Record<string, unknown> | null | undefined
  memberAvatars?: MemberAvatarMap | null
  memberActions?: MemberActionMap | null
  // 任意一项侧栏设置变化（接入层合并、保存并重绘）。
  onChangeSidebar?(patch: Partial<SidebarSettings>): void
  // 某个角色的头像变化（接入层写入 settings.memberAvatars[role]）。
  onChangeMemberAvatar?(roleId: string, next: AvatarConfig): void
  // 某个角色的成员动作变化（接入层写入 settings.memberActions[role]）。
  onChangeMemberAction?(roleId: string, actionId: MemberActionChoice): void
  // 选择器内部状态（家族/Bloub 风格切换）后的重绘钩子。
  onRepaint?: () => void
}

// 单开手风琴：同一时间只展开一个角色的头像选择器。
let openRole: string | null = null

function handler(view: any, fn: (event?: unknown) => void): unknown {
  return typeof view?.Handler === "function" ? view.Handler(fn) : fn
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

/** “侧栏”页签：返回设置页区块数组（接入层负责 Memo 版本；页面滚动由宿主设置页统一负责）。 */
export function renderSidebarSettings(view: any, props: SidebarSettingsProps): unknown[] {
  const sidebar = normalizeSidebarSettings(props.sidebar)
  const avatars = props.memberAvatars ?? {}
  const memberActions = normalizeMemberActions(props.memberActions)
  const set = (patch: Partial<SidebarSettings>) => {
    props.onChangeSidebar?.(patch)
  }
  const notify = () => {
    props.onRepaint?.()
  }
  const [layout, names] = layoutOf(sidebar)

  // ---- 预览卡（232 宽，9 位布局示意成员；无交互）----
  const previewNode = renderLayoutPreview(view, sidebar, avatars, memberActions)

  // ---- 布局与外观 ----
  const layoutRows: unknown[] = [
    ui.settingsRow({ id: "team.sidebar.preview", title: "侧栏预览", description: "示例成员在当前布局下的示意；切换布局与下方选项会即时更新" }, previewNode),
    ui.settingsRow(
      {
        id: "team.sidebar.layout",
        title: "侧栏布局",
        description: LAYOUT_ABOUT[layout] ?? "",
      },
      ui.select({
        key: "team.sidebar.layout",
        value: layout,
        options: SIDEBAR_LAYOUT_IDS.map((id) => ({ value: id, label: LAYOUT_LABELS[id] ?? id })),
        onChange: handler(view, (event) => set({ layout: String(event?.value ?? "awake") })),
      }),
    ),
  ]
  // 列表布局（chats/names/status）恒显名称；头像布局提供按布局记忆的名称开关。
  if (NAMES_DEFAULT[layout] !== undefined) {
    layoutRows.push(ui.settingsRow(
      { id: "team.sidebar.names", title: "成员名称", description: "团队面板成员头像：每种头像布局按自己的开关显示头像下方名称；列表布局始终显示名称，列宽不足时自动隐藏并保留完整名称 tooltip" },
      ui.switch({
        key: "team.sidebar.names",
        checked: names,
        label: "成员名称",
        onChange: handler(view, (event) => set({ names: { ...(sidebar.names ?? {}), [layout]: event?.checked === true } })),
      }),
    ))
  }
  // 仅 awake / pile 提供“填满大尺寸位置”开关；按布局记忆并写回 sidebar.fill[layout]。
  if (FILLS_DEFAULT[layout] !== undefined) {
    const fill = sidebar.fill?.[layout] ?? FILLS_DEFAULT[layout] === true
    layoutRows.push(ui.settingsRow(
      { id: "team.sidebar.fill", title: "填满大尺寸位置", description: "团队面板成员头像：主位不足 3 个时按成员顺序把休眠成员补进大头像区（最多 3 个）。关闭：只显示主成员与置顶成员" },
      ui.switch({
        key: "team.sidebar.fill",
        checked: fill,
        label: "填充",
        onChange: handler(view, (event) => set({ fill: { ...(sidebar.fill ?? {}), [layout]: event?.checked === true } })),
      }),
    ))
  }
  layoutRows.push(
    ui.settingsRow(
      { id: "team.sidebar.needsPlace", title: "“需要你”的位置", description: "团队面板成员头像：等待你处理的成员单独成组，显示在主布局上方或下方" },
      ui.select({
        key: "team.sidebar.needsPlace",
        value: sidebar.needsPlace,
        options: NEEDS_PLACES.map((id) => ({ value: id, label: id === "above" ? "布局上方" : "布局下方" })),
        onChange: handler(view, (event) => set({ needsPlace: pick(event?.value, NEEDS_PLACES, "above") })),
      }),
    ),
    ui.settingsRow(
      { id: "team.sidebar.needsSize", title: "“需要你”中的成员尺寸", description: "团队面板成员头像：“小”约为普通头像的 2/3；“大”与主位大头像尺寸一致" },
      ui.select({
        key: "team.sidebar.needsSize",
        value: sidebar.needsSize,
        options: NEEDS_SIZES.map((id) => ({ value: id, label: id === "large" ? "大" : "小" })),
        onChange: handler(view, (event) => set({ needsSize: pick(event?.value, NEEDS_SIZES, "small") })),
      }),
    ),
    ui.settingsRow(
      { id: "team.sidebar.news", title: "新消息", description: "成员的最近活动/待办摘要在团队面板成员头像上的显示方式：文字摘要显示在头像上方，窄列或小头像时自动降级为图标角标" },
      ui.select({
        key: "team.sidebar.news",
        value: sidebar.news,
        options: NEWS_MODES.map((id) => ({ value: id, label: id === "words" ? "文字摘要" : id === "icon" ? "仅图标" : "隐藏" })),
        onChange: handler(view, (event) => set({ news: pick(event?.value, NEWS_MODES, "words") })),
      }),
    ),
    ui.settingsRow(
      { id: "team.sidebar.size", title: "成员头像尺寸" },
      ui.select({
        key: "team.sidebar.size",
        value: sidebar.size,
        options: (["small", "medium", "large"] as const).map((id) => ({ value: id, label: id === "small" ? "小" : id === "medium" ? "中" : "大" })),
        onChange: handler(view, (event) => set({ size: pick(event?.value, ["small", "medium", "large"] as const, "medium") })),
      }),
    ),
  )

  // ---- 成员头像：7 个角色席位，各配一个 OBA / Bloub 选择器 ----
  const roleRows = ROLE_IDS.map((roleId) => {
    const label = ROLE_LABELS[roleId] ?? roleId
    const current = normalizeCurrent(avatars[roleId])
    const open = openRole === roleId
    return ui.settingsRow(
      {
        id: `team.memberAvatar.${roleId}`,
        title: `${label} · 头像`,
        description: `${ROLE_HATS[roleId] ?? ""} · 当前：${Avatar.name(current.avatarId)}`,
      },
      ui.row({ key: "avatar-ctl:" + roleId, gap: 6, align: "center" }, [
        avatarThumbnail(current, {
          key: "avatar-thumb:" + roleId,
          size: 30,
          label: `${label} 头像`,
          help: `点击更换 ${label} 的头像`,
          onPress: handler(view, () => {
            openRole = open ? null : roleId
            notify()
          }),
        }),
        ui.icon(open ? "chevron-down" : "chevron-right", { key: "chev", size: 14, color: "text-weaker" }),
      ]),
    )
  })

  const picker = openRole != null && ROLE_IDS.includes(openRole)
    ? (() => {
      const roleId = openRole
      const label = ROLE_LABELS[roleId] ?? roleId
      const current = normalizeCurrent(avatars[roleId])
      return ui.col({ key: "avatar-picker-section", w: "full", pad: 12, gap: 8 }, [
        ui.text(`${label} · 选择头像`, { key: "title", size: 13, weight: "medium", color: "text-strong" }),
        ui.text("同一角色的成员共用这个头像；侧栏会按同角色顺序加 1、2… 序号徽标", { key: "hint", size: 11, color: "text-weak" }),
        renderAvatarPicker(view, {
          scope: "member-avatar:" + roleId,
          value: current,
          showLabel: true,
          onStateChange: notify,
          onChange: (next) => {
            props.onChangeMemberAvatar?.(roleId, next)
          },
        }),
        ui.row({ key: "foot", w: "full", justify: "end", gap: 8 }, [
          ui.button({
            key: "close",
            text: "收起",
            variant: "ghost",
            size: "small",
            onPress: handler(view, () => {
              openRole = null
              notify()
            }),
          }),
        ]),
      ])
    })()
    : null

  // ---- 成员动作：7 个角色各一个动作场景下拉（auto 默认按角色映射，off 关闭）----
  const actionOptions = MEMBER_ACTION_CHOICES.map((id) => ({
    value: id,
    label: MEMBER_ACTION_LABELS[id] ?? id,
  }))
  const actionRows = ROLE_IDS.map((roleId) => {
    const label = ROLE_LABELS[roleId] ?? roleId
    const current = memberActions[roleId as keyof typeof memberActions] ?? "auto"
    return ui.settingsRow(
      {
        id: `team.memberAction.${roleId}`,
        title: `${label} · 成员动作`,
        description: `${ROLE_HATS[roleId] ?? ""} · 进行中头像的动作场景；自动按角色选择默认动作，关闭仅保留 working 姿态`,
      },
      ui.select({
        key: `team.memberAction.${roleId}`,
        value: current,
        options: actionOptions,
        onChange: handler(view, (event) => {
          const next = pick(event?.value, MEMBER_ACTION_CHOICES, "auto")
          props.onChangeMemberAction?.(roleId, next)
        }),
      }),
    )
  })

  return [
    ui.settingsList({ title: "侧栏" }, layoutRows),
    ui.settingsList({ title: "成员头像" }, roleRows),
    ...(picker != null ? [picker] : []),
    ui.settingsList({ title: "成员动作" }, actionRows),
  ]
}

function normalizeCurrent(value: unknown): AvatarConfig {
  return normalizeAvatarConfig(value)
}
