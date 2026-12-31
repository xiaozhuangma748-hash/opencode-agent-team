// Bots 风格侧栏布局引擎：完整移植 rune-bots/bots/view.js + lists.js（MIT）的 12 种布局，
// 数据源换成 agent-team 的成员头像记录（TeamFace，见 team-sidebar-model.ts）。
// 差异：
// - 成员头像按角色统一配置，右下角加同角色序号徽标（1、2…）；右上角“!”（需要你）优先于主星标。
// - teams 布局用“团队”作为 leader 行（团队名 + 状态，展开显示成员小队），其余布局平铺成员头像。
// - 新消息用“最近活动/待办”摘要行（face.news）代替真实聊天气泡，无未读时省略。
// - 组件不读全局状态：数据与回调全部来自 createSidebarEnv(props)。

import ui from "@opencode/ui"
// @ts-ignore vendored CommonJS re-exports（gui/vendor/bots-avatar，MIT）
import { Avatar, Sprite } from "./avatar-picker"
import {
  SIDEBAR_LAYOUT_IDS,
  STATE_LABELS,
  TEAM_STATUS_LABELS,
  needsYou,
  isBusy,
  roleLabel,
  type FaceState,
  type MemberAvatarMap,
  type SidebarSettings,
  type TeamFace,
} from "./team-sidebar-model"
import {
  resolveMemberAction,
  renderMemberScene,
  type MemberActionMap,
} from "./member-scenes"

export { SIDEBAR_LAYOUT_IDS }

// ---------------------------------------------------------------------------------------------------------------------
// 常量：与 rune-bots 保持一致（SIZES/行数/气泡宽度等）。

/** 头像尺寸的三档（“成员头像尺寸”设置）。 */
export const SIZES: Record<string, number> = { small: 32, medium: 48, large: 60 }

const CHAT_FACE: Record<number, number> = { 32: 26, 48: 34, 60: 44 }
const NAME_FACE: Record<number, number> = { 32: 16, 48: 20, 60: 26 }
const CHAT_ROWS = 8
const NAME_ROWS = 12
const CARD_CELLS = 9
const CARD_COLS = 3
const RECENT_ROWS = 8
const GRID_ROWS = 3
const AWAKE = 3
const BUNK_MAX = 14
const PILE_FACES = 5
const PILE_ROWS = 12
const SQUAD_MAX = 5
const RECENT = 4
const AUDIENCE_MAX = 14
const ORBIT_MAX = 8
const FIELD_W = 208
const ORBIT_SAYS = 80
const ROW_W = 216
const LETTER = 6.2
const BUBBLE_PAD = 12
const BUBBLE_MIN = 5
const BUBBLE_MAX = 18
const WRITERS_UP = 3
const LEAD = 1.3
const NEEDS_FACE = 2 / 3

/** 列表布局（chats/names/status 恒显名称）。 */
export const LIST_LAYOUTS = ["chats", "names", "status"]

/** 团队面板成员头像（非列表布局）默认是否显示名称；sidebar.names[layout] 按布局覆盖，列表布局（chats/names/status）恒显。 */
export const NAMES_DEFAULT: Record<string, boolean> = {
  awake: false, pile: false, starters: false, recent: false, grid: false,
  teams: true, spotlight: true, orbit: true, dock: false,
}

/** 哪些布局有“填满大尺寸位置”开关（sidebarFill 按布局记忆）。 */
export const FILLS_DEFAULT: Record<string, boolean> = { awake: true, pile: false }

/** 布局中文名与说明（改写自 rune-bots zh.json，语义换成团队/成员）。 */
export const LAYOUT_LABELS: Record<string, string> = {
  chats: "动态列表",
  names: "紧凑列表",
  status: "按状态",
  awake: "醒着与睡着",
  pile: "堆叠",
  starters: "首发与替补",
  recent: "最近活跃",
  grid: "网格",
  teams: "团队",
  spotlight: "聚光灯",
  orbit: "轨道",
  dock: "停靠栏",
}

export const LAYOUT_ABOUT: Record<string, string> = {
  chats: "每位成员一行：小头像、名字与最近动态摘要（单行省略），人多纵向增长。",
  names: "每位成员一行紧凑列表：18px 小头像 + 名字，一行一人。",
  status: "按“进行中”与“最近”分组，组标题下方按名字宽度自适应网格排布。",
  awake: "活跃成员居左放大显示并与卡片内标题顶部对齐；休眠成员收进右侧栏的独立弱化卡片（surface-2 填充、border-weak 描边、圆角 10、四周 8px 内边距，与左区留 ≥8px 间距，标题与网格均在卡片内且间距 6–8px；名称开启、休眠 ≤6 且左区仍保留足够宽度时 2 列带完整名字，否则按可用宽度 5/4/3 列头像-only，卡片宽度与列数随宽屏增长）。主位不足 3 且开启“填满大尺寸位置”时按顺序把休眠成员补进大头像区；无休眠时活跃区占满整宽。",
  pile: "主成员与置顶成员大头像放大显示；开启“填满大尺寸位置”且主位不足 3 时按顺序补齐睡眠成员（最多 3 个），其余成员重叠堆叠（最多 5 个，超出显示 +N）。",
  starters: "当前团队的主成员居中放大，两侧各一名首发成员，其余在下方替补网格（窄宽度自动缩小头像，名称与摘要按设置显示）。",
  recent: "主成员放大居左，右侧是最近活跃的成员（最多 4 人），其余收到下方 name-aware 网格。",
  grid: "所有成员一样大，按名字宽度自适应网格排列（窄屏 4 列上限，宽屏按可用宽度放宽至 6–8 列并适度放大头像，网格居中，人多自动加行）；名称与摘要按设置显示。",
  teams: "团队标题行 + 成员 name-aware 网格（单团队场景）；名称默认开启。",
  spotlight: "一位焦点成员（处理中优先，其次主成员）居中大头像，其余成员以 22px 头像-only 行排列并自动换行；摘要退化为角标。",
  orbit: "主成员居中（卡片高度包含名称与摘要行），最多 6 人围成椭圆轨道（头像-only，带全名 tooltip），轨道半径按主卡片实际尺寸避让不重叠；超出成员进入下方小网格。",
  dock: "最小 28px 头像按列宽自动换行成多行，名称按设置显示或隐藏，不压扁不重叠。",
}

/** “需要你”中的头像尺寸档位（小 = 普通头像的 2/3，大 = 置顶头像的尺寸）。 */
export const NEEDS_SIZES = ["small", "large"] as const
/** “需要你”分组的位置：在布局上方或下方。 */
export const NEEDS_PLACES = ["above", "below"] as const
/** 新消息/动态样式。 */
export const NEWS_MODES = ["words", "icon", "off"] as const
/** 布局被移除后的落位（旧 cards → grid）。 */
const MOVED: Record<string, string> = { cards: "grid" }
const DEFAULT_LAYOUT = "awake"

/** 旧记录兜底 + 当前布局与名称开关（与 Bots layoutOf 一致）。 */
export function layoutOf(sidebar: SidebarSettings): [string, boolean] {
  const saved = typeof sidebar?.layout === "string" ? MOVED[sidebar.layout] ?? sidebar.layout : ""
  const layout = SIDEBAR_LAYOUT_IDS.includes(saved) ? saved : DEFAULT_LAYOUT
  const names = sidebar?.names?.[layout] ?? (sidebar?.layout === "cards" || NAMES_DEFAULT[layout] !== false)
  return [layout, Boolean(names)]
}

function fillsOf(sidebar: SidebarSettings, layout: string): boolean {
  return sidebar?.fill?.[layout] ?? FILLS_DEFAULT[layout] === true
}

// 需要用户的成员固定在主脸旁的布局（其余布局可整体下沉）。
const ANCHORED = ["starters", "recent", "teams", "orbit"]

// ---------------------------------------------------------------------------------------------------------------------
// 动画与悬停状态（侧栏局部，非持久化）。

let hoveredId: string | null = null
// 布局局部状态：堆叠与团队小队的展开。
let pileOpen = false
const openTeams: Record<string, boolean> = {}
// 状态钟：每张脸的状态切换（age 与混合用）。
type AnimEntry = { state: FaceState; since: number; prev: FaceState | null; prevAge: number; changed: number }
const animClock = new Map<string, AnimEntry>()
const ANIM_MAX = 400

function clockNow(): number {
  return Date.now() / 1000
}

export type SidebarCallbacks = {
  /** 打开一位成员（有会话则开会话，否则打开团队看板）。 */
  onOpenFace?(face: TeamFace): void
  /** 打开团队面板（不切换到消息页）。 */
  onOpenTeam?(teamId: string): void
  /** 打开全部团队总览（当前会话没有团队时的标题入口）。 */
  onOpenTeamOverview?(): void
}

