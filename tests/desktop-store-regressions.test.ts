import { afterEach, expect, it, vi } from "vitest";
import type { DaemonRunState } from "@simflow/daemon";
import { SimFlowStore } from "@simflow/db";
import type { WorkflowGraphSpec } from "@simflow/protocol";
import { nodeInspectorFormKey } from "../apps/desktop/src/renderer/src/components/GraphEditor";
import {
  normalizeSplitSizes,
  resizeAdjacentPanels,
  sanitizeStoredLayout,
} from "../apps/desktop/src/renderer/src/components/ResizableSplit";
import {
  buildNodeBoxes,
  computeCleanGraphLayout,
  computeSmartEdgePath,
  findBoundSimNodesForWatchdog,
  findReviewerEdgeWarnings,
  hasOverlappingCards,
  inferSmartEdgeDefaults,
  planGraphEdges,
  wouldCreateForwardCycle,
} from "../apps/desktop/src/renderer/src/components/graph/edgeHelpers";
import { useAppStore } from "../apps/desktop/src/renderer/src/store/useAppStore";
import { createStreamBuffer } from "../apps/desktop/src/renderer/src/store/stream-buffer";
import workflowTemplate from "../templates/workflows/mujoco-dual-agent-loop.simflow.json";

afterEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps concurrent group chat streams separate when one reply finishes before the frame flush", async () => {
  vi.useFakeTimers();
  const streams = createStreamBuffer(useAppStore.setState);
  const active = { turnId: "second-turn", text: "", thinking: "" };
  useAppStore.setState({
    activeRunId: "run",
    clarifyingNodes: { first: { turnId: "first-turn", text: "", thinking: "" }, second: active },
  });
  for (const nodeId of ["first", "second"]) {
    const turnId = `${nodeId}-turn`;
    streams.push({
      channel: "clarification", runId: "run", nodeId, turnId,
      event: { type: "text_delta", runtime: "agy", sessionId: nodeId, turnId, text: nodeId },
    });
  }
  useAppStore.setState({ clarifyingNodes: { second: active } });
  await vi.advanceTimersByTimeAsync(20);
  expect(useAppStore.getState().clarifyingNodes).toEqual({ second: { ...active, text: "second" } });
  streams.dispose();
});

it("keeps each split pane on the room through a refresh and resets defaults on run selection", async () => {
  const workflow = workflowTemplate as WorkflowGraphSpec;
  const store = new SimFlowStore(":memory:");
  const project = store.upsertProject({ name: "Fixture", repoPath: "/fixture" });
  const run = store.createRun({ projectId: project.id, title: "Original", worktreePath: "/fixture", branchName: "original", workflow });
  const nextRun = store.createRun({ projectId: project.id, title: "New", worktreePath: "/fixture-next", branchName: "next", workflow });
  const runState: DaemonRunState = {
    run, project, executions: [], pendingDecisions: [], roomMessages: [], turns: [], simIterations: [],
    bestSimIterationId: null, lastEvent: null, hasFollowUp: false,
  };
  store.close();
  vi.stubGlobal("window", { simflow: { rpc: async (method: string, params: { runId: string }) => {
    if (method === "runs/state") return { ...runState, run: params.runId === nextRun.id ? nextRun : run };
    if (method === "room/post") return { ok: true };
    throw new Error(`Unexpected RPC ${method}`);
  } } });

  const { selectRun, setDockMode, setSplitTopTarget, setSplitBottomTarget, postRoomMessage } = useAppStore.getState();
  await selectRun(run.id);
  setDockMode("split");
  const defaults = { splitTopTarget: "codex_architect", splitBottomTarget: "agy_neon_dev" };
  expect(useAppStore.getState()).toMatchObject(defaults);

  setSplitTopTarget("room");
  expect(await postRoomMessage("上窗群聊")).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ ...defaults, splitTopTarget: "room" });

  setSplitBottomTarget("room");
  expect(await postRoomMessage("下窗群聊")).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ splitTopTarget: "room", splitBottomTarget: "room" });

  await selectRun(nextRun.id);
  expect(useAppStore.getState()).toMatchObject({ activeRunId: nextRun.id, ...defaults });
});

