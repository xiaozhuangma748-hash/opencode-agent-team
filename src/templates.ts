import {
  DEFAULT_SANDBOX_GIT_WRITES,
  DEFAULT_SANDBOX_MODE,
  DEFAULT_SANDBOX_NETWORK,
} from "./sandbox.ts"

// 角色、责任帽与团队模板。角色是席位，不是 LLM 人格；会话按需物化。
export const ROLES = {
  architect: {
    id: "architect",
    label: "架构师",
    agent: "team-architect",
    hat: "边界、接口、技术方案与风险",
    canImplement: true,
    canReview: false,
    color: "avatar-blue",
    can: ["读写允许范围内的设计/代码文件", "提交结构化证据", "汇报阻塞"],
  },
  backend: {
    id: "backend",
    label: "后端",
    agent: "team-backend",
    hat: "服务端逻辑、数据与接口实现",
    canImplement: true,
    canReview: false,
    color: "avatar-cyan",
    can: ["读写允许范围内的文件", "运行测试/类型检查", "提交结构化证据", "汇报阻塞"],
  },
  frontend: {
    id: "frontend",
    label: "前端",
    agent: "team-frontend",
    hat: "界面、交互与客户端实现",
    canImplement: true,
    canReview: false,
    color: "avatar-purple",
    can: ["读写允许范围内的文件", "运行测试/类型检查", "提交结构化证据", "汇报阻塞"],
  },
  test: {
    id: "test",
    label: "测试/质量",
    agent: "team-test",
    hat: "验证策略、测试与质量门禁",
    canImplement: true,
    canReview: false,
    color: "avatar-green",
    can: ["读写允许范围内的文件", "运行测试与检查", "提交结构化证据", "汇报阻塞"],
  },
  review: {
    id: "review",
    label: "审查与安全",
    agent: "team-review",
    hat: "独立审查、安全与交付把关",
    canImplement: false,
    canReview: true,
    color: "avatar-orange",
    can: ["只读检查代码与差异", "运行只读验证命令", "给出通过/不通过结论", "汇报阻塞"],
  },
  docs: {
    id: "docs",
    label: "文档",
    agent: "team-docs",
    hat: "使用说明、变更记录与交付文档",
    canImplement: true,
    canReview: false,
    color: "avatar-yellow",
    can: ["读写允许范围内的文档", "提交结构化证据", "汇报阻塞"],
  },
  builder: {
    id: "builder",
    label: "全栈工程师",
    agent: "team-backend",
    hat: "精简团队中的端到端实现",
    canImplement: true,
    canReview: false,
    color: "avatar-cyan",
    can: ["读写允许范围内的文件", "运行测试/类型检查", "提交结构化证据", "汇报阻塞"],
  },
}

export const TEMPLATES = {
  standard: {
    id: "standard",
    label: "标准小队",
    description: "6 个责任席位，按任务物化会话；实现与审查分离",
    roles: ["architect", "backend", "frontend", "test", "review", "docs"],
    defaultConcurrency: 4,
    requireGatesForHighRisk: false,
  },
  lean: {
    id: "lean",
    label: "精简小队",
    description: "全栈实现 + 独立审查 + 可选文档，适合小改动",
    roles: ["builder", "review", "docs"],
    defaultConcurrency: 2,
    requireGatesForHighRisk: false,
  },
  "high-risk": {
    id: "high-risk",
    label: "高风险小队",
    description: "标准席位，所有高风险任务需人工确认后才派发",
    roles: ["architect", "backend", "frontend", "test", "review", "docs"],
    defaultConcurrency: 2,
    requireGatesForHighRisk: true,
  },
}

export const EVIDENCE_KINDS = [
  "test",
  "typecheck",
  "lint",
  "build",
  "diff",
  "doc",
  "design",
  "review",
  "note",
]

