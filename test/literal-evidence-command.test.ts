import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { TeamEngine } from "../src/engine.ts"

const ROOT = "ses_root"
const tmp = process.env.TMPDIR || "/tmp"
const TRIAL_RESULT = "/Users/4u/opencode/日常工作/agent-team-evidence-trial/result.json"

function makeEnv() {
  const store = new Map<string, any>()
  const sessions = new Map<string, any>()
  const queue: any[] = []
  let waiter: (() => void) | null = null
  let closed = false
  let counter = 0
  const tokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
  sessions.set(ROOT, { id: ROOT, title: "Root", location: { directory: "/work" }, tokens: tokens(), cost: 0, time: { created: 1, updated: 1 } })
  const ctx: any = {
    __teamLockPath: `${tmp}/agent-team-literal-cmd-${crypto.randomUUID()}.lock`,
    location: { directory: "/work" },
    storage: {
      async get(key: string) { return store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : undefined },
      async set(key: string, value: any) { store.set(key, JSON.parse(JSON.stringify(value))) },
      async remove(key: string) { store.delete(key) },
      async scan(options: any) {
        const keys = [...store.keys()].filter((k) => k.startsWith(options?.prefix || "")).sort()
        const start = options?.after ? keys.indexOf(options.after) + 1 : 0
        const page = keys.slice(start, start + (options?.limit || 100))
        return { entries: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(store.get(key))) })), next: start + page.length < keys.length ? page[page.length - 1] : undefined }
      },
    },
    session: {
      async create(input: any) {
        const id = `ses_mem_${++counter}`
        const info = { id, parentID: input.parentID, title: input.title, agent: input.agent, location: input.location, permissions: input.permissions, metadata: input.metadata, model: input.model, tokens: tokens(), cost: 0, time: { created: Date.now(), updated: Date.now() } }
        sessions.set(id, info)
        return { data: JSON.parse(JSON.stringify(info)) }
      },
      async get(input: any) {
        const info = sessions.get(input.sessionID)
        if (!info) throw new Error("session not found")
        return { data: JSON.parse(JSON.stringify(info)) }
      },
      async prompt() { return {} },
      async interrupt() { return {} },
    },
    event: {
      subscribe(options: any) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!closed && !options?.signal?.aborted) {
              if (queue.length) { yield queue.shift(); continue }
              await new Promise<void>((resolve) => { waiter = resolve; options?.signal?.addEventListener("abort", () => resolve(), { once: true }) })
            }
          },
        }
      },
    },
  }
  return {
    ctx,
    pushEvent(e: any) { queue.push(e); const w = waiter; waiter = null; w?.() },
    close() { closed = true; const w = waiter; waiter = null; w?.() },
  }
}

class QuietTeamEngine extends TeamEngine {
  log() {}
}

const envs: ReturnType<typeof makeEnv>[] = []
const engines: TeamEngine[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    try { await engine.stop() } catch {}
  }
  for (const env of envs.splice(0)) env.close()
})

function task(id: string, extra: Record<string, any> = {}) {
  return {
    id,
    title: `任务 ${id}`,
    description: `实现 ${id}`,
    acceptanceCriteria: ["通过验证"],
    role: "backend",
    mode: "read",
    writeScopes: [],
    requiredEvidence: ["test"],
    ...extra,
  }
}

async function start(tasks: any[]) {
  const env = makeEnv()
  const engine = new QuietTeamEngine(env.ctx, { emitChanged: async () => {} })
  await engine.start()
  envs.push(env)
  engines.push(engine)
  await engine.createTeam(ROOT, { title: "字面命令测试小队", brief: "验证证据 command 契约", acceptanceCriteria: ["通过"], template: "standard", concurrency: 80 })
  await engine.proposePlan(ROOT, { summary: "s", tasks })
  const snap = await engine.snapshot(ROOT)
  const approved = await engine.approvePlan(ROOT, snap.team.revision)
  expect(approved.ok).toBe(true)
  const dispatched = await engine.snapshot(ROOT)
  return { engine, dispatched }
}