it("keeps the node form mounted on live config changes and resets it for structural updates", () => {
  const workflow = workflowTemplate as WorkflowGraphSpec;
  const agent = workflow.nodes.find((node) => node.role === "architect")!;
  const newAgentConfig = {
    ...agent.config, model: "gemini-test", reasoningEffort: "low", transport: "acp", mode: "auto",
  } as const;
  expect(nodeInspectorFormKey({ ...agent, type: "agent.agy", config: newAgentConfig })).toBe(nodeInspectorFormKey(agent));

  const sim = workflow.nodes.find((node) => node.type === "sim.mujoco")!;
  const configured = { ...sim, config: { ...sim.config, condaEnv: "test-env", watchdogNodeId: agent.id } };
  const switched = { ...configured, config: { ...configured.config, condaEnv: "another-env" } };
  expect(nodeInspectorFormKey(switched)).toBe(nodeInspectorFormKey(configured));
  expect(nodeInspectorFormKey({ ...configured, id: "another-sim" })).not.toBe(nodeInspectorFormKey(configured));
  expect(nodeInspectorFormKey({ ...configured, label: "新名称" })).not.toBe(nodeInspectorFormKey(configured));
  expect(nodeInspectorFormKey({ ...configured, config: { ...configured.config, watchdogNodeId: undefined } })).not.toBe(nodeInspectorFormKey(configured));
});

it("preserves the main execution and breakpoint status of an Agent also assigned to inspect simulations", async () => {
  vi.useFakeTimers();
  const store = new SimFlowStore(":memory:");
  const workflow = structuredClone(workflowTemplate) as WorkflowGraphSpec;
  const architect = workflow.nodes.find((node) => node.role === "architect")!;
  const sim = workflow.nodes.find((node) => node.type === "sim.mujoco")!;
  sim.config.watchdogNodeId = architect.id;
  const project = store.upsertProject({ name: "Fixture", repoPath: "/fixture" });
  const { id: runId, generation } = store.createRun({ projectId: project.id, title: "Fixture", worktreePath: "/fixture", branchName: "fixture", workflow });
  let receive: ((event: Record<string, unknown>) => void) | undefined;
  vi.stubGlobal("window", { simflow: {
    rpc: async (method: string) => {
      switch (method) {
        case "runs/state":
          return {
            run: store.getRun(runId)!, project, executions: store.listExecutions(runId),
            pendingDecisions: store.listPendingDecisions(runId), turns: store.listAgentTurns(runId),
            roomMessages: [], simIterations: [], bestSimIterationId: null, lastEvent: store.getLastRunEvent(runId), hasFollowUp: false,
          } satisfies DaemonRunState;
        case "system/models": return [{ id: "fixture" }];
        case "system/conda": return { envs: [] };
        default: return [];
      }
    },
    onEvent: (listen: typeof receive) => { receive = listen; return () => { receive = undefined; }; },
  } });

  const dispose = useAppStore.getState().initialize();
  const inspection = (nodeId: string) => store.prepareAgentTurnWithRoomDelta({
    runId, nodeId, iteration: 1, promptRef: "watchdog/inspect", promptSummary: "巡检 #1",
  }).turnId;
  const event = (kind: string, payload: Record<string, unknown> = {}) =>
    receive?.({ type: "run_event", ...store.appendRunEvent(runId, kind, payload) });
  const status = (nodeId = architect.id) => useAppStore.getState().nodeRuntime[nodeId];
  try {
    const first = inspection(architect.id);
    const dedicated = inspection("sim_watchdog");
    store.confirmAgentTurnDelivered({ turnId: dedicated, status: "done", responseText: "正常" });
    await useAppStore.getState().selectRun(runId);
    expect(status()).toMatchObject({ status: "thinking", shortSummary: "巡检 #1" });
    expect(status("sim_watchdog")?.status).toBe("done");

    store.confirmAgentTurnDelivered({ turnId: first, status: "done", responseText: "已自动终止仿真" });
    const { execution } = store.enqueueNodeExecution({
      runId, generation, nodeId: architect.id, iteration: 2, activationKey: "architect:2", inputPayload: {},
    });
    store.updateExecutionState(execution.id, generation, "running");
    event("watchdog_check_finished", { watchdogNodeId: architect.id, abortedSim: true });
    await vi.advanceTimersByTimeAsync(40);
    expect(status()).toMatchObject({ status: "thinking", shortSummary: "" });

    store.updateExecutionState(execution.id, generation, "done", { summary: "新方案完成" });
    event("execution_finished");
    await vi.advanceTimersByTimeAsync(40);
    expect(status()).toMatchObject({ status: "done", shortSummary: "新方案完成" });

    store.createPendingDecision({ executionId: execution.id, kind: "breakpoint", requestKey: "breakpoint", payload: { targetNodeId: architect.id } });
    event("breakpoint_hit");
    await vi.advanceTimersByTimeAsync(40);
    expect(status()?.status).toBe("waiting_breakpoint");
    event("watchdog_check_finished", { watchdogNodeId: architect.id, aborted: true });
    expect(status()?.status).toBe("waiting_breakpoint");
    await vi.advanceTimersByTimeAsync(40);
    expect(status()?.status).toBe("waiting_breakpoint");
  } finally {
    dispose();
    store.close();
  }
});

