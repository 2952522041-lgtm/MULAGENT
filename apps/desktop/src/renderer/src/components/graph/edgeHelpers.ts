import { isCompanionRole, type EdgeKind, type WorkflowEdgeSpec, type WorkflowNodeSpec } from "@simflow/protocol";

/**
 * Checks whether adding a forward edge `sourceId -> targetId` would introduce a cycle
 * into the forward-only subgraph (which the workflow validator rejects).
 */
export function wouldCreateForwardCycle(
  edges: WorkflowEdgeSpec[],
  sourceId: string,
  targetId: string,
): boolean {
  if (!sourceId || !targetId) return false;
  if (sourceId === targetId) return true;
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== "forward") continue;
    const list = adj.get(edge.source) ?? [];
    list.push(edge.target);
    adj.set(edge.source, list);
  }
  const visited = new Set<string>([targetId]);
  const queue: string[] = [targetId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (next === sourceId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

export interface SmartEdgeDefaults {
  kind: EdgeKind;
  label?: string;
  condition?: string;
  isAutoBackward: boolean;
  notice?: string;
}

/**
 * Infers sensible edge kind, label, and safe-AST condition when connecting two nodes,
 * automatically choosing `review_retry` or `iteration_feedback` for backward loops so
 * dragging upstream never fails with an undeclared forward-cycle error.
 */
export function inferSmartEdgeDefaults(
  nodes: WorkflowNodeSpec[],
  edges: WorkflowEdgeSpec[],
  sourceId: string,
  targetId: string,
): SmartEdgeDefaults {
  const source = nodes.find((n) => n.id === sourceId);
  const target = nodes.find((n) => n.id === targetId);
  const backward = wouldCreateForwardCycle(edges, sourceId, targetId);

  if (backward) {
    if (source?.role === "reviewer") {
      if (target?.role === "architect") {
        return {
          kind: "iteration_feedback",
          label: "审查回流",
          condition: "review.approved == false",
          isAutoBackward: true,
          notice: "检测到回连上游架构师，已自动设为「下一轮迭代」并预填打回条件。",
        };
      }
      return {
        kind: "review_retry",
        label: "打回修改",
        condition: "review.approved == false",
        isAutoBackward: true,
        notice: "检测到回连上游节点，已自动设为「审查打回」并预填打回条件。",
      };
    }
    if (source?.type === "check.shell") {
      return {
        kind: "review_retry",
        label: "检查打回",
        condition: "check.passed == false",
        isAutoBackward: true,
        notice: "检测到回连上游节点，已自动设为「审查打回」并预填失败条件。",
      };
    }
    if (source?.type === "control.human_gate") {
      return {
        kind: "review_retry",
        label: "审批打回",
        condition: "human.approved == false",
        isAutoBackward: true,
        notice: "检测到回连上游节点，已自动设为「审查打回」并预填打回条件。",
      };
    }
    if (source?.type === "control.loop_gate") {
      return {
        kind: "iteration_feedback",
        label: "↻ 误差回流",
        condition: "gate.passed == false",
        isAutoBackward: true,
        notice: "检测到回连上游节点，已自动设为「下一轮迭代」并预填未达标条件。",
      };
    }
    return {
      kind: "iteration_feedback",
      label: "↻ 下一轮迭代",
      isAutoBackward: true,
      notice: "检测到回连上游节点，已自动切换为「下一轮迭代」以避免前向环路。",
    };
  }

  if (source?.role === "reviewer") {
    return {
      kind: "forward",
      label: "审查通过",
      condition: "review.approved == true",
      isAutoBackward: false,
    };
  }
  if (source?.type === "control.loop_gate") {
    return {
      kind: "forward",
      label: "达标放行",
      condition: "gate.passed == true",
      isAutoBackward: false,
    };
  }
  if (source?.type === "control.human_gate") {
    return {
      kind: "forward",
      label: "审批通过",
      condition: "human.approved == true",
      isAutoBackward: false,
    };
  }
  if (source?.type === "check.shell") {
    return {
      kind: "forward",
      label: "检查通过",
      condition: "check.passed == true",
      isAutoBackward: false,
    };
  }

  return { kind: "forward", isAutoBackward: false };
}

export interface ReviewerBranchWarning {
  nodeId: string;
  nodeLabel: string;
  message: string;
}

export function findReviewerEdgeWarnings(
  nodes: WorkflowNodeSpec[],
  edges: WorkflowEdgeSpec[],
): ReviewerBranchWarning[] {
  const warnings: ReviewerBranchWarning[] = [];
  for (const node of nodes) {
    if (node.role !== "reviewer") continue;
    const out = edges.filter((e) => e.source === node.id);
    if (out.length === 0) continue;
    const hasUnconditioned = out.some((e) => !e.condition?.trim());
    if (hasUnconditioned) continue;
    const norm = (c?: string) => (c ?? "").replace(/\s+/g, "");
    const hasApprove = out.some((e) => norm(e.condition).includes("review.approved==true"));
    const hasReject = out.some((e) => norm(e.condition).includes("review.approved==false"));
    if (!hasApprove) {
      warnings.push({
        nodeId: node.id,
        nodeLabel: node.label,
        message: "缺少「review.approved == true」通过出边，审查通过时将因无匹配下游而报错。",
      });
    } else if (!hasReject) {
      warnings.push({
        nodeId: node.id,
        nodeLabel: node.label,
        message: "缺少「review.approved == false」打回出边，审查不通过时无法回退修复。",
      });
    }
  }
  return warnings;
}

export function findBoundSimNodesForWatchdog(
  nodes: WorkflowNodeSpec[],
  watchdogId: string,
): WorkflowNodeSpec[] {
  const defaultWatchdogId = nodes.find((n) => n.role === "watchdog" && n.type.startsWith("agent."))?.id;
  return nodes.filter((n) => {
    if (n.type !== "sim.mujoco" || n.config.watchdogEnabled === false) return false;
    if (n.config.watchdogNodeId) return n.config.watchdogNodeId === watchdogId;
    return watchdogId === defaultWatchdogId;
  });
}

// ---------------------------------------------------------------------------
// Card Geometry, Auto-Deoverlapping Layout & Obstacle-Avoiding Edge Routing
// ---------------------------------------------------------------------------

export const CARD_DEFAULT_WIDTH = 286;
const LAYOUT_TOP_Y = 30;
const LAYOUT_PIPELINE_CENTER_X = 393;
const LAYOUT_HORIZONTAL_GAP = 134;
const LAYOUT_VERTICAL_GAP = 86;
const LAYOUT_COMPANION_GAP = 84;

export interface NodeDimensions {
  width: number;
  height: number;
}

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  centerX: number;
  centerY: number;
  isCompanion: boolean;
}

export function estimateNodeSize(node: WorkflowNodeSpec): NodeDimensions {
  const width = CARD_DEFAULT_WIDTH;
  if (node.type.startsWith("agent.")) {
    if (node.role === "watchdog") return { width, height: 372 };
    if (node.role === "reviewer") return { width, height: 352 };
    return { width, height: 326 };
  }
  if (node.type === "sim.mujoco") {
    return { width, height: node.config.seedMode === "multi" ? 356 : 326 };
  }
  if (node.type === "check.shell") return { width, height: 284 };
  if (node.type === "control.human_gate") return { width, height: 256 };
  if (node.type === "control.router") return { width, height: 244 };
  if (node.type === "control.loop_gate") return { width, height: 220 };
  if (node.type === "control.join") return { width, height: 164 };
  return { width, height: 280 };
}

export function buildNodeBoxes(
  nodes: WorkflowNodeSpec[],
  measuredMap?: ReadonlyMap<string, NodeDimensions>,
  livePositions?: ReadonlyMap<string, { x: number; y: number }>,
): Map<string, NodeBox> {
  const boxes = new Map<string, NodeBox>();
  for (const node of nodes) {
    const est = estimateNodeSize(node);
    const measured = measuredMap?.get(node.id);
    const width = measured?.width && measured.width > 120 ? measured.width : est.width;
    const height = measured?.height && measured.height > 80 ? measured.height : est.height;
    const pos = livePositions?.get(node.id) ?? node.position;
    const x = pos.x;
    const y = pos.y;
    boxes.set(node.id, {
      id: node.id,
      x,
      y,
      width,
      height,
      left: x,
      right: x + width,
      top: y,
      bottom: y + height,
      centerX: x + width / 2,
      centerY: y + height / 2,
      isCompanion: isCompanionRole(node.role),
    });
  }
  return boxes;
}

/**
 * Detects whether a graph has overlapping or cramped cards (e.g. legacy runs created
 * before card heights grew to ~325px) that cause connecting wires to fold underneath cards.
 */
export function hasOverlappingCards(
  nodes: WorkflowNodeSpec[],
  edges: WorkflowEdgeSpec[],
  measuredMap?: ReadonlyMap<string, NodeDimensions>,
): boolean {
  const boxes = Array.from(buildNodeBoxes(nodes, measuredMap).values());
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > 14 && overlapY > 14) {
        return true;
      }
    }
  }

  // Also check if a forward edge (not paired with a horizontal review_retry) targets a card
  // whose top is higher than the source card's bottom + minimum clearance.
  const boxMap = new Map(boxes.map((b) => [b.id, b]));
  for (const edge of edges) {
    if (edge.kind !== "forward") continue;
    const s = boxMap.get(edge.source);
    const t = boxMap.get(edge.target);
    if (!s || !t) continue;
    const isPeerPair = edges.some(
      (other) => other.source === edge.target && other.target === edge.source && other.kind === "review_retry",
    );
    if (!isPeerPair && t.top < s.bottom + 16 && Math.abs(s.centerX - t.centerX) < s.width) {
      return true;
    }
  }
  return false;
}