export type FaceFx = { elapsed: number; label: string; kind?: string }

export type SidebarEnvProps = {
  sidebar: SidebarSettings
  routedSessionID?: string | null
  callbacks?: SidebarCallbacks
  // 设置页预览：全部交互关闭、动画静止。
  preview?: boolean
  // 真实侧栏：成员头像一律使用静帧，禁止 8Hz Memo 重建与头像帧流（消除频闪）。
  staticFaces?: boolean
  // 成员动作场景配置（缺失时走 auto 默认映射）。
  memberActions?: MemberActionMap | null
  // header 打开的团队（当前会话团队）。
  activeTeamId?: string | null
  // 侧栏标题右侧的当前团队成员数（未提供时回退显示隐藏数 +N）。
  memberCount?: number | null
  // 正在播放的派发/消息动效（按成员会话匹配）。
  fxOf?: (sessionID: string | null | undefined, teamId?: string | null) => FaceFx | null
}

export type SidebarEnv = {
  props: SidebarEnvProps
  preview: boolean
  act(fn: (event?: unknown) => void): unknown | undefined
  stateOf(face: TeamFace): FaceState
  animationOf(face: TeamFace): [FaceState, number, Record<string, unknown> | null]
  selected(face: TeamFace): boolean
  hovered(): string | null
  setHover(id: string | null): void
  clearHover(id: string): void
  needsSize(): "small" | "large"
  needsPlace(): "above" | "below"
  newsMode(): "words" | "icon" | "off"
  fxFor(face: TeamFace): FaceFx | null
  fillOf(layout: string): boolean
  openFace(face: TeamFace): void
  openTeam(teamId: string | null | undefined): void
  repaint(): void
}