it("infers backward retry/feedback edges, detects reviewer missing branches, and resolves watchdog bindings", () => {
  const workflow = structuredClone(workflowTemplate) as WorkflowGraphSpec;

  // Backward drag from reviewer -> lead_dev creates a forward cycle, so inferSmartEdgeDefaults selects review_retry
  expect(wouldCreateForwardCycle(workflow.edges, "agy_carbon_review", "agy_neon_dev")).toBe(true);
  expect(inferSmartEdgeDefaults(workflow.nodes, workflow.edges, "agy_carbon_review", "agy_neon_dev")).toMatchObject({
    kind: "review_retry",
    condition: "review.approved == false",
    isAutoBackward: true,
  });

  // Backward drag from reviewer -> architect selects iteration_feedback
  expect(inferSmartEdgeDefaults(workflow.nodes, workflow.edges, "agy_carbon_review", "codex_architect")).toMatchObject({
    kind: "iteration_feedback",
    condition: "review.approved == false",
    isAutoBackward: true,
  });

  // Forward drag from loop gate -> new node pre-fills gate.passed == true
  expect(inferSmartEdgeDefaults(workflow.nodes, workflow.edges, "convergence_gate", "advisor")).toMatchObject({
    kind: "forward",
    condition: "gate.passed == true",
    isAutoBackward: false,
  });

  // Built-in reviewer has both approve and reject edges -> no warnings
  expect(findReviewerEdgeWarnings(workflow.nodes, workflow.edges)).toHaveLength(0);

  // Removing approve edge triggers a clear missing-branch warning
  const withoutApprove = workflow.edges.filter((e) => e.id !== "e_review_approve");
  expect(findReviewerEdgeWarnings(workflow.nodes, withoutApprove)).toHaveLength(1);
  expect(findReviewerEdgeWarnings(workflow.nodes, withoutApprove)[0]?.nodeId).toBe("agy_carbon_review");

  // Default watchdog auto-matches the MuJoCo simulation node
  const bound = findBoundSimNodesForWatchdog(workflow.nodes, "sim_watchdog");
  expect(bound.map((n) => n.id)).toEqual(["mujoco_sim"]);
});

it("sanitizes corrupt stored layouts and computes bounded adjacent split resizes", () => {
  const specs = [
    { id: "sidebar", defaultSize: 16, minSize: 10, maxSize: 38 },
    { id: "workspace", defaultSize: 42, minSize: 18, maxSize: 82 },
    { id: "chat", defaultSize: 42, minSize: 18, maxSize: 82 },
  ];

  expect(sanitizeStoredLayout(null, specs)).toBeNull();
  expect(sanitizeStoredLayout([], specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: 0, workspace: 0, chat: 0 }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: "16%", workspace: "42%", chat: "42%" }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ workspace: 50, chat: 50 }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: Number.NaN, workspace: 42, chat: 42 }, specs)).toBeNull();

  // Valid legacy values are normalized and clamped to constraints while summing to 100
  const clamped = sanitizeStoredLayout({ sidebar: 5, workspace: 90, chat: 5 }, specs);
  expect(clamped).not.toBeNull();
  expect(clamped![0]).toBeGreaterThanOrEqual(10);
  expect(clamped![2]).toBeGreaterThanOrEqual(18);
  expect(clamped!.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);

  // Adjacent drag respects pair budget and min/max bounds
  const start = normalizeSplitSizes([16, 42, 42], specs);
  const grewSidebar = resizeAdjacentPanels(start, 0, 50, specs);
  expect(grewSidebar[0]).toBe(38);
  expect(grewSidebar[1]).toBe(20);
  expect(grewSidebar[2]).toBe(42);

  const shrunkChat = resizeAdjacentPanels(start, 1, 30, specs);
  expect(shrunkChat[0]).toBe(16);
  expect(shrunkChat[1]).toBe(66);
  expect(shrunkChat[2]).toBe(18);
  expect(shrunkChat.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);
});

