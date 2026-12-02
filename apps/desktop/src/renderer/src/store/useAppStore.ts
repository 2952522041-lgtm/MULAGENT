import { createStreamBuffer } from "./stream-buffer";
import { createRunSync } from "./run-sync";
import { getBridge, emptyRun, type AppState } from "./app-state";
import { create } from "zustand";
import type {
  RpcParams, RpcMethod, UnifiedAgentEvent
} from "@simflow/protocol";
import type { SimFlowBridge } from "../../../preload/index";
export type * from "./app-state";

declare global {
  interface Window { simflow?: SimFlowBridge }
}

export const useAppStore = create<AppState>((set, get) => {
  const streams = createStreamBuffer(set);
  const showError = (error: unknown) => {
    const raw = error instanceof Error ? error.message : String(error);
    const clean = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");
    set({ error: clean });
  };
  const refreshRuns = async () => {
    const bridge = getBridge();
    const [projects, runs] = await Promise.all([bridge.rpc("projects/list"), bridge.rpc("runs/list")]);
    set({ projects, runs });
    return runs;
  };

  const sync = createRunSync(set, get, showError);
  const { refresh, scheduleRefresh, replayEvents } = sync;
  const runCommand = async <M extends RpcMethod>(method: M, payload: Omit<RpcParams<M>, "runId">): Promise<boolean> => {
    const runId = get().activeRunId;
    if (!runId) return false;
    try {
      set({ error: "" });
      const result = await getBridge().rpc(method, { ...payload, runId } as RpcParams<M>);
      if (result && "ok" in result && !result.ok) {
        throw new Error("errors" in result && Array.isArray(result.errors) ? result.errors.join("\n") : "操作未完成");
      }
      if (result && (("released" in result && !result.released) || ("resolved" in result && !result.resolved))) {
        throw new Error("该请求已失效");
      }
      if (get().activeRunId === runId) await refresh(runId);
      return true;
    } catch (error) {
      if (get().activeRunId === runId) showError(error);
      return false;
    }
  };

  const receive = (message: Record<string, unknown>) => {
    if (message.type === "run_deleted") {
      const deletedId = message.runId;
      if (get().activeRunId === deletedId) void get().selectRun("");
      void refreshRuns().then(runs => {
        if (!get().activeRunId && runs.length) return get().selectRun(runs[0]!.id);
      }).catch(showError);
      return;
    }
    if (message.type === "daemon_disconnected") {
      set({ daemonConnected: false });
      showError("SimFlow 后台连接已断开，正在自动重连…");
      return;
    }
    if (message.type === "daemon_reconnected") {
      set({ daemonConnected: true, error: "" });
      if (message.restarted === true) {
        sync.reset();
        set({ clarifyingNodes: {}, toolCalls: {}, privateStreams: {} });
        void refresh().catch(showError);
        void refreshRuns().catch(showError);
      } else void replayEvents();
      return;
    }
    if (message.type === "sim_log" || message.type === "check_log") {
      if (message.runId !== get().activeRunId || typeof message.chunk !== "string") return;
      streams.push({
        channel: "log",
        runId: message.runId as string,
        source: message.type === "sim_log" ? "sim" : "check",
        stream: message.stream === "stderr" ? "stderr" : "stdout",
        nodeId: typeof message.nodeId === "string" ? message.nodeId : undefined,
        chunk: message.chunk,
      });
      return;
    }
    if (message.type === "sim_seed_progress") {
      if (message.runId !== get().activeRunId || typeof message.nodeId !== "string") return;
      const completed = Number(message.completed ?? 0);
      const total = Number(message.total ?? 0);
      set((state) => ({
        nodeRuntime: {
          ...state.nodeRuntime,
          [message.nodeId as string]: {
            status: "tooling",
            shortSummary: `多种子并发 ${completed}/${total}`,
          },
        },
      }));
      return;
    }
    if (message.type === "clarification_idle") {
      if (message.runId !== get().activeRunId) return;
      scheduleRefresh();
      return;
    }
    if (message.type === "clarification_event") {
      if (message.runId !== get().activeRunId || typeof message.nodeId !== "string") return;
      const event = message.event as UnifiedAgentEvent;
      if (!event) return;
      streams.push({
        channel: "clarification",
        runId: message.runId as string,
        nodeId: message.nodeId,
        turnId: typeof message.turnId === "string" ? message.turnId : "",
        event,
      });
      return;
    }
    if (message.type === "run_event") {
      if (message.runId !== get().activeRunId) return;
      const kind = typeof message.kind === "string" ? message.kind : "";
      const seq = typeof message.seq === "number" ? message.seq : 0;
      const payload = (message.payload && typeof message.payload === "object" ? message.payload : {}) as Record<string, unknown>;
      sync.receive({ runId: get().activeRunId, kind, seq, payload });
      return;
    }
    if (message.type !== "agent_event" || message.runId !== get().activeRunId || typeof message.nodeId !== "string") return;
    const event = message.event as UnifiedAgentEvent;
    if (!event) return;
    streams.push({
      channel: "agent",
      runId: message.runId as string,
      nodeId: message.nodeId,
      generation: Number(message.generation),
      event,
    });
  };

  let capabilitiesRequest: Promise<void> | undefined;
  const loadCapabilities = async (forceRefresh = false) => {
    if (capabilitiesRequest) return capabilitiesRequest;
    set({ capabilitiesLoading: true, catalogErrors: {} });
    const bridge = getBridge();
    const loadModels = async (runtime: "codex" | "agy") => {
      try {
        const models = await bridge.rpc("system/models", { runtime });
        if (!models.length) throw new Error(`${runtime} CLI 返回了空模型目录`);
        set(runtime === "codex" ? { codexModels: models } : { agyModels: models });
      } catch (error) {
        set((state) => ({ catalogErrors: { ...state.catalogErrors, [runtime]: String(error) } }));
      }
    };
    capabilitiesRequest = Promise.all([
      loadModels("codex"), loadModels("agy"),
      bridge.rpc("system/agentClis", { forceRefresh }).then((agentCliScan) => set({ agentCliScan })).catch(showError),
      (forceRefresh ? bridge.rpc("system/refreshEnvCache").then(r => r.conda) : bridge.rpc("system/conda")).then(({ envs }) => {
        set({ condaEnvs: envs.map((env) => env.name) });
      }).catch(showError),
    ]).then(() => {}).finally(() => {
      capabilitiesRequest = undefined;
      set({ capabilitiesLoading: false });
    });
    return capabilitiesRequest;
  };

  return {
    ...emptyRun, projects: [], runs: [], centerTab: "canvas", dockMode: "room",
    sidebarCollapsed: false, codexModels: [], agyModels: [], agentCliScan: null, condaEnvs: [],
    daemonConnected: true, error: "", creatingRun: false, capabilitiesLoading: false, catalogErrors: {},
    presets: [],
    savePreset: async (nodeId, name) => {
      if (!await runCommand("components/save", { nodeId, name })) return false;
      try { set({ presets: await getBridge().rpc("components/list") }); return true; }
      catch (error) { showError(error); return false; }
    },
    deletePreset: async (id) => {
      try {
        set({ error: "" });
        await getBridge().rpc("components/delete", { id });
        set({ presets: await getBridge().rpc("components/list") });
        return true;
      } catch (error) {
        showError(error);
        return false;
      }
    },
    refreshCapabilities: () => loadCapabilities(true),
    clearError: () => set({ error: "" }),
    deleteRun: async (runId) => {
      try {
        set({ error: "" });
        await getBridge().rpc("runs/delete", { runId });
        const runs = await refreshRuns();
        if (get().activeRunId === runId) {
          if (runs[0]) await get().selectRun(runs[0].id);
          else {
            sync.reset();
            set({ ...emptyRun });
          }
        }
        return true;
      } catch (error) {
        showError(error);
        return false;
      }
    },
    initialize: () => {
      let active = true;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const bridge = getBridge();
        const unsubscribe = bridge.onEvent(receive);
        void bridge.rpc("components/list").then((presets) => { if (active) set({ presets }); }).catch(showError);
        void refreshRuns().then(async (runs) => {
          const selected = runs.find(run => run.id === get().activeRunId) ?? runs[0];
          if (active && selected) await get().selectRun(selected.id);
        }).catch(showError);
        void loadCapabilities().then(() => {
          if (!active) return;
          const { codexModels, agyModels } = get();
          if (codexModels.length === 0 || agyModels.length === 0) {
            retryTimer = setTimeout(() => {
              if (active) void loadCapabilities();
            }, 3_000);
          }
        });
        return () => {
          active = false;
          unsubscribe();
          sync.reset();
          clearTimeout(retryTimer);
          retryTimer = undefined;
          streams.dispose();
        };
      } catch (error) {
        showError(error);
        return () => {};
      }
    },
    createRun: async (projectId) => {
      if (get().creatingRun) return false;
      set({ creatingRun: true, error: "" });
      try {
        const bridge = getBridge();
        let project = get().projects.find(item => item.id === projectId);
        if (!project) {
          if (projectId) throw new Error("找不到该项目");
          const repoPath = await bridge.pickRepoDir();
          if (!repoPath) return false;
          const name = repoPath.split(/[/\\]/).filter(Boolean).at(-1) ?? repoPath;
          project = get().projects.find(item => item.repo_path === repoPath) ?? await bridge.rpc("projects/upsert", { name, repoPath });
        }
        const run = await bridge.rpc("runs/create", { projectId: project.id, title: project.name });
        await refreshRuns();
        await get().selectRun(run.id);
        return true;
      } catch (error) {
        showError(error);
        return false;
      } finally {
        set({ creatingRun: false });
      }
    },
    selectRun: async (runId) => {
      sync.reset();
      set({ ...emptyRun, activeRunId: runId, error: "" });
      try { await refresh(runId); } catch (error) { if (get().activeRunId === runId) showError(error); }
    },
    setCenterTab: (centerTab) => set({ centerTab }),
    setDockMode: (dockMode) => set({ dockMode }),
    setSplitTopTarget: (splitTopTarget) => set({ splitTopTarget }),
    setSplitBottomTarget: (splitBottomTarget) => set({ splitBottomTarget }),
    toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
    setSingleTarget: (singleTarget) => set({ singleTarget }),
    openPrivate: (nodeId) => set({ dockMode: "single", singleTarget: nodeId, selectedNodeId: nodeId, selectedEdgeId: "" }),
    editGraph: async (params) => {
      const runId = get().activeRunId;
      if (!runId) return { ok: false };
      try {
        set({ error: "" });
        const result = await getBridge().rpc(
          "workflow/editGraph",
          { ...params, runId },
        );
        if (!result.ok) throw new Error("画布编辑失败");
        if (get().activeRunId === runId) await refresh(runId);
        return { ok: true, nodeId: result?.nodeId, edgeId: result?.edgeId };
      } catch (error) {
        if (get().activeRunId === runId) showError(error);
        return { ok: false };
      }
    },
    copyCanvas: async (blank) => {
      const source = get().runs.find((run) => run.id === get().activeRunId);
      if (!source || get().creatingRun) return false;
      set({ creatingRun: true, error: "" });
      try {
        const run = await getBridge().rpc("runs/create", { projectId: source.project_id,
          copyRunId: source.id, blank, title: blank ? "自定义工作流" : source.title + " · 副本" });
        await refreshRuns();
        await get().selectRun(run.id);
        set({ centerTab: "canvas" });
        return true;
      } catch (error) { showError(error); return false; }
      finally { set({ creatingRun: false }); }
    },
    selectNode: (nodeId) => set((state) => {
      const node = state.nodes.find((item) => item.id === nodeId);
      if (state.dockMode === "split" && node?.type.startsWith("agent.")) {
        return node.role === "architect"
          ? { selectedNodeId: nodeId, selectedEdgeId: "", splitTopTarget: nodeId }
          : { selectedNodeId: nodeId, selectedEdgeId: "", splitBottomTarget: nodeId };
      }
      return node?.type.startsWith("agent.") && state.dockMode === "single"
        ? { selectedNodeId: nodeId, selectedEdgeId: "", singleTarget: nodeId }
        : { selectedNodeId: nodeId, selectedEdgeId: "" };
    }),
    selectEdge: (edgeId) => set({ selectedEdgeId: edgeId }),
    updateNodeModelAndEffort: (nodeId, modelId, effort, runtime) => runCommand("workflow/updateNodeModel", { nodeId, modelId, effort, runtime }),
    updateNodePositions: (positions) => runCommand("workflow/updateNodePositions", { positions }),
    updateNodePosition: (nodeId, position) => runCommand("workflow/updateNodePosition", { nodeId, ...position }),
    setCondaEnv: (nodeId, env) => runCommand("workflow/setCondaEnv", { nodeId, env }),
    toggleEdgeBreakpoint: (edgeId) => {
      const edge = get().edges.find((item) => item.id === edgeId);
      return edge ? runCommand("workflow/setBreakpoint", { edgeId, enabled: !edge.breakpoint }) : Promise.resolve(false);
    },
    postRoomMessage: (content, target, steering) => runCommand("room/post", { content, target, steeringMode: steering }),
    cancelRoomReplies: () => runCommand("room/cancelReplies", {}),
    crystallizeConsensus: () => runCommand("room/crystallizeConsensus", {}),
    postPrivateMessage: (nodeId, content) => runCommand("agent/post", { nodeId, content }),
    toggleRunWorkflow: async () => { await runCommand(get().runStatus === "running" ? "workflow/pause" : "workflow/start", {}); },
    cancelRun: () => runCommand("workflow/kill", {}),
    retryExecution: (executionId) => runCommand("workflow/retryExecution", { executionId }),
    setPermissionPolicy: (permissionPolicy) => runCommand("runs/setPermissionPolicy", { permissionPolicy }),
    releaseBreakpoint: (decisionId) => runCommand("decisions/releaseBreakpoint", { decisionId }),
    resolveHumanGate: (decisionId, action, comment) =>
      runCommand("decisions/resolveHumanGate", { decisionId, action, comment }),
    respondApproval: (decisionId, action) => runCommand("decisions/respondApproval", { decisionId, action }),
    checkoutCandidate: async (simIterationId) => {
      const runId = get().activeRunId;
      if (!runId) return { ok: false };
      try {
        set({ error: "" });
        const result = await getBridge().rpc("runs/checkoutCandidate", {
          runId,
          ...(simIterationId ? { simIterationId } : {}),
        });
        if (get().activeRunId === runId) {
          set({ lastCandidateCheckout: result });
          await refresh(runId);
        }
        return result;
      } catch (error) {
        if (get().activeRunId === runId) showError(error);
        return { ok: false };
      }
    },
    fetchRunDiff: async (opts) => {
      const runId = get().activeRunId;
      if (!runId) return null;
      try {
        return await getBridge().rpc("runs/diff", { runId, ...opts });
      } catch (error) {
        if (get().activeRunId === runId) showError(error);
        return null;
      }
    },
    mergeToTarget: async (opts) => {
      const runId = get().activeRunId;
      if (!runId) return null;
      try {
        set({ error: "" });
        const result = await getBridge().rpc("runs/mergeToTarget", { runId, ...opts });
        if (get().activeRunId === runId && result.dryRun === false) {
          await refresh(runId);
          await refreshRuns();
        }
        return result;
      } catch (error) {
        if (get().activeRunId === runId) showError(error);
        return null;
      }
    },
    fetchSimLiveStatus: async () => {
      const runId = get().activeRunId;
      if (!runId) return null;
      try {
        const status = await getBridge().rpc("runs/simLiveStatus", { runId });
        if (get().activeRunId === runId) set({ simLiveStatus: status });
        return status;
      } catch {
        return null;
      }
    },
    openMujocoViewer: async (simIterationId) => {
      const runId = get().activeRunId;
      if (!runId) return false;
      try {
        set({ error: "" });
        await getBridge().rpc("runs/openMujocoViewer", {
          runId,
          ...(simIterationId ? { simIterationId } : {}),
        });
        return true;
      } catch (error) {
        if (get().activeRunId === runId) showError(error);
        return false;
      }
    },
    clearSimLogs: () => set({ simLogs: [] }),
  };
});
