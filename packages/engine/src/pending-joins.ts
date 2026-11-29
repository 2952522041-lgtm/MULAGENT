import type { NodeExecutionRow, SimFlowStore, WorkflowRunRow } from "@simflow/db";
import type { HandoffEnvelope, WorkflowGraphSpec, WorkflowNodeSpec } from "@simflow/protocol";

interface JoinBatch {
  key: string;
  node: WorkflowNodeSpec;
  edgeId: string;
  iteration: number;
  review: number;
  envelopes: HandoffEnvelope[];
}

// An all-join can close once no active predecessor or upstream join can still send it an envelope.
export function readyPendingJoins(store: SimFlowStore, run: WorkflowRunRow, active: NodeExecutionRow[]): JoinBatch[] {
  const slots = store.pendingJoinSlots(run.id, run.generation);
  if (!slots.length) return [];
  const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
  const batches = new Map<string, Omit<JoinBatch, "key">>();
  for (const slot of slots) {
    const match = /^gen:\d+:iter:(\d+):rev:(\d+):join:(.+)$/.exec(slot.join_key);
    const node = graph.nodes.find(n => n.id === match?.[3]);
    if (!match || !node) continue;
    const batch = batches.get(slot.join_key) ?? { node, edgeId: slot.source_edge_id, iteration: Number(match[1]), review: Number(match[2]), envelopes: [] };
    batch.envelopes.push(JSON.parse(slot.envelope_json));
    batches.set(slot.join_key, batch);
  }
  const downstream = new Set<string>();
  const pendingBreakpoints = store.listPendingDecisions(run.id).filter(d => d.kind === "breakpoint").map(d => JSON.parse(d.payload_json));
  const sources = [...batches.values()].map(b => ({ nodeId: b.node.id, iteration: b.iteration, review: b.review }));
  for (const e of active) sources.push({ nodeId: e.node_id, iteration: e.iteration, review: e.review_attempt });
  for (const p of pendingBreakpoints) {
    if (p.generation !== run.generation) continue;
    sources.push({ nodeId: p.targetNodeId, iteration: p.targetIteration, review: p.targetReviewAttempt });
    downstream.add(`${p.targetIteration}:${p.targetNodeId}`);
  }
  for (const batch of sources) {
    const seen = new Set([batch.nodeId]);
    const stack = [batch.nodeId];
    while (stack.length) {
      const id = stack.pop()!;
      for (const edge of graph.edges) {
        if (edge.kind !== "forward" || edge.source !== id || seen.has(edge.target)) continue;
        seen.add(edge.target);
        stack.push(edge.target);
        downstream.add(`${batch.iteration}:${edge.target}`);
      }
    }
  }
  const ready: JoinBatch[] = [];
  for (const [key, batch] of batches) {
    if (downstream.has(`${batch.iteration}:${batch.node.id}`)) continue;
    ready.push({ ...batch, key });
  }
  return ready;
}