it("separates bidirectional horizontal edges, routes feedback around outer corridors, and auto-repairs overlapping layouts", () => {
  const workflow = structuredClone(workflowTemplate) as WorkflowGraphSpec;

  // 1. Default template coordinates have zero overlapping cards
  expect(hasOverlappingCards(workflow.nodes, workflow.edges)).toBe(false);

  const boxes = buildNodeBoxes(workflow.nodes);
  const plans = planGraphEdges(workflow.nodes, workflow.edges);

  // 2. Side-by-side dev <-> reviewer pair uses separated upper and lower horizontal lanes
  const forwardPlan = plans.get("e_dev_to_review")!;
  const retryPlan = plans.get("e_review_reject")!;
  expect(forwardPlan).toMatchObject({
    mode: "horizontal",
    sourceHandle: "right-upper",
    targetHandle: "left-upper",
  });
  expect(retryPlan).toMatchObject({
    mode: "horizontal",
    sourceHandle: "left-lower-out",
    targetHandle: "right-lower-in",
  });

  const devBox = boxes.get("agy_neon_dev")!;
  const revBox = boxes.get("agy_carbon_review")!;
  const forwardPath = computeSmartEdgePath({
    sourceId: "agy_neon_dev",
    targetId: "agy_carbon_review",
    sourceX: devBox.right,
    sourceY: devBox.top + devBox.height * 0.36,
    targetX: revBox.left,
    targetY: revBox.top + revBox.height * 0.36,
    route: forwardPlan,
    boxes,
  });
  const retryPath = computeSmartEdgePath({
    sourceId: "agy_carbon_review",
    targetId: "agy_neon_dev",
    sourceX: revBox.left,
    sourceY: revBox.top + revBox.height * 0.66,
    targetX: devBox.right,
    targetY: devBox.top + devBox.height * 0.66,
    route: retryPlan,
    boxes,
  });
  // Upper and lower labels sit in the horizontal gap between the two cards and do not overlap vertically
  expect(forwardPath.labelX).toBeGreaterThan(devBox.right);
  expect(forwardPath.labelX).toBeLessThan(revBox.left);
  expect(retryPath.labelY - forwardPath.labelY).toBeGreaterThan(80);

  // 3. Feedback loop routes via outer left corridor completely outside leftmost card (agy_neon_dev)
  const feedbackPlan = plans.get("e_gate_feedback")!;
  expect(feedbackPlan).toMatchObject({
    mode: "corridor",
    corridorSide: "left",
    sourceHandle: "left-out",
    targetHandle: "left",
  });
  const gateBox = boxes.get("convergence_gate")!;
  const archBox = boxes.get("codex_architect")!;
  const feedbackPath = computeSmartEdgePath({
    sourceId: "convergence_gate",
    targetId: "codex_architect",
    sourceX: gateBox.left,
    sourceY: gateBox.centerY,
    targetX: archBox.left,
    targetY: archBox.centerY,
    route: feedbackPlan,
    boxes,
  });
  expect(feedbackPath.labelX).toBeLessThan(devBox.left - 30);

  // 4. Legacy cramped coordinates are detected and repaired into a non-overlapping layout
  const cramped = structuredClone(workflow);
  const legacyCoords: Record<string, { x: number; y: number }> = {
    codex_architect: { x: 150, y: 30 },
    agy_neon_dev: { x: 20, y: 210 },
    agy_carbon_review: { x: 300, y: 210 },
    mujoco_sim: { x: 150, y: 390 },
    convergence_gate: { x: 150, y: 540 },
    advisor: { x: 450, y: 30 },
    sim_watchdog: { x: 450, y: 270 },
  };
  for (const node of cramped.nodes) {
    if (legacyCoords[node.id]) node.position = legacyCoords[node.id]!;
  }
  expect(hasOverlappingCards(cramped.nodes, cramped.edges)).toBe(true);

  const repaired = computeCleanGraphLayout(cramped.nodes, cramped.edges);
  for (const pos of repaired) {
    const node = cramped.nodes.find((n) => n.id === pos.nodeId)!;
    node.position = { x: pos.x, y: pos.y };
  }
  expect(hasOverlappingCards(cramped.nodes, cramped.edges)).toBe(false);
});
