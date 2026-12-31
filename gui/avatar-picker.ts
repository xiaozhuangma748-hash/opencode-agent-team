// Avatar picker for the agent-team sidebar and settings preview.
// Vendored from rune-bots/bots (MIT; see gui/vendor/bots-avatar/LICENSE and THIRD_PARTY_NOTICES.md).
// The engine modules are CommonJS; gui/vendor/bots-avatar/package.json declares them as such.

import ui from "@opencode/ui"
// @ts-ignore vendored CommonJS module
import Avatar from "./vendor/bots-avatar/avatar.js"
// @ts-ignore vendored CommonJS module
import Bloub from "./vendor/bots-avatar/bloub.js"
// @ts-ignore vendored CommonJS module
import Sprite from "./vendor/bots-avatar/sprite.js"

export { Avatar, Bloub, Sprite }

export type AvatarConfig = {
  avatarId: string
  material: string
  color: string
}

export type AvatarPickerProps = {
  scope: string
  value: AvatarConfig
  onChange(next: AvatarConfig): void
  showLabel?: boolean
  /** Called when only the picker's tab or Bloub style changes, so the host can re-render. */
  onStateChange?: () => void
}

export type AvatarThumbnailOptions = {
  key?: string
  size?: number
  label?: string
  help?: string
  selected?: boolean
  onPress?: () => void
}

type PickerState = {
  current: string
  family: "oba" | "bloub"
  style: string | null
}

const FAMILY_LABELS: Record<string, string> = {
  oba: "Open Bot Avatar",
  bloub: "Bloub",
}

const MATERIAL_LABELS: Record<string, string> = {
  flat: "平面",
  solid: "纯色",
  glass: "玻璃",
  metal: "金属",
  plush: "毛绒",
  sticker: "贴纸",
  matrix: "矩阵",
}

const EXPRESSION_LABELS: Record<string, string> = {
  own: "自定义",
  neutral: "平静",
  attentive: "专注",
  surprised: "惊讶",
  excited: "兴奋",
  happy: "开心",
  laughing: "大笑",
  angry: "愤怒",
  sad: "悲伤",
  scared: "害怕",
  wary: "警惕",
  confused: "困惑",
  curious: "好奇",
  proud: "自豪",
  shy: "害羞",
  unimpressed: "无语",
  sleepy: "困倦",
}

const pickers = new Map<string, PickerState>()
const MAX_PICKERS = 100

/** Bind the host's image service to the vendored avatar engine (Avatar.setImages). */
export function setAvatarImages(service: unknown): void {
  Avatar.setImages(service)
}

/** All Open Bot Avatar rigs carried by the vendored engine. */
export const OBA_AVATARS: string[] = Array.isArray(Avatar.order) && Avatar.order.length > 0 ? Avatar.order.slice() : [
  "cat", "ghost", "book", "brain", "rocket", "star", "cloud", "shield", "bunny", "camera", "palette", "witch-hat",
  "controller", "barbell", "mug", "lightbulb", "chat", "sprout", "watering-can", "bull", "egg", "magnifier", "paint-brush",
]

/** Normalize a stored avatar config for rendering (falls back to a valid OBA rig and its default color). */
export function normalizeAvatarConfig(value?: Partial<AvatarConfig> | null): AvatarConfig {
  const candidate = value && typeof value === "object" ? value : {}
  const avatarId = typeof candidate.avatarId === "string" && candidate.avatarId.length > 0
    ? candidate.avatarId
    : "cat"
  const material = Avatar.material(typeof candidate.material === "string" ? candidate.material : "solid")
  const color = typeof candidate.color === "string" && /^#[0-9a-f]{6}$/i.test(candidate.color)
    ? candidate.color
    : Avatar.defaultColor(avatarId)
  return { avatarId, material, color }
}