function taskOf(snap: any, id: string) {
  return snap.team.tasks.find((item: any) => item.id === id)
}

const DESCRIPTIVE_COMMANDS = [
  "python3 inline validation script over src/engine.ts",
  "python3 <只读校验脚本>",
  "python3 - <<'EOF' (V1.3 六项修复与 13 项完整性校验脚本)",
  "tesseract OCR on assets/posters/*.png + python docx text scan over workspace files",
]

const CHINESE_SEMICOLON_COMMANDS = [
  "node --check simple-login-page/app.js；git status --short -- simple-login-page",
  "bun test；git diff --check；grep -n 'ok' README.md",
]

const COMMENT_HEREDOC_COMMANDS = [
  "python3 - <<'EOF' # Playwright DOM audit: sizes/overflow/text bounds/fonts per board EOF",
  "python3 - <<'PY'\n# 只有注释的脚本正文\n# 没有任何实际代码\nPY",
  "python3 - <<'EOF'\nfrom PIL import Image\n# 截断的 heredoc 缺少结束定界符",
]

const LITERAL_COMMANDS = [
  "bun test /Users/4u/.config/opencode/plugins/agent-team/test/literal-evidence-command.test.ts",
  "cd /Users/4u/opencode && git status --short -- simple-login-page && wc -l simple-login-page/README.md",
  "python3 /private/var/folders/9w/632cf9fn21z70y10s2hwl45w0000gn/T/opencode/qa_struct.py",
  "python3 - <<'PY'\nimport json\nwith open('result.json') as f:\n    data = json.load(f)\nprint(len(data))\nPY",
]

