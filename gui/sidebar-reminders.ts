// 左侧栏“智能体团队”提醒区（挂载在 sidebar.section，order 0，尽量靠前）。
// 方案 I「需要你操作卡 + 进行中胶囊」：
//   - 需要你的团队（待验收 / 待处理）各占一张淡色卡片：
//       前置 logo = 责任成员的 Bots 头像（计划审批/验收用负责人，高风险门禁用对应成员，阻塞用阻塞成员）
//       团队名 + 一行短状态文案（待你接受交付 / 计划待你审批 …）+ 右侧圆形 ✓ 快捷按钮（点击打开团队面板）
//   - 进行中团队压缩为一行：[◐ 2/5] 蓝色胶囊 + 团队名进行中（弱化文字）。
// 已完成/已取消团队不占位；没有任何可提醒团队时整块隐藏（返回 null）。
// 点击卡片/胶囊：待验收/待处理切到该团队根会话并打开团队面板；进行中只打开团队面板。
// 纯展示 + 回调，不发 RPC、不读全局状态；数据来自接入层传入的 listTeams 摘要与 memberAvatars 设置。

import ui from "@opencode/ui"
import { avatarThumbnail, normalizeAvatarConfig, type AvatarConfig } from "./avatar-picker.ts"
import { roleLabel, visibleMemberCount, type MemberAvatarMap, type TeamSummary, type TeamMemberSummary } from "./team-sidebar-model.ts"

export type ReminderKind = "acceptance" | "attention" | "running"

export type TeamReminderItem = {
  // 团队 id（与 teamID 相同），用于稳定 key 与去重。
  id: string
  teamID: string
  rootSessionID: string
  kind: ReminderKind
  title: string
  // 完整状态说明（中文）：写入 tooltip 与无障碍 label。
  detail: string
  // 卡片第二行短状态文案（待你接受交付 / 计划待你审批 …）；进行中为空串。
  sub: string
  // 状态色 token（status-success / status-warning / status-danger / accent）。
  dot: string
  // 责任成员：角色 id、角色中文名与其头像配置（无成员时 role 为空串、avatar 为 null）。
  role: string
  memberName: string
  avatar: AvatarConfig | null
  // 运行中成员数与在职成员数（仅进行中团队有值，其余为 0）。
  running: number
  members: number
  updatedAt: number
}

export type TeamReminderProps = {
  teams?: TeamSummary[] | null
  // 角色头像配置（settings.memberAvatars）：责任成员头像从这里解析，缺失时回退默认头像。
  memberAvatars?: MemberAvatarMap | null
  // 点击卡片/胶囊：接入层决定切换会话/打开面板。
  onOpen?: (item: TeamReminderItem) => void
}

// 一个状态胶囊：按类别聚合（待验收/待处理/进行中），点击打开该类别的第一个团队。
export type TeamReminderChip = {
  kind: ReminderKind
  icon: string
  color: string
  fill: string
  // 胶囊主数字（待验收/待处理为团队数；进行中为运行成员数，无运行成员时为团队数）。
  text: string
  // 进行中胶囊的 /总成员数，其余为空串。
  sub: string
  count: number
  items: TeamReminderItem[]
  label: string
  help: string
}

const KIND_ORDER: Record<ReminderKind, number> = { acceptance: 0, attention: 1, running: 2 }

export const REMINDER_SECTION_TITLE = "智能体团队"

function visibleMembers(team: TeamSummary): TeamMemberSummary[] {
  const list = Array.isArray(team.members) ? team.members : []
  return list.filter((member) => member && member.id && !member.retiredAt)
}

/**
 * 选责任成员：计划审批/验收/派发暂停用负责人（架构师或首位在职成员）；
 * 高风险门禁优先匹配门禁对应 taskID 或 role 的成员；阻塞优先匹配 blocked/error 成员。
 */
function pickResponsibleMember(
  team: TeamSummary,
  kind: ReminderKind,
  gates: Array<{ taskID?: string; role?: string }>,
  blocked: boolean,
): TeamMemberSummary | null {
  const members = visibleMembers(team)
  if (members.length === 0) return null
  const leader = members.find((member) => member.role === "architect") ?? members[0]
  if (kind !== "attention") return leader
  if (gates.length > 0) {
    const gate = gates[0]
    return (
      members.find((member) => member.taskID && gate.taskID && member.taskID === gate.taskID) ??
      members.find((member) => member.role && gate.role && member.role === gate.role) ??
      leader
    )
  }
  if (blocked) {
    return members.find((member) => member.status === "blocked" || member.status === "error") ?? leader
  }
  return leader
}

/**
 * 把 listTeams 摘要映射成提醒区条目（纯函数）。
 * 排序：待验收（acceptance）> 待处理（attention）> 进行中（running），同组按 updatedAt 倒序。
 * 已完成（completed）与已取消（cancelled）团队不进入提醒区。
 */