export const SIDEBAR_LAYOUTS = [
  "chats",
  "names",
  "status",
  "awake",
  "pile",
  "starters",
  "recent",
  "grid",
  "teams",
  "spotlight",
  "orbit",
  "dock",
]

export const SIDEBAR_NEEDS_PLACES = ["above", "below"]
export const SIDEBAR_NEEDS_SIZES = ["small", "large"]
export const SIDEBAR_NEWS_MODES = ["words", "icon", "off"]
export const SIDEBAR_SIZES = ["small", "medium", "large"]

// Open Bot Avatar 材质（flat/solid/glass/metal/plush）与 Bloub 风格（flat/plush/sticker/matrix）的并集。
export const AVATAR_MATERIALS = ["flat", "solid", "glass", "metal", "plush", "sticker", "matrix"]

// 7 个角色席位的默认头像：OBA 与 Bloub 混搭，颜色契合 ROLES 的 avatar-* 配色。
export const DEFAULT_ROLE_AVATARS = {
  architect: { avatarId: "brain", material: "solid", color: "#1f7cf2" },
  backend: { avatarId: "bloub:hexagon:neutral", material: "flat", color: "#14b3a5" },
  frontend: { avatarId: "bloub:squircle:happy", material: "flat", color: "#8b5cf6" },
  test: { avatarId: "magnifier", material: "glass", color: "#1fbf68" },
  review: { avatarId: "shield", material: "metal", color: "#ff6a1a" },
  docs: { avatarId: "book", material: "solid", color: "#f8a01c" },
  builder: { avatarId: "plush:nexo:own", material: "plush", color: "#14b3a5" },
}

// 成员动作场景：7 个角色可选的动作；auto 按角色默认映射，off 关闭道具。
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
]

export const MEMBER_ACTION_CHOICES = ["auto", ...MEMBER_ACTION_IDS]

export const DEFAULT_MEMBER_ACTIONS = {
  architect: "auto",
  backend: "auto",
  frontend: "auto",
  test: "auto",
  review: "auto",
  docs: "auto",
  builder: "auto",
}

export const DEFAULT_SIDEBAR_SETTINGS = {
  layout: "awake",
  names: {},
  fill: {},
  needsPlace: "above",
  needsSize: "small",
  news: "words",
  size: "medium",
}

export const DEFAULT_SETTINGS = {
  defaultTemplate: "standard",
  maxConcurrency: 4,
  maxRetries: 2,
  autoDispatch: true,
  parallelWrites: false,
  sandboxMode: DEFAULT_SANDBOX_MODE,
  sandboxNetwork: DEFAULT_SANDBOX_NETWORK,
  sandboxGitWrites: DEFAULT_SANDBOX_GIT_WRITES,
  roleModels: {},
  sidebar: {
    layout: "awake",
    names: {},
    fill: {},
    needsPlace: "above",
    needsSize: "small",
    news: "words",
    size: "medium",
  },
  memberAvatars: {
    architect: { ...DEFAULT_ROLE_AVATARS.architect },
    backend: { ...DEFAULT_ROLE_AVATARS.backend },
    frontend: { ...DEFAULT_ROLE_AVATARS.frontend },
    test: { ...DEFAULT_ROLE_AVATARS.test },
    review: { ...DEFAULT_ROLE_AVATARS.review },
    docs: { ...DEFAULT_ROLE_AVATARS.docs },
    builder: { ...DEFAULT_ROLE_AVATARS.builder },
  },
  memberActions: { ...DEFAULT_MEMBER_ACTIONS },
}

export function roleOf(id) {
  return ROLES[id]
}

export function templateOf(id) {
  return TEMPLATES[id] || TEMPLATES.standard
}

export function rolesForTemplate(id) {
  const template = templateOf(id)
  return template.roles.map((roleId) => ROLES[roleId]).filter(Boolean)
}

export function roleOptions() {
  return Object.values(ROLES).map((role) => ({
    id: role.id,
    label: role.label,
    description: role.hat,
    agent: role.agent,
  }))
}