/** 34 px still avatar node (Sprite.node's still mode), reusable by sidebar rows and settings previews. */
export function avatarThumbnail(config: AvatarConfig, options: AvatarThumbnailOptions = {}): unknown {
  const value = normalizeAvatarConfig(config)
  const title = Avatar.name(value.avatarId)
  return Sprite.node({
    key: options.key ?? "avatar-thumb",
    avatar: value.avatarId,
    material: value.material,
    color: value.color,
    state: "idle",
    size: options.size ?? 34,
    t: 0,
    age: 0,
    still: true,
    selected: options.selected,
    label: options.label ?? title,
    help: options.help ?? title,
    onPress: options.onPress,
  })
}

/** Preview of any size in still mode (defaults to the 64 px settings preview). */
export function avatarPreview(config: AvatarConfig, size = 64, key = "avatar-preview"): unknown {
  return avatarThumbnail(config, { size, key })
}

export const renderAvatarThumbnail = avatarThumbnail

function materialLabel(id: string): string {
  return MATERIAL_LABELS[id] ?? id
}

function expressionLabel(id: string): string {
  return EXPRESSION_LABELS[id] ?? id
}

function pickerOf(scope: string, current: string): PickerState {
  let picker = pickers.get(scope)
  if (picker === undefined || picker.current !== current) {
    picker = { current, family: Bloub.is(current) ? "bloub" : "oba", style: null }
    if (pickers.size >= MAX_PICKERS) {
      const oldest = pickers.keys().next().value
      if (oldest !== undefined) {
        pickers.delete(oldest)
      }
    }
    pickers.set(scope, picker)
  }
  return picker
}

export function resetAvatarPicker(scope: string): void {
  pickers.delete(scope)
}

function bloubStyle(picker: PickerState, current: string, material: string): string {
  if (Bloub.is(current)) {
    return Bloub.style(current)
  }
  if (picker.style !== null) {
    return picker.style
  }
  return Bloub.STYLES.includes(material) ? material : "flat"
}

function chips(options: string[], current: string, onPick: (value: string) => void): unknown {
  return ui.row({ gap: 4, wrap: true }, options.map((option) => ui.button({
    key: option,
    text: materialLabel(option),
    variant: option === current ? "primary" : "neutral",
    onPress: () => {
      onPick(option)
    },
  })))
}

function familyTabs(picker: PickerState, onSwitch: () => void): unknown {
  return ui.row({ key: "families", w: "full", gap: 4, wrap: true }, ["oba", "bloub"].map((id) => ui.button({
    key: id,
    text: FAMILY_LABELS[id] ?? id,
    variant: picker.family === id ? "primary" : "ghost",
    size: "small",
    onPress: () => {
      if (picker.family !== id) {
        picker.family = id as "oba" | "bloub"
        onSwitch()
      }
    },
  })))
}

function tiles(items: unknown[]): unknown {
  return ui.row({ key: "tiles", w: "full", gap: 2, wrap: true }, items)
}

function swatches(current: string, onPick: (hex: string) => void): unknown {
  return ui.row({ key: "swatches", gap: 6, wrap: true }, Avatar.PALETTE.map((hex: string) => ui.box({
    key: hex,
    w: 22,
    h: 22,
    radius: 11,
    fill: hex,
    border: (current ?? "").toLowerCase() === hex ? "border-strong" : "border-weak",
    role: "button",
    focusable: true,
    label: "颜色 " + hex,
    onPress: () => {
      onPick(hex)
    },
  })))
}