export function createSidebarEnv(props: SidebarEnvProps): SidebarEnv {
  const preview = props.preview === true
  const sidebar = props.sidebar
  return {
    props,
    preview,
    // 预览里什么都不按：handler 一律 undefined（与 Bots act 一致）。
    act(fn) {
      return preview ? undefined : fn
    },
    stateOf(face) {
      return preview ? face.previewState ?? face.state : face.state
    },
    animationOf(face) {
      if (preview) return [face.previewState ?? face.state, 0, null]
      const now = clockNow()
      let entry = animClock.get(face.id)
      if (entry == null || entry.state !== face.state) {
        const stale = entry != null && now - entry.changed > 8 ? null : entry
        entry = {
          state: face.state,
          since: now,
          prev: stale != null ? stale.state : null,
          prevAge: stale != null ? now - stale.since : 0,
          changed: now,
        }
        if (animClock.size >= ANIM_MAX) animClock.clear()
        animClock.set(face.id, entry)
      }
      let blend: Record<string, unknown> | null = null
      if (entry.prev != null && now - entry.changed < 0.4) {
        blend = { state: entry.prev, mood: "neutral", age: entry.prevAge, t: (now - entry.changed) / 0.4 }
      }
      return [entry.state, now - entry.since, blend]
    },
    selected(face) {
      return !preview && face.sessionID != null && face.sessionID === props.routedSessionID
    },
    hovered() {
      return preview ? null : hoveredId
    },
    setHover(id) {
      hoveredId = preview ? null : id
    },
    clearHover(id) {
      if (hoveredId === id) hoveredId = null
    },
    needsSize() {
      return NEEDS_SIZES.includes(sidebar.needsSize as "small" | "large") ? sidebar.needsSize : "small"
    },
    needsPlace() {
      return NEEDS_PLACES.includes(sidebar.needsPlace as "above" | "below") ? sidebar.needsPlace : "above"
    },
    newsMode() {
      return NEWS_MODES.includes(sidebar.news as "words" | "icon" | "off") ? sidebar.news : "words"
    },
    fillOf(layout) {
      return fillsOf(sidebar, layout)
    },
    fxFor(face) {
      if (preview || !props.fxOf) return null
      return props.fxOf(face.sessionID ?? null, face.teamId ?? null) ?? null
    },
    openFace(face) {
      if (preview) return
      props.callbacks?.onOpenFace?.(face)
    },
    openTeam(teamId) {
      if (preview) return
      const id = teamId ?? props.activeTeamId ?? ""
      if (id) props.callbacks?.onOpenTeam?.(id)
      else props.callbacks?.onOpenTeamOverview?.()
    },
    repaint() {
      // 展开/收起等布局局部状态会在下次宿主重绘时直接读取；宿主未订阅这里，保持无副作用。
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 头像 tile：与 Bots botTile/restingTile/stillTile 对齐，外加同角色序号徽标。

/** “!”徽标：需要你（等待/阻塞）的成员，画成粗条加点，任何字体下都一样醒目。 */
function needsBadge(state: FaceState, size: number, pin: Record<string, number>): unknown {
  const w = size >= 60 ? 6 : size >= 40 ? 5 : size >= 28 ? 4 : 3
  const color = state === "blocked" ? "status-danger" : "status-warning"
  return ui.col({
    key: "needs", pin, w, gap: size >= 40 ? 2 : 1, align: "center",
    label: STATE_LABELS[state] ?? "需要你", help: STATE_LABELS[state] ?? "需要你",
  }, [
    ui.box({ key: "bar", w, h: Math.round(w * 2.2), radius: w / 2, fill: color }),
    ui.box({ key: "point", w, h: w, radius: w / 2, fill: color }),
  ])
}

/** 右上角的“!”（命名行里状态改写成文字）。 */
export function needsMark(state: FaceState, size: number): unknown[] {
  return needsYou(state) ? [needsBadge(state, size, { top: 0, right: size >= 40 ? -1 : -2 })] : []
}

/** 右下角的同角色序号徽标：同角色有多位成员时显示 1、2…（与“后端 1/后端 2”命名一致）。 */
export function roleBadge(face: TeamFace, size: number): unknown[] {
  if (!((face.roleCount ?? 1) > 1)) return []
  const badge = size >= 60 ? 15 : size >= 40 ? 13 : 11
  return [ui.box({
    key: "roleNo",
    pin: { bottom: 0, right: 0 },
    w: badge, h: badge, radius: badge / 2,
    fill: "surface-3", border: "border-weak",
    align: "center", justify: "center",
    label: `${face.name} · 同角色第 ${face.roleIndex} 位`,
    help: `${face.name} · 同角色第 ${face.roleIndex} 位`,
  }, [
    ui.text(String(face.roleIndex), { key: "n", size: badge >= 13 ? 9 : 8, color: "text-weak", noWrap: true }),
  ])]
}

/** 派发送达动效：目标头像左上角浮出的信封+文字徽标（宿主原生 spring/loop 动画）；loop 仅施加在 in-flow 图标/文字上。 */
function dispatchFxBadge(fx: FaceFx): unknown {
  return ui.row({
    key: "fx",
    pin: { top: -4, left: -2 },
    h: 18, px: 5, gap: 3, radius: 9,
    fill: "accent",
    align: "center", justify: "center",
    enter: "spring:0.45:scale fade",
    exit: "fade",
    label: fx.label,
    help: fx.label,
  }, [
    ui.icon("mail", { key: "i", size: 11, color: "bg-base", loop: "slide:0.7:0:-2" }),
    ui.text(fx.label, { key: "t", size: 10, color: "bg-base", noWrap: true, loop: "slide:0.7:0:-2" }),
  ])
}

function faceTileBody(
  view: any,
  env: SidebarEnv,
  face: TeamFace,
  size: number,
  order: string[],
  master: boolean,
  state: FaceState,
  age: number,
  blend: Record<string, unknown> | null,
  passive: boolean,
): unknown {
  const press = () => {
    // teams 布局的团队代表行打开团队，其余成员打开自己的会话/看板。
    if (env.props.callbacks?.onOpenTeam && face.leader === true && layoutOf(env.props.sidebar)[0] === "teams") {
      env.openTeam(face.teamId)
    } else {
      env.openFace(face)
    }
  }
  const fx = env.fxFor(face)
  // 彻底不绘制引擎的装饰彩带/轨道线：done 按 idle 静态显示；working 用 age=0 跳过 workTurn 彩带；
  // 派发动效改为 idle + mood:"happy" 的欢呼弹跳（同样不产生线条）。
  const calmState: FaceState = state === "done" ? "idle" : state
  const shownState: FaceState = fx ? "idle" : calmState
  const shownAge = fx ? fx.elapsed : state === "working" ? 0 : age
  const children: unknown[] = [
    Sprite.node({
      key: "sprite",
      owner: "team:" + face.id,
      avatar: face.avatarId,
      material: face.material,
      color: face.color,
      state: shownState,
      mood: fx ? "happy" : undefined,
      age: shownAge,
      blend: fx ? null : blend,
      size,
      t: clockNow(),
      pad: 2,
      zoom: 1.1,
      label: face.name,
    }),
  ]
  if (fx) children.push(dispatchFxBadge(fx))
  if (!passive) children.push(...needsMark(state, size))
  // 同角色序号徽标（右下角），主/置顶/静止 tile 都显示。
  children.push(...roleBadge(face, size))
  // 主成员的星标在右上；等待时让位给“!”。
  if (master && !needsYou(state)) {
    const badge = size >= 60 ? 14 : size <= 32 ? 10 : 12
    children.push(ui.box({
      key: "master",
      pin: { top: 0, right: 0 },
      w: badge, h: badge,
      align: "center", justify: "center",
      onPress: passive ? undefined : env.act(() => press()),
      label: "主成员", help: "当前团队的代表成员",
    }, [ui.icon("star", { key: "star", size: badge - 3, color: "text-strong" })]))
  }
  const box = size + 4
  return ui.frame({
    key: face.id,
    w: box, h: box,
    radius: 10,
    fill: !passive && env.selected(face) ? "surface-selected" : undefined,
    help: passive ? undefined : face.name,
    label: face.name,
    role: passive ? undefined : "button",
    focusable: !passive,
    onPress: passive ? undefined : env.act(() => press()),
  }, children)
}

/** 动画 tile（Sprite.memo 缓存：悬停/状态未变时复用节点）。 */
export function faceTile(
  view: any,
  env: SidebarEnv,
  face: TeamFace,
  size: number,
  order: string[],
  master: boolean,
  passive: boolean,
): unknown {
  if (env.preview || env.props.staticFaces) return stillFace(face, size, master, passive, env.props.memberActions)
  const [state, age, blend] = env.animationOf(face)
  const fx = env.fxFor(face)
  const liveState: FaceState = state === "done" ? "idle" : state
  const version = [
    face.name, face.avatarId, face.material, face.color, state,
    size, master === true, passive === true, env.selected(face),
    fx ? `fx:${fx.kind ?? ""}:${fx.label}:${Math.floor(fx.elapsed * 12)}` : "-",
    // 仅活跃/过渡态按 8Hz 推进动画；静止/已完成头像的 Memo 版本恒定，避免周期重建与频闪。
    liveState !== "idle" || blend != null || fx ? Math.floor(clockNow() * 8) : "-",
  ].join("|")
  return Sprite.memo(view, "team:tile:" + face.id, version, () =>
    faceTileBody(view, env, face, size, order, master, state, age, blend, passive === true))
}

/** 静止 tile：空闲且未悬停时用静帧，省图像预算。 */
export function restingFaceTile(
  view: any,
  env: SidebarEnv,
  face: TeamFace,
  size: number,
  order: string[],
  master: boolean,
): unknown {
  if (env.preview || env.props.staticFaces) return stillFace(face, size, master, true, env.props.memberActions)
  const [state, , blend] = env.animationOf(face)
  const liveState: FaceState = state === "done" ? "idle" : state
  if (liveState !== "idle" || blend != null || env.hovered() === face.id || env.fxFor(face)) {
    return faceTile(view, env, face, size, order, master, true)
  }
  const version = [face.name, face.avatarId, face.material, face.color, size, master === true].join("|")
  return Sprite.memo(view, "team:rest:" + face.id, version, () => stillFace(face, size, master, true, env.props.memberActions))
}

/** 成员头像墙：把全部成员头像按网格列出（团队面板的独立区域用）。 */
export function renderFaceGrid(view: any, env: SidebarEnv, faces: TeamFace[], opts: { size?: number; cols?: number } = {}): unknown {
  const size = opts.size ?? SIZES.medium ?? 48
  const order = faces.map((face) => face.id)
  const cols = opts.cols ?? (size >= 60 ? 4 : 6)
  return ui.col({ key: "face-wall", w: "full", gap: 2 }, slots("wall", faces.map((face) => bigFace(view, env, face, size, order, face.master === true, true, ROW_W / cols)), cols, 4, 4))
}

/** 设置页预览用的静帧 tile：同样的框与星标，无按压、无悬停。 */
export function stillFace(face: TeamFace, size: number, master: boolean, passive: boolean, memberActions?: MemberActionMap | null): unknown {
  const state = face.previewState ?? face.state
  const action = resolveMemberAction(face.role, memberActions)
  const scene = state === "working" && size >= 32 ? renderMemberScene(face, size, action) : []
  const children: unknown[] = [
    Sprite.node({
      key: "sprite",
      avatar: face.avatarId,
      material: face.material,
      color: face.color,
      state: "idle",
      age: 0,
      size,
      t: 0,
      still: true,
      pad: 2,
      zoom: 1.1,
      label: face.name,
    }),
    ...scene,
    ...roleBadge(face, size),
  ]
  if (master && !needsYou(state)) {
    const badge = size >= 60 ? 14 : size <= 32 ? 10 : 12
    children.push(ui.box({ key: "master", pin: { top: 0, right: 0 }, w: badge, h: badge, align: "center", justify: "center" }, [
      ui.icon("star", { key: "star", size: badge - 3, color: "text-strong" }),
    ]))
  }
  if (passive === false || passive === undefined) {
    children.push(...needsMark(state, size))
  }
  return ui.frame({ key: face.id, w: size + 4, h: size + 4, label: face.name, help: face.name }, children)
}

/** 列表里的小头像：睡眠时静帧且变暗，悬停/忙碌/需要你时醒来。 */
function miniFace(
  view: any,
  env: SidebarEnv,
  face: TeamFace,
  mini: number,
  order: string[],
  opts: { asleep?: boolean; bright?: boolean; pin?: Record<string, number> },
): unknown {
  const hovered = !env.preview && env.hovered() === face.id
  const [state, age, blend] = env.preview
    ? [face.previewState ?? face.state, 0, null]
    : env.animationOf(face)
  const fx = env.fxFor(face)
  const awake = env.preview || (!env.props.staticFaces && (hovered || isBusy(state) || needsYou(state) || Boolean(fx)))
  const body = (stateNow: FaceState, ageNow: number, blendNow: Record<string, unknown> | null, awakeNow: boolean) => {
    const children: unknown[] = [
      Sprite.node({
        key: "sprite",
        owner: "team-mini:" + face.id,
        avatar: face.avatarId,
        material: face.material,
        color: face.color,
        state: fx ? "idle" : awakeNow ? (stateNow === "done" ? "idle" : stateNow) : "idle",
        mood: fx ? "happy" : (!awakeNow && opts.asleep === true ? "happy" : undefined),
        age: fx ? fx.elapsed : awakeNow ? (stateNow === "working" ? 0 : ageNow) : 0,
        blend: fx ? undefined : awakeNow ? blendNow : undefined,
        size: mini,
        t: awakeNow ? clockNow() : 0,
        still: !awakeNow,
        pad: 1,
        zoom: 1.1,
        label: face.name,
      }),
      ...roleBadge(face, mini),
    ]
    if (needsYou(stateNow)) children.push(...needsMark(stateNow, mini))
    children.push(...newsMarkOf(env, face, mini))
    if (fx) children.push(ui.box({ key: "fxdot", pin: { top: -2, left: -2 }, w: 10, h: 10, radius: 5, fill: "accent", align: "center", justify: "center", enter: "spring:0.4:scale fade", exit: "fade" }, [ui.icon("mail", { key: "i", size: 7, color: "bg-base" })]))
    return ui.frame({
      key: "m:" + face.id,
      w: mini + 2, h: mini + 2,
      radius: 7,
      fill: env.selected(face) && opts.bright !== true ? "surface-selected" : undefined,
      opacity: awakeNow || opts.bright === true || needsYou(stateNow) || newsOf(env, face) !== null ? 1 : 0.55,
      help: face.name,
      label: face.name,
      pin: opts.pin,
      role: env.preview ? undefined : "button",
      focusable: !env.preview,
      onPress: env.act(() => {
        env.openFace(face)
      }),
      onHover: env.act((event: any) => {
        if (event?.entered) env.setHover(face.id)
        else env.setHover(null)
      }),
    }, children)
  }
  if (!awake && !env.preview) {
    const version = [face.name, face.avatarId, face.material, face.color, mini, opts.bright === true, newsOf(env, face) !== null, env.selected(face)].join("|")
    return Sprite.memo(view, "team:mini:" + face.id, version, () => body("idle", 0, null, false))
  }
  return body(state, age, blend as Record<string, unknown> | null, awake)
}

// ---------------------------------------------------------------------------------------------------------------------
// 新消息/动态：words（气泡摘要行）/ icon（角标）/ off。团队场景以“最近活动/待办”摘要代替聊天气泡。

function newsOf(env: SidebarEnv, face: TeamFace): { text: string; at: number } | null {
  if (env.newsMode() === "off" || needsYou(env.stateOf(face))) return null
  const text = env.preview ? face.previewNews ?? null : face.news ?? null
  return text != null && text !== "" ? { text, at: 0 } : null
}

/** 未读动态的成员，最新的在前。 */
function writers(env: SidebarEnv, faces: TeamFace[]): TeamFace[] {
  return faces
    .filter((face) => newsOf(env, face) !== null)
    .sort((a, b) => (newsOf(env, b)?.at ?? 0) - (newsOf(env, a)?.at ?? 0))
}

/** 摘要行截断：先取完整词，再逐字（中文/全角与 emoji 都按 2 计）。 */
function brief(text: string, max: number): string {
  const wide = (part: string) => Array.from(part).reduce((sum, char) => {
    const code = char.codePointAt(0) ?? 0
    // CJK、假名、全角标点与 emoji 都占两个西文字符宽，否则中文气泡会超出单格宽度。
    const cjk = (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
    return sum + (cjk || code > 0xffff ? 2 : 1)
  }, 0)
  const all = text.trim().replace(/\s+/g, " ")
  if (wide(all) <= max) return all
  let start = ""
  for (const word of all.split(" ")) {
    const next = start === "" ? word : start + " " + word
    if (wide(next) > max - 1) break
    start = next
  }
  if (start === "") {
    for (const char of Array.from(all)) {
      if (wide(start + char) > max - 1) break
      start += char
    }
  }
  return start.replace(/[\s.,;:…]+$/, "") + "…"
}

/** 摘要行气泡（words 模式）。 */
function bubble(env: SidebarEnv, face: TeamFace, room: number): unknown | null {
  const max = Math.min(BUBBLE_MAX, Math.floor((room - BUBBLE_PAD) / LETTER))
  const news = newsOf(env, face)
  if (news === null || env.newsMode() !== "words" || max < BUBBLE_MIN) return null
  return ui.row({
    key: "bubble", h: 17, px: 5, align: "center", radius: 6, fill: "surface-2", border: "border-weak",
    role: env.preview ? undefined : "button",
    focusable: !env.preview,
    label: face.name + "，" + news.text,
    help: face.name + "：" + news.text,
    onPress: env.act(() => env.openFace(face)),
  }, [ui.text(brief(news.text, max), { key: "t", size: 10, color: "text-strong", noWrap: true })])
}

function tail(): unknown {
  return ui.box({ key: "tail", w: 5, h: 5, radius: 2.5, fill: "accent" })
}

/** 摘要角标：没有气泡时在脸左上显示说话图标，底色取成员头像色（缺失回退 accent）。 */
function newsMarkOf(env: SidebarEnv, face: TeamFace, size: number): unknown[] {
  const side = size >= 40 ? 15 : size >= 28 ? 13 : 11
  return newsOf(env, face) === null ? [] : [ui.box({
    key: "news", pin: { top: 0, left: 0 }, w: side, h: side, radius: side / 2,
    fill: face.color || "accent", align: "center", justify: "center",
  }, [ui.icon("speech-bubble", { key: "i", size: side - 4, color: "bg-base" })])]
}

/** 脸上带气泡，或带图标。 */
function spoken(env: SidebarEnv, face: TeamFace, size: number, tile: unknown, room: number): unknown {
  if (newsOf(env, face) === null) return tile
  const says = bubble(env, face, room)
  return says === null
    ? ui.frame({ key: "n:" + face.id, w: size + 4, h: size + 4 }, [tile, ...needsMark(env.stateOf(face), size)])
    : ui.col({ key: "n:" + face.id, gap: 1, align: "center" }, [says, tail(), tile])
}

/** 以脸开头的行，气泡盖在这张脸上（faceSize 为该行头像尺寸）。 */
function spokenRow(env: SidebarEnv, face: TeamFace, faceSize: number, node: unknown): unknown {
  const says = bubble(env, face, ROW_W)
  return says === null
    ? node
    : ui.col({ key: "n:" + face.id, w: "full", pt: 2 }, [
      ui.row({ key: "say", w: "full", pl: 6 }, [says]),
      ui.row({ key: "at", w: "full", h: 6, pl: 6 + Math.round(faceSize / 2), align: "end" }, [tail()]),
      node,
    ])
}

// ---------------------------------------------------------------------------------------------------------------------
// 列表布局的行（移植 lists.js）：每个 target 一行，头像本身不接收按压，避免双击。

function stateText(env: SidebarEnv, face: TeamFace): { text: string; color: string } | null {
  const state = env.stateOf(face)
  if (needsYou(state)) {
    return { text: STATE_LABELS[state] ?? "需要你", color: state === "blocked" ? "status-danger" : "status-warning" }
  }
  return isBusy(state) ? { text: STATE_LABELS[state] ?? "", color: "text-weak" } : null
}

function nameText(face: TeamFace, more: Record<string, unknown> = {}): unknown {
  return ui.text(face.name, { key: "name", size: 13, color: "text-strong", noWrap: true, truncate: true, ...more })
}

function target(env: SidebarEnv, face: TeamFace, more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "row:" + face.id,
    role: env.preview ? undefined : "button",
    focusable: !env.preview,
    label: face.name + "，" + (STATE_LABELS[env.stateOf(face)] ?? ""),
    fill: env.selected(face) ? "surface-selected" : undefined,
    hover: env.preview ? undefined : "surface-hover",
    onPress: env.act(() => env.openFace(face)),
    onHover: env.act((event: any) => {
      if (event?.entered) env.setHover(face.id)
      else env.clearHover(face.id)
    }),
    ...more,
  }
}

function dot(color: string, key = "dot"): unknown {
  return ui.box({ key, w: 7, h: 7, radius: 4, fill: color })
}

/** 状态行之外的内容：任务号或角色职责。 */
function about(env: SidebarEnv, face: TeamFace): { text: string; color: string } {
  const state = stateText(env, face)
  if (state != null) return state
  const text = face.description != null && face.description !== "" ? face.description : "暂无动态"
  return { text, color: "text-weak" }
}

/** 两行行：头像、名称，下方是动态摘要（或工作中的状态）。 */
function chatRow(view: any, env: SidebarEnv, face: TeamFace, size: number, order: string[], master: boolean, lead?: unknown): unknown {
  const big = lead !== undefined
  const faceSize = big ? size : CHAT_FACE[size] ?? CHAT_FACE[48]
  const { text, color } = about(env, face)
  const under: unknown[] = [ui.box({ key: "about", grow: 1, minW: 0 }, [
    ui.text(text, { key: "text", size: 12, color, noWrap: true, truncate: true }),
  ])]
  if (newsOf(env, face) !== null) under.push(dot("accent"))
  return ui.row(target(env, face, { w: "full", h: Math.max(44, faceSize + 12), px: 6, gap: 8, align: "center", radius: 8 }), [
    big
      ? faceTile(view, env, face, faceSize, order, master, true)
      : restingFaceTile(view, env, face, faceSize, order, master),
    ui.col({ key: "text", grow: 1, minW: 0, gap: 1 }, [
      ui.row({ key: "top", w: "full", gap: 6, align: "center" }, [
        ui.box({ key: "who", grow: 1, minW: 0 }, [nameText(face, { weight: "medium" })]),
      ]),
      ui.row({ key: "under", w: "full", gap: 6, align: "center" }, under),
    ]),
  ])
}

/** 单行行：头像、名称、行尾状态。 */
function nameRow(view: any, env: SidebarEnv, face: TeamFace, size: number, order: string[], master: boolean): unknown {
  const faceSize = NAME_FACE[size] ?? NAME_FACE[48]
  const state = stateText(env, face)
  const parts: unknown[] = [
    marked(env, face, faceSize, restingFaceTile(view, env, face, faceSize, order, master)),
    ui.box({ key: "who", grow: 1, minW: 0 }, [nameText(face)]),
  ]
  if (state != null) parts.push(ui.text(state.text, { key: "state", size: 11, color: state.color, noWrap: true }))
  return spokenRow(env, face, faceSize, ui.row(
    target(env, face, { w: "full", h: faceSize + 10, px: 6, gap: 8, align: "center", radius: 6 }),
    parts,
  ))
}

/** 行内头像：新动态无气泡时加说话图标。 */
function marked(env: SidebarEnv, face: TeamFace, faceSize: number, tile: unknown): unknown {
  return newsOf(env, face) === null || bubble(env, face, 200) !== null
    ? tile
    : ui.frame({ key: "face", w: faceSize + 4, h: faceSize + 4 }, [tile, ...newsMarkOf(env, face, faceSize)])
}

/** 大头像行：满尺寸头像 + 名称。 */
function leadRow(view: any, env: SidebarEnv, face: TeamFace, size: number, order: string[], master: boolean, more: Record<string, unknown> = {}): unknown {
  return spokenRow(env, face, size, ui.row(
    target(env, face, { w: "full", h: size + 12, px: 6, gap: 8, align: "center", radius: 10, ...more }),
    [
      marked(env, face, size, faceTile(view, env, face, size, order, master, true)),
      ui.box({ key: "who", grow: 1, minW: 0 }, [nameText(face, { weight: "medium" })]),
    ],
  ))
}

/** 脸下带名称的卡（列表与头像布局共用）。 */
function card(view: any, env: SidebarEnv, face: TeamFace, faceSize: number, order: string[], master: boolean, resting: boolean, more: Record<string, unknown> = {}, room = 70): unknown {
  const says = bubble(env, face, room)
  const children: unknown[] = [
    ...(says === null ? [] : [ui.col({ key: "says", gap: 1, align: "center" }, [says, tail()])]),
    ui.frame({ key: "face", w: faceSize + 4, h: faceSize + 4 }, [
      resting ? restingFaceTile(view, env, face, faceSize, order, master) : faceTile(view, env, face, faceSize, order, master, true),
      ...needsMark(env.stateOf(face), faceSize),
      ...(says === null ? newsMarkOf(env, face, faceSize) : []),
    ]),
    ui.box({ key: "who", w: "full", minW: 0 }, [nameText(face, { size: 11, textAlign: "center", w: "full" })]),
  ]
  return ui.frame(target(env, face, { minW: 0, radius: 10, ...more }), [
    ui.col({ key: "body", w: "full", minW: 0, gap: 3, px: 3, py: 5, align: "center" }, children),
  ])
}

/** 大头像们排在列表上方：一两个用行，更多用卡。 */
function topCards(view: any, env: SidebarEnv, faces: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, row?: (view: any, face: TeamFace, size: number, order: string[], master: boolean) => unknown): unknown[] {
  if (faces.length === 0) return []
  if (faces.length <= 2 && row !== undefined) {
    return [ui.col({ key: "top", w: "full", px: 4, pb: 2, gap: 1 },
      faces.map((face) => row(view, face, size, order, isMaster(face)))) as unknown]
  }
  return [ui.row({ key: "top", w: "full", gap: 4, px: 6, pt: 2, pb: 4, wrap: true, justify: "center", align: "end" },
    faces.map((face) => card(view, env, face, size, order, isMaster(face), false, { w: size + 24 }, size + 24))) as unknown]
}

/** 分组标题行：整个行是入口（打开团队面板），每种布局都在同一位置。 */
function header(env: SidebarEnv, more: number): unknown {
  return ui.row({
    key: "team-header", w: "full", h: 26, pl: 10, pr: 8, gap: 4, align: "center", radius: 6,
    hover: env.preview ? undefined : "surface-hover", role: env.preview ? undefined : "button", focusable: !env.preview,
    label: "智能体团队", help: "打开团队面板",
    onPress: env.act(() => env.openTeam(env.props.activeTeamId ?? "")),
  }, [
    ui.box({ key: "text", grow: 1, minW: 0 }, [
      ui.text("智能体团队", { key: "t", size: 11, weight: "semibold", color: "text-weaker", noWrap: true }),
    ]),
    ...(env.props.memberCount != null
      ? [ui.text(String(env.props.memberCount), { key: "n", size: 11, color: "text-weaker", noWrap: true })]
      : more > 0
        ? [ui.text("+" + String(more), { key: "n", size: 11, color: "text-weaker", noWrap: true })]
        : []),
    ui.icon("chevron-right", { key: "go", size: 14, color: "text-weaker" }),
  ])
}

const column = (rows: unknown[]) => ui.col({ key: "rows", w: "full", px: 4, gap: 1 }, rows)

/** 拆出大头像，并保留 room 个其余成员。 */
function split(list: TeamFace[], isBig: (face: TeamFace) => boolean, room: number): { big: TeamFace[]; shown: TeamFace[]; more: number } {
  const rest = list.filter((face) => !isBig(face))
  const shown = rest.slice(0, room)
  return { big: list.filter(isBig), shown, more: rest.length - shown.length }
}

// ---------------------------------------------------------------------------------------------------------------------
// “需要你”分组：团队审批行（extraNeedsNodes 由 sidebar.ts 提供）+ 需要你的成员。

function needsArea(
  view: any,
  env: SidebarEnv,
  needy: TeamFace[],
  faceSize: number,
  order: string[],
  tile: (face: TeamFace) => unknown,
  extraNeedsNodes: unknown[],
): unknown {
  return ui.col({ key: "needs-area", w: "full", px: 4, pb: 6, gap: 1 }, [
    ui.text("需要你", { key: "title", size: 11, color: "text-weaker", px: 6, pt: 2, pb: 2, noWrap: true }),
    ...extraNeedsNodes,
    ...needy.map((face) => {
      const state = env.stateOf(face)
      return ui.row(target(env, face, { w: "full", h: Math.max(38, faceSize + 8), px: 6, gap: 10, align: "center", radius: 10 }), [
        ui.frame({ key: "face", w: faceSize + 4, h: faceSize + 4 }, [tile(face), ...needsMark(state, faceSize)]),
        ui.col({ key: "text", grow: 1, minW: 0, gap: 1 }, [
          nameText(face, { weight: "medium" }),
          ui.text(
            state === "blocked" ? (STATE_LABELS.blocked) : "需要你",
            { key: "state", size: 11, color: state === "blocked" ? "status-danger" : "status-warning", noWrap: true, truncate: true },
          ),
        ]),
      ])
    }),
  ])
}

// ---------------------------------------------------------------------------------------------------------------------
// 头像布局共用的部件。

/** 等宽格行，让每一行头像共享相同的列。 */
function slots(key: string, nodes: unknown[], cols: number, px: number, pt: number, justify?: string): unknown[] {
  const rows: unknown[] = []
  for (let i = 0; i < nodes.length; i += cols) {
    const cells: unknown[] = []
    for (let c = 0; c < cols; c++) {
      cells.push(ui.box({ key: "c" + String(c), grow: 1, w: 0, minW: 0, align: "center", justify }, nodes[i + c] === undefined ? [] : [nodes[i + c]]))
    }
    rows.push(ui.row({ key: key + String(i / cols), w: "full", px, pt, align: "end" }, cells))
  }
  return rows
}

/** 需要你的优先，其次工作中，其余保持顺序。 */
function byNeed(env: SidebarEnv, faces: TeamFace[]): TeamFace[] {
  const rank = (face: TeamFace) => {
    const state = env.stateOf(face)
    return needsYou(state) ? 0 : isBusy(state) ? 1 : 2
  }
  return faces
    .map((face, index) => ({ face, index, rank: rank(face) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.face)
}

/** 大头像：上方带气泡，布局显示名称时下带名称。 */
function bigFace(view: any, env: SidebarEnv, face: TeamFace, size: number, order: string[], master: boolean, names: boolean, room: number): unknown {
  return names
    ? card(view, env, face, size, order, master, false, { w: "full" }, room)
    : spoken(env, face, size, faceTile(view, env, face, size, order, master), room)
}

/** 居中的一行说明文字。 */
function caption(key: string, text: string): unknown {
  return ui.row({ key, w: "full", px: 10, justify: "center" }, [
    ui.box({ key: "b", minW: 0 }, [ui.text(text, { key: "t", size: 11, color: "text-weak", noWrap: true, truncate: true })]),
  ])
}

/** 三张一行的放大头像。 */
function bigRows(view: any, env: SidebarEnv, faces: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, names: boolean): unknown[] {
  return slots("big", faces.map((face) => bigFace(view, env, face, size, order, isMaster(face), names, ROW_W / 3)), 3, 6, 3)
}

/** 休眠席：标题行 + 一排小头像；需要你的成员顶掉最后的空位而不是被挤掉。 */
function bunk(view: any, env: SidebarEnv, title: string, faces: TeamFace[], size: number, order: string[], opts: { asleep?: boolean; bright?: boolean }): unknown[] {
  if (faces.length === 0) return []
  const kept = byNeed(env, faces).slice(0, BUNK_MAX)
  const mini = size >= 60 ? 26 : size <= 32 ? 18 : 22
  return [
    ui.row({ key: "night", w: "full", px: 10, pt: 6, pb: 2, gap: 8, align: "center" }, [
      ui.text(title, { key: "t", size: 11, color: "text-weaker", noWrap: true }),
      ui.box({ key: "line", grow: 1, h: 1, fill: "border-weak" }),
    ]),
    ...slots("bunk", faces.filter((face) => kept.includes(face)).map((face) => miniFace(view, env, face, mini, order, opts)), 7, 6, 3),
  ]
}

/** 上排大头像阵容：主/置顶 + 刚有动态的，其余补位到 places。 */
function castOf(env: SidebarEnv, list: TeamFace[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, up: number, places: number): { big: TeamFace[]; rest: TeamFace[] } {
  const lead = list.filter((face) => isMaster(face) || isPinned(face))
  const small = byNeed(env, list.filter((face) => !lead.includes(face)))
  // 大尺寸席位最多 places 个，避免预览与侧栏出现第二排大头像把布局撑乱。
  const first = writers(env, small).slice(0, Math.min(up, Math.max(0, places - lead.length)))
  const big = [...lead, ...first, ...small.filter((face) => !first.includes(face)).slice(0, Math.max(0, places - lead.length - first.length))]
  return { big, rest: list.filter((face) => !big.includes(face)) }
}

// ---------------------------------------------------------------------------------------------------------------------
// 12 种布局（移植 view.js 的 FACES 与 lists.js 的三个列表布局）。

// 醒着与睡着。
function awakeBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const { big, rest } = castOf(env, list, isMaster, isPinned, WRITERS_UP, env.fillOf("awake") ? AWAKE : 0)
  return [
    header(env, rest.length - Math.min(rest.length, BUNK_MAX)),
    ...bigRows(view, env, big, size, order, isMaster, names),
    ...area,
    ...bunk(view, env, "休眠 · " + String(rest.length), rest, size, order, { asleep: true }),
  ]
}

// 堆叠。
function pileBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const { big, rest } = castOf(env, list, isMaster, isPinned, 0, env.fillOf("pile") ? AWAKE : 0)
  const open = pileOpen && !env.preview && rest.length > 0
  // 有动态的排前面（最新在最前带气泡），不被堆叠盖住。
  const news = writers(env, rest)
  const first = [...news, ...byNeed(env, rest).filter((face) => !news.includes(face))]
  const kept = first.slice(0, PILE_ROWS)
  const rows: unknown[] = [
    header(env, open ? rest.length - kept.length : 0),
    ...bigRows(view, env, big, size, order, isMaster, names),
    ...area,
  ]
  if (rest.length === 0) return rows
  const face = size >= 60 ? 34 : size <= 32 ? 22 : 28
  const step = Math.round(face * 0.68)
  const faces = first.slice(0, PILE_FACES)
  const help = open ? "关闭堆叠" : "打开堆叠"
  const foot = ui.row({
    key: "toggle", w: "full", h: open ? 24 : face + 10, px: 6, gap: 8, align: "center", radius: 8,
    hover: env.preview ? undefined : "surface-hover",
    role: env.preview ? undefined : "button", focusable: !env.preview, label: help, help,
    onPress: env.act(() => {
      pileOpen = !open
      env.repaint()
    }),
  }, [
    open
      ? ui.text("其他 · " + String(rest.length), { key: "t", size: 11, color: "text-weaker", noWrap: true })
      : ui.frame({ key: "pile", w: step * (faces.length - 1) + face + 4, h: face + 4 }, faces.map((member, i) =>
        ui.box({ key: "p:" + member.id, pin: { left: i * step, top: 0 }, w: face + 4, h: face + 4 }, [
          restingFaceTile(view, env, member, face, order, false),
          ...(i === 0 && env.newsMode() === "words" ? [] : newsMarkOf(env, member, face)),
        ]))),
    ui.box({ key: "gap", grow: 1, minW: 0 }),
    ...(open ? [] : [ui.text("+" + String(rest.length), { key: "n", size: 12, color: "text-weak", noWrap: true })]),
    ui.icon(open ? "chevron-down" : "chevron-right", { key: "i", size: 14, color: "text-weaker" }),
  ])
  rows.push(ui.col({ key: "foot", w: "full", px: 6, pt: 6 }, [open ? foot : spokenRow(env, faces[0], face, foot)]))
  if (open) {
    rows.push(ui.col({ key: "list", w: "full", px: 4, gap: 1 }, kept.map((member) => nameRow(view, env, member, size, order, false))))
  }
  return rows
}

// 首发与替补：主成员居中放大，两侧首发，其余替补席。
function startersBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const main = list.find(isMaster) ?? list[0]
  const age = (face: TeamFace) => face.createdAt || Number.MAX_SAFE_INTEGER
  const others = list.filter((face) => face !== main).sort((a, b) => age(a) - age(b))
  const pinned = others.filter(isPinned)
  const starters = [...pinned, ...others.filter((face) => !isPinned(face)).slice(0, Math.max(0, 2 - pinned.length))]
  const bench = others.filter((face) => !starters.includes(face))
  const lead = Math.round(size * LEAD)
  const side = (key: string, face?: TeamFace) =>
    ui.box({ key, grow: 1, w: 0, minW: 0, align: "center", justify: "center" },
      face === undefined ? [] : [bigFace(view, env, face, size, order, false, names, (ROW_W - lead - 12) / 2)])
  return [
    header(env, bench.length - Math.min(bench.length, BUNK_MAX)),
    ui.row({ key: "podium", w: "full", px: 6, pt: 2, align: "end" }, [
      side("left", starters[0]),
      ui.box({ key: "lead", w: lead + 12, align: "center", justify: "center" }, [bigFace(view, env, main, lead, order, isMaster(main), names, lead + 12)]),
      side("right", starters[1]),
    ]),
    ...slots("starters", starters.slice(2).map((face) => bigFace(view, env, face, size, order, false, names, ROW_W / 3)), 3, 6, 2, "center"),
    ...area,
    ...bunk(view, env, "替补席 · " + String(bench.length), bench, size, order, { bright: true }),
  ]
}

// 最近活跃。
function recentBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const main = list.find(isMaster) ?? list[0]
  const pinned = list.filter((face) => isPinned(face) && face !== main)
  const rest = list.filter((face) => face !== main && !pinned.includes(face))
  const earlier = rest.slice(RECENT)
  const lead = Math.round(size * LEAD)
  const face = Math.round(size * 0.7)
  return [
    header(env, earlier.length - Math.min(earlier.length, BUNK_MAX)),
    ui.row({ key: "latest", w: "full", px: 6, pt: 2, align: "center" }, [
      ui.box({ key: "lead", grow: 1, w: 0, minW: 0, align: "center", justify: "center" }, [bigFace(view, env, main, lead, order, isMaster(main), names, ROW_W / 2)]),
      ...(rest.length === 0 ? [] : [ui.col({ key: "chats", grow: 1, w: 0, minW: 0 },
        slots("chats", rest.slice(0, RECENT).map((member) => bigFace(view, env, member, face, order, false, names, ROW_W / 4)), 2, 0, 0, "center"))]),
    ]),
    ...slots("pinned", pinned.map((member) => bigFace(view, env, member, size, order, false, names, ROW_W / 3)), Math.min(3, pinned.length), 6, 2, "center"),
    ...area,
    ...bunk(view, env, "更早 · " + String(earlier.length), earlier, size, order, {}),
  ]
}

// 网格：置顶一行满尺寸，其余等列。
function gridBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, _names: boolean, area: unknown[]): unknown[] {
  const cols = size <= 32 ? 4 : 3
  const loose = list.filter((face) => !isPinned(face))
  const shown = byNeed(env, loose).slice(0, cols * GRID_ROWS)
  return [
    header(env, loose.length - shown.length),
    ...slots("pinned", list.filter(isPinned).map((face) => bigFace(view, env, face, size, order, isMaster(face), false, ROW_W / 3)), 3, 6, 2),
    ...area,
    ...slots("grid", loose.filter((face) => shown.includes(face)).map((face) => bigFace(view, env, face, Math.round(size * 0.9), order, isMaster(face), false, ROW_W / cols)), cols, 6, 4),
  ]
}

// 团队：每个团队一行（团队名 + 状态），展开显示成员小队。
function teamsBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, _isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const teams: { teamId: string; teamName: string; teamStatus: string; faces: TeamFace[] }[] = []
  const byId = new Map<string, { teamId: string; teamName: string; teamStatus: string; faces: TeamFace[] }>()
  for (const face of list) {
    let team = byId.get(face.teamId)
    if (team == null) {
      team = { teamId: face.teamId, teamName: face.teamName, teamStatus: face.teamStatus, faces: [] }
      byId.set(face.teamId, team)
      teams.push(team)
    }
    team.faces.push(face)
  }
  const mini = size >= 60 ? 24 : size <= 32 ? 16 : 20
  const rows: unknown[] = [header(env, 0)]
  for (const team of teams) {
    // 团队代表（架构师或首位成员）是行本体；其余成员是小队。
    const leader = team.faces.find((face) => face.leader === true) ?? team.faces[0]
    const squad = byNeed(env, team.faces.filter((face) => face !== leader))
    const open = !env.preview && openTeams[team.teamId] === true && squad.length > 0
    const shown = squad.length <= SQUAD_MAX ? squad : squad.slice(0, SQUAD_MAX - 1)
    const help = open ? "隐藏 " + team.teamName + " 的成员" : "显示 " + team.teamName + " 的成员"
    const under: unknown[] = []
    if (names) {
      under.push(ui.box({
        key: "who", w: "full", minW: 0,
        onPress: env.act(() => env.openTeam(team.teamId)),
      }, [ui.text(team.teamName, { key: "name", size: 13, weight: "medium", color: "text-strong", noWrap: true, truncate: true })]))
    }
    if (!(open || squad.length === 0)) {
      under.push(ui.row({ key: "squad", w: "full", gap: 3, align: "center" }, [
        ...shown.map((face) => miniFace(view, env, face, mini, order, { bright: true })),
        ...(squad.length > shown.length ? [ui.text("+" + String(squad.length - shown.length), { key: "more", size: 11, color: "text-weaker", noWrap: true })] : []),
      ]))
    }
    const statusLabel = TEAM_STATUS_LABELS[team.teamStatus] ?? team.teamStatus
    const row = spokenRow(env, leader, size, ui.row({
      key: "team:" + team.teamId, w: "full", px: 6, pt: 2, gap: 8, align: "center",
    }, [
      faceTile(view, env, leader, size, order, isMaster(leader), false),
      ui.col({ key: "text", grow: 1, minW: 0, gap: 3 }, [
        ...under,
        ui.row({ key: "meta", w: "full", gap: 6, align: "center" }, [
          ui.text(statusLabel, { key: "status", size: 11, color: "text-weak", noWrap: true }),
          ui.text(String(team.faces.length) + " 位成员", { key: "count", size: 11, color: "text-weaker", noWrap: true }),
        ]),
      ]),
      ...(squad.length === 0 ? [] : [ui.iconButton({
        key: "toggle", icon: open ? "chevron-down" : "chevron-right", label: help, help, variant: "ghost", size: "small",
        onPress: env.act(() => {
          openTeams[team.teamId] = !open
          env.repaint()
        }),
      })]),
    ]))
    rows.push(row)
    if (open) {
      rows.push(ui.frame({ key: "team-open:" + team.teamId, w: "full" }, [
        ui.box({ key: "line", pin: { left: 8 + Math.round(size / 2), top: 2, bottom: 12 }, w: 1, fill: "border-weak" }),
        ui.col({ key: "rows", w: "full", pl: 14 + Math.round(size / 2), pr: 4, gap: 1 }, squad.map((face) => nameRow(view, env, face, size, order, false))),
      ]))
    }
  }
  rows.push(...area)
  return rows
}

