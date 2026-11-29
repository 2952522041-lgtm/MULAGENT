import { randomUUID } from "node:crypto";
import type { SimFlowStore } from "@simflow/db";
import {
  MAX_WORKFLOW_ITERATIONS, WorkflowGraphSchema, type WorkflowGraphSpec,
  type WorkflowNodeSpec
} from "@simflow/protocol";
import template from "../../../templates/workflows/mujoco-dual-agent-loop.simflow.json";

const presets = WorkflowGraphSchema.parse(template).nodes;

export function capWorkflowIterations(graph: WorkflowGraphSpec): boolean {
  let changed = false;
  for (const node of graph.nodes) {
    if (node.type === "control.loop_gate" && (node.config.maxIterations ?? 0) > MAX_WORKFLOW_ITERATIONS) {
      node.config.maxIterations = MAX_WORKFLOW_ITERATIONS;
      changed = true;
    }
  }
  return changed;
}

function findFreePosition(graph: WorkflowGraphSpec, preferred?: { x: number; y: number }): { x: number; y: number } {
  if (preferred) return preferred;
  const occupied = (x: number, y: number) =>
    graph.nodes.some((other) => Math.abs(x - other.position.x) < 330 && Math.abs(y - other.position.y) < 380);
  for (let index = 0; ; index++) {
    const x = 40 + (index % 3) * 390;
    const y = 30 + Math.floor(index / 3) * 410;
    if (!occupied(x, y)) return { x, y };
  }
}

export function makeNode(
  role: unknown,
  graph: WorkflowGraphSpec,
  saved?: WorkflowNodeSpec,
  preferredPosition?: { x: number; y: number },
): WorkflowNodeSpec {
  const preset = saved ?? presets.find((item) => item.role === role);
  let node: WorkflowNodeSpec;
  if (preset) {
    node = structuredClone(preset);
  } else if (role === "custom") {
    node = {
      id: "",
      role,
      type: "agent.codex",
      label: "自定义 Agent",
      position: { x: 0, y: 0 },
      config: { model: "gpt-6.2-sol", reasoningEffort: "medium", reuseSession: true },
    };
  } else if (role === "check") {
    node = {
      id: "",
      role: "check",
      type: "check.shell",
      label: "编译与单测门禁",
      position: { x: 0, y: 0 },
      config: {
        checkCommand: "pytest -q",
        timeoutSeconds: 120,
        failMode: "retry_or_route",
        maxReviewRetries: 2,
        reuseSession: false,
      },
    };
  } else if (role === "human_gate") {
    node = {
      id: "",
      role: "human_gate",
      type: "control.human_gate",
      label: "人工审批卡点",
      position: { x: 0, y: 0 },
      config: {
        approvalPrompt: "请核对上游方案、代码 Diff 或校验报告，填写意见后决定是否放行。",
        checklist: ["变更符合目标与物理约束", "无明显回归或边界风险"],
        allowReject: true,
        reuseSession: false,
      },
    };
  } else if (role === "router") {
    node = {
      id: "",
      role: "router",
      type: "control.router",
      label: "条件路由分流",
      position: { x: 0, y: 0 },
      config: {
        routingMode: "first_match",
        unmatchedBehavior: "block",
        reuseSession: false,
      },
    };
  } else if (role === "join") {
    node = {
      id: "",
      role: "join",
      type: "control.join",
      label: "并行汇合",
      position: { x: 0, y: 0 },
      config: {
        joinStrategy: "all",
        reuseSession: false,
      },
    };
  } else {
    throw new Error("未知的组件类型");
  }
  node.id = `${node.role}_${randomUUID()}`;
  node.position = findFreePosition(graph, preferredPosition);
  return node;
}

export function blankGraph(): WorkflowGraphSpec {
  const graph: WorkflowGraphSpec = {
    schemaVersion: "1.0",
    componentsVersion: 1,
    name: "自定义工作流",
    entryNodeId: "",
    worktreeMode: "shared_run_with_locks",
    nodes: [],
    edges: [],
  };
  const entry = makeNode("custom", graph);
  entry.label = "任务负责人";
  entry.config.instructions = "根据群聊目标完成任务，并将结果交给下游。";
  graph.entryNodeId = entry.id;
  graph.nodes.push(entry, structuredClone(presets.find((n) => n.role === "advisor")!));
  return graph;
}

export function upgradeComponentGraphs(store: SimFlowStore): void {
  store.db.transaction(() => {
    for (const run of store.listRuns()) {
      const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
      if (capWorkflowIterations(graph) || run.max_iterations > MAX_WORKFLOW_ITERATIONS) {
        store.db.prepare("UPDATE workflow_runs SET workflow_json = ?, max_iterations = MIN(max_iterations, ?) WHERE id = ?")
          .run(JSON.stringify(graph), MAX_WORKFLOW_ITERATIONS, run.id);
      }
      if (graph.componentsVersion) continue;
      graph.componentsVersion = 1;
      if (!graph.nodes.some((n) => n.role === "advisor")) graph.nodes.push(makeNode("advisor", graph));
      store.registerGraphAgents(run.id, graph);
      store.db.prepare("UPDATE workflow_runs SET workflow_json = ? WHERE id = ?").run(JSON.stringify(graph), run.id);
    }
  })();
}
