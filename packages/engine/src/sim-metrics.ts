import type { SimIterationRow, WorkflowRunRow } from "@simflow/db";
import { inferMetricDirection, type MetricDirection, type WorkflowGraphSpec } from "@simflow/protocol";
import { isMetricBetter, relativeImprovement } from "./circuit-breakers.js";

export interface EligibleSimCandidate {
  simIterationId: string;
  executionId: string | null;
  generation: number;
  iteration: number;
  attempt: number;
  commitSha: string;
  primaryMetricName: string;
  value: number;
  passed: boolean | null;
  diagnostics: string | null;
  plots: string[];
  keyframes: string[];
  videoPath: string | null;
  createdAt: number;
}

export interface GraphMetricSpec {
  primaryMetric: string;
  direction: MetricDirection;
  passExpression?: string;
}

export interface SimHistorySummaryRow {
  simIterationId: string;
  generation: number;
  iteration: number;
  attempt: number;
  commitSha: string;
  primaryMetricName: string | null;
  primaryMetricValue: number | null;
  passed: boolean | null;
  eligible: boolean;
  isBest: boolean;
  isTrigger: boolean;
  runnerStatus: string;
  reportStatus: string;
  diagnostics: string | null;
  plots: string[];
  keyframes: string[];
  videoPath: string | null;
  createdAt: number;
}

