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