// Ported from rune-bots/bots/panel.js: selecting another body takes its default color; changing the expression
// (or re-picking the current body) keeps the current color.
function bloubPicker(
  current: string,
  style: string,
  color: string,
  onPick: (id: string, keepColor: boolean) => void,
): unknown {
  const plush = style === "plush"
  const plushApi = Bloub.Plush ?? (Bloub.PLUSH as typeof Bloub.Plush | undefined)
  const make = plush
    ? (body: string, face: string) => plushApi.id(body, face)
    : (body: string, face: string) => Bloub.id(body, face, style)
  const bodies: string[] = plush ? plushApi.BODIES : Bloub.SHAPES
  let body: string | null = null
  let face = plush ? "own" : "neutral"
  if (Bloub.is(current)) {
    const parts = plush ? plushApi.parse(current) : Bloub.parse(current)
    body = plush ? parts.body : parts.shape
    face = plush ? parts.face : parts.expression
  }
  const items = bodies.map((shape) => {
    const id = make(shape, face)
    const selected = shape === body
    return avatarThumbnail(
      { avatarId: id, material: "flat", color: selected ? color : Avatar.defaultColor(id) },
      {
        key: shape,
        selected,
        label: Avatar.name(id),
        help: Avatar.name(id),
        onPress: () => {
          onPick(id, selected)
        },
      },
    )
  })
  const faces: string[] = plush ? plushApi.FACES : Bloub.EXPRESSIONS
  const faceButtons = faces.map((next) => ui.button({
    key: next,
    text: expressionLabel(next),
    variant: body !== null && next === face ? "primary" : "neutral",
    size: "small",
    onPress: () => {
      onPick(make(body ?? bodies[0], next), body !== null)
    },
  }))
  return ui.col({ key: "bloub-" + style, w: "full", gap: 8 }, [
    tiles(items),
    ui.text("表情", { size: 12, color: "text-weak" }),
    ui.row({ key: "expressions", gap: 4, wrap: true }, faceButtons),
  ])
}

/**
 * Render the OBA / Bloub avatar picker.
 * Mirrors rune-bots panel.js behavior: family tabs, material or Bloub style chips, a 34px still tile grid,
 * expression buttons, and palette swatches. Switching shapes takes the shape's default color; switching
 * expression or style keeps the current color.
 */
export function renderAvatarPicker(view: unknown, props: AvatarPickerProps): unknown {
  const value = normalizeAvatarConfig(props.value)
  const scope = props.scope || "avatar"
  const notify = () => {
    props.onStateChange?.()
  }
  const picker = pickerOf(scope, value.avatarId)
  const onPick = (id: string, keepColor: boolean) => {
    props.onChange({
      avatarId: id,
      material: value.material,
      color: keepColor ? value.color : Avatar.defaultColor(id),
    })
  }
  const materialChips = picker.family === "bloub"
    ? chips(Bloub.STYLES, bloubStyle(picker, value.avatarId, value.material), (style) => {
      if (Bloub.is(value.avatarId)) {
        onPick(Bloub.withStyle(value.avatarId, style), true)
        return
      }
      picker.style = style
      notify()
    })
    : chips(Avatar.MATERIALS, value.material, (material) => {
      props.onChange({ ...value, material })
    })

  const grid = picker.family === "bloub"
    ? bloubPicker(value.avatarId, bloubStyle(picker, value.avatarId, value.material), value.color, onPick)
    : tiles(OBA_AVATARS.map((id) => {
      const selected = id === value.avatarId
      return avatarThumbnail(
        { avatarId: id, material: value.material, color: selected ? value.color : Avatar.defaultColor(id) },
        {
          key: id,
          selected,
          label: Avatar.name(id),
          help: Avatar.name(id),
          onPress: () => {
            onPick(id, selected)
          },
        },
      )
    }))

  const children: unknown[] = [
    familyTabs(picker, notify),
    materialChips,
    grid,
    ui.text("颜色", { size: 12, color: "text-weak" }),
    swatches(value.color, (hex) => {
      props.onChange({ ...value, color: hex })
    }),
  ]
  if (props.showLabel) {
    children.unshift(ui.text("头像 · " + Avatar.name(value.avatarId), { size: 12, color: "text-weak" }))
  }
  return ui.col({ key: "avatar-picker:" + scope, w: "full", gap: 8 }, children)
}
