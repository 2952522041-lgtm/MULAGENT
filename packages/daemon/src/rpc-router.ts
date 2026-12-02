import { realpathSync, statSync } from "node:fs";
import { probeEnvironment, probeLogin } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";
import { isRpcMethod, rpcMethods, WorkspaceTeamSchema, type RpcMethod, type RpcParams, type RpcResult } from "@simflow/protocol";
import type { WorkspaceService } from "./workspace-service.js";
import type { AgentRegistry } from "./agent-registry.js";

export function createRpcDispatcher({ workspace, store, registry, broadcast }: {
  workspace: WorkspaceService; store: SimFlowStore; registry: AgentRegistry; broadcast: (event: Record<string, unknown>) => void;
}) {
  const handlers = {
    "meeting/channels": async ({ projectId }) => workspace.meetings.channels(projectId),
    "meeting/createChannel": async params => workspace.meetings.createChannel(params),
    "meeting/updateChannel": async params => workspace.meetings.updateChannel(params),
    "meeting/deleteChannel": async ({ channelId }) => workspace.meetings.deleteChannel(channelId),
    "meeting/state": async ({ channelId }) => workspace.meetings.meetingState(channelId),
    "meeting/send": async params => workspace.meetings.meetingSend(params),
    "meeting/stop": async ({ channelId }) => workspace.meetings.stop(channelId),
    "meeting/handoff": async params => workspace.meetings.meetingHandoff(params),
    "meeting/dmState": async params => workspace.meetings.dmState(params),
    "meeting/dmSend": async params => workspace.meetings.dmSend(params),
    "meeting/dmStop": async params => workspace.meetings.dmStop(params),
    "meeting/dmSyncToChannel": async params => workspace.meetings.dmSyncToChannel(params),
    "meeting/dmHandoff": async params => workspace.meetings.dmHandoff(params),
    "workspace/teamPresets": async () => store.workspace.teamPresets(),
    "workspace/savePreset": async ({ name, team }) => { store.workspace.savePreset(name, WorkspaceTeamSchema.parse(team)); return { ok: true }; },
    "workspace/repoProfile": async ({ projectId }) => workspace.repoProfile(projectId),
    "workspace/team": async ({ projectId }) => workspace.team(projectId),
    "workspace/saveTeam": async ({ projectId, team }) => workspace.saveTeam(projectId, WorkspaceTeamSchema.parse(team)),
    "workspace/list": async ({ projectId }) => workspace.list(projectId),
    "workspace/start": async params => workspace.start(params),
    "workspace/state": async ({ workspaceId }) => workspace.state(workspaceId),
    "workspace/liveOutput": async ({ workspaceId, taskId, withSequence }) => workspace.liveOutput(workspaceId, taskId, withSequence),
    "workspace/history": async ({ workspaceId, taskId, afterSeq }) => workspace.history(workspaceId, taskId, afterSeq),
    "workspace/send": async params => workspace.send(params),
    "workspace/stop": async ({ workspaceId, taskId }) => workspace.stop(workspaceId, taskId),
    "workspace/resume": async ({ workspaceId, taskId }) => workspace.resume(workspaceId, taskId),
    "workspace/exportBranch": async ({ workspaceId, expectedCandidateSha, branch }) => workspace.exportBranch(workspaceId, expectedCandidateSha, branch),
    "workspace/delete": async ({ workspaceId, confirmedStoppedTasks }) => workspace.delete(workspaceId, confirmedStoppedTasks),
    "workspace/diff": async ({ workspaceId, expectedSha, taskId, filePath, offset, summaryOnly }) => workspace.diff(workspaceId, expectedSha, taskId, filePath, offset, summaryOnly),
    "workspace/taskLiveDiff": async params => workspace.taskLiveDiff(params),
    "workspace/board": async ({ workspaceId, limit }) => workspace.board(workspaceId, limit),
    "workspace/prepareCandidate": async ({ workspaceId }) => workspace.prepareCandidate(workspaceId),
    "workspace/previewMerge": async ({ workspaceId, expectedCandidateSha }) => workspace.previewMerge(workspaceId, expectedCandidateSha),
    "workspace/merge": async ({ workspaceId, expectedCandidateSha, confirmation }) => workspace.merge(workspaceId, expectedCandidateSha, confirmation),
    "system/models": async ({ runtime }) => registry.get(runtime).listModels(),
    "system/agentClis": async ({ forceRefresh }) => registry.scan(forceRefresh),
    "system/doctor": async () => {
      const scan = registry.scan(true);
      const [environment, agents] = await Promise.all([probeEnvironment(), Promise.all(scan.agents.map(probeLogin))]);
      return { ...environment, agents, configError: scan.configError };
    },
    "system/capabilities": async () => {
      const [codex, agy] = await Promise.allSettled([registry.native.codex.listModels(), registry.native.agy.listModels()]);
      return { codexModels: codex.status === "fulfilled" ? codex.value : [], agyModels: agy.status === "fulfilled" ? agy.value : [] };
    },
    "projects/list": async () => store.listProjects(),
    "projects/upsert": async ({ name, repoPath }) => {
      const path = realpathSync(repoPath);
      if (!statSync(path).isDirectory()) throw new Error("项目路径必须是目录");
      const project = store.upsertProject({ name, repoPath: path });
      broadcast({ type: "projects_changed", projectId: project.id });
      return project;
    },
  } satisfies { [M in RpcMethod]: (params: RpcParams<M>) => Promise<RpcResult<M>> };

  return async (method: string, raw: Record<string, unknown>) => {
    if (!isRpcMethod(method)) throw new Error(`未知命令 ${method}`);
    const contract = rpcMethods[method];
    const params = contract.params.parse(raw);
    const handler = handlers[method] as (input: typeof params) => Promise<unknown>;
    return contract.result.parse(await handler(params));
  };
}