export interface SimConvergenceSummary {
  generation: number;
  primaryMetric: string;
  direction: MetricDirection;
  totalAttemptsInGeneration: number;
  eligibleAttemptsInGeneration: number;
  triggerRecord: SimHistorySummaryRow | null;
  bestCandidate: EligibleSimCandidate | null;
  trend: "improving" | "stagnant" | "diverging" | "insufficient_data";
  recentRows: SimHistorySummaryRow[];
  markdown: string;
  historyPayload: {
    generation: number;
    primaryMetric: string;
    direction: MetricDirection;
    bestSimIterationId: string | null;
    bestIteration: number | null;
    bestAttempt: number | null;
    bestCommitSha: string | null;
    bestValue: number | null;
    triggerSimIterationId: string | null;
    trend: "improving" | "stagnant" | "diverging" | "insufficient_data";
    entries: SimHistorySummaryRow[];
  };
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function isEligibleSimRow(row: SimIterationRow, primaryMetric?: string): boolean {
  if (primaryMetric && row.primary_metric_name && row.primary_metric_name !== primaryMetric) {
    return false;
  }
  if (typeof row.primary_metric_value !== "number" || !Number.isFinite(row.primary_metric_value)) {
    return false;
  }
  let eligible = row.runner_status === "completed" && row.report_status === "valid" && row.exploded === 0;
  try {
    const manifest = JSON.parse(row.manifest_json) as { eligible?: unknown };
    if (typeof manifest?.eligible === "boolean") eligible = manifest.eligible;
  } catch {
    // Fallback to row columns if manifest is malformed
  }
  return eligible;
}

export function resolveGraphPrimaryMetric(
  graph: WorkflowGraphSpec,
  opts: { simNodeId?: string; gateNodeId?: string } = {},
): GraphMetricSpec {
  const simNode =
    (opts.simNodeId ? graph.nodes.find((n) => n.id === opts.simNodeId && n.type === "sim.mujoco") : undefined) ??
    graph.nodes.find((n) => n.type === "sim.mujoco");

  let gateNode = opts.gateNodeId
    ? graph.nodes.find((n) => n.id === opts.gateNodeId && n.type === "control.loop_gate")
    : undefined;
  if (!gateNode && simNode) {
    const targets = new Set(graph.edges.filter((edge) => edge.source === simNode.id).map((edge) => edge.target));
    gateNode = graph.nodes.find((n) => n.type === "control.loop_gate" && targets.has(n.id));
  }
  if (!gateNode) {
    const allGates = graph.nodes.filter((n) => n.type === "control.loop_gate");
    if (allGates.length === 1) gateNode = allGates[0];
  }

  const primaryMetric = gateNode?.config.primaryMetric ?? simNode?.config.primaryMetric ?? "traj_rmse_m";
  const configuredDir = gateNode?.config.metricDirection ?? simNode?.config.metricDirection;
  const passExpression = gateNode?.config.passExpression ?? simNode?.config.passExpression;
  return {
    primaryMetric,
    direction: inferMetricDirection(primaryMetric, configuredDir),
    passExpression,
  };
}

export function listEligibleSimCandidates(
  rows: SimIterationRow[],
  generation: number,
  primaryMetric?: string,
): EligibleSimCandidate[] {
  const candidates: EligibleSimCandidate[] = [];
  for (const row of rows) {
    if (row.generation !== generation) continue;
    if (!isEligibleSimRow(row, primaryMetric)) continue;
    candidates.push({
      simIterationId: row.id,
      executionId: row.execution_id,
      generation: row.generation,
      iteration: row.iteration,
      attempt: row.attempt,
      commitSha: row.commit_sha,
      primaryMetricName: row.primary_metric_name ?? primaryMetric ?? "traj_rmse_m",
      value: row.primary_metric_value!,
      passed: row.passed === null ? null : row.passed === 1,
      diagnostics: row.diagnostics,
      plots: safeParseStringArray(row.plots_json),
      keyframes: safeParseStringArray(row.keyframes_json),
      videoPath: row.video_path,
      createdAt: row.created_at,
    });
  }
  return candidates;
}

export function selectBestSimCandidate(
  rows: SimIterationRow[],
  generation: number,
  primaryMetric: string,
  direction: MetricDirection,
): EligibleSimCandidate | null {
  const candidates = listEligibleSimCandidates(rows, generation, primaryMetric);
  if (candidates.length === 0) return null;
  return candidates.reduce((best, curr) => (isMetricBetter(curr.value, best.value, direction) ? curr : best));
}

/**
 * Resolves the winning sim candidate for a run, supporting both newly persisted
 * `best_sim_iteration_id` and legacy runs (by recalculating from SQLite sim_iterations).
 */
export function resolveRunBestSimCandidate(
  run: WorkflowRunRow,
  rows: SimIterationRow[],
): EligibleSimCandidate | null {
  let metricSpec: GraphMetricSpec = { primaryMetric: "traj_rmse_m", direction: "minimize" };
  try {
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    metricSpec = resolveGraphPrimaryMetric(graph);
  } catch {
    // Use default spec if workflow_json is malformed
  }

  // Always compute canonically from current generation rows with the same primary metric & direction
  const computed = selectBestSimCandidate(rows, run.generation, metricSpec.primaryMetric, metricSpec.direction);
  if (run.best_sim_iteration_id) {
    const persisted = listEligibleSimCandidates(rows, run.generation, metricSpec.primaryMetric).find(
      (c) => c.simIterationId === run.best_sim_iteration_id,
    );
    if (persisted && (!computed || persisted.simIterationId === computed.simIterationId)) {
      return persisted;
    }
  }
  if (computed) return computed;

  // Fallback for runs whose latest sim records belong to an earlier generation (e.g. after cancel/replan before new sims)
  const latestGen = rows.reduce((max, row) => Math.max(max, row.generation), 0);
  if (latestGen > 0 && latestGen !== run.generation) {
    return selectBestSimCandidate(rows, latestGen, metricSpec.primaryMetric, metricSpec.direction);
  }
  return null;
}

function formatMetricValue(val: number | null): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "N/A";
  return Number(val.toPrecision(6)).toString();
}

function formatPassLabel(row: SimIterationRow): string {
  if (row.runner_status === "stalled") return "监察中止";
  if (row.report_status !== "valid") return `报告${row.report_status}`;
  if (row.passed === 1) return "通过";
  if (row.passed === 0) return "未通过";
  return row.runner_status;
}

