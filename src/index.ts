import { Plugin } from "@opencode/plugin"
import { TeamEngine } from "./engine.ts"
import { AgentTeamRpc } from "./rpc.ts"
import { buildTools } from "./tools.ts"
import { evaluateTeamPermission } from "./permission.ts"
import { evaluateSandboxToolHook } from "./sandbox.ts"
import { evaluateSessionHook, evaluateToolGuard } from "./team-mode.ts"

const COMMON_RULES = [
  "你是 OpenCode 智能体团队插件创建的团队成员，只处理分配给你的任务。",
  "严格遵守任务说明、验收标准（DoR/DoD）和 writeScopes；不要修改 writeScopes 之外的文件。",
  "先读代码/环境再动手；自己运行真实验证命令并保留命令与退出码，严禁编造证据。",
  "完成后必须调用团队工具提交结构化结果；无法继续时调用 team_report_blocker，不要静默结束。",
  "不要调用其他成员的团队工具；不要创建嵌套团队。",
].join("\n")

const AGENTS = [
  {
    id: "team-architect",
    name: "team-architect",
    description: "智能体团队·架构师：负责边界、接口、技术方案与设计评审准备",
    instructions: [
      COMMON_RULES,
      "你的责任帽是架构师：聚焦模块边界、接口契约、数据流、风险与取舍。",
      "如果任务允许写入，只写设计文档或任务明确指定的文件；只读任务不得修改任何文件。",
      "提交证据时优先提供 design/diff/typecheck/lint 等能证明设计可执行的材料。",
    ].join("\n"),
  },
  {
    id: "team-backend",
    name: "team-backend",
    description: "智能体团队·后端/全栈：负责服务端逻辑、数据、接口与端到端实现",
    instructions: [
      COMMON_RULES,
      "你的责任帽是后端/全栈实现：按任务范围写代码、补测试并运行验证。",
      "提交证据必须包含真实命令与退出码；测试失败时先修复，不要提交 failed 证据。",
    ].join("\n"),
  },
  {
    id: "team-frontend",
    name: "team-frontend",
    description: "智能体团队·前端：负责界面、交互与客户端实现",
    instructions: [
      COMMON_RULES,
      "你的责任帽是前端实现：按任务范围实现界面与交互，必要时运行构建/类型检查/测试。",
      "提交证据必须包含真实命令与退出码；测试失败时先修复，不要提交 failed 证据。",
    ].join("\n"),
  },
  {
    id: "team-test",
    name: "team-test",
    description: "智能体团队·测试/质量：负责测试策略、自动化测试与质量门禁",
    instructions: [
      COMMON_RULES,
      "你的责任帽是测试与质量：设计并执行可重复的验证，优先用自动化测试和明确命令证明行为。",
      "提交证据需给出真实测试命令、退出码与覆盖范围；不要用主观判断替代运行结果。",
    ].join("\n"),
  },
  {
    id: "team-review",
    name: "team-review",
    description: "智能体团队·审查与安全：只读独立审查实现、差异与证据，并给出通过/不通过结论",
    instructions: [
      COMMON_RULES,
      "你是独立审查者，责任帽是审查与安全：绝对不能修改仓库文件，只能读取与运行只读验证命令。",
      "不要相信实现者摘要，独立检查真实改动、验收标准、writeScopes 与回归风险。",
      "必须调用 team_record_verdict 给出 pass 或 fail：pass 需至少一条 kind=review 的通过证据；fail 必须给出可执行 findings。",
      "发现问题时不要自己修复，判 fail 并说明如何修复。",
    ].join("\n"),
  },
  {
    id: "team-docs",
    name: "team-docs",
    description: "智能体团队·文档：负责使用说明、变更记录与交付文档",
    instructions: [
      COMMON_RULES,
      "你的责任帽是文档：只写任务范围内文档，内容要准确对应真实实现，不编造不存在的功能。",
      "提交证据必须包含 kind=doc 的证据，并列出修改的文档路径。",
    ].join("\n"),
  },
]

function normalizeAgent(editor, definition) {
  editor.update(definition.id, (agent) => {
    agent.name = definition.name
    agent.description = definition.description
    agent.mode = "subagent"
    agent.hidden = true
    agent.instructions = definition.instructions
  })
}

