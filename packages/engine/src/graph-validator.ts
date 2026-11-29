import { isCompanionRole, WorkflowGraphSchema, type WorkflowGraphSpec } from "@simflow/protocol";
import { validateConditionSyntax } from "./safe-eval.js";

export interface GraphValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * Validates workflow graph before starting a run (§5.1):
 * 1. Zod schema compliance
 * 2. Entry node exists & all edge source/target exist
 * 3. Typed port compatibility (`sourcePort === targetPort`)
 * 4. Valid safe-AST conditions on edges & loop gates
 * 5. Removing restricted feedback edges (`review_retry`, `iteration_feedback`) MUST leave a strictly acyclic DAG!
 */
export function validateWorkflowGraph(
  raw: WorkflowGraphSpec,
  { allowLegacyCompanionPlacements = false } = {},
): GraphValidationResult {
  const errors: string[] = [];
  const parsed = WorkflowGraphSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  }
  const graph = parsed.data;
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

  if (nodeMap.size !== graph.nodes.length) errors.push("节点 ID 必须唯一");
  if (new Set(graph.edges.map((edge) => edge.id)).size !== graph.edges.length) errors.push("连线 ID 必须唯一");
  const entry = nodeMap.get(graph.entryNodeId);
  if (!entry) {
    errors.push(`Entry node "${graph.entryNodeId}" does not exist in nodes.`);
  } else if (!allowLegacyCompanionPlacements && isCompanionRole(entry.role)) {
    errors.push("答疑助手和仿真监察员独立于执行流，不能作为入口节点");
  }

  for (const node of graph.nodes) {
    if (node.role === "advisor" && !node.type.startsWith("agent.")) errors.push("答疑助手需要 Agent CLI");
    if (node.role === "watchdog" && !node.type.startsWith("agent.")) errors.push("仿真监察员需要 Agent CLI");
    if (node.config.passExpression) {
      const check = validateConditionSyntax(node.config.passExpression);
      if (!check.ok) {
        errors.push(`Node "${node.id}" passExpression invalid: ${check.error}`);
      }
    }
  }

  // Validate edges & build forward-only adjacency list for DAG cycle detection
  const forwardAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const n of graph.nodes) {
    forwardAdj.set(n.id, []);
    inDegree.set(n.id, 0);
  }

  for (const edge of graph.edges) {
    const source = nodeMap.get(edge.source);
    const target = nodeMap.get(edge.target);
    if (!source) errors.push(`Edge "${edge.id}" source "${edge.source}" not found.`);
    if (!target) errors.push(`Edge "${edge.id}" target "${edge.target}" not found.`);
    if (!allowLegacyCompanionPlacements && source && target && (isCompanionRole(source.role) || isCompanionRole(target.role))) {
      errors.push(`连线「${source.label} → ${target.label}」包含旁置节点。请移除该执行连线，仿真监察员可在仿真节点属性中绑定。`);
    }
    if (edge.sourcePort !== edge.targetPort) {
      errors.push(
        `Edge "${edge.id}" port type mismatch: ${edge.sourcePort} -> ${edge.targetPort}`
      );
    }
    if (edge.condition) {
      const check = validateConditionSyntax(edge.condition);
      if (!check.ok) {
        errors.push(`Edge "${edge.id}" condition invalid: ${check.error}`);
      }
    }
    if (edge.kind === "forward" && source && target) {
      forwardAdj.get(edge.source)!.push(edge.target);
      inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    }
  }

  // Kahn's algorithm on forward-only subgraph
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const nxt of forwardAdj.get(cur) ?? []) {
      const d = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, d);
      if (d === 0) queue.push(nxt);
    }
  }
  if (visited < graph.nodes.length) {
    errors.push(
      "Forward-only subgraph contains an undeclared cycle. Mark feedback cycles explicitly as kind='review_retry' or kind='iteration_feedback'."
    );
  }

  // Detect parallel fan-out branches converging into a non-join node (Diamond topology check, OPT-04)
  if (visited === graph.nodes.length) {
    const forwardEdgesBySource = new Map<string, typeof graph.edges>();
    const forwardEdgesByTarget = new Map<string, typeof graph.edges>();
    for (const edge of graph.edges) {
      if (edge.kind !== "forward") continue;
      if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
      (forwardEdgesBySource.get(edge.source) ?? (() => { const arr: typeof graph.edges = []; forwardEdgesBySource.set(edge.source, arr); return arr; })()).push(edge);
      (forwardEdgesByTarget.get(edge.target) ?? (() => { const arr: typeof graph.edges = []; forwardEdgesByTarget.set(edge.target, arr); return arr; })()).push(edge);
    }

    const reachableFromNode = (startId: string): Set<string> => {
      const seen = new Set<string>([startId]);
      const stack = [startId];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (nodeMap.get(cur)?.type === "control.join") continue;
        for (const nxt of forwardAdj.get(cur) ?? []) {
          if (!seen.has(nxt)) {
            seen.add(nxt);
            stack.push(nxt);
          }
        }
      }
      return seen;
    };

    const areMutuallyExclusiveConditions = (c1?: string, c2?: string): boolean => {
      if (!c1 || !c2) return false;
      const n1 = c1.replace(/\s+/g, "");
      const n2 = c2.replace(/\s+/g, "");
      return (
        (n1.includes("==true") && n2.includes("==false") && n1.replace("==true", "") === n2.replace("==false", "")) ||
        (n1.includes("==false") && n2.includes("==true") && n1.replace("==false", "") === n2.replace("==true", ""))
      );
    };

    const flaggedTargets = new Set<string>();
    for (const [sourceId, outEdges] of forwardEdgesBySource.entries()) {
      if (outEdges.length < 2) continue;
      const sourceNode = nodeMap.get(sourceId);
      if (!sourceNode) continue;
      // first_match routers only ever fire a single outgoing branch
      if (sourceNode.type === "control.router" && (sourceNode.config.routingMode ?? "first_match") === "first_match") {
        continue;
      }
      for (let i = 0; i < outEdges.length; i++) {
        for (let j = i + 1; j < outEdges.length; j++) {
          const e1 = outEdges[i]!;
          const e2 = outEdges[j]!;
          if (areMutuallyExclusiveConditions(e1.condition, e2.condition)) continue;
          const r1 = reachableFromNode(e1.target);
          const r2 = reachableFromNode(e2.target);
          for (const candidateId of r1) {
            if (!r2.has(candidateId) || flaggedTargets.has(candidateId)) continue;
            const targetNode = nodeMap.get(candidateId);
            if (!targetNode || targetNode.type === "control.join") continue;
            const incoming = forwardEdgesByTarget.get(candidateId) ?? [];
            if (incoming.length >= 2) {
              // Ensure the two branches actually enter candidateId via distinct incoming edges
              const fromBranch1 = incoming.some((inc) => inc.source === sourceId ? inc.id === e1.id : r1.has(inc.source));
              const fromBranch2 = incoming.some((inc) => inc.source === sourceId ? inc.id === e2.id : r2.has(inc.source));
              if (fromBranch1 && fromBranch2) {
                flaggedTargets.add(candidateId);
                errors.push(
                  `并行分支汇入普通节点「${targetNode.label}」，请先插入汇合节点（control.join）归并后再连接下游，避免重复触发。`,
                );
              }
            }
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