// 聚光灯。
function spotlightBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const star =
    list.find((face) => env.selected(face)) ??
    list.find((face) => isBusy(env.stateOf(face))) ??
    list.find(isMaster) ??
    list[0]
  const rest = list.filter((face) => face !== star)
  const loose = byNeed(env, rest.filter((face) => !isPinned(face)))
  const shown = loose.slice(0, AUDIENCE_MAX)
  const rows: unknown[] = [
    header(env, loose.length - shown.length),
    ui.row({ key: "stage", w: "full", px: 8, pb: 4 }, [names
      ? leadRow(view, env, star, size, order, isMaster(star), { border: "border-weak" })
      : ui.row({ key: "plate", w: "full", py: 4, radius: 10, border: "border-weak", align: "center", justify: "center" }, [bigFace(view, env, star, size, order, isMaster(star), false, ROW_W)])]),
  ]
  const pinned = rest.filter(isPinned)
  rows.push(...slots("pinned", pinned.map((face) => bigFace(view, env, face, size, order, isMaster(face), names, ROW_W / 3)), Math.min(3, pinned.length), 6, 4))
  rows.push(...area)
  const mini = size >= 60 ? 26 : size <= 32 ? 18 : 22
  if (shown.length > 0) {
    rows.push(ui.row({ key: "audience", w: "full", px: 8, pt: 6, gap: 5, wrap: true, justify: "center", align: "center" }, shown.map((face) => miniFace(view, env, face, mini, order, { bright: true }))))
  }
  return rows
}

