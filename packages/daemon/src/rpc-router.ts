import type { RunActivity } from "./run-activity.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  clearEnvironmentProbeCache,
  discoverCondaEnvironments, probeMuJoCoGlBackend,
} from "@simflow/adapters";
import type { SimFlowStore, WorkflowRunRow } from "@simflow/db";
import { validateWorkflowGraph, type WorkflowEngine } from "@simflow/engine";
import {
  agentRuntimeForNode, isCompanionRole, MAX_WORKFLOW_ITERATIONS,
  mentionedAgents,
  isRpcMethod, rpcMethods, WorkspaceTeamSchema, type RpcMethod, type RpcParams, type RpcResult, WorkflowGraphSchema, type WorkflowGraphSpec,
  type WorkflowNodeSpec
} from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";
import defaultWorkflow from "../../../templates/workflows/mujoco-dual-agent-loop.simflow.json";
import type { AgentExecutor } from "./agent-executor.js";
import type { AgentRegistry } from "./agent-registry.js";
import { enqueueDecoupledPrivateChat } from "./chat-ops.js";
import { capWorkflowIterations } from "./graph-defaults.js";
import { blankGraph, editGraph } from "./graph-editor.js";
import {
  checkoutSimCandidate,
  computeRunDiff,
  getSimLiveStatus,
  launchMujocoViewer,
  mergeRunToTarget,
  pruneRunArtifacts,
} from "./run-ops.js";
import { buildRunState } from "./run-state-builder.js";

import type { WorkspaceService } from "./workspace-service.js";

export interface RpcRouterDeps {
  workspace: WorkspaceService;
  store: SimFlowStore;
  worktrees: WorktreeManager;
  registry: AgentRegistry;
  agents: AgentExecutor;
  engine: WorkflowEngine;
  jobs: Map<string, Promise<void>>;
  clarifications: Map<string, { controller: AbortController; promise: Promise<void> }>;
  advisorQueues: Map<string, Promise<void>>;
  activity: RunActivity;
  advisorShutdown: AbortController;
  artifactsRoot: (run: WorkflowRunRow) => string;
  broadcast: (payload: Record<string, unknown>) => void;
  publish: (runId: string, kind: string, payload: Record<string, unknown>) => void;
  schedule: (runId: string) => void;
  scheduleClarification: (runId: string, targets: string[], seq: number) => void;
  cancelClarification: (runId: string) => Promise<void>;
  scheduleAdvisor: (runId: string, nodeId: string, work: () => Promise<unknown>) => void;
}

