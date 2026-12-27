import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluateTeamPermission } from "../src/permission.ts"

const tempDirs: string[] = []

function makeTempDir(prefix = "agent-team-permission-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (!dir) continue
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

function makeCtx(sessions, teams): any {
  return {
    session: {
      get: async ({ sessionID }) => {
        const info = sessions[sessionID]
        if (!info) throw new Error("session not found")
        return { data: info }
      },
    },
    storage: {
      get: async (key) => {
        const teamID = key.startsWith("team:") ? key.slice("team:".length) : ""
        if (!teamID || !teams[teamID]) return null
        return JSON.parse(JSON.stringify(teams[teamID]))
      },
    },
  }
}

function teamSession(id, directory, teamID, taskID) {
  return { id, location: { directory }, metadata: { agentTeam: { teamID, taskID } } }
}

async function runHook(ctx, sessionID, action, resources, effect = "allow") {
  const event = { sessionID, action, resources, effect, message: "" }
  await evaluateTeamPermission(ctx, event)
  return event
}

function setupParallel() {
  const workspace = makeTempDir()
  const worktree = makeTempDir()
  const reviewWT = makeTempDir()
  const otherWT = makeTempDir()
  const readWT = makeTempDir()
  const outside = makeTempDir()

  mkdirSync(join(worktree, "src"), { recursive: true })
  mkdirSync(join(worktree, "docs"), { recursive: true })
  mkdirSync(join(worktree, ".git"), { recursive: true })
  mkdirSync(join(reviewWT, "src"), { recursive: true })
  mkdirSync(join(readWT, "src"), { recursive: true })
  writeFileSync(join(worktree, "src", "a.ts"), "a\n")
  writeFileSync(join(worktree, "docs", "b.md"), "b\n")
  writeFileSync(join(worktree, ".git", "config"), "[core]\n")
  writeFileSync(join(reviewWT, "src", "a.ts"), "a\n")
  writeFileSync(join(readWT, "src", "a.ts"), "a\n")
  writeFileSync(join(outside, "secret.txt"), "secret\n")
  symlinkSync(join(outside, "secret.txt"), join(worktree, "src", "escape.txt"))

  const teamID = "team-par"
  const team = {
    id: teamID,
    status: "active",
    parallelWrites: true,
    directory: workspace,
    tasks: [
      {
        id: "t1",
        status: "in_progress",
        mode: "write",
        writeScopes: ["src"],
        worktreePath: worktree,
        reviewWorktreePath: reviewWT,
        ownerSessionID: "ses_worker",
        reviewerSessionID: "ses_reviewer",
      },
      {
        id: "t2",
        status: "in_progress",
        mode: "write",
        writeScopes: ["other"],
        worktreePath: otherWT,
        ownerSessionID: "ses_other",
      },
      {
        id: "t3",
        status: "in_progress",
        mode: "read",
        writeScopes: [],
        worktreePath: readWT,
        ownerSessionID: "ses_reader",
      },
    ],
    members: [
      { sessionID: "ses_worker", taskID: "t1", phase: "work", status: "running" },
      { sessionID: "ses_reviewer", taskID: "t1", phase: "review", status: "running" },
      { sessionID: "ses_reader", taskID: "t3", phase: "work", status: "running" },
    ],
  }
  const sessions = {
    ses_worker: teamSession("ses_worker", worktree, teamID, "t1"),
    ses_reviewer: teamSession("ses_reviewer", reviewWT, teamID, "t1"),
    ses_reader: teamSession("ses_reader", readWT, teamID, "t3"),
  }
  return {
    teamID,
    workspace,
    worktree,
    reviewWT,
    otherWT,
    readWT,
    outside,
    ctx: makeCtx(sessions, { [teamID]: team }),
  }
}

function setupSerial() {
  const teamDir = makeTempDir()
  const outside = makeTempDir()
  mkdirSync(join(teamDir, "src"), { recursive: true })
  mkdirSync(join(teamDir, "docs"), { recursive: true })
  writeFileSync(join(teamDir, "src", "app.ts"), "x\n")
  writeFileSync(join(teamDir, "docs", "readme.md"), "x\n")
  writeFileSync(join(outside, "secret.txt"), "x\n")

  const teamID = "team-serial"
  const team = {
    id: teamID,
    status: "active",
    parallelWrites: false,
    directory: teamDir,
    tasks: [{ id: "t1", status: "in_progress", mode: "write", writeScopes: ["src"], ownerSessionID: "ses_s_worker" }],
    members: [
      { sessionID: "ses_s_worker", taskID: "t1", phase: "work", status: "running" },
      { sessionID: "ses_s_reviewer", taskID: "t1", phase: "review", status: "running" },
    ],
  }
  const sessions = {
    ses_s_worker: teamSession("ses_s_worker", teamDir, teamID, "t1"),
    ses_s_reviewer: teamSession("ses_s_reviewer", teamDir, teamID, "t1"),
  }
  return { teamDir, outside, ctx: makeCtx(sessions, { [teamID]: team }) }
}

describe("evaluateTeamPermission", () => {
  test("终态团队（completed / cancelled）不处理", async () => {
    const workspace = makeTempDir()
    const worktree = makeTempDir()
    writeFileSync(join(worktree, "file.txt"), "x\n")

    for (const status of ["completed", "cancelled"]) {
      const teamID = `team-${status}`
      const sessionID = `ses-${status}`
      const team = {
        id: teamID,
        status,
        parallelWrites: true,
        directory: workspace,
        tasks: [{ id: "t1", status: "in_progress", mode: "write", writeScopes: ["src"], worktreePath: worktree }],
        members: [{ sessionID, taskID: "t1", phase: "work", status: "running" }],
      }
      const ctx = makeCtx(
        { [sessionID]: teamSession(sessionID, workspace, teamID, "t1") },
        { [teamID]: team },
      )
      const event = await runHook(ctx, sessionID, "edit", [join(worktree, "outside-user-file.txt")], "ask")
      expect(event.effect).toBe("ask")
      expect(event.message).toBe("")
    }
  })

  test("活跃团队中已退休/取消的成员或已取消任务对所有 action 一律拒绝", async () => {
    const workspace = makeTempDir()
    const worktree = makeTempDir()
    writeFileSync(join(worktree, "file.txt"), "x\n")

    const cancelledMemberTeam = {
      id: "team-member-cancelled",
      status: "active",
      parallelWrites: true,
      directory: workspace,
      tasks: [{ id: "t1", status: "in_progress", mode: "write", writeScopes: ["src"], worktreePath: worktree }],
      members: [
        { sessionID: "ses_member_cancelled", taskID: "t1", phase: "work", status: "cancelled" },
        { sessionID: "ses_member_retired", taskID: "t1", phase: "work", status: "running", retiredAt: 123 },
      ],
    }
    const cancelledTaskTeam = {
      id: "team-task-cancelled",
      status: "active",
      parallelWrites: true,
      directory: workspace,
      tasks: [{ id: "t1", status: "cancelled", mode: "write", writeScopes: ["src"], worktreePath: worktree }],
      members: [{ sessionID: "ses_task_cancelled", taskID: "t1", phase: "work", status: "running" }],
    }
    const sessions = {
      ses_member_cancelled: teamSession("ses_member_cancelled", worktree, "team-member-cancelled", "t1"),
      ses_member_retired: teamSession("ses_member_retired", worktree, "team-member-cancelled", "t1"),
      ses_task_cancelled: teamSession("ses_task_cancelled", worktree, "team-task-cancelled", "t1"),
    }
    const ctx = makeCtx(sessions, {
      "team-member-cancelled": cancelledMemberTeam,
      "team-task-cancelled": cancelledTaskTeam,
    })
    for (const [sessionID, action, resources] of [
      ["ses_member_cancelled", "edit", [join(worktree, "file.txt")]],
      ["ses_member_cancelled", "read", [join(worktree, "file.txt")]],
      ["ses_member_cancelled", "", []],
      ["ses_member_cancelled", "mcp.server.tool", ["*"]],
      ["ses_member_retired", "shell", ["echo hi"]],
      ["ses_member_retired", "external_directory", [workspace]],
      ["ses_task_cancelled", "edit", [join(worktree, "file.txt")]],
      ["ses_task_cancelled", "execute", ["*"]],
      ["ses_task_cancelled", "read", [join(worktree, "file.txt")]],
    ]) {
      const event = await runHook(ctx, sessionID, action, resources, "allow")
      expect(event.effect).toBe("deny")
      expect(event.message).toBe("成员已退休或任务已取消，禁止继续操作")
    }
  })

  test("并行团队实现者 edit 按工作树与 writeScopes 校验", async () => {
    const { worktree, outside, ctx } = setupParallel()

    const absolute = await runHook(ctx, "ses_worker", "edit", [join(worktree, "src", "a.ts")], "allow")
    expect(absolute.effect).toBe("allow")
    const relative = await runHook(ctx, "ses_worker", "edit", ["src/new.ts"], "allow")
    expect(relative.effect).toBe("allow")

    const outOfScope = await runHook(ctx, "ses_worker", "edit", [join(worktree, "docs", "b.md")], "allow")
    expect(outOfScope.effect).toBe("deny")
    expect(outOfScope.message).toContain("writeScopes")

    const outsideRoot = await runHook(ctx, "ses_worker", "edit", [join(outside, "new.ts")], "allow")
    expect(outsideRoot.effect).toBe("deny")
    expect(outsideRoot.message).toContain("超出当前任务工作树范围")

    const gitPath = await runHook(ctx, "ses_worker", "edit", [join(worktree, ".git", "config")], "allow")
    expect(gitPath.effect).toBe("deny")

    const symlinkEscape = await runHook(ctx, "ses_worker", "edit", [join(worktree, "src", "escape.txt")], "allow")
    expect(symlinkEscape.effect).toBe("deny")

    const rootItself = await runHook(ctx, "ses_worker", "edit", ["."], "allow")
    expect(rootItself.effect).toBe("deny")
    expect(rootItself.message).toContain("writeScopes")
  })

  test("活跃成员允许范围内的 edit 在 effect=ask 时降级 deny", async () => {
    const { worktree, ctx } = setupParallel()
    const ask = await runHook(ctx, "ses_worker", "edit", [join(worktree, "src", "a.ts")], "ask")
    expect(ask.effect).toBe("deny")
    expect(ask.message).toBe("团队成员会话禁止交互式权限审批")
    const allowed = await runHook(ctx, "ses_worker", "edit", [join(worktree, "src", "a.ts")], "allow")
    expect(allowed.effect).toBe("allow")
    expect(allowed.message).toBe("")
  })

  test("并行团队审查者与只读任务 edit 一律拒绝", async () => {
    const { reviewWT, readWT, ctx } = setupParallel()

    const reviewer = await runHook(ctx, "ses_reviewer", "edit", [join(reviewWT, "src", "a.ts")], "allow")
    expect(reviewer.effect).toBe("deny")
    expect(reviewer.message).toContain("独立审查者不能修改文件")

    const reader = await runHook(ctx, "ses_reader", "edit", [join(readWT, "src", "a.ts")], "allow")
    expect(reader.effect).toBe("deny")
    expect(reader.message).toContain("只读任务不能修改文件")
  })

  test("串行团队按团队主目录与 writeScopes 校验", async () => {
    const { teamDir, outside, ctx } = setupSerial()

    const inScope = await runHook(ctx, "ses_s_worker", "edit", ["src/app.ts"], "allow")
    expect(inScope.effect).toBe("allow")

    const outOfScope = await runHook(ctx, "ses_s_worker", "edit", [join(teamDir, "docs", "readme.md")], "allow")
    expect(outOfScope.effect).toBe("deny")
    expect(outOfScope.message).toContain("writeScopes")

    const outsideRoot = await runHook(ctx, "ses_s_worker", "edit", [join(outside, "new.ts")], "allow")
    expect(outsideRoot.effect).toBe("deny")
    expect(outsideRoot.message).toContain("超出当前任务工作树范围")

    const rootItself = await runHook(ctx, "ses_s_worker", "edit", ["."], "allow")
    expect(rootItself.effect).toBe("deny")
    expect(rootItself.message).toContain("writeScopes")

    const reviewer = await runHook(ctx, "ses_s_reviewer", "edit", [join(teamDir, "src", "app.ts")], "allow")
    expect(reviewer.effect).toBe("deny")
    expect(reviewer.message).toContain("独立审查者不能修改文件")
  })

  test("串行团队 external_directory 超出根目录拒绝、根目录内放行", async () => {
    const { teamDir, outside, ctx } = setupSerial()

    const outsideEvent = await runHook(ctx, "ses_s_worker", "external_directory", [join(outside, "sub")], "ask")
    expect(outsideEvent.effect).toBe("deny")
    expect(outsideEvent.message).toContain("禁止访问当前任务工作树之外的目录")

    const insideEvent = await runHook(ctx, "ses_s_worker", "external_directory", [join(teamDir, "src")], "ask")
    expect(insideEvent.effect).toBe("allow")

    const wildcardEvent = await runHook(ctx, "ses_s_worker", "external_directory", [`${join(teamDir, "src")}/*`], "ask")
    expect(wildcardEvent.effect).toBe("allow")

    const alreadyDenied = await runHook(ctx, "ses_s_worker", "external_directory", [join(teamDir, "src")], "deny")
    expect(alreadyDenied.effect).toBe("deny")
  })

  test("shell：ask 降级 deny、绝对路径与 .. 穿越拦截", async () => {
    const { workspace, otherWT, ctx } = setupParallel()

    const askEvent = await runHook(ctx, "ses_worker", "shell", ["bun test"], "ask")
    expect(askEvent.effect).toBe("deny")
    expect(askEvent.message).toContain("审批")

    const mainDirEvent = await runHook(ctx, "ses_worker", "shell", [`cat ${workspace}/README.md`], "allow")
    expect(mainDirEvent.effect).toBe("deny")
    expect(mainDirEvent.message).toContain("主工作区路径")

    const otherWorktreeEvent = await runHook(ctx, "ses_worker", "shell", [`ls ${otherWT}/x`], "allow")
    expect(otherWorktreeEvent.effect).toBe("deny")
    expect(otherWorktreeEvent.message).toContain("其他任务的工作树")

    for (const command of ["cat ../other/file", "cd .. && ls", "cat ..\\secret", "ls foo/../bar"]) {
      const event = await runHook(ctx, "ses_worker", "shell", [command], "allow")
      expect(event.effect).toBe("deny")
      expect(event.message).toContain("..")
    }

    for (const command of ["bun test", "echo a..b", "git diff HEAD..main", "ls ...", "bun test test/permission.test.ts"]) {
      const event = await runHook(ctx, "ses_worker", "shell", [command], "allow")
      expect(event.effect).toBe("allow")
      expect(event.message).toBe("")
    }
  })

  test("shell：只读任务与审查者的只读命令不禁止，但受限规则仍生效", async () => {
    const { ctx } = setupParallel()

    for (const sessionID of ["ses_reader", "ses_reviewer"]) {
      const event = await runHook(ctx, sessionID, "shell", ["bun test"], "allow")
      expect(event.effect).toBe("allow")
      expect(event.message).toBe("")
    }

    const readerAsk = await runHook(ctx, "ses_reader", "shell", ["bun test"], "ask")
    expect(readerAsk.effect).toBe("deny")

    const readerTraversal = await runHook(ctx, "ses_reader", "shell", ["cat ../outside.txt"], "allow")
    expect(readerTraversal.effect).toBe("deny")
    expect(readerTraversal.message).toContain("..")
  })

  test("非团队会话与缺失团队数据不处理", async () => {
    const outside = makeTempDir()
    const plainSession = { id: "ses_plain", location: { directory: outside } }
    const orphanSession = teamSession("ses_orphan", outside, "team-missing", "t1")
    const ctx = makeCtx({ ses_plain: plainSession, ses_orphan: orphanSession }, {})

    const plain = await runHook(ctx, "ses_plain", "edit", [join(outside, "x.txt")], "ask")
    expect(plain.effect).toBe("ask")
    expect(plain.message).toBe("")

    const orphan = await runHook(ctx, "ses_orphan", "edit", [join(outside, "x.txt")], "ask")
    expect(orphan.effect).toBe("ask")
    expect(orphan.message).toBe("")

    const missing = await runHook(ctx, "ses_missing", "edit", [join(outside, "x.txt")], "ask")
    expect(missing.effect).toBe("ask")
    expect(missing.message).toBe("")
  })
})