// 轨道：主成员居中，其余按环排布（顺时针自顶部：需要你、工作中、最近）。
function orbitBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const main = list.find(isMaster) ?? list[0]
  const pinned = list.filter((face) => isPinned(face) && face !== main)
  const rest = byNeed(env, list.filter((face) => face !== main && !pinned.includes(face)))
  const around = rest.slice(0, ORBIT_MAX)
  const mini = Math.round(size * 0.6)
  const ring = Math.round(size * 2.4)
  const height = ring + mini + 4
  const middle = height / 2
  const says = bubble(env, main, ORBIT_SAYS)
  const faces: unknown[] = [ui.box({
    key: "lead",
    pin: { left: (FIELD_W - size - 4) / 2, top: middle - size / 2 - 2 },
    w: size + 4, h: size + 4,
  }, [faceTile(view, env, main, size, order, isMaster(main), false), ...(says === null ? needsMark(env.stateOf(main), size) : [])])]
  if (says !== null) {
    faces.unshift(ui.col({ key: "says", pin: { left: (FIELD_W - ORBIT_SAYS) / 2, top: middle - size / 2 - 22 }, w: ORBIT_SAYS, gap: 1, align: "center" }, [says, tail()]))
  }
  around.forEach((face, i) => {
    const angle = (i / around.length) * Math.PI * 2 - Math.PI / 2
    faces.push(miniFace(view, env, face, mini, order, {
      bright: true,
      pin: {
        left: Math.round(FIELD_W / 2 + (Math.cos(angle) * ring) / 2 - mini / 2 - 1),
        top: Math.round(middle + (Math.sin(angle) * ring) / 2 - mini / 2 - 1),
      },
    }))
  })
  if (around.length > 0) {
    faces.push(ui.box({ key: "ring", pin: { left: (FIELD_W - ring) / 2, top: middle - ring / 2 }, w: ring, h: ring, radius: ring / 2, border: "border-weak" }))
  }
  return [
    header(env, rest.length - around.length),
    ...slots("pinned", pinned.map((face) => bigFace(view, env, face, size, order, false, names, ROW_W / 3)), Math.min(3, pinned.length), 6, 2),
    ui.row({ key: "orbit", w: "full", justify: "center" }, [ui.frame({ key: "faces", w: FIELD_W, h: height }, faces)]),
    ...(names ? [caption("name", main.name)] : []),
    ...area,
  ]
}