describe("取证质量第 1 档：evidence.command 必须是字面可执行命令", () => {
  test("worker submitResult 拒绝描述性命令并接受字面命令", async () => {
    const { engine, dispatched } = await start([
      task("descriptive", { requiredEvidence: ["test"] }),
      task("literal", { requiredEvidence: ["test"] }),
    ])
    const ownerDesc = taskOf(dispatched, "descriptive").ownerSessionID
    const ownerLit = taskOf(dispatched, "literal").ownerSessionID
    for (const command of DESCRIPTIVE_COMMANDS) {
      await expect(
        engine.submitResult(ownerDesc, {
          taskID: "descriptive",
          summary: "描述性命令应被拒",
          evidence: [{ kind: "test", status: "passed", summary: "校验", command, exitCode: 0 }],
        }),
      ).rejects.toThrow(/必须是可原样执行的字面命令/)
    }
    const accepted = await engine.submitResult(ownerLit, {
      taskID: "literal",
      summary: "字面命令应通过",
      evidence: [{ kind: "test", status: "passed", summary: "校验", command: LITERAL_COMMANDS[0], exitCode: 0 }],
    })
    expect(accepted.accepted).toBe(true)
  })

  test("worker submitResult 拒绝中文分号拼接命令", async () => {
    const { engine, dispatched } = await start([task("cn-semicolon")])
    const owner = taskOf(dispatched, "cn-semicolon").ownerSessionID
    for (const command of CHINESE_SEMICOLON_COMMANDS) {
      await expect(
        engine.submitResult(owner, {
          taskID: "cn-semicolon",
          summary: "中文分号拼接应被拒",
          evidence: [{ kind: "test", status: "passed", summary: "校验", command, exitCode: 0 }],
        }),
      ).rejects.toThrow(/含中文标点作为命令分隔符/)
    }
  })

  test("worker submitResult 拒绝注释型或截断的 heredoc", async () => {
    const { engine, dispatched } = await start([task("comment-heredoc")])
    const owner = taskOf(dispatched, "comment-heredoc").ownerSessionID
    for (const command of COMMENT_HEREDOC_COMMANDS) {
      await expect(
        engine.submitResult(owner, {
          taskID: "comment-heredoc",
          summary: "注释型或截断 heredoc 应被拒",
          evidence: [{ kind: "test", status: "passed", summary: "校验", command, exitCode: 0 }],
        }),
      ).rejects.toThrow(/必须是可原样执行的字面命令/)
    }
  })

  test("worker submitResult 接受单行字面命令、含临时路径命令与完整 heredoc", async () => {
    for (let i = 0; i < LITERAL_COMMANDS.length; i++) {
      const { engine, dispatched } = await start([task(`ok-${i}`)])
      const owner = taskOf(dispatched, `ok-${i}`).ownerSessionID
      const accepted = await engine.submitResult(owner, {
        taskID: `ok-${i}`,
        summary: "字面命令应通过",
        evidence: [{ kind: "test", status: "passed", summary: "校验", command: LITERAL_COMMANDS[i], exitCode: 0 }],
      })
      expect(accepted.accepted).toBe(true)
    }
  })

  test("reviewer recordVerdict 同样拒绝描述性、中文分号与注释型 heredoc 命令", async () => {
    const badCommands = [...DESCRIPTIVE_COMMANDS, ...CHINESE_SEMICOLON_COMMANDS, ...COMMENT_HEREDOC_COMMANDS]
    for (let i = 0; i < badCommands.length; i++) {
      const { engine, dispatched } = await start([task(`rev-bad-${i}`)])
      const owner = taskOf(dispatched, `rev-bad-${i}`).ownerSessionID
      await engine.submitResult(owner, {
        taskID: `rev-bad-${i}`,
        summary: "先提交合法证据进入 review",
        evidence: [{ kind: "test", status: "passed", summary: "校验", command: "bun test", exitCode: 0 }],
      })
      const snap = await engine.snapshot(ROOT)
      const reviewer = taskOf(snap, `rev-bad-${i}`).reviewerSessionID
      await expect(
        engine.recordVerdict(reviewer, {
          taskID: `rev-bad-${i}`,
          decision: "pass",
          summary: "审查通过",
          findings: [],
          evidence: [{ kind: "review", status: "passed", summary: "核验", command: badCommands[i], exitCode: 0 }],
        }),
      ).rejects.toThrow(/必须是可原样执行的字面命令/)
    }
  })

  test("reviewer recordVerdict 接受字面命令", async () => {
    const { engine, dispatched } = await start([task("rev-ok")])
    const owner = taskOf(dispatched, "rev-ok").ownerSessionID
    await engine.submitResult(owner, {
      taskID: "rev-ok",
      summary: "先提交合法证据进入 review",
      evidence: [{ kind: "test", status: "passed", summary: "校验", command: "bun test", exitCode: 0 }],
    })
    const snap = await engine.snapshot(ROOT)
    const reviewer = taskOf(snap, "rev-ok").reviewerSessionID
    const verdict = await engine.recordVerdict(reviewer, {
      taskID: "rev-ok",
      decision: "pass",
      summary: "审查通过",
      findings: [],
      evidence: [{ kind: "review", status: "passed", summary: "核验", command: "git -C /Users/4u/.config/opencode/plugins/agent-team diff --stat", exitCode: 0 }],
    })
    expect(verdict.decision).toBe("pass")
  })
})

async function replayCommands(commands: string[], entry: "worker" | "reviewer") {
  const intercepted: { index: number; command: string; error: string }[] = []
  const accepted: { index: number; command: string }[] = []
  for (let index = 0; index < commands.length; index++) {
    const command = commands[index]
    const { engine, dispatched } = await start([task("c")])
    const owner = taskOf(dispatched, "c").ownerSessionID
    try {
      if (entry === "worker") {
        await engine.submitResult(owner, {
          taskID: "c",
          summary: "离线回放",
          evidence: [{ kind: "test", status: "passed", summary: "回放", command, exitCode: 0 }],
        })
        accepted.push({ index, command })
      } else {
        const baseEvidence = [{ kind: "test", status: "passed", summary: "回放基线", command: "bun test", exitCode: 0 }]
        await engine.submitResult(owner, { taskID: "c", summary: "离线回放前置", evidence: baseEvidence })
        const snap = await engine.snapshot(ROOT)
        const reviewer = taskOf(snap, "c").reviewerSessionID
        await engine.recordVerdict(reviewer, {
          taskID: "c",
          decision: "pass",
          summary: "离线回放",
          findings: [],
          evidence: [{ kind: "review", status: "passed", summary: "回放", command, exitCode: 0 }],
        })
        accepted.push({ index, command })
      }
    } catch (error) {
      const message = String((error as any)?.message || error)
      if (!message.includes("必须是可原样执行的字面命令")) throw new Error(`回放 #${index} 非命令校验异常：${message}`)
      intercepted.push({ index, command, error: message })
    }
  }
  return { intercepted, accepted }
}

