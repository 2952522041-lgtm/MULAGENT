import { randomUUID } from "node:crypto";
import { validateWorkflowGraph } from "@simflow/engine";
import {
  EdgeKindSchema,
  WorkflowEdgeSchema,
  type RpcParams,
  type EdgeKind,
  type NodeRole,
  type WorkflowGraphSpec,
  type WorkflowNodeSpec
} from "@simflow/protocol";

import { makeNode } from "./graph-defaults.js";
export { blankGraph, upgradeComponentGraphs } from "./graph-defaults.js";
const AGENT_ROLES = new Set<NodeRole>(["custom", "architect", "lead_dev", "reviewer", "advisor", "watchdog"]);

export interface EditGraphResult {
  nodeId?: string;
  edgeId?: string;
}

function parsePosition(value: unknown): { x: number; y: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pos = value as { x?: unknown; y?: unknown };
  if (typeof pos.x === "number" && typeof pos.y === "number" && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
    return { x: Math.round(pos.x), y: Math.round(pos.y) };
  }
  return undefined;
}

function uniqueLabel(graph: WorkflowGraphSpec, base: string): string {
  if (!graph.nodes.some((n) => n.label === base)) return base;
  let number = 2;
  while (graph.nodes.some((n) => n.label === `${base} ${number}`) || graph.nodes.some((n) => n.label === `${base}${number}`)) {
    number++;
  }
  return `${base}${number}`;
}

function inferEdgePort(from: WorkflowNodeSpec, kind: EdgeKind): WorkflowEdgeSpecPort {
  if (from.role === "architect") return "spec";
  if (from.role === "check" || from.type === "check.shell") return "check_report";
  if (from.role === "sim" || from.role === "gate") return "sim_report";
  if (from.role === "human_gate" || from.role === "router" || from.role === "join") return "control";
  if (from.role === "reviewer" && kind === "review_retry") return "review";
  return "worktree";
}
type WorkflowEdgeSpecPort = "goal" | "spec" | "worktree" | "review" | "check_report" | "sim_report" | "control";

function defaultEdgeLabel(kind: EdgeKind): string {
  if (kind === "review_retry") return "打回修改";
  if (kind === "iteration_feedback") return "↻ 下一轮迭代";
  return "交接";
}

function parseOptionalInt(value: unknown, fieldLabel: string, min: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`${fieldLabel}必须是不少于 ${min} 的整数`);
  }
  return num;
}

function parseOptionalNumber(value: unknown, fieldLabel: string, min: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num < min) {
    throw new Error(`${fieldLabel}必须是不少于 ${min} 的数字`);
  }
  return num;
}