// 停靠栏：一行，最省空间。
function dockBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]): unknown[] {
  const cols = names || size >= 60 ? 4 : size <= 32 ? 6 : 5
  const first = list.filter((face) => isMaster(face) || isPinned(face))
  const line = [...first, ...byNeed(env, list.filter((face) => !first.includes(face)))].slice(0, Math.max(cols, first.length))
  const face = Math.min(size, names ? 40 : 38)
  return [
    header(env, list.length - line.length),
    ...slots("dock", line.map((member) => bigFace(view, env, member, isPinned(member) ? Math.min(size, 48) : face, order, isMaster(member), names, ROW_W / Math.min(cols, line.length))), Math.min(cols, line.length), 6, 2),
    ...area,
  ]
}

// 列表布局（lists.js）：chats / names / status。

function chatsBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, _names: boolean, area: unknown[]): unknown[] {
  const { big, shown, more } = split(list, (face) => isMaster(face) || isPinned(face), CHAT_ROWS)
  return [
    header(env, more),
    ...topCards(view, env, big, size, order, isMaster, (v, face, s, o, m) => chatRow(v, env, face, s, o, m, {})),
    ...area,
    column(shown.map((face) => chatRow(view, env, face, size, order, isMaster(face)))),
  ]
}

function namesBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, _names: boolean, area: unknown[]): unknown[] {
  const { big, shown, more } = split(list, isPinned, NAME_ROWS)
  return [
    header(env, more),
    ...topCards(view, env, big, size, order, isMaster, (v, face, s, o, m) => leadRow(v, env, face, s, o, m)),
    ...area,
    column(shown.map((face) => nameRow(view, env, face, size, order, isMaster(face)))),
  ]
}

function statusBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, _names: boolean, area: unknown[]): unknown[] {
  const big = list.filter(isPinned)
  const rest = list.filter((face) => !isPinned(face))
  const busy = rest.filter((face) => isBusy(env.stateOf(face)))
  const calmList = rest.filter((face) => !busy.includes(face))
  const calm = split(calmList, () => false, RECENT_ROWS)
  const rows: unknown[] = []
  const group = (key: string, label: string, members: TeamFace[]) => {
    if (members.length > 0) {
      rows.push(ui.text(label, { key: "group:" + key, size: 11, color: "text-weaker", px: 6, pt: 6, pb: 2, noWrap: true }))
      rows.push(...members.map((face) => nameRow(view, env, face, size, order, isMaster(face))))
    }
  }
  group("busy", "处理中", busy)
  group("recent", "最近", calm.shown)
  return [header(env, calm.more), ...topCards(view, env, big, size, order, isMaster, (v, face, s, o, m) => leadRow(v, env, face, s, o, m)), ...area, column(rows)]
}

// 旧 cards 布局：grid 加名称（三列等宽卡，置顶的在前）。移植 Lists.cards。
function cardsBody(view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, _names: boolean, area: unknown[]): unknown[] {
  const { big, shown, more } = split(list, isPinned, CARD_CELLS)
  const face = Math.round(size * 0.8)
  const rows: unknown[] = []
  for (let i = 0; i < shown.length; i += CARD_COLS) {
    const cells = shown.slice(i, i + CARD_COLS).map((member) =>
      card(view, env, member, face, order, isMaster(member), true, { grow: 1, w: 0 }, 70))
    while (cells.length < CARD_COLS) {
      cells.push(ui.box({ key: "gap" + String(cells.length), grow: 1, w: 0, minW: 0 }))
    }
    rows.push(ui.row({ key: "cards" + String(i / CARD_COLS), w: "full", gap: 2, align: "end" }, cells))
  }
  return [header(env, more), ...topCards(view, env, big, size, order, isMaster), ...area, column(rows)]
}