let cachedCommands: string[] | undefined
let cachedWorker: Awaited<ReturnType<typeof replayCommands>> | undefined

function trialCommands() {
  if (!cachedCommands) cachedCommands = JSON.parse(readFileSync(TRIAL_RESULT, "utf8")).items.map((item: any) => item.command)
  return cachedCommands
}

describe.skipIf(!existsSync(TRIAL_RESULT))("取证质量第 1 档：298 条历史证据离线回放（只读，不执行命令）", () => {
  test("worker 入口拦截约 22 条，登录页小队 8 条真实 PASS 0 误伤，99 条临时路径字面命令全部放行", async () => {
    const result = JSON.parse(readFileSync(TRIAL_RESULT, "utf8"))
    const items: any[] = result.items
    expect(items.length).toBe(298)
    const worker = cachedWorker || (cachedWorker = await replayCommands(trialCommands(), "worker"))

    const interceptedIndices = new Set(worker.intercepted.map((item) => item.index))
    const interceptedCommands = new Set(worker.intercepted.map((item) => item.command))
    console.log(`离线回放 worker 入口：总计 ${items.length}，拦截 ${worker.intercepted.length}，放行 ${worker.accepted.length}`)
    for (const item of worker.intercepted) {
      console.log(`  拦截 #${item.index} | ${item.command.slice(0, 110).replace(/\n/g, " ⏎ ")} | ${item.error}`)
    }

    expect(worker.intercepted.length).toBeGreaterThanOrEqual(23)
    expect(worker.intercepted.length).toBeLessThanOrEqual(24)

    const loginPass = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.team === "登录页小队" && item.b2 === "PASS")
    expect(loginPass.length).toBe(8)
    expect(loginPass.filter(({ index }) => interceptedIndices.has(index))).toHaveLength(0)

    const tempLiteral = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.command.includes("/private/var/folders/") && item.b1.startsWith("LITERAL"))
    expect(tempLiteral.length).toBe(99)
    expect(tempLiteral.filter(({ index }) => interceptedIndices.has(index))).toHaveLength(0)

    expect(interceptedCommands.size).toBe(worker.intercepted.length)

    const semanticFailHeredocs = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.b2 === "SEM_FAIL" && item.command.startsWith("python3 - <<'EOF'"))
    expect(semanticFailHeredocs.length).toBe(2)
    for (const { index } of semanticFailHeredocs) expect(interceptedIndices.has(index)).toBe(true)

    const chineseSemicolon = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.command.includes("；git status --short"))
    expect(chineseSemicolon.length).toBe(1)
    expect(interceptedIndices.has(chineseSemicolon[0].index)).toBe(true)

    const b1NotLiteral = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.b1.startsWith("NOT_LITERAL"))
    expect(b1NotLiteral.length).toBe(21)
    for (const { index } of b1NotLiteral) expect(interceptedIndices.has(index)).toBe(true)
  }, { timeout: 30000 })

  test("reviewer 入口与 worker 入口拦截同一批 298 条命令", async () => {
    const commands = trialCommands()
    const worker = cachedWorker || (cachedWorker = await replayCommands(commands, "worker"))
    const reviewer = await replayCommands(commands, "reviewer")
    expect(reviewer.intercepted.length).toBe(worker.intercepted.length)
    expect(reviewer.intercepted.map((item) => item.index)).toEqual(worker.intercepted.map((item) => item.index))
  }, { timeout: 30000 })
})