export function buildTeamReminders(
  teams: TeamSummary[] | null | undefined,
  memberAvatars?: MemberAvatarMap | null,
): TeamReminderItem[] {
  const list = Array.isArray(teams) ? teams : []
  const avatars = memberAvatars && typeof memberAvatars === "object" ? memberAvatars : {}
  const items: TeamReminderItem[] = []
  for (const team of list) {
    if (!team || typeof team !== "object" || !team.id) continue
    const status = String(team.status ?? "")
    if (status === "completed" || status === "cancelled") continue
    const needs: any = team.needs && typeof team.needs === "object" ? team.needs : {}
    const gates = (Array.isArray(needs.pendingGates) ? needs.pendingGates : []).filter((gate) => gate && gate.taskID)
    const title = String(team.title || REMINDER_SECTION_TITLE)
    const tasksTotal = Number(team.tasksTotal) || 0
    const tasksDone = Number(team.tasksDone) || 0
    const awaitingAcceptance = status === "awaiting_acceptance" || needs.awaitingAcceptance === true

    let kind: ReminderKind
    let detail: string
    let sub = ""
    let dot: string
    let running = 0
    let members = 0
    let blocked = false
    if (awaitingAcceptance) {
      kind = "acceptance"
      detail = tasksTotal > 0 ? `待你接受交付 · ${tasksDone}/${tasksTotal} 任务完成` : "待你接受交付"
      sub = tasksTotal > 0 ? `待你接受交付 · ${tasksDone}/${tasksTotal}` : "待你接受交付"
      dot = "status-success"
    } else {
      const awaitingPlan = needs.awaitingPlan === true || team.planStatus === "awaiting_approval"
      blocked = needs.blocked === true || status === "blocked"
      const paused = needs.dispatchPaused === true
      if (awaitingPlan || gates.length > 0 || blocked || paused) {
        kind = "attention"
        if (awaitingPlan && gates.length > 0) {
          detail = `计划待你批准 · ${gates.length} 个高风险任务待确认`
          sub = `计划待你审批 · ${gates.length} 项待确认`
        } else if (awaitingPlan) {
          detail = "计划待你批准"
          sub = "计划待你审批"
        } else if (gates.length > 0) {
          detail = gates.length === 1 ? `高风险任务 #${gates[0].taskID} 待确认` : `${gates.length} 个高风险任务待确认`
          sub = detail
        } else if (blocked) {
          detail = "团队已阻塞，等待处理"
          sub = "团队已阻塞，等待处理"
        } else {
          detail = "派发已暂停，等待继续"
          sub = "派发已暂停"
        }
        // 仅“阻塞且无计划/门禁待处理”用危险色，其余待处理项统一黄色提示。
        const danger = blocked && !awaitingPlan && gates.length === 0
        dot = danger ? "status-danger" : "status-warning"
      } else {
        kind = "running"
        running = Number(team.running) || 0
        members = Math.max(visibleMemberCount(team), running)
        if (status === "integration_ready") detail = "待集成回写"
        else if (running > 0) detail = `${running}/${members} 成员运行中`
        else if (tasksTotal > 0) detail = `${tasksDone}/${tasksTotal} 任务完成`
        else if (status === "planning") detail = "规划中"
        else detail = "等待派发"
        dot = "accent"
      }
    }

    const responsible = pickResponsibleMember(team, kind, gates, blocked)
    const role = responsible?.role ? String(responsible.role) : ""
    const avatar = role ? normalizeAvatarConfig((avatars as Record<string, any>)[role]) : null

    items.push({
      id: team.id,
      teamID: team.id,
      rootSessionID: String(team.rootSessionID || team.id),
      kind,
      title,
      detail,
      sub,
      dot,
      role,
      memberName: role ? roleLabel(role) : "",
      avatar,
      running,
      members,
      updatedAt: Number(team.updatedAt) || 0,
    })
  }
  items.sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  )
  return items
}

function titleList(items: TeamReminderItem[]): string {
  return items.map((item) => item.title).join("、")
}

function detailList(items: TeamReminderItem[]): string {
  return items.map((item) => `${item.title}（${item.detail}）`).join("；")
}

/**
 * 把提醒条目聚合成状态胶囊（纯函数）：待验收（绿）> 待处理（黄/红）> 进行中（蓝）。
 * 方案 I 中胶囊只用于「进行中」行；其余类别保留给需要你卡片与测试/复用。
 */