const FACES: Record<string, (view: any, env: SidebarEnv, list: TeamFace[], size: number, order: string[], isMaster: (face: TeamFace) => boolean, isPinned: (face: TeamFace) => boolean, names: boolean, area: unknown[]) => unknown[]> = {
  awake: awakeBody,
  pile: pileBody,
  starters: startersBody,
  recent: recentBody,
  grid: gridBody,
  teams: teamsBody,
  spotlight: spotlightBody,
  orbit: orbitBody,
  dock: dockBody,
}

// ---------------------------------------------------------------------------------------------------------------------
// 布局总装（layoutBody 移植）。

export type RenderLayoutOptions = {
  layout: string
  names: boolean
  size: number
  order: string[]
  // 团队级审批行（批准计划/退回修改等），放进“需要你”分组顶部。
  extraNeedsNodes?: unknown[]
}

export function renderLayoutBody(view: any, env: SidebarEnv, faces: TeamFace[], opts: RenderLayoutOptions): unknown[] {
  const { layout, names, size, order } = opts
  const extraNeedsNodes = opts.extraNeedsNodes ?? []
  const isMaster = (face: TeamFace) => face.master === true
  const isPinned = (face: TeamFace) => face.pinned === true
  // 需要你的成员列出在最前（每种布局都是）；布局的主角除外（锚定）。
  const needy = faces.filter((face) => needsYou(env.stateOf(face)))
  const stays = (face: TeamFace) =>
    (ANCHORED.includes(layout) && isMaster(face)) || (layout === "teams" && face.leader === true)
  const rest = faces.filter((face) => !needy.includes(face) || stays(face))
  const draw = LIST_LAYOUTS.includes(layout)
    ? layout === "chats" ? chatsBody : layout === "names" ? namesBody : statusBody
    : layout === "grid" && names ? cardsBody : FACES[layout] ?? awakeBody
  const needsFace = Math.round(size * (env.needsSize() === "large" ? 1 : NEEDS_FACE))
  const tile = (face: TeamFace) => (stays(face) ? stillFace(face, needsFace, false, true, env.props.memberActions) : faceTile(view, env, face, needsFace, order, isMaster(face), true))
  const area = needy.length === 0 && extraNeedsNodes.length === 0
    ? []
    : [needsArea(view, env, needy, needsFace, order, tile, extraNeedsNodes)]
  const below = env.needsPlace() === "below" && rest.length > 0
  const [head, ...rows] = rest.length === 0
    ? [header(env, 0)]
    : draw(view, env, rest, size, order, isMaster, isPinned, names, below ? area : [])
  return [head, ...(below ? [] : area), ...rows]
}

// ---------------------------------------------------------------------------------------------------------------------
// 设置页预览：用一套固定的“布局示意剧本”覆盖每种布局的辨识要素
// （主成员/置顶/需要你/休眠/动态/多团队）；无按压、无悬停、无动画。

const PREVIEW_AVATARS = ["ghost", "rocket", "bunny", "brain", "cat", "star", "book", "mug", "shield"]

const PREVIEW_TEAMS = [
  { id: "preview-team", name: "示例团队", status: "active" },
  { id: "preview-team-2", name: "验收小队", status: "awaiting_acceptance" },
] as const

type PreviewMember = {
  team: 0 | 1
  role: string
  state: FaceState
  description: string
  news?: string
  master?: boolean
  leader?: boolean
  pinned?: boolean
}

// 9 位示例成员：1 主成员 + 1 置顶 + 1 需要你 + 4 位休眠 + 3 条动态 + 2 个团队。
// 置顶只保留 1 位，让 awake/pile 的“填满大尺寸位置”能真正多出/收回一个大席位。
const PREVIEW_MEMBERS: PreviewMember[] = [
  { team: 0, role: "architect", state: "working", description: "梳理接口与验收项", master: true, leader: true },
  { team: 0, role: "backend", state: "working", description: "任务 #登录接口", news: "登录接口已提交", pinned: true },
  { team: 0, role: "backend", state: "working", description: "任务 #数据迁移", news: "数据库迁移完成" },
  { team: 0, role: "frontend", state: "waiting", description: "等待你确认交互稿" },
  { team: 0, role: "test", state: "idle", description: "暂无任务", news: "测试用例已补充" },
  { team: 0, role: "review", state: "idle", description: "审查待命" },
  { team: 0, role: "docs", state: "idle", description: "交付文档待命" },
  { team: 1, role: "builder", state: "working", description: "任务 #验收脚本", leader: true },
  { team: 1, role: "review", state: "idle", description: "审查待命" },
]

/** 9 位布局示意成员（TeamFace）：覆盖 12 种布局各自的标志性结构。 */
export function previewFaces(
  sidebar: SidebarSettings,
  memberAvatars?: MemberAvatarMap | null,
): { faces: TeamFace[]; activeTeamId: string } {
  const roleSeen = new Map<string, number>()
  const roleTotal = new Map<string, number>()
  for (const member of PREVIEW_MEMBERS) roleTotal.set(member.role, (roleTotal.get(member.role) ?? 0) + 1)
  const faces: TeamFace[] = []
  for (let i = 0; i < PREVIEW_MEMBERS.length; i++) {
    const member = PREVIEW_MEMBERS[i]
    const team = PREVIEW_TEAMS[member.team]
    const role = member.role
    const index1 = (roleSeen.get(role) ?? 0) + 1
    roleSeen.set(role, index1)
    const sample = PREVIEW_AVATARS[i % PREVIEW_AVATARS.length]
    const configured = memberAvatars && memberAvatars[role]
    const avatarId = configured?.avatarId || sample
    const material = configured?.material || "solid"
    const color = configured?.color || Avatar.defaultColor(avatarId)
    const state = member.state
    faces.push({
      id: `preview:${String(i)}`,
      teamId: team.id,
      teamName: team.name,
      teamStatus: team.status,
      name: `${roleLabel(role)}${index1 > 1 ? " " + String(index1) : ""}`,
      role,
      roleIndex: index1,
      roleCount: roleTotal.get(role) ?? 1,
      avatarId,
      material,
      color,
      state,
      description: member.description,
      news: null,
      sessionID: null,
      taskID: null,
      createdAt: i + 1,
      leader: member.leader === true,
      master: member.master === true,
      pinned: member.pinned === true,
      previewState: state,
      previewNews: member.news ?? null,
    })
  }
  void sidebar
  return { faces, activeTeamId: PREVIEW_TEAMS[0].id }
}

/** 232 宽的布局预览卡（设置页用；sidebar.ts 也会转发到 sidebar-settings）。 */
export function renderLayoutPreview(view: any, sidebar: SidebarSettings, memberAvatars?: MemberAvatarMap | null, memberActions?: MemberActionMap | null): unknown {
  const env = createSidebarEnv({ sidebar, preview: true, memberActions })
  const { faces } = previewFaces(sidebar, memberAvatars)
  const [layout, names] = layoutOf(sidebar)
  const size = SIZES[sidebar.size] ?? SIZES.medium
  const order = faces.map((face) => face.id)
  const body = renderLayoutBody(view, env, faces, { layout, names, size, order })
  return ui.col({ key: "preview", w: 232, maxW: 232, gap: 0, pb: 8, radius: 10, fill: "surface-2", border: "border-weak" }, body)
}