export function editGraph(
  graph: WorkflowGraphSpec,
  params: Omit<RpcParams<"workflow/editGraph">, "runId">,
  saved?: WorkflowNodeSpec,
): EditGraphResult {
  const node = graph.nodes.find((n) => n.id === params.nodeId);
  let result: EditGraphResult = {};

  switch (params.action) {
    case "addNode": {
      const added = makeNode(params.role, graph, saved, parsePosition(params.position));
      if (typeof params.label === "string" && params.label.trim()) {
        added.label = params.label.trim();
      } else {
        added.label = uniqueLabel(graph, added.label);
      }
      if (typeof params.instructions === "string" && params.instructions.trim()) {
        added.config.instructions = params.instructions.trim();
      }
      graph.nodes.push(added);
      result = { nodeId: added.id };
      break;
    }

    case "duplicateNode": {
      if (!node) throw new Error("找不到要复制的节点");
      const copy = structuredClone(node);
      copy.id = `${node.role}_${randomUUID()}`;
      copy.label = uniqueLabel(graph, node.label);
      copy.position = {
        x: Math.round(node.position.x + 48),
        y: Math.round(node.position.y + 48),
      };
      graph.nodes.push(copy);
      result = { nodeId: copy.id };
      break;
    }

    case "editNode": {
      if (!node || typeof params.label !== "string" || !params.label.trim()) throw new Error("请输入节点名称");
      node.label = params.label.trim();

      if (node.type.startsWith("agent.")) {
        if (typeof params.role === "string" && AGENT_ROLES.has(params.role as NodeRole)) {
          node.role = params.role as NodeRole;
        }
        if (typeof params.instructions === "string") {
          node.config.instructions = params.instructions.trim() || undefined;
        }
        if (typeof params.reuseSession === "boolean") {
          node.config.reuseSession = params.reuseSession;
        }
        if ("timeoutSeconds" in params) {
          node.config.timeoutSeconds = parseOptionalInt(params.timeoutSeconds, "群聊提醒时间", 1);
        }
        if ("maxReviewRetries" in params) {
          node.config.maxReviewRetries = parseOptionalInt(params.maxReviewRetries, "最大打回次数", 0);
        }
        if (typeof params.structuredOutput === "boolean") {
          node.config.structuredOutput = params.structuredOutput;
        }
        if (params.mode === "plan" || params.mode === "accept-edits" || params.mode === "auto" || params.mode === "refactor") {
          node.config.mode = params.mode;
        }
      }

      if (node.type === "sim.mujoco") {
        if (typeof params.simCommand === "string") {
          if (!params.simCommand.trim()) throw new Error("请输入仿真命令");
          node.config.simCommand = params.simCommand.trim();
        }
        if (typeof params.primaryMetric === "string") {
          node.config.primaryMetric = params.primaryMetric.trim() || undefined;
        }
        if (params.metricDirection === "minimize" || params.metricDirection === "maximize") {
          node.config.metricDirection = params.metricDirection;
        } else if (params.metricDirection === "" || params.metricDirection === null) {
          node.config.metricDirection = undefined;
        }
        if (typeof params.passExpression === "string") {
          node.config.passExpression = params.passExpression.trim() || undefined;
        }
        if (typeof params.condaEnv === "string") {
          node.config.condaEnv = params.condaEnv.trim() || undefined;
        }
        if ("timeoutSeconds" in params) {
          node.config.timeoutSeconds = parseOptionalInt(params.timeoutSeconds, "仿真超时时间", 1);
        }
        if (params.seedMode === "single" || params.seedMode === "multi") {
          node.config.seedMode = params.seedMode;
        }
        if ("seedCount" in params) {
          const cnt = parseOptionalInt(params.seedCount, "种子数量", 2);
          if (cnt !== undefined && cnt > 500) throw new Error("单次批量种子数量不能超过 500");
          node.config.seedCount = cnt;
        }
        if ("seedList" in params) {
          if (Array.isArray(params.seedList)) {
            const parsedSeeds = params.seedList
              .map((v) => (typeof v === "number" ? v : Number(v)))
              .filter((n) => Number.isInteger(n));
            if (parsedSeeds.length > 500) throw new Error("种子列表最多支持 500 个整数");
            node.config.seedList = parsedSeeds.length > 0 ? Array.from(new Set(parsedSeeds)) : undefined;
          } else if (params.seedList === null || params.seedList === "") {
            node.config.seedList = undefined;
          }
        }
        if ("seedWorkers" in params) {
          const workers = parseOptionalInt(params.seedWorkers, "并发进程数", 1);
          if (workers !== undefined && workers > 32) throw new Error("并发进程数不能超过 32");
          node.config.seedWorkers = workers;
        }
        if (
          params.seedRenderMode === "anomalies_and_median" ||
          params.seedRenderMode === "none" ||
          params.seedRenderMode === "all"
        ) {
          node.config.seedRenderMode = params.seedRenderMode;
        }
        if (typeof params.watchdogEnabled === "boolean") {
          node.config.watchdogEnabled = params.watchdogEnabled;
        }
        if ("watchdogInitialDelaySeconds" in params) {
          const delay = parseOptionalInt(params.watchdogInitialDelaySeconds, "首次巡检时间", 1);
          if (delay !== undefined && delay > 7200) throw new Error("首次巡检时间不能超过 7200 秒");
          node.config.watchdogInitialDelaySeconds = delay;
        }
        if ("watchdogIntervalSeconds" in params) {
          const interval = parseOptionalInt(params.watchdogIntervalSeconds, "后续巡检间隔", 0);
          if (interval !== undefined && interval > 7200) throw new Error("后续巡检间隔不能超过 7200 秒");
          node.config.watchdogIntervalSeconds = interval;
        }
        if (params.watchdogOnStall === "kill_and_feedback" || params.watchdogOnStall === "warn_only") {
          node.config.watchdogOnStall = params.watchdogOnStall;
        }
        if ("watchdogConfidenceThreshold" in params) {
          const conf = parseOptionalNumber(params.watchdogConfidenceThreshold, "判定置信度阈值", 0.1);
          if (conf !== undefined && conf > 1) throw new Error("判定置信度阈值不能超过 1");
          node.config.watchdogConfidenceThreshold = conf;
        }
        if ("watchdogNodeId" in params) {
          if (typeof params.watchdogNodeId === "string" && params.watchdogNodeId.trim()) {
            const targetId = params.watchdogNodeId.trim();
            if (!graph.nodes.some((n) => n.id === targetId && n.type.startsWith("agent."))) {
              throw new Error("指定的监察员节点不存在或不是 Agent 节点");
            }
            node.config.watchdogNodeId = targetId;
          } else {
            node.config.watchdogNodeId = undefined;
          }
        }
      }

      if (node.type === "check.shell") {
        if (typeof params.checkCommand === "string") {
          if (!params.checkCommand.trim()) throw new Error("请输入门禁检查命令");
          node.config.checkCommand = params.checkCommand.trim();
        }
        if (typeof params.condaEnv === "string") {
          node.config.condaEnv = params.condaEnv.trim() || undefined;
        }
        if ("timeoutSeconds" in params) {
          node.config.timeoutSeconds = parseOptionalInt(params.timeoutSeconds, "命令超时时间", 1);
        }
        if (params.failMode === "retry_or_route" || params.failMode === "hard_fail") {
          node.config.failMode = params.failMode;
        }
        if ("maxReviewRetries" in params) {
          node.config.maxReviewRetries = parseOptionalInt(params.maxReviewRetries, "最大打回次数", 0);
        }
      }

      if (node.type === "control.human_gate") {
        if (typeof params.approvalPrompt === "string") {
          node.config.approvalPrompt = params.approvalPrompt.trim() || undefined;
        }
        if (Array.isArray(params.checklist)) {
          node.config.checklist = params.checklist
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 20);
        }
        if (typeof params.allowReject === "boolean") {
          node.config.allowReject = params.allowReject;
        }
      }

      if (node.type === "control.router") {
        if (params.routingMode === "first_match" || params.routingMode === "all_matches") {
          node.config.routingMode = params.routingMode;
        }
        if (params.unmatchedBehavior === "block" || params.unmatchedBehavior === "complete") {
          node.config.unmatchedBehavior = params.unmatchedBehavior;
        }
      }

      if (node.type === "control.join") {
        if (params.joinStrategy === "all" || params.joinStrategy === "any") {
          node.config.joinStrategy = params.joinStrategy;
        }
      }

      if (node.type === "control.loop_gate") {
        if (typeof params.passExpression === "string") {
          node.config.passExpression = params.passExpression.trim() || undefined;
        }
        if (typeof params.primaryMetric === "string") {
          node.config.primaryMetric = params.primaryMetric.trim() || undefined;
        }
        if (params.metricDirection === "minimize" || params.metricDirection === "maximize") {
          node.config.metricDirection = params.metricDirection;
        } else if (params.metricDirection === "" || params.metricDirection === null) {
          node.config.metricDirection = undefined;
        }
        if ("maxIterations" in params && params.maxIterations !== undefined) {
          const maxIter = parseOptionalInt(params.maxIterations, "最大迭代次数", 1);
          if (maxIter === undefined) throw new Error("请输入最大迭代次数");
          node.config.maxIterations = maxIter;
        }
        if ("patience" in params) {
          node.config.patience = parseOptionalInt(params.patience, "早停耐心轮数", 1);
        }
        if ("minImprovementRatio" in params) {
          node.config.minImprovementRatio = parseOptionalNumber(params.minImprovementRatio, "最小改善比例", 0);
        }
      }

      result = { nodeId: node.id };
      break;
    }

    case "setEntry":
      if (!node) throw new Error("请选择一个执行节点作为入口");
      graph.entryNodeId = node.id;
      result = { nodeId: node.id };
      break;

    case "removeNode":
      if (!node) throw new Error("节点已移除");
      if (node.id === graph.entryNodeId) throw new Error("请先把其他节点设为入口");
      graph.nodes = graph.nodes.filter((n) => n !== node);
      graph.edges = graph.edges.filter((e) => e.source !== node.id && e.target !== node.id);
      for (const sim of graph.nodes) {
        if (sim.type === "sim.mujoco" && sim.config.watchdogNodeId === node.id) delete sim.config.watchdogNodeId;
      }
      break;

    case "connect": {
      const from = graph.nodes.find((n) => n.id === params.source);
      const to = graph.nodes.find((n) => n.id === params.target);
      if (!from || !to) throw new Error("请选择两个执行节点连接");
      if (from.id === to.id) throw new Error("不能将节点连接到自身");
      const kind = EdgeKindSchema.parse(params.kind ?? "forward");
      const port = inferEdgePort(from, kind);
      const condition = typeof params.condition === "string" && params.condition.trim() ? params.condition.trim() : undefined;
      const label = typeof params.label === "string" && params.label.trim() ? params.label.trim() : defaultEdgeLabel(kind);
      const edge = WorkflowEdgeSchema.parse({
        id: `edge_${randomUUID()}`,
        kind,
        source: from.id,
        target: to.id,
        sourcePort: port,
        targetPort: port,
        condition,
        breakpoint: typeof params.breakpoint === "boolean" ? params.breakpoint : false,
        isFeedbackEdge: kind === "iteration_feedback" ? true : undefined,
        label,
      });
      if (graph.edges.some((e) => e.source === from.id && e.target === to.id && e.kind === edge.kind && e.condition === edge.condition)) {
        throw new Error("已存在相同的连线");
      }
      graph.edges.push(edge);
      result = { edgeId: edge.id };
      break;
    }

    case "editEdge": {
      const edge = graph.edges.find((e) => e.id === params.edgeId);
      if (!edge) throw new Error("找不到该连线");
      const from = graph.nodes.find((n) => n.id === edge.source);
      const nextKind = params.kind !== undefined ? EdgeKindSchema.parse(params.kind) : edge.kind;
      const nextCondition =
        typeof params.condition === "string"
          ? params.condition.trim() || undefined
          : edge.condition;
      if (
        graph.edges.some(
          (other) =>
            other.id !== edge.id &&
            other.source === edge.source &&
            other.target === edge.target &&
            other.kind === nextKind &&
            other.condition === nextCondition,
        )
      ) {
        throw new Error("已存在相同的连线");
      }
      edge.kind = nextKind;
      edge.isFeedbackEdge = nextKind === "iteration_feedback" ? true : undefined;
      if (from) {
        const port = inferEdgePort(from, nextKind);
        edge.sourcePort = port;
        edge.targetPort = port;
      }
      if (typeof params.label === "string") {
        edge.label = params.label.trim() || defaultEdgeLabel(nextKind);
      }
      edge.condition = nextCondition;
      if (typeof params.breakpoint === "boolean") {
        edge.breakpoint = params.breakpoint;
      }
      result = { edgeId: edge.id };
      break;
    }

    case "removeEdge":
      if (!graph.edges.some((e) => e.id === params.edgeId)) throw new Error("连线已移除");
      graph.edges = graph.edges.filter((e) => e.id !== params.edgeId);
      break;

    default:
      throw new Error("未知的画布操作");
  }

  // Allow deleting legacy connections one at a time. Starting the workflow validates the full graph.
  const validation = validateWorkflowGraph(graph, {
    allowLegacyCompanionPlacements: params.action === "removeEdge" || params.action === "removeNode",
  });
  if (!validation.ok) throw new Error(validation.errors.join("\n"));
  return result;
}