export function buildReminderChips(items: TeamReminderItem[]): TeamReminderChip[] {
  const list = Array.isArray(items) ? items : []
  const acceptance = list.filter((item) => item.kind === "acceptance")
  const attention = list.filter((item) => item.kind === "attention")
  const running = list.filter((item) => item.kind === "running")
  const chips: TeamReminderChip[] = []
  if (acceptance.length > 0) {
    chips.push({
      kind: "acceptance",
      icon: "check-circle",
      color: "status-success",
      fill: "status-success-bg",
      text: String(acceptance.length),
      sub: "",
      count: acceptance.length,
      items: acceptance,
      label: `待验收 ${acceptance.length} 个团队：${titleList(acceptance)}`,
      help: `待验收：${detailList(acceptance)}。点击打开「${acceptance[0].title}」`,
    })
  }
  if (attention.length > 0) {
    const dangerOnly = attention.every((item) => item.dot === "status-danger")
    chips.push({
      kind: "attention",
      icon: dangerOnly ? "circle-exclamation" : "warning",
      color: dangerOnly ? "status-danger" : "status-warning",
      fill: dangerOnly ? "status-danger-bg" : "status-warning-bg",
      text: String(attention.length),
      sub: "",
      count: attention.length,
      items: attention,
      label: `待处理 ${attention.length} 个团队：${titleList(attention)}`,
      help: `待处理：${detailList(attention)}。点击打开「${attention[0].title}」`,
    })
  }
  if (running.length > 0) {
    const active = running.filter((item) => item.running > 0)
    const runningMembers = active.reduce((sum, item) => sum + item.running, 0)
    const totalMembers = active.reduce((sum, item) => sum + item.members, 0)
    const hasProgress = active.length > 0 && totalMembers > 0
    chips.push({
      kind: "running",
      icon: "activity",
      color: "status-info",
      fill: "status-info-bg",
      text: hasProgress ? String(runningMembers) : String(running.length),
      sub: hasProgress ? `/${totalMembers}` : "",
      count: running.length,
      items: running,
      label: hasProgress
        ? `进行中：${runningMembers}/${totalMembers} 成员运行中，${running.length} 个团队`
        : `进行中 ${running.length} 个团队：${titleList(running)}`,
      help: `进行中：${detailList(running)}。点击打开团队面板`,
    })
  }
  return chips
}

/** 渲染版本签名：仅随条目集合（含责任成员头像）与胶囊聚合结果变化，避免无关重绘。 */
export function reminderSignature(items: TeamReminderItem[], chips: TeamReminderChip[] = buildReminderChips(items)): string {
  const itemPart = items
    .map((item) =>
      [
        item.kind,
        item.id,
        item.title,
        item.detail,
        item.sub,
        item.role,
        item.avatar ? `${item.avatar.avatarId}:${item.avatar.material}:${item.avatar.color}` : "",
        String(item.running),
        String(item.members),
      ].join("~"),
    )
    .join("|")
  const chipPart = chips.map((chip) => `${chip.kind}:${chip.text}${chip.sub}:${chip.color}`).join(",")
  return `${itemPart}||${chipPart}`
}

function toneOf(dot: string): { color: string; fill: string } {
  if (dot === "status-success") return { color: "status-success", fill: "status-success-bg" }
  if (dot === "status-danger") return { color: "status-danger", fill: "status-danger-bg" }
  if (dot === "status-warning") return { color: "status-warning", fill: "status-warning-bg" }
  return { color: "status-info", fill: "status-info-bg" }
}

function pressHandler(view: any, fn: () => void): unknown {
  return typeof view?.Handler === "function" ? view.Handler(fn) : fn
}

/** 进行中团队名文字：优先用宿主原生 ui.shimmer 流光，缺失时安全降级为普通 ui.text（属性不变）。 */
function shimmerText(content: string, props: Record<string, unknown>): unknown {
  const shimmerFn = (ui as any)?.shimmer
  if (typeof shimmerFn === "function") return shimmerFn.call(ui, content, props)
  return ui.text(content, props)
}

