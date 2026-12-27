import { Rpc } from "@opencode/plugin/rpc"

const inputProps = {
  sessionID: { type: "string", minLength: 1 },
  teamID: { type: "string", minLength: 1 },
  rootSessionID: { type: "string", minLength: 1 },
  taskID: { type: "string", minLength: 1 },
  reason: { type: "string" },
  expectedRevision: { type: "integer" },
  seat: { type: "string", enum: ["owner", "reviewer"] },
  role: { type: "string" },
  patch: { type: "object", additionalProperties: true },
  discardWip: { type: "boolean" },
  cascade: { type: "boolean" },
  allowDataLoss: { type: "boolean" },
  settings: { type: "object", additionalProperties: true },
  enabled: { type: "boolean" },
  directory: { type: "string" },
  token: { type: "string" },
}

const input = {
  type: "object",
  properties: inputProps,
  required: ["sessionID"],
  additionalProperties: true,
}

const looseInput = {
  type: "object",
  properties: inputProps,
  additionalProperties: true,
}

const output = {
  type: "object",
  additionalProperties: true,
}

export const AgentTeamRpc = Rpc.define({
  id: "agent-team",
  methods: {
    snapshot: { input, output },
    listTeams: { input: looseInput, output },
    approvePlan: { input, output },
    rejectPlan: { input, output },
    approveTaskGate: { input, output },
    acceptFinal: { input, output },
    rejectFinal: { input, output },
    cancelTeam: { input, output },
    cleanupRetained: { input, output },
    deleteTeam: { input, output },
    retryTask: { input, output },
    nudgeLead: { input, output },
    dispatchNow: { input, output },
    retryApply: { input, output },
    getSettings: { input: looseInput, output },
    setSettings: { input: looseInput, output },
    pauseTeam: { input, output },
    resumeTeam: { input, output },
    cancelTask: { input, output },
    editTask: { input, output },
    reassignTask: { input, output },
    getTeamJournalStatus: { input, output },
    rebuildTeamProjection: { input, output },
    setTeamMode: { input, output },
    setDraftTeamMode: { input: looseInput, output },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          rootSessionID: { type: "string" },
          revision: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["rootSessionID", "revision"],
        additionalProperties: true,
      },
    },
  },
})