function compactDiagnostics(diag: string | null | undefined, maxLen = 80): string {
  if (!diag) return "-";
  const singleLine = diag.replace(/\s+/g, " ").trim();
  if (!singleLine) return "-";
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 1)}…` : singleLine;
}

/**
 * Deterministically builds cross-round convergence summary & Markdown table from SQLite rows
 * for the current generation (recent N rounds, preserving distinct attempts per round).
 */
export function buildSimConvergenceSummary(opts: {
  rows: SimIterationRow[];
  generation: number;
  primaryMetric: string;
  direction: MetricDirection;
  triggerSimIterationId?: string;
  maxRounds?: number;
}): SimConvergenceSummary {
  const { rows, generation, primaryMetric, direction, triggerSimIterationId } = opts;
  const maxRounds = opts.maxRounds ?? 8;

  const genRows = rows
    .filter((row) => row.generation === generation)
    .sort((a, b) => a.iteration - b.iteration || a.attempt - b.attempt || a.created_at - b.created_at);

  const eligibleCandidates = listEligibleSimCandidates(genRows, generation, primaryMetric);
  const bestCandidate = selectBestSimCandidate(genRows, generation, primaryMetric, direction);

  // Select the most recent `maxRounds` distinct iterations while keeping ALL attempts within those rounds
  const distinctIterations = Array.from(new Set(genRows.map((r) => r.iteration))).sort((a, b) => a - b);
  const recentIterationSet = new Set(distinctIterations.slice(-maxRounds));
  const selectedRows = genRows.filter((r) => recentIterationSet.has(r.iteration));

  const recentRows: SimHistorySummaryRow[] = selectedRows.map((row) => {
    const eligible = isEligibleSimRow(row, primaryMetric);
    return {
      simIterationId: row.id,
      generation: row.generation,
      iteration: row.iteration,
      attempt: row.attempt,
      commitSha: row.commit_sha,
      primaryMetricName: row.primary_metric_name,
      primaryMetricValue: row.primary_metric_value,
      passed: row.passed === null ? null : row.passed === 1,
      eligible,
      isBest: bestCandidate?.simIterationId === row.id,
      isTrigger: Boolean(triggerSimIterationId && row.id === triggerSimIterationId),
      runnerStatus: row.runner_status,
      reportStatus: row.report_status,
      diagnostics: row.diagnostics,
      plots: safeParseStringArray(row.plots_json),
      keyframes: safeParseStringArray(row.keyframes_json),
      videoPath: row.video_path,
      createdAt: row.created_at,
    };
  });

  let triggerRecord = recentRows.find((r) => r.isTrigger) ?? null;
  if (!triggerRecord && triggerSimIterationId) {
    const found = genRows.find((r) => r.id === triggerSimIterationId);
    if (found) {
      triggerRecord = {
        simIterationId: found.id,
        generation: found.generation,
        iteration: found.iteration,
        attempt: found.attempt,
        commitSha: found.commit_sha,
        primaryMetricName: found.primary_metric_name,
        primaryMetricValue: found.primary_metric_value,
        passed: found.passed === null ? null : found.passed === 1,
        eligible: isEligibleSimRow(found, primaryMetric),
        isBest: bestCandidate?.simIterationId === found.id,
        isTrigger: true,
        runnerStatus: found.runner_status,
        reportStatus: found.report_status,
        diagnostics: found.diagnostics,
        plots: safeParseStringArray(found.plots_json),
        keyframes: safeParseStringArray(found.keyframes_json),
        videoPath: found.video_path,
        createdAt: found.created_at,
      };
    }
  }

  let trend: SimConvergenceSummary["trend"] = "insufficient_data";
  if (eligibleCandidates.length >= 2) {
    const prev = eligibleCandidates[eligibleCandidates.length - 2]!;
    const latest = eligibleCandidates[eligibleCandidates.length - 1]!;
    const relVsPrev = relativeImprovement(prev.value, latest.value, direction);
    if (relVsPrev >= 0.02) {
      trend = "improving";
    } else if (relVsPrev < -0.1) {
      trend = "diverging";
    } else {
      trend = "stagnant";
    }
  }

  const directionLabel = direction === "maximize" ? "越大越好 (maximize)" : "越小越好 (minimize)";
  const trendLabelMap: Record<SimConvergenceSummary["trend"], string> = {
    improving: "持续改善",
    stagnant: "趋于停滞",
    diverging: "出现恶化",
    insufficient_data: "样本不足（首轮）",
  };

  const lines: string[] = [];
  if (recentRows.length > 0) {
    lines.push(
      `### 跨轮仿真收敛趋势（第 ${generation} 代 · 主指标 \`${primaryMetric}\` · 优化方向：${directionLabel} · 趋势：${trendLabelMap[trend]}）`,
    );
    if (triggerRecord) {
      lines.push(
        `- **本次触发反馈的尝试**：第 ${triggerRecord.iteration} 轮 尝试 #${triggerRecord.attempt}（simId=${triggerRecord.simIterationId}，commit=${triggerRecord.commitSha}，${primaryMetric}=${formatMetricValue(triggerRecord.primaryMetricValue)}）`,
      );
    }
    if (bestCandidate) {
      lines.push(
        `- **当前代最优尝试**：第 ${bestCandidate.iteration} 轮 尝试 #${bestCandidate.attempt}（simId=${bestCandidate.simIterationId}，commit=${bestCandidate.commitSha}，${primaryMetric}=${formatMetricValue(bestCandidate.value)}）`,
      );
    }
    if (eligibleCandidates.length >= 2) {
      const first = eligibleCandidates[0]!;
      const latest = eligibleCandidates[eligibleCandidates.length - 1]!;
      lines.push(
        `- **数值变化**：首条有效记录 ${formatMetricValue(first.value)} -> 最新有效记录 ${formatMetricValue(latest.value)}（共 ${eligibleCandidates.length} 条有效尝试）`,
      );
    }

    lines.push("");
    lines.push(`| 轮次.尝试 | 提交 SHA | 主指标 (${primaryMetric}) | 状态 | 标记 | 简短诊断 |`);
    lines.push("|---|---|---|---|---|---|");
    for (const entry of recentRows) {
      const sourceRow = selectedRows.find((r) => r.id === entry.simIterationId)!;
      const tags: string[] = [];
      if (entry.isBest) tags.push("★ 最优");
      if (entry.isTrigger) tags.push("← 本次反馈");
      const diag = compactDiagnostics(entry.diagnostics).replace(/\|/g, "/");
      lines.push(
        `| ${entry.iteration}.${entry.attempt} | ${entry.commitSha} | ${formatMetricValue(entry.primaryMetricValue)} | ${formatPassLabel(sourceRow)} | ${tags.join(" ") || "-"} | ${diag} |`,
      );
    }
  }

  return {
    generation,
    primaryMetric,
    direction,
    totalAttemptsInGeneration: genRows.length,
    eligibleAttemptsInGeneration: eligibleCandidates.length,
    triggerRecord,
    bestCandidate,
    trend,
    recentRows,
    markdown: lines.join("\n"),
    historyPayload: {
      generation,
      primaryMetric,
      direction,
      bestSimIterationId: bestCandidate?.simIterationId ?? null,
      bestIteration: bestCandidate?.iteration ?? null,
      bestAttempt: bestCandidate?.attempt ?? null,
      bestCommitSha: bestCandidate?.commitSha ?? null,
      bestValue: bestCandidate?.value ?? null,
      triggerSimIterationId: triggerRecord?.simIterationId ?? triggerSimIterationId ?? null,
      trend,
      entries: recentRows,
    },
  };
}