/** 需要你操作卡：成员头像 logo + 团队名 + 短状态文案 + 右侧圆形 ✓（点击打开团队面板）。 */
function renderNeedCard(view: any, item: TeamReminderItem, onOpen?: (item: TeamReminderItem) => void): unknown {
  const tone = toneOf(item.dot)
  const open = () => {
    try {
      onOpen?.(item)
    } catch (_) {}
  }
  const lead = item.avatar
    ? avatarThumbnail(item.avatar, {
        key: "avatar",
        size: 26,
        label: item.memberName || item.title,
        help: item.memberName ? `${item.memberName}：${item.detail}` : item.detail,
      })
    : ui.box({ key: "avatar-fallback", w: 26, h: 26, align: "center", justify: "center", shrink: false }, [
        ui.icon("team", { key: "avatar-fallback-icon", size: 17, color: tone.color }),
      ])
  return ui.row(
    {
      key: `reminder-card:${item.id}`,
      w: "full",
      px: 9,
      py: 8,
      gap: 9,
      align: "center",
      radius: 12,
      fill: tone.fill,
      hover: "surface-hover",
      role: "button",
      focusable: true,
      cursor: "pointer",
      label: `${item.title}，${item.detail}`,
      help: `${item.title}：${item.detail}${item.memberName ? `（${item.memberName}）` : ""}`,
      onPress: pressHandler(view, open),
    },
    [
      lead,
      ui.col({ key: "text", grow: 1, minW: 0, gap: 1 }, [
        ui.text(item.title, {
          key: "title",
          size: 13.5,
          weight: "semibold",
          color: "text-strong",
          noWrap: true,
          truncate: true,
        }),
        ui.text(item.sub, {
          key: "sub",
          size: 11,
          weight: "medium",
          color: tone.color,
          noWrap: true,
          truncate: true,
        }),
      ]),
      // 圆形 ✓ 快捷按钮：视觉动作提示（整卡可点，点击打开团队面板）。
      ui.box(
        {
          key: "go",
          w: 26,
          h: 26,
          radius: 13,
          fill: tone.color,
          align: "center",
          justify: "center",
          shrink: false,
        },
        [ui.icon("check", { key: "go-icon", size: 14, color: "text-on-accent" })],
      ),
    ],
  )
}

/** 进行中行：蓝色胶囊 [◐ 2/5] + 团队名进行中（弱化文字，单行截断）。 */
function renderRunningRow(view: any, chip: TeamReminderChip, onOpen?: (item: TeamReminderItem) => void): unknown {
  const target = chip.items[0]
  const open = () => {
    try {
      if (target) onOpen?.(target)
    } catch (_) {}
  }
  const children: unknown[] = [
    ui.icon(chip.icon, { key: "icon", size: 13, color: chip.color }),
    // 主数字与 /总数合并为一个文本节点，避免中间出现多余间距（显示为 2/5 而不是 2 /5）。
    ui.text(`${chip.text}${chip.sub}`, {
      key: "count",
      size: 12,
      weight: "semibold",
      color: chip.color,
      tabular: true,
      noWrap: true,
    }),
  ]
  const chipNode = ui.row(
    {
      key: "reminder-chip:running",
      h: 26,
      px: 9,
      gap: 5,
      align: "center",
      radius: 13,
      fill: chip.fill,
      hover: "surface-hover",
      role: "button",
      focusable: true,
      cursor: "pointer",
      label: chip.label,
      help: chip.help,
      onPress: pressHandler(view, open),
    },
    children,
  )
  const names = `${chip.items.map((item) => item.title).join("、")} 进行中`
  return ui.row({ key: "reminder-running", w: "full", px: 0, pt: 1, gap: 7, align: "center" }, [
    chipNode,
    // 进行中团队名文字带宿主原生流光动效（ui.shimmer），无 shimmer 的宿主自动降级为普通文本。
    shimmerText(names, {
      key: "names",
      size: 11,
      color: "text-weaker",
      grow: 1,
      minW: 0,
      noWrap: true,
      truncate: true,
    }),
  ])
}

/**
 * 渲染左侧栏提醒区（方案 I）：标题行（团队图标 + 「智能体团队」）+ 需要你操作卡 + 进行中胶囊行。
 * 没有任何可提醒团队时返回 null（整块隐藏）；版本只依赖条目与胶囊签名；点击回调 onOpen。
 */
export function renderTeamReminders(view: any, props: TeamReminderProps): unknown {
  const items = buildTeamReminders(props?.teams, props?.memberAvatars)
  if (items.length === 0) return null
  const needItems = items.filter((item) => item.kind !== "running")
  const chips = buildReminderChips(items)
  const runningChip = chips.find((chip) => chip.kind === "running") ?? null
  const build = () =>
    // 外层不再加水平内边距：与宿主侧栏导航项（新建会话/主页/搜索会话/自动化）左对齐。
    ui.col({ key: "team-reminders", w: "full", px: 0, pb: 6, gap: 1 }, [
      // 标题行：图标 16px + 14px 文字，与「自动化」等导航项同字号同左边界。
      ui.row({ key: "team-reminders-title", w: "full", px: 0, pt: 6, pb: 6, gap: 8, align: "center" }, [
        ui.icon("team", { key: "icon", size: 16, color: "text-weak" }),
        ui.text(REMINDER_SECTION_TITLE, {
          key: "label",
          size: 14,
          weight: "medium",
          color: "text-base",
          grow: 1,
          noWrap: true,
        }),
      ]),
      ...needItems.map((item) => renderNeedCard(view, item, props?.onOpen)),
      runningChip ? renderRunningRow(view, runningChip, props?.onOpen) : null,
    ])
  if (typeof view?.Memo === "function") {
    return view.Memo("team-reminders", reminderSignature(items, chips), build)
  }
  return build()
}
