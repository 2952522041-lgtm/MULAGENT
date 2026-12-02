import type { WorkspaceDetails } from "@simflow/protocol";

export const candidateNodeId = "candidate";
export type SwarmLinkKind = "dispatch" | "dependency" | "review" | "integration";
type Link = { source: string; target: string; kind: SwarmLinkKind };

export function layoutSwarm({ workspace, tasks }: WorkspaceDetails) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const depth = new Map<string, number>([[workspace.leadTaskId, 0]]);
  const layers = new Map<number, string[]>();
  const edges: Link[] = [];
  const visiting = new Set<string>();
  function level(id: string): number {
    const known = depth.get(id);
    if (known !== undefined) return known;
    const task = byId.get(id);
    if (!task || visiting.has(id)) return 0;
    visiting.add(id);
    const upstream = [...task.brief.dependencies, ...(task.parentId ? [task.parentId] : [])];
    const result = 1 + Math.max(0, ...upstream.map(level));
    visiting.delete(id);
    depth.set(id, result);
    return result;
  }
  for (const task of [...tasks].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    const column = level(task.id);
    const layer = layers.get(column) ?? [];
    layer.push(task.id);
    layers.set(column, layer);
    if (task.parentId && byId.has(task.parentId)) edges.push({ source: task.parentId, target: task.id, kind: "dispatch" });
    for (const id of task.brief.dependencies) {
      if (byId.has(id)) edges.push({ source: id, target: task.id, kind: "dependency" });
    }
    if (workspace.candidate?.reviewTaskId === task.id && task.reviewOf === workspace.candidate.sha) {
      edges.push({ source: task.id, target: candidateNodeId, kind: "review" });
    } else if (task.reviewOf) {
      const upstream = tasks.find(other => other.id !== task.id && other.commitSha === task.reviewOf);
      if (upstream) edges.push({ source: upstream.id, target: task.id, kind: "review" });
    }
  }
  if (workspace.candidate) {
    for (const source of [workspace.leadTaskId, ...Object.keys(workspace.candidate.workerCommits)]) {
      if (byId.has(source)) edges.push({ source, target: candidateNodeId, kind: "integration" });
    }
  }
  layers.set(Math.max(0, ...layers.keys()) + 1, [candidateNodeId]);
  const positions = new Map<string, { x: number; y: number }>();
  for (const [column, ids] of layers) {
    ids.forEach((id, row) => positions.set(id, { x: column * 294, y: (row - (ids.length - 1) / 2) * 181 }));
  }
  return { positions, edges };
}