export function createRpcDispatcher(deps: RpcRouterDeps): (method: string, params: Record<string, unknown>) => Promise<unknown> {
  const {
    workspace,
    store,
    worktrees,
    registry,
    agents,
    engine,
    jobs,
    clarifications,
    advisorQueues,
    activity, advisorShutdown,
    artifactsRoot,
    broadcast,
    publish,
    schedule,
    scheduleClarification,
    cancelClarification,
    scheduleAdvisor,
  } = deps;

  const runOpsDeps = { store, worktrees, artifactsRoot, publish, trackViewer: activity.trackViewer.bind(activity) };

  function getRun(runId: string): WorkflowRunRow {
    const run = store.getRun(runId);
    if (!run) throw new Error("找不到该运行");
    return run;
  }

  function updateGraph(runId: string, update: (graph: WorkflowGraphSpec) => void): void {
    const graph = JSON.parse(getRun(runId).workflow_json) as WorkflowGraphSpec;
    update(graph);
    store.updateRunWorkflow(runId, graph);
    publish(runId, "workflow_updated", {});
  }

  const handlers = {
    "meeting/state": async ({projectId}) => workspace.meetingState(projectId),
    "meeting/send": async params => workspace.meetingSend(params),
    "meeting/stop": async ({ projectId }) => workspace.meetings.stop(projectId),
    "meeting/handoff": async params => workspace.meetingHandoff(params),
    "workspace/teamPresets": async () => store.workspace.teamPresets(),
    "workspace/savePreset": async ({ name, team }) => { store.workspace.savePreset(name, WorkspaceTeamSchema.parse(team)); return { ok: true }; },
    "workspace/repoProfile": async ({ projectId }) => workspace.repoProfile(projectId),
    "workspace/team": async ({ projectId }) => workspace.team(projectId),
    "workspace/saveTeam": async ({ projectId, team }) => workspace.saveTeam(projectId, WorkspaceTeamSchema.parse(team)),
    "workspace/list": async ({ projectId }) => workspace.list(projectId),
    "workspace/start": async params => workspace.start(params),
    "workspace/state": async ({ workspaceId }) => workspace.state(workspaceId),
    "workspace/evaluations": async ({ workspaceId }) => store.workspace.evaluations(workspaceId),
    "workspace/selectEvaluation": async params => workspace.selectEvaluation(params),
    "workspace/evalMedia": async ({ workspaceId, evalId, index }) => workspace.evalMedia(workspaceId, evalId, index),
    "workspace/evalImage": async ({ workspaceId, evalId, index }) => workspace.evalImage(workspaceId, evalId, index),
    "workspace/timeline": async ({ workspaceId }) => store.workspace.timeline(workspaceId),
    "workspace/liveOutput": async ({ workspaceId, taskId }) => workspace.liveOutput(workspaceId, taskId),
    "workspace/history": async ({ workspaceId, taskId, afterSeq }) => workspace.history(workspaceId, taskId, afterSeq),
    "workspace/send": async params => workspace.send(params),
    "workspace/approve": async params => workspace.approve(params),
    "workspace/stop": async ({ workspaceId, taskId }) => workspace.stop(workspaceId, taskId),
    "workspace/resume": async ({ workspaceId, taskId }) => workspace.resume(workspaceId, taskId),
    "workspace/exportBranch": async ({ workspaceId, expectedCandidateSha, branch, evalId }) => workspace.exportBranch(workspaceId, expectedCandidateSha, branch, evalId),
    "workspace/delete": async ({ workspaceId, confirmedStoppedTasks }) => workspace.delete(workspaceId, confirmedStoppedTasks),
    "workspace/diff": async ({ workspaceId, expectedSha, taskId, filePath, evalId, offset }) => workspace.diff(workspaceId, expectedSha, taskId, filePath, evalId, offset),
    "workspace/previewMerge": async ({ workspaceId, expectedCandidateSha }) => workspace.previewMerge(workspaceId, expectedCandidateSha),
    "workspace/merge": async ({ workspaceId, expectedCandidateSha, confirmation }) => workspace.merge(workspaceId, expectedCandidateSha, confirmation),
    "system/models": async (params) => {
      return registry.get(params.runtime).listModels();
    },
    "system/agentClis": async (params) => {
      return registry.scan(params.forceRefresh);
    },
    "system/doctor": async ({ condaEnv }) => {
      const [environments, version] = await Promise.all([
        discoverCondaEnvironments(), promisify(execFile)("git", ["--version"], { timeout: 3000 }).catch(() => undefined),
      ]);
      if (condaEnv && !environments.envs.some(env => env.name === condaEnv)) throw new Error("所选 Conda 环境不存在");
      const gitVersion = version?.stdout.trim() ?? null;
      const match = gitVersion?.match(/git version (\d+)\.(\d+)/);
      const scan = registry.scan(true);
      return { nodeVersion: process.version, nodePath: process.execPath, gitVersion,
        gitMergeTree: Boolean(match && (+match[1]! > 2 || +match[1]! === 2 && +match[2]! >= 38)),
        conda: environments, gl: await probeMuJoCoGlBackend(environments.condaBin, condaEnv),
        agents: scan.agents, configError: scan.configError };
    },
    "system/conda": async (params) => {
      return discoverCondaEnvironments({ forceRefresh: params.forceRefresh === true });
    },
    "system/refreshEnvCache": async () => {
      clearEnvironmentProbeCache();
      const conda = await discoverCondaEnvironments({ forceRefresh: true });
      return { ok: true, conda };
    },
    "system/capabilities": async (params) => {
      const forceRefresh = params.forceRefresh === true;
      const [codex, agy, conda] = await Promise.allSettled([
        registry.native.codex.listModels(),
        registry.native.agy.listModels(),
        discoverCondaEnvironments({ forceRefresh }),
      ]);
      return {
        codexModels: codex.status === "fulfilled" ? codex.value : [],
        agyModels: agy.status === "fulfilled" ? agy.value : [],
        conda: conda.status === "fulfilled" ? conda.value : { condaBin: null, envs: [] },
      };
    },
    "projects/list": async () => {
      return store.listProjects();
    },
    "projects/upsert": async (params) => {
      const repoPath = realpathSync(params.repoPath);
      if (!statSync(repoPath).isDirectory()) throw new Error("项目路径必须是目录");
      return store.upsertProject({
        name: params.name,
        repoPath,
        condaEnv: params.condaEnv ?? null,
        permissionPolicy: params.permissionPolicy,
      });
    },
    "runs/list": async (params) => {
      return store.listRuns(params.projectId);
    },
    "runs/state": async (params) => buildRunState(store, getRun(params.runId)),
    "runs/create": async (params) => {
      const project = store.getProject(params.projectId);
      if (!project) throw new Error("找不到该项目");
      const source = typeof params.copyRunId === "string" ? getRun(params.copyRunId) : undefined;
      if (source && source.project_id !== project.id) throw new Error("来源工作流属于其他项目");
      const workflow = WorkflowGraphSchema.parse(
        params.blank ? blankGraph() : source ? JSON.parse(source.workflow_json) : params.workflow ?? defaultWorkflow,
      );
      workflow.componentsVersion = 1;
      capWorkflowIterations(workflow);
      const validation = validateWorkflowGraph(workflow, { allowLegacyCompanionPlacements: Boolean(source) });
      if (!validation.ok) throw new Error(validation.errors.join("\n"));
      const id = `run_${randomUUID()}`;
      const worktree = await worktrees.provisionRunWorktree({
        repoPath: project.repo_path,
        runId: id,
        baseRef: source ? await worktrees.getHeadSha(source.worktree_path) : undefined,
      });
      const maxIterations = workflow.nodes.find((node) => node.type === "control.loop_gate")?.config.maxIterations;
      return store.createRun({
        id,
        projectId: project.id,
        title: typeof params.title === "string" && params.title.trim() ? params.title.trim() : workflow.name,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        baseSha: worktree.baseSha,
        permissionPolicy: params.permissionPolicy,
        workflow,
        maxIterations,
      });
    },
    "runs/setPermissionPolicy": async (params) => {
      const { runId } = params;
      getRun(runId);
      const policy = params.permissionPolicy;
      store.updateRunPermissionPolicy(runId, policy);
      publish(runId, "workflow_updated", { permissionPolicy: policy });
      return { ok: true, permissionPolicy: policy };
    },
    "runs/replayEvents": async (params) => store.listRunEventsAfter(params.runId, params.afterSeq ?? 0, params.limit),
    "runs/checkoutCandidate": async (params) => checkoutSimCandidate(runOpsDeps, getRun(params.runId), params),
    "runs/diff": async (params) => computeRunDiff(runOpsDeps, getRun(params.runId), params),
    "runs/mergeToTarget": async (params) => mergeRunToTarget(runOpsDeps, getRun(params.runId), params),
    "runs/simLiveStatus": async (params) => getSimLiveStatus(runOpsDeps, getRun(params.runId)),
    "runs/openMujocoViewer": async (params) => launchMujocoViewer(runOpsDeps, getRun(params.runId), params),
    "runs/delete": async (params) => {
      const { runId } = params;
      const run = getRun(runId);
      const project = store.getProject(run.project_id);
      await cancelClarification(runId);
      engine.cancelRun(runId, "cancelled");
      const activeJob = jobs.get(runId);
      if (activeJob) await activeJob.catch(() => {});
      await Promise.allSettled([...advisorQueues].filter(([key]) => key.startsWith(runId + "/")).map(([, task]) => task));
      await engine.flushTranscripts(runId);
      const removedWorktrees = project
        ? await worktrees.removeRunWorktrees(project.repo_path, run.id, run.worktree_path)
        : [];
      const runArtDir = artifactsRoot(run);
      if (existsSync(runArtDir)) {
        await worktrees.cleanupReadOnlySnapshotAsync(join(runArtDir, "snapshots"));
        await rm(runArtDir, { recursive: true, force: true });
      }
      store.db.prepare("DELETE FROM worktree_leases WHERE worktree_path = ? OR substr(worktree_path, 1, ?) = ?").run(run.worktree_path, run.worktree_path.length + 8, run.worktree_path + "-writer-");
      store.deleteRunRecords(runId);
      broadcast({ type: "run_deleted", runId });
      return { ok: true, runId, removedWorktrees };
    },
    "runs/pruneArtifacts": async (params) => {
      const { runId } = params;
      if (jobs.has(runId) || clarifications.has(runId) || activity.hasViewers(runId) || [...advisorQueues.keys()].some(key => key.startsWith(runId + "/"))) throw new Error("请等待本轮任务结束并关闭 Viewer 后再清理工件");
      return pruneRunArtifacts(runOpsDeps, getRun(runId), params);
    },
    "room/list": async (params) => {
      const { runId } = params;
      return store.listRoomMessages(runId, Number(params.afterSeq ?? 0));
    },
    "room/cancelReplies": async ({ runId }) => {
      await cancelClarification(runId);
      return { ok: true };
    },
    "room/post": async (params) => {
      const { runId } = params;
      const mode = params.steeringMode;
      const selected = params.target;
      const content = params.content;
      const graph = JSON.parse(getRun(runId).workflow_json) as WorkflowGraphSpec;
      const recipients = mentionedAgents(graph.nodes, content, selected);
      const advisors = recipients.filter((id) => graph.nodes.some((n) => n.id === id && isCompanionRole(n.role)));
      const question = advisors.length > 0 && advisors.length === recipients.length;
      const target = recipients.length === 1 ? recipients[0]! : "all";
      const message = engine.postGroupMessage({
        runId,
        sender: "user",
        target,
        content,
        kind: question ? "advisor_question" : undefined,
        steeringMode: !question && (mode === "replan_now" || mode === "defer_next_iteration") ? mode : undefined,
      });
      const status = getRun(runId).status;
      if (!question && mode === "replan_now" && status === "aligning") {
        await cancelClarification(runId);
        const result = engine.startWorkflow(runId);
        if (result.ok) schedule(runId);
      }
      if (params.clarify !== false) {
        scheduleClarification(runId, recipients.filter((id) => !advisors.includes(id)), message.seq);
        for (const id of advisors) {
          scheduleAdvisor(runId, id, () => engine.runClarificationRound(runId, id, activity.signal(runId, advisorShutdown.signal), message.seq));
        }
      }
      return message;
    },
    "room/crystallizeConsensus": async (params) => {
      const { runId } = params;
      const messages = store.listRoomMessages(runId);
      const markdown =
        typeof params.markdown === "string" && params.markdown.trim()
          ? params.markdown.trim()
          : [
              `# 群聊共识摘要 (${getRun(runId).title})`,
              "",
              ...messages.map((m) => `- **[#${m.seq} ${m.sender} -> @${m.target}]** ${m.content}`),
            ].join("\n");
      const result = engine.crystallizeConsensus(runId, markdown);
      engine.postGroupMessage({
        runId,
        sender: "system",
        target: "all",
        kind: "consensus",
        content: `已生成共识基线 v${String(result.version).padStart(2, "0")}（\`${result.path}\`）。`,
        attachments: [result.path],
      });
      return result;
    },
    "agent/post": async (params) => {
      const { runId } = params;
      const nodeId = params.nodeId;
      const content = params.content;
      return enqueueDecoupledPrivateChat(
        { store, agents, signal: activity.signal(runId, advisorShutdown.signal), artifactsRoot, broadcast, publish, scheduleAdvisor },
        getRun(runId),
        nodeId,
        content,
      );
    },
    "components/list": async () => {
      const rows = store.db.prepare("SELECT id, name, node_json FROM component_presets ORDER BY name").all() as Array<{
        id: string;
        name: string;
        node_json: string;
      }>;
      return rows.map((row) => {
        try {
          const parsed = JSON.parse(row.node_json) as WorkflowNodeSpec;
          return {
            id: row.id,
            name: row.name,
            role: parsed.role,
            type: parsed.type,
            label: parsed.label,
            instructions: parsed.config?.instructions,
          };
        } catch {
          return { id: row.id, name: row.name };
        }
      });
    },
    "components/save": async (params) => {
      const { runId } = params;
      const graph = JSON.parse(getRun(runId).workflow_json) as WorkflowGraphSpec;
      const node = graph.nodes.find((n) => n.id === params.nodeId);
      if (!node) throw new Error("请选择要保存的节点");
      const name = params.name;
      const result = store.db
        .prepare("INSERT OR IGNORE INTO component_presets(id, name, node_json) VALUES (?, ?, ?)")
        .run(randomUUID(), name, JSON.stringify(node));
      if (!result.changes) throw new Error("已有同名组件，请使用其他名称");
      return { ok: true };
    },
    "components/delete": async (params) => {
      const id = params.id;
      const result = store.db.prepare("DELETE FROM component_presets WHERE id = ?").run(id);
      if (!result.changes) throw new Error("组件已移除");
      return { ok: true };
    },
    "workflow/editGraph": async (params) => {
      const { runId } = params;
      const run = getRun(runId);
      const currentGraph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
      const targetNode =
        typeof params.nodeId === "string" ? currentGraph.nodes.find((n) => n.id === params.nodeId) : undefined;
      const isParamOnlyEdit =
        params.action === "editNode" &&
        Boolean(targetNode) &&
        (!("role" in params) || params.role === targetNode!.role);
      const hasActiveWorkflowExecution = store
        .listExecutions(runId)
        .some((e) => e.generation === run.generation && e.state === "running");

      if (isParamOnlyEdit) {
        if (!["aligning", "paused"].includes(run.status) || hasActiveWorkflowExecution) {
          throw new Error("节点参数热编辑仅支持在需求对齐或暂停状态下进行，请先暂停运行。");
        }
      } else if (
        run.status !== "aligning" ||
        store.listExecutions(runId).some(e => JSON.parse(e.input_json).metadata?.privateMessage !== true) ||
        clarifications.has(runId) ||
        [...advisorQueues.keys()].some((key) => key.startsWith(runId + "/"))
      ) {
        throw new Error("此画布正在执行或已有执行记录。请等待回复结束，或复制画布后编辑。");
      }
      let editResult: { nodeId?: string; edgeId?: string } = {};
      store.db.transaction(() => {
        updateGraph(runId, (graph) => {
          let saved: WorkflowNodeSpec | undefined;
          if (params.action === "addNode" && typeof params.presetId === "string") {
            const row = store.db.prepare("SELECT node_json FROM component_presets WHERE id = ?").pluck().get(params.presetId);
            if (typeof row !== "string") throw new Error("找不到保存的组件");
            saved = JSON.parse(row) as WorkflowNodeSpec;
          }
          editResult = editGraph(graph, params, saved);
          capWorkflowIterations(graph);
          store.registerGraphAgents(runId, graph);
          const maxIterations = graph.nodes.find((n) => n.type === "control.loop_gate")?.config.maxIterations ?? MAX_WORKFLOW_ITERATIONS;
          store.db.prepare("UPDATE workflow_runs SET max_iterations = ? WHERE id = ?").run(maxIterations, runId);
        });
      })();
      return { ok: true, ...editResult };
    },
    "workflow/retryExecution": async (params) => {
      const { runId } = params;
      const executionId = params.executionId;
      if (clarifications.has(runId)) throw new Error("请等点名的成员回复完毕后重试");
      const result = engine.retryExecution(runId, executionId);
      if (!result.ok) throw new Error(result.error ?? "单步重试失败");
      schedule(runId);
      return result;
    },
    "workflow/start": async (params) => {
      const { runId } = params;
      if (clarifications.has(runId)) throw new Error("请等点名的成员回复完毕后启动工作流");
      const result = engine.startWorkflow(runId);
      if (result.ok) schedule(runId);
      return result;
    },
    "workflow/pause": async (params) => {
      const { runId } = params;
      engine.pauseWorkflow(runId);
      return { ok: true };
    },
    "workflow/kill": async (params) => {
      const { runId } = params;
      await cancelClarification(runId);
      return { ok: true, generation: engine.cancelRun(runId) };
    },
    "workflow/updateNodeModel": async (params) => {
      const { runId } = params;
      const nodeId = params.nodeId;
      const model = params.modelId;
      const effort = params.effort || undefined;
      const session = store.getNodeSession(runId, nodeId);
      if (!session) throw new Error("找不到该 Agent 节点");
      const runtime = params.runtime ?? session.runtime;
      const adapter = registry.get(runtime);
      if (runtime === "codex" || runtime === "agy") {
        if (!model) throw new Error("请选择模型");
        const catalog = await adapter.listModels();
        const descriptor = catalog.find((m) => m.id === model);
        if (!descriptor) throw new Error(`${runtime} 模型目录中没有 ${model}`);
        if (effort && !descriptor.supportedEfforts.includes(effort)) throw new Error(`${model} 不支持思考强度 ${effort}`);
      } else {
        const cli = registry.scan().agents.find((entry) => entry.runtime === runtime);
        if (model && !cli?.acceptsModel) throw new Error("此 Agent CLI 使用自身默认模型");
        if (effort) throw new Error("请在 Agent CLI 自身的配置中设置思考强度");
      }
      store.db.transaction(() => {
        store.updateNodeSessionModel(runId, nodeId, model ?? "", effort ?? null, runtime);
        updateGraph(runId, (graph) => {
          const node = graph.nodes.find((item) => item.id === nodeId)!;
          const changingRuntime = agentRuntimeForNode(node) !== runtime;
          node.type = runtime === "codex" ? "agent.codex" : runtime === "agy" ? "agent.agy" : "agent.cli";
          node.config = {
            ...node.config,
            model,
            reasoningEffort: effort,
            agentRuntime: runtime === "codex" || runtime === "agy" ? undefined : runtime,
            transport: runtime === "codex" ? "app-server" : runtime === "agy" ? "acp" : "cli",
            supportsVision: changingRuntime ? undefined : node.config.supportsVision,
          };
        });
      })();
      return { ok: true };
    },
    "workflow/updateNodePosition": async (params) => {
      const { runId } = params;
      updateGraph(runId, (graph) => {
        const node = graph.nodes.find((item) => item.id === params.nodeId);
        if (!node) throw new Error("节点位置无效");
        node.position = { x: params.x, y: params.y };
      });
      return { ok: true };
    },
    "workflow/setBreakpoint": async (params) => {
      const { runId } = params;
      updateGraph(runId, (graph) => {
        const edge = graph.edges.find((item) => item.id === params.edgeId);
        if (!edge) throw new Error("断点配置无效");
        edge.breakpoint = params.enabled;
      });
      return { ok: true };
    },
    "workflow/setCondaEnv": async (params) => {
      const { runId } = params;
      updateGraph(runId, (graph) => {
        const node = graph.nodes.find(
          (item) => item.id === params.nodeId && (item.type === "sim.mujoco" || item.type === "check.shell"),
        );
        if (!node) throw new Error("找不到该仿真或门禁节点");
        node.config.condaEnv = params.env || undefined;
      });
      return { ok: true };
    },
    "decisions/releaseBreakpoint": async (params) => {
      const { runId } = params;
      const id = params.decisionId;
      const decision = store.getDecision(id);
      if (!decision || store.getExecution(decision.execution_id)?.run_id !== runId) return { released: false };
      const result = engine.releaseBreakpoint(id);
      if (result.released) schedule(runId);
      return result;
    },
    "decisions/resolveHumanGate": async (params) => {
      const { runId } = params;
      const id = params.decisionId;
      const action = params.action;
      const comment = params.comment;
      const decision = store.getDecision(id);
      if (!decision || store.getExecution(decision.execution_id)?.run_id !== runId) return { resolved: false };
      const result = engine.resolveHumanGate(id, { action, comment });
      if (result.resolved && action !== "abort") schedule(runId);
      return result;
    },
    "decisions/respondApproval": async (params) => {
      const { runId } = params;
      const id = params.decisionId;
      const action = params.action;
      const reason = params.reason;
      const result = await agents.turns.respondToolApproval(runId, id, action, reason);
      if (result.resolved) publish(runId, "approval_resolved", { decisionId: id, action });
      return result;
    },
    "workflow/updateNodePositions": async ({ runId, positions }) => {
      updateGraph(runId, (graph) => {
        const nodes = new Map(graph.nodes.map(node => [node.id, node]));
        for (const { nodeId, x, y } of positions) {
          const node = nodes.get(nodeId);
          if (!node) throw new Error("节点已移除，请重新整理布局");
          node.position = { x, y };
        }
      });
      return { ok: true };
    },
  } satisfies { [M in RpcMethod]: (params: RpcParams<M>) => Promise<RpcResult<M>> };

  return async (method, raw) => {
    if (!isRpcMethod(method)) throw new Error(`未知命令 ${method}`);
    const contract = rpcMethods[method];
    const params = contract.params.parse(raw);
    // The method selects its own argument schema and handler at this transport boundary.
    const handle = handlers[method] as (input: typeof params) => Promise<unknown>;
    const work = async () => contract.result.parse(await handle(params));
    const runId = "runId" in params ? params.runId : "copyRunId" in params ? params.copyRunId : undefined;
    if (typeof runId !== "string") return work();
    if (method === "runs/delete" || method === "runs/pruneArtifacts") return activity.exclusive(runId, method === "runs/delete", work);
    return activity.request(runId, work);
  };
}