/**
 * Computes a domain-aware, overlap-free layout for the workflow graph:
 * - Forward execution pipeline flows Top-to-Bottom with generous vertical corridors for labels.
 * - Review-retry peer pairs (e.g. `lead_dev <-> reviewer`) sit side-by-side on the same row
 *   with a wide horizontal gap for parallel upper/lower handoff & retry lanes.
 * - Companion nodes (`advisor`, `watchdog`) are aligned in a dedicated right-hand column.
 */
export function computeCleanGraphLayout(
  nodes: WorkflowNodeSpec[],
  edges: WorkflowEdgeSpec[],
  measuredMap?: ReadonlyMap<string, NodeDimensions>,
): Array<{ nodeId: string; x: number; y: number }> {
  if (nodes.length === 0) return [];
  const boxes = buildNodeBoxes(nodes, measuredMap);
  const execNodes = nodes.filter((n) => !isCompanionRole(n.role));
  const companionNodes = nodes.filter((n) => isCompanionRole(n.role));

  // Identify bidirectional review-retry peer pairs (A -> B forward && B -> A review_retry)
  const peerRightOf = new Map<string, string>();
  const peerLeftOf = new Map<string, string>();
  for (const edge of edges) {
    if (edge.kind !== "forward") continue;
    const hasRetryBack = edges.some(
      (other) => other.source === edge.target && other.target === edge.source && other.kind === "review_retry",
    );
    if (hasRetryBack && !peerRightOf.has(edge.source) && !peerLeftOf.has(edge.target)) {
      peerRightOf.set(edge.source, edge.target);
      peerLeftOf.set(edge.target, edge.source);
    }
  }

  // Assign topological rows to execution nodes
  const rowMap = new Map<string, number>();
  for (const n of execNodes) rowMap.set(n.id, 0);

  const forwardEdges = edges.filter((e) => e.kind === "forward");
  const maxPasses = Math.max(execNodes.length * 2, 4);
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    for (const edge of forwardEdges) {
      if (!rowMap.has(edge.source) || !rowMap.has(edge.target)) continue;
      const srcRow = rowMap.get(edge.source)!;
      const isHorizontalPeer = peerRightOf.get(edge.source) === edge.target;
      const desiredRow = isHorizontalPeer ? srcRow : srcRow + 1;
      if (desiredRow > rowMap.get(edge.target)! && desiredRow <= execNodes.length) {
        rowMap.set(edge.target, desiredRow);
        changed = true;
      }
    }
    // Keep horizontal peer pairs synchronized on the same row
    for (const [leftId, rightId] of peerRightOf.entries()) {
      const r = Math.max(rowMap.get(leftId) ?? 0, rowMap.get(rightId) ?? 0);
      if (rowMap.get(leftId) !== r) {
        rowMap.set(leftId, r);
        changed = true;
      }
      if (rowMap.get(rightId) !== r) {
        rowMap.set(rightId, r);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Group execution nodes by row index
  const rowGroups = new Map<number, WorkflowNodeSpec[]>();
  for (const node of execNodes) {
    const r = rowMap.get(node.id) ?? 0;
    const list = rowGroups.get(r) ?? [];
    list.push(node);
    rowGroups.set(r, list);
  }

  const sortedRowKeys = Array.from(rowGroups.keys()).sort((a, b) => a - b);
  const result = new Map<string, { x: number; y: number }>();

  let currentY = LAYOUT_TOP_Y;
  let maxExecRight = LAYOUT_PIPELINE_CENTER_X + CARD_DEFAULT_WIDTH / 2;

  for (const rowKey of sortedRowKeys) {
    const group = rowGroups.get(rowKey)!;
    // Order nodes in the row: keep peerLeft immediately before peerRight, otherwise sort by existing X
    group.sort((a, b) => {
      if (peerRightOf.get(a.id) === b.id) return -1;
      if (peerRightOf.get(b.id) === a.id) return 1;
      return a.position.x - b.position.x;
    });

    const widths = group.map((n) => boxes.get(n.id)?.width ?? CARD_DEFAULT_WIDTH);
    const heights = group.map((n) => boxes.get(n.id)?.height ?? 326);
    const totalWidth =
      widths.reduce((acc, w) => acc + w, 0) + Math.max(0, group.length - 1) * LAYOUT_HORIZONTAL_GAP;
    let cursorX = Math.max(40, Math.round(LAYOUT_PIPELINE_CENTER_X - totalWidth / 2));

    for (let i = 0; i < group.length; i++) {
      const node = group[i]!;
      const w = widths[i]!;
      result.set(node.id, { x: cursorX, y: Math.round(currentY) });
      maxExecRight = Math.max(maxExecRight, cursorX + w);
      cursorX += w + LAYOUT_HORIZONTAL_GAP;
    }

    const rowHeight = Math.max(...heights, 220);
    currentY += rowHeight + LAYOUT_VERTICAL_GAP;
  }

  // Place companion nodes in a dedicated column on the right
  const companionX = Math.round(maxExecRight + LAYOUT_COMPANION_GAP);
  let companionY = LAYOUT_TOP_Y;
  const sortedCompanions = [...companionNodes].sort((a, b) => {
    if (a.role === "advisor" && b.role !== "advisor") return -1;
    if (b.role === "advisor" && a.role !== "advisor") return 1;
    return a.position.y - b.position.y;
  });

  for (const comp of sortedCompanions) {
    const h = boxes.get(comp.id)?.height ?? 330;
    result.set(comp.id, { x: companionX, y: Math.round(companionY) });
    companionY += h + LAYOUT_VERTICAL_GAP;
  }

  return nodes.map((n) => {
    const pos = result.get(n.id) ?? n.position;
    return { nodeId: n.id, x: pos.x, y: pos.y };
  });
}

export interface PlannedEdgeRoute {
  edgeId: string;
  sourceHandle?: string;
  targetHandle?: string;
  mode: "corridor" | "horizontal" | "vertical";
  corridorSide?: "left" | "right";
  laneIndex: number;
  laneCount: number;
  labelOffsetY: number;
}

function verticalRangesOverlap(aTop: number, aBottom: number, bTop: number, bBottom: number, pad = 0): boolean {
  return Math.min(aBottom, bBottom) - Math.max(aTop, bTop) > -pad;
}

/**
 * Jointly plans handles and routing lanes for all edges in the graph so that:
 * 1. Side-by-side bidirectional pairs (e.g. `lead_dev <-> reviewer`) split into dedicated
 *    upper (`36%`) and lower (`66%`) horizontal lanes without crossing or passing behind cards.
 * 2. Upward feedback & retry loops route via dedicated outer vertical corridors (`left` or `right`)
 *    with non-overlapping lane offsets sorted by vertical span.
 * 3. Multi-branch downward fan-out / fan-in edges distribute across left/center/right ports.
 */
export function planGraphEdges(
  nodes: WorkflowNodeSpec[],
  edges: WorkflowEdgeSpec[],
  measuredMap?: ReadonlyMap<string, NodeDimensions>,
  livePositions?: ReadonlyMap<string, { x: number; y: number }>,
): Map<string, PlannedEdgeRoute> {
  const boxes = buildNodeBoxes(nodes, measuredMap, livePositions);
  const plans = new Map<string, PlannedEdgeRoute>();

  const corridorEdges: Array<{ edge: WorkflowEdgeSpec; side: "left" | "right"; spanY: number }> = [];
  const horizontalPairGroups = new Map<string, WorkflowEdgeSpec[]>();
  const verticalEdges: WorkflowEdgeSpec[] = [];

  for (const edge of edges) {
    const s = boxes.get(edge.source);
    const t = boxes.get(edge.target);
    if (!s || !t) {
      plans.set(edge.id, {
        edgeId: edge.id,
        mode: "vertical",
        laneIndex: 0,
        laneCount: 1,
        labelOffsetY: 0,
      });
      continue;
    }

    const isExplicitFeedback = Boolean(edge.isFeedbackEdge || edge.kind === "iteration_feedback");
    const isSideBySide =
      !isExplicitFeedback &&
      verticalRangesOverlap(s.top, s.bottom, t.top, t.bottom, 24) &&
      Math.abs(t.centerX - s.centerX) > 90;

    if (isSideBySide) {
      const pairKey = [edge.source, edge.target].sort().join("::");
      const group = horizontalPairGroups.get(pairKey) ?? [];
      group.push(edge);
      horizontalPairGroups.set(pairKey, group);
      continue;
    }

    // Any upward edge (target significantly higher than source) or explicit feedback loop uses an outer corridor
    const isUpwardLoop = isExplicitFeedback || t.top < s.bottom - 40;
    if (isUpwardLoop) {
      // Choose right corridor only if source has a peer card blocking its left on the same row
      const blockedOnLeftAtSource = Array.from(boxes.values()).some(
        (b) =>
          b.id !== s.id &&
          b.id !== t.id &&
          !b.isCompanion &&
          b.right <= s.left + 24 &&
          verticalRangesOverlap(b.top, b.bottom, s.top, s.bottom, -12),
      );
      const side: "left" | "right" = blockedOnLeftAtSource && !isExplicitFeedback ? "right" : "left";
      corridorEdges.push({
        edge,
        side,
        spanY: Math.abs(s.centerY - t.centerY),
      });
      continue;
    }

    verticalEdges.push(edge);
  }

  // 1. Plan Horizontal Side-by-Side Groups (upper / lower parallel lanes)
  for (const group of horizontalPairGroups.values()) {
    // Sort so left-to-right forward edges take the upper lane (0) and right-to-left retry edges take the lower lane (1)
    const sorted = [...group].sort((a, b) => {
      const sa = boxes.get(a.source)!;
      const ta = boxes.get(a.target)!;
      const sb = boxes.get(b.source)!;
      const tb = boxes.get(b.target)!;
      const aL2R = ta.centerX >= sa.centerX ? 0 : 1;
      const bL2R = tb.centerX >= sb.centerX ? 0 : 1;
      if (aL2R !== bL2R) return aL2R - bL2R;
      if (a.kind !== b.kind) return a.kind === "forward" ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

    for (let idx = 0; idx < sorted.length; idx++) {
      const edge = sorted[idx]!;
      const s = boxes.get(edge.source)!;
      const t = boxes.get(edge.target)!;
      const leftToRight = t.centerX >= s.centerX;

      let sourceHandle: string;
      let targetHandle: string;
      if (sorted.length === 1) {
        sourceHandle = leftToRight ? "right" : "left-out";
        targetHandle = leftToRight ? "left" : "right-in";
      } else if (idx === 0) {
        sourceHandle = leftToRight ? "right-upper" : "left-upper-out";
        targetHandle = leftToRight ? "left-upper" : "right-upper-in";
      } else if (idx === 1) {
        sourceHandle = leftToRight ? "right-lower" : "left-lower-out";
        targetHandle = leftToRight ? "left-lower" : "right-lower-in";
      } else {
        sourceHandle = leftToRight ? "right" : "left-out";
        targetHandle = leftToRight ? "left" : "right-in";
      }

      plans.set(edge.id, {
        edgeId: edge.id,
        sourceHandle,
        targetHandle,
        mode: "horizontal",
        laneIndex: idx,
        laneCount: sorted.length,
        labelOffsetY: 0,
      });
    }
  }

  // 2. Plan Outer Corridor Loop Edges (sorted by vertical span so nested loops never cross)
  for (const side of ["left", "right"] as const) {
    const sideGroup = corridorEdges
      .filter((item) => item.side === side)
      .sort((a, b) => a.spanY - b.spanY || a.edge.id.localeCompare(b.edge.id));

    // Track multiple corridor edges entering the same target node on the same side
    const byTarget = new Map<string, WorkflowEdgeSpec[]>();
    for (const item of sideGroup) {
      const list = byTarget.get(item.edge.target) ?? [];
      list.push(item.edge);
      byTarget.set(item.edge.target, list);
    }

    for (let idx = 0; idx < sideGroup.length; idx++) {
      const { edge } = sideGroup[idx]!;
      const targetSiblings = byTarget.get(edge.target) ?? [edge];
      const targetSiblingIdx = targetSiblings.indexOf(edge);

      let sourceHandle = side === "left" ? "left-out" : "right";
      let targetHandle = side === "left" ? "left" : "right-in";

      if (targetSiblings.length > 1) {
        if (side === "left") {
          targetHandle = targetSiblingIdx === 0 ? "left-lower" : targetSiblingIdx === 1 ? "left-upper" : "left";
        } else {
          targetHandle =
            targetSiblingIdx === 0 ? "right-lower-in" : targetSiblingIdx === 1 ? "right-upper-in" : "right-in";
        }
      }

      plans.set(edge.id, {
        edgeId: edge.id,
        sourceHandle,
        targetHandle,
        mode: "corridor",
        corridorSide: side,
        laneIndex: idx,
        laneCount: sideGroup.length,
        labelOffsetY: sideGroup.length > 1 ? (idx - (sideGroup.length - 1) / 2) * 34 : 0,
      });
    }
  }

  // 3. Plan Downward Vertical / Diagonal Edges (fan-out and fan-in port separation)
  const outBySource = new Map<string, WorkflowEdgeSpec[]>();
  const inByTarget = new Map<string, WorkflowEdgeSpec[]>();
  for (const edge of verticalEdges) {
    const outList = outBySource.get(edge.source) ?? [];
    outList.push(edge);
    outBySource.set(edge.source, outList);

    const inList = inByTarget.get(edge.target) ?? [];
    inList.push(edge);
    inByTarget.set(edge.target, inList);
  }

  for (const list of outBySource.values()) {
    list.sort((a, b) => {
      const ta = boxes.get(a.target)!;
      const tb = boxes.get(b.target)!;
      return ta.centerX - tb.centerX || a.id.localeCompare(b.id);
    });
  }
  for (const list of inByTarget.values()) {
    list.sort((a, b) => {
      const sa = boxes.get(a.source)!;
      const sb = boxes.get(b.source)!;
      return sa.centerX - sb.centerX || a.id.localeCompare(b.id);
    });
  }

  for (const edge of verticalEdges) {
    const s = boxes.get(edge.source)!;
    const t = boxes.get(edge.target)!;
    const outList = outBySource.get(edge.source) ?? [edge];
    const inList = inByTarget.get(edge.target) ?? [edge];
    const outIdx = outList.indexOf(edge);
    const inIdx = inList.indexOf(edge);

    let sourceHandle: string | undefined;
    if (outList.length > 1) {
      if (outIdx === 0 && (t.centerX <= s.centerX + 20 || outList.length === 2)) {
        sourceHandle = "bottom-left";
      } else if (outIdx === outList.length - 1 && (t.centerX >= s.centerX - 20 || outList.length === 2)) {
        sourceHandle = "bottom-right";
      }
    }

    let targetHandle: string | undefined;
    if (inList.length > 1) {
      if (inIdx === 0 && (s.centerX <= t.centerX + 20 || inList.length === 2)) {
        targetHandle = "top-left";
      } else if (inIdx === inList.length - 1 && (s.centerX >= t.centerX - 20 || inList.length === 2)) {
        targetHandle = "top-right";
      }
    }

    const parallelCount = outList.filter((other) => other.target === edge.target).length;
    plans.set(edge.id, {
      edgeId: edge.id,
      sourceHandle,
      targetHandle,
      mode: "vertical",
      laneIndex: outIdx,
      laneCount: Math.max(outList.length, inList.length),
      labelOffsetY: parallelCount > 1 ? (outIdx % 2 === 0 ? -16 : 16) : 0,
    });
  }

  return plans;
}

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Converts an orthogonal/waypoint polyline into an SVG path with smooth quadratic rounded corners.
 */
export function buildRoundedPolylinePath(points: Point2D[], cornerRadius = 22): string {
  // Collapse consecutive near-identical points
  const cleaned: Point2D[] = [];
  for (const pt of points) {
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1.5) {
      cleaned.push(pt);
    }
  }
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return `M ${cleaned[0]!.x} ${cleaned[0]!.y}`;
  if (cleaned.length === 2) {
    return `M ${cleaned[0]!.x} ${cleaned[0]!.y} L ${cleaned[1]!.x} ${cleaned[1]!.y}`;
  }

  let d = `M ${cleaned[0]!.x} ${cleaned[0]!.y}`;
  for (let i = 1; i < cleaned.length - 1; i++) {
    const prev = cleaned[i - 1]!;
    const curr = cleaned[i]!;
    const next = cleaned[i + 1]!;

    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const len1 = Math.hypot(v1x, v1y);

    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len2 = Math.hypot(v2x, v2y);

    if (len1 < 2 || len2 < 2) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }

    const r = Math.min(cornerRadius, len1 * 0.46, len2 * 0.46);
    const startX = curr.x - (v1x / len1) * r;
    const startY = curr.y - (v1y / len1) * r;
    const endX = curr.x + (v2x / len2) * r;
    const endY = curr.y + (v2y / len2) * r;

    d += ` L ${Math.round(startX * 10) / 10} ${Math.round(startY * 10) / 10}`;
    d += ` Q ${Math.round(curr.x * 10) / 10} ${Math.round(curr.y * 10) / 10} ${Math.round(endX * 10) / 10} ${Math.round(endY * 10) / 10}`;
  }

  const last = cleaned[cleaned.length - 1]!;
  d += ` L ${last.x} ${last.y}`;
  return d;
}

function pointInsideBox(x: number, y: number, box: NodeBox, pad = 12): boolean {
  return x >= box.left - pad && x <= box.right + pad && y >= box.top - pad && y <= box.bottom + pad;
}

function cubicBezierPoint(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

function bezierHitsAnyObstacle(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  obstacles: NodeBox[],
  sourceBox?: NodeBox,
  targetBox?: NodeBox,
): NodeBox[] {
  const hit = new Map<string, NodeBox>();
  const samples = 16;
  for (let i = 1; i < samples; i++) {
    const t = i / samples;
    const pt = cubicBezierPoint(p0, p1, p2, p3, t);
    for (const obs of obstacles) {
      if (pointInsideBox(pt.x, pt.y, obs, 12)) {
        hit.set(obs.id, obs);
      }
    }
    // Check interior self-intersection with source or target card
    if (sourceBox && t > 0.22 && pointInsideBox(pt.x, pt.y, sourceBox, 4)) {
      hit.set(sourceBox.id, sourceBox);
    }
    if (targetBox && t < 0.78 && pointInsideBox(pt.x, pt.y, targetBox, 4)) {
      hit.set(targetBox.id, targetBox);
    }
  }
  return Array.from(hit.values());
}

function segmentHitsBox(a: Point2D, b: Point2D, box: NodeBox, pad = 14): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX >= box.left - pad && minX <= box.right + pad && maxY >= box.top - pad && minY <= box.bottom + pad;
}

function nudgeLabelOutsideBoxes(
  labelX: number,
  labelY: number,
  boxes: Iterable<NodeBox>,
): { labelX: number; labelY: number } {
  const halfW = 48;
  const halfH = 16;
  let x = labelX;
  let y = labelY;

  for (const box of boxes) {
    const overlapX = Math.min(x + halfW, box.right + 6) - Math.max(x - halfW, box.left - 6);
    const overlapY = Math.min(y + halfH, box.bottom + 6) - Math.max(y - halfH, box.top - 6);
    if (overlapX > 0 && overlapY > 0) {
      const pushLeft = x - (box.left - halfW - 10);
      const pushRight = box.right + halfW + 10 - x;
      const pushUp = y - (box.top - halfH - 10);
      const pushDown = box.bottom + halfH + 10 - y;
      const minPush = Math.min(pushLeft, pushRight, pushUp, pushDown);
      if (minPush === pushUp) y = box.top - halfH - 10;
      else if (minPush === pushDown) y = box.bottom + halfH + 10;
      else if (minPush === pushLeft) x = box.left - halfW - 10;
      else x = box.right + halfW + 10;
    }
  }
  return { labelX: Math.round(x), labelY: Math.round(y) };
}

export interface SmartEdgePathInput {
  sourceId: string;
  targetId: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  route: PlannedEdgeRoute;
  boxes: ReadonlyMap<string, NodeBox>;
}

export interface SmartEdgePathResult {
  edgePath: string;
  labelX: number;
  labelY: number;
}

/**
 * Computes an obstacle-free SVG path and de-conflicted label coordinate for an edge:
 * - Outer corridor loops route cleanly outside all cards along a rounded vertical channel.
 * - Side-by-side horizontal edges use convex-hull-clamped curves (or detour above/below any obstacle).
 * - Downward edges use convex-hull-clamped curves when clear, or automatically detour around
 *   intermediate cards through open vertical channels when an obstacle is detected.
 */
export function computeSmartEdgePath(input: SmartEdgePathInput): SmartEdgePathResult {
  const { sourceId, targetId, sourceX, sourceY, targetX, targetY, route, boxes } = input;
  const allBoxes = Array.from(boxes.values());
  const otherBoxes = allBoxes.filter((b) => b.id !== sourceId && b.id !== targetId);
  const sourceBox = boxes.get(sourceId);
  const targetBox = boxes.get(targetId);

  // 1. OUTER CORRIDOR LOOP ROUTING
  if (route.mode === "corridor") {
    const side = route.corridorSide ?? "left";
    const minY = Math.min(sourceY, targetY) - 20;
    const maxY = Math.max(sourceY, targetY) + 20;

    if (side === "left") {
      const spanBoxes = allBoxes.filter(
        (b) => verticalRangesOverlap(b.top, b.bottom, minY, maxY, 16) && b.left <= Math.max(sourceX, targetX) + 50,
      );
      const minLeft = Math.min(sourceX, targetX, ...spanBoxes.map((b) => b.left));
      const channelX = Math.round(minLeft - 60 - route.laneIndex * 42);

      // Check if an obstacle card sits directly to the left of source at sourceY
      const blockingAtSource = otherBoxes.filter(
        (b) => b.left < sourceX && b.right > channelX && sourceY >= b.top - 14 && sourceY <= b.bottom + 14,
      );

      let waypoints: Point2D[];
      if (blockingAtSource.length > 0) {
        const escapeY = Math.max(sourceBox?.bottom ?? sourceY, ...blockingAtSource.map((b) => b.bottom)) + 30;
        waypoints = [
          { x: sourceX, y: sourceY },
          { x: sourceX - 20, y: sourceY },
          { x: sourceX - 20, y: escapeY },
          { x: channelX, y: escapeY },
          { x: channelX, y: targetY },
          { x: targetX, y: targetY },
        ];
      } else {
        waypoints = [
          { x: sourceX, y: sourceY },
          { x: channelX, y: sourceY },
          { x: channelX, y: targetY },
          { x: targetX, y: targetY },
        ];
      }

      const edgePath = buildRoundedPolylinePath(waypoints, 22);
      const rawLabelY = (sourceY + targetY) / 2 + route.labelOffsetY;
      const nudged = nudgeLabelOutsideBoxes(channelX, rawLabelY, allBoxes);
      return { edgePath, ...nudged };
    } else {
      // Right corridor (between execution pipeline and right-side companion column, or outside all)
      const execBoxesInSpan = allBoxes.filter(
        (b) => !b.isCompanion && verticalRangesOverlap(b.top, b.bottom, minY, maxY, 16),
      );
      const maxExecRight = Math.max(sourceX, targetX, ...execBoxesInSpan.map((b) => b.right));
      const companionBoxesInSpan = allBoxes.filter(
        (b) => b.isCompanion && verticalRangesOverlap(b.top, b.bottom, minY, maxY, 16) && b.left > maxExecRight,
      );
      const minCompanionLeft =
        companionBoxesInSpan.length > 0 ? Math.min(...companionBoxesInSpan.map((b) => b.left)) : Infinity;

      let channelX = Math.round(maxExecRight + 44 + route.laneIndex * 34);
      if (channelX > minCompanionLeft - 24) {
        const maxAllRight = Math.max(maxExecRight, ...companionBoxesInSpan.map((b) => b.right));
        channelX = Math.round(maxAllRight + 54 + route.laneIndex * 38);
      }

      const waypoints: Point2D[] = [
        { x: sourceX, y: sourceY },
        { x: channelX, y: sourceY },
        { x: channelX, y: targetY },
        { x: targetX, y: targetY },
      ];
      const edgePath = buildRoundedPolylinePath(waypoints, 22);
      const rawLabelY = (sourceY + targetY) / 2 + route.labelOffsetY;
      const nudged = nudgeLabelOutsideBoxes(channelX, rawLabelY, allBoxes);
      return { edgePath, ...nudged };
    }
  }

  // 2. HORIZONTAL SIDE-BY-SIDE ROUTING
  if (route.mode === "horizontal") {
    const dx = targetX - sourceX;
    const p0 = { x: sourceX, y: sourceY };
    const p1 = { x: sourceX + dx * 0.45, y: sourceY };
    const p2 = { x: targetX - dx * 0.45, y: targetY };
    const p3 = { x: targetX, y: targetY };

    const hits = bezierHitsAnyObstacle(p0, p1, p2, p3, otherBoxes, sourceBox, targetBox);
    if (hits.length === 0 && Math.abs(dx) > 24) {
      const edgePath = `M ${sourceX} ${sourceY} C ${Math.round(p1.x)} ${sourceY}, ${Math.round(p2.x)} ${targetY}, ${targetX} ${targetY}`;
      const nudged = nudgeLabelOutsideBoxes(
        (sourceX + targetX) / 2,
        (sourceY + targetY) / 2 + route.labelOffsetY,
        allBoxes,
      );
      return { edgePath, ...nudged };
    }

    // Obstacle sits between the horizontal pair -> detour above or below the blocking cards
    const relevantBoxes = [sourceBox, targetBox, ...hits].filter((b): b is NodeBox => Boolean(b));
    const topDetourY = Math.min(...relevantBoxes.map((b) => b.top)) - 38 - route.laneIndex * 28;
    const bottomDetourY = Math.max(...relevantBoxes.map((b) => b.bottom)) + 38 + route.laneIndex * 28;
    const avgY = (sourceY + targetY) / 2;
    const detourY = Math.abs(avgY - topDetourY) <= Math.abs(bottomDetourY - avgY) ? topDetourY : bottomDetourY;
    const stepOut = targetX >= sourceX ? 24 : -24;

    const waypoints: Point2D[] = [
      { x: sourceX, y: sourceY },
      { x: sourceX + stepOut, y: sourceY },
      { x: sourceX + stepOut, y: detourY },
      { x: targetX - stepOut, y: detourY },
      { x: targetX - stepOut, y: targetY },
      { x: targetX, y: targetY },
    ];
    const edgePath = buildRoundedPolylinePath(waypoints, 18);
    const nudged = nudgeLabelOutsideBoxes((sourceX + targetX) / 2, detourY, allBoxes);
    return { edgePath, ...nudged };
  }

  // 3. VERTICAL / DIAGONAL DOWNWARD ROUTING
  const dy = targetY - sourceY;
  if (dy > 20) {
    // Convex-hull-clamped vertical Bezier: control points stay strictly inside [sourceY, targetY]
    const p0 = { x: sourceX, y: sourceY };
    const p1 = { x: sourceX, y: sourceY + dy * 0.5 };
    const p2 = { x: targetX, y: targetY - dy * 0.5 };
    const p3 = { x: targetX, y: targetY };

    const hits = bezierHitsAnyObstacle(p0, p1, p2, p3, otherBoxes, sourceBox, targetBox);
    if (hits.length === 0) {
      const edgePath = `M ${sourceX} ${sourceY} C ${sourceX} ${Math.round(p1.y)}, ${targetX} ${Math.round(p2.y)}, ${targetX} ${targetY}`;
      const midPt = cubicBezierPoint(p0, p1, p2, p3, 0.5);
      const nudged = nudgeLabelOutsideBoxes(midPt.x, midPt.y + route.labelOffsetY, allBoxes);
      return { edgePath, ...nudged };
    }

    // An intermediate card blocks the direct vertical curve -> route around it through a clear vertical channel
    const firstHit = hits.reduce((topMost, b) => (b.top < topMost.top ? b : topMost), hits[0]!);
    const lastHit = hits.reduce((botMost, b) => (b.bottom > botMost.bottom ? b : botMost), hits[0]!);

    const upperGapY = Math.max(sourceY + 18, Math.round((sourceY + firstHit.top) / 2));
    const lowerGapY = Math.min(targetY - 18, Math.round((lastHit.bottom + targetY) / 2));

    // Candidate vertical channels to bypass the blocking obstacle(s)
    const candidatesX: number[] = [];
    for (const obs of hits) {
      candidatesX.push(obs.left - 38);
      candidatesX.push(obs.right + 38);
    }
    candidatesX.push(Math.min(...allBoxes.map((b) => b.left)) - 48);
    candidatesX.push(Math.max(...allBoxes.filter((b) => !b.isCompanion).map((b) => b.right)) + 48);

    const clearCandidates = candidatesX.filter((cx) => {
      const segA = { x: cx, y: upperGapY };
      const segB = { x: cx, y: lowerGapY };
      return !otherBoxes.some((b) => segmentHitsBox(segA, segB, b, 12));
    });

    const pool = clearCandidates.length > 0 ? clearCandidates : candidatesX;
    const bestX = Math.round(
      pool.reduce((best, cx) => {
        const cost = Math.abs(cx - sourceX) + Math.abs(cx - targetX);
        const bestCost = Math.abs(best - sourceX) + Math.abs(best - targetX);
        return cost < bestCost ? cx : best;
      }, pool[0]!),
    );

    const waypoints: Point2D[] = [
      { x: sourceX, y: sourceY },
      { x: sourceX, y: upperGapY },
      { x: bestX, y: upperGapY },
      { x: bestX, y: lowerGapY },
      { x: targetX, y: lowerGapY },
      { x: targetX, y: targetY },
    ];
    const edgePath = buildRoundedPolylinePath(waypoints, 20);
    const nudged = nudgeLabelOutsideBoxes(bestX, (upperGapY + lowerGapY) / 2 + route.labelOffsetY, allBoxes);
    return { edgePath, ...nudged };
  }

  // Fallback when target card's top handle is dragged above or level with source card's bottom handle:
  // Route around the side corridor between or outside the two cards instead of looping under them!
  const pairBoxes = [sourceBox, targetBox].filter((b): b is NodeBox => Boolean(b));
  const exitY = Math.max(sourceY + 28, (sourceBox?.bottom ?? sourceY) + 28);
  const entryY = Math.min(targetY - 28, (targetBox?.top ?? targetY) - 28);

  let midChannelX: number;
  if (sourceBox && targetBox && targetBox.left > sourceBox.right + 28) {
    midChannelX = Math.round((sourceBox.right + targetBox.left) / 2);
  } else if (sourceBox && targetBox && sourceBox.left > targetBox.right + 28) {
    midChannelX = Math.round((targetBox.right + sourceBox.left) / 2);
  } else {
    const minPairLeft = Math.min(sourceX, targetX, ...pairBoxes.map((b) => b.left));
    midChannelX = Math.round(minPairLeft - 52);
  }

  const waypoints: Point2D[] = [
    { x: sourceX, y: sourceY },
    { x: sourceX, y: exitY },
    { x: midChannelX, y: exitY },
    { x: midChannelX, y: entryY },
    { x: targetX, y: entryY },
    { x: targetX, y: targetY },
  ];
  const edgePath = buildRoundedPolylinePath(waypoints, 20);
  const nudged = nudgeLabelOutsideBoxes(midChannelX, (exitY + entryY) / 2 + route.labelOffsetY, allBoxes);
  return { edgePath, ...nudged };
}