export default Plugin.define({
  id: "agent-team",
  async setup(ctx) {
    let rpcRegistration
    const engine = new TeamEngine(ctx, {
      emitChanged: async (payload) => {
        if (rpcRegistration) await rpcRegistration.events.emit("changed", payload)
      },
    })

    let permissionHookReady = false
    let sandboxToolHookReady = false
    let sessionHooksReady = false
    const sessionHookRegistrations = []
    ctx.__teamSandboxHookReady = false
    ctx.__teamSessionHooksReady = false
    try {
      await ctx.permission.hook("evaluate", async (event) => {
        await evaluateTeamPermission(ctx, event).catch(() => {})
      })
      permissionHookReady = true
    } catch (error) {
      console.warn("[agent-team] permission hook registration failed:", error?.message || error)
    }
    try {
      if (typeof ctx.tool?.hook !== "function") throw new Error("当前 OpenCode 宿主不支持 ctx.tool.hook")
      await ctx.tool.hook("execute.before", async (event) => {
        await evaluateToolGuard(ctx, event)
        await evaluateSandboxToolHook(ctx, event)
      })
      sandboxToolHookReady = true
    } catch (error) {
      console.warn("[agent-team] sandbox tool hook registration failed:", error?.message || error)
    }
    ctx.__teamSandboxHookReady = permissionHookReady && sandboxToolHookReady

    try {
      if (typeof ctx.session?.hook !== "function") throw new Error("当前 OpenCode 宿主不支持 ctx.session.hook")
      const register = async (kind, injectGuidance) => {
        const registration = await ctx.session.hook(kind, async (event) => {
          try {
            await evaluateSessionHook(event, { ctx, engine, injectGuidance })
          } catch (error) {
            console.warn(`[agent-team] session ${kind} hook failed:`, error?.message || error)
          }
        })
        if (registration) sessionHookRegistrations.push(registration)
      }
      await register("context", true)
      await register("compaction", false)
      await register("generate", false)
      sessionHooksReady = true
    } catch (error) {
      console.warn("[agent-team] session hook registration failed:", error?.message || error)
    }
    ctx.__teamSessionHooksReady = sessionHooksReady

    const agentRegistration = await ctx.agent.transform((editor) => {
      for (const definition of AGENTS) normalizeAgent(editor, definition)
    })
    try {
      await ctx.agent.reload()
    } catch (error) {
      console.warn("[agent-team] agent reload failed:", error?.message || error)
    }

    const toolRegistration = await ctx.tool.transform((editor) => {
      for (const tool of buildTools(engine)) editor.add(tool)
    })


    rpcRegistration = await ctx.rpc.register(AgentTeamRpc, {
      snapshot: async (input) => {
        try {
          return await engine.snapshot(input.sessionID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      listTeams: async () => {
        try {
          return await engine.listTeams()
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      approvePlan: async (input) => {
        try {
          return await engine.approvePlan(input.sessionID, input.expectedRevision)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      rejectPlan: async (input) => {
        try {
          return await engine.rejectPlan(input.sessionID, input.reason)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      approveTaskGate: async (input) => {
        try {
          return await engine.approveTaskGate(input.sessionID, input.taskID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      acceptFinal: async (input) => {
        try {
          return await engine.acceptFinal(input.sessionID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      rejectFinal: async (input) => {
        try {
          return await engine.rejectFinal(input.sessionID, input.reason)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      cancelTeam: async (input) => {
        try {
          return await engine.cancelTeam(input.sessionID, input.reason)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      cleanupRetained: async (input) => {
        try {
          return await engine.cleanupRetained(input.sessionID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      deleteTeam: async (input) => {
        try {
          return await engine.deleteTeam(input.sessionID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      retryTask: async (input) => {
        try {
          return await engine.retryTask(input.sessionID, input.taskID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      nudgeLead: async (input) => {
        try {
          return await engine.nudgeLead(input.sessionID, input.reason)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      dispatchNow: async (input) => {
        try {
          return await engine.dispatchNow(input.sessionID)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      retryApply: async (input) => {
        try {
          return await engine.retryApply(input.sessionID, input.expectedRevision)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      getSettings: async () => {
        try {
          return await engine.getSettings()
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      setSettings: async (input) => {
        try {
          return await engine.setSettings(input.settings || input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      pauseTeam: async (input) => {
        try {
          return await engine.pauseTeam(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      resumeTeam: async (input) => {
        try {
          return await engine.resumeTeam(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      cancelTask: async (input) => {
        try {
          return await engine.cancelTask(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      editTask: async (input) => {
        try {
          return await engine.editTask(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      reassignTask: async (input) => {
        try {
          return await engine.reassignTask(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      getTeamJournalStatus: async (input) => {
        try {
          return await engine.getTeamJournalStatus(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      rebuildTeamProjection: async (input) => {
        try {
          return await engine.rebuildTeamProjection(input.sessionID, input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      setTeamMode: async (input) => {
        try {
          return await engine.setTeamMode(input.sessionID, input.enabled)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
      setDraftTeamMode: async (input) => {
        try {
          return await engine.setDraftTeamMode(input)
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })

    // 不能在 setup 中阻塞等待 engine.start()：worktree location 的插件 setup 可能由
    // 另一个 location 实例在持有全局状态锁时触发的 session.move 引起，等待会与全局锁死锁。
    // 所有读写入口都会在 exclusive 内 syncState，因此后台启动不影响正确性。
    void engine.start().catch((error) => {
      console.warn("[agent-team] engine start failed:", error?.message || error)
    })

    return async () => {
      await engine.stop()
      try {
        await rpcRegistration?.dispose?.()
      } catch {
        // ignore
      }
      try {
        await toolRegistration?.dispose?.()
      } catch {
        // ignore
      }
      try {
        await agentRegistration?.dispose?.()
      } catch {
        // ignore
      }
      for (const registration of sessionHookRegistrations) {
        try {
          await registration?.dispose?.()
        } catch {
          // ignore
        }
      }
    }
  },
})
