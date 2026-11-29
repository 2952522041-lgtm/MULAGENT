import { createHash } from "node:crypto";
import type { MetricDirection } from "@simflow/protocol";

/**
 * Normalizes stderr/stacktrace by stripping timestamps, hex addresses, absolute paths, and line numbers,
 * then hashes the exception signature + top 3 frames (§5.3).
 */
export function computeErrorSignature(stderr: string): string {
  const normalizedLines = stderr
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<TS>")
        .replace(/0x[0-9a-fA-F]+/g, "<ADDR>")
        .replace(/\/[^\s:'"]+/g, "<PATH>")
        .replace(/line \d+/gi, "line <N>")
        .replace(/:\d+:\d+/g, ":<L>:<C>"),
    )
    .filter(Boolean);

  const keyLines = normalizedLines.slice(-6);
  return createHash("sha256").update(keyLines.join("\n")).digest("hex").slice(0, 16);
}

/**
 * Returns true if the last `threshold` error signatures are identical (stagnant bug loop).
 */
export function detectStagnantError(history: string[], currentSig: string, threshold = 2): boolean {
  if (threshold <= 1) return true;
  const recent = history.slice(-(threshold - 1));
  return recent.length === threshold - 1 && recent.every((sig) => sig === currentSig);
}

export interface MetricSample {
  iteration: number;
  attempt?: number;
  simIterationId?: string;
  commitSha?: string;
  value: number;
}

export function isMetricBetter(candidate: number, currentBest: number, direction: MetricDirection = "minimize"): boolean {
  return direction === "maximize" ? candidate > currentBest : candidate < currentBest;
}

export function relativeImprovement(baselineValue: number, currentValue: number, direction: MetricDirection = "minimize"): number {
  const denom = Math.max(Math.abs(baselineValue), 1e-9);
  return direction === "maximize"
    ? (currentValue - baselineValue) / denom
    : (baselineValue - currentValue) / denom;
}

export interface PatienceEarlyStopOptions {
  direction?: MetricDirection;
  patience?: number;
  minImprovementRatio?: number;
  divergenceRatio?: number;
  /** Number of leading samples already acknowledged by a human resume. */
  acknowledgedCount?: number;
  /** Specific sim_iterations.id at which human last acknowledged early stop. */
  acknowledgedSimIterationId?: string | null;
}

export interface PatienceEarlyStopResult {
  shouldStop: boolean;
  reason?: string;
  bestIteration?: number;
  bestSimIterationId?: string;
  staleCount?: number;
}

/**
 * Bidirectional patience & divergence early-stopping detector (§5.3, OPT-05):
 * - Supports both `minimize` (e.g. traj_rmse_m) and `maximize` (e.g. pass_rate / reward).
 * - Only makes a stopping decision on the LATEST sample (`samples.at(-1)`), never re-tripping on
 *   historical windows that have already passed or been acknowledged.
 * - Preserves historical best as baseline while resetting stagnation counts after an acknowledged resume;
 *   an actual divergence on a new round still triggers early stopping immediately.
 */
export function checkPatienceEarlyStop(
  samples: MetricSample[],
  opts: PatienceEarlyStopOptions = {},
): PatienceEarlyStopResult {
  if (samples.length < 2) {
    return {
      shouldStop: false,
      bestIteration: samples[0]?.iteration,
      bestSimIterationId: samples[0]?.simIterationId,
      staleCount: 0,
    };
  }

  const direction: MetricDirection = opts.direction ?? "minimize";
  const patience = opts.patience ?? 2;
  const minRatio = opts.minImprovementRatio ?? 0.02;
  const divergenceRatio = opts.divergenceRatio ?? 0.5;

  let ackBoundary = Math.max(0, opts.acknowledgedCount ?? 0);
  if (opts.acknowledgedSimIterationId) {
    const ackIdx = samples.findIndex((s) => s.simIterationId === opts.acknowledgedSimIterationId);
    if (ackIdx >= 0) {
      ackBoundary = Math.max(ackBoundary, ackIdx + 1);
    }
  }

  let baseline = samples[0]!;
  let strictBest = samples[0]!;
  let staleCount = 0;

  if (ackBoundary === 1) {
    staleCount = 0;
  }

  let latestWorseRatio = 0;
  let latestImproved = false;

  for (let i = 1; i < samples.length; i++) {
    const curr = samples[i]!;
    if (isMetricBetter(curr.value, strictBest.value, direction)) {
      strictBest = curr;
    }

    const relImp = relativeImprovement(baseline.value, curr.value, direction);
    const worseRatio = -relImp;

    if (relImp >= minRatio) {
      baseline = curr;
      staleCount = 0;
      if (i === samples.length - 1) {
        latestImproved = true;
        latestWorseRatio = 0;
      }
    } else {
      staleCount += 1;
      if (i === samples.length - 1) {
        latestImproved = false;
        latestWorseRatio = worseRatio;
      }
    }

    // Reset stagnation counter at the end of a human-acknowledged window while preserving historical best baseline
    if (ackBoundary > 0 && i === ackBoundary - 1) {
      staleCount = 0;
    }
  }

  const latestIdx = samples.length - 1;
  const latest = samples[latestIdx]!;

  // Do not trigger again if no new sample arrived since acknowledgment
  if (latestIdx < ackBoundary) {
    return {
      shouldStop: false,
      bestIteration: baseline.iteration,
      bestSimIterationId: strictBest.simIterationId,
      staleCount: 0,
    };
  }

  if (!latestImproved) {
    if (latestWorseRatio > divergenceRatio) {
      return {
        shouldStop: true,
        reason: `核心指标在第 ${latest.iteration} 轮较最优第 ${baseline.iteration} 轮恶化 ${(latestWorseRatio * 100).toFixed(1)}% (> ${(divergenceRatio * 100).toFixed(0)}%)，已自动暂停。`,
        bestIteration: baseline.iteration,
        bestSimIterationId: strictBest.simIterationId,
        staleCount,
      };
    }
    if (staleCount >= patience) {
      return {
        shouldStop: true,
        reason: `连续 ${patience} 轮核心指标改善不足 ${(minRatio * 100).toFixed(1)}%，建议人工审阅或恢复历史最优第 ${baseline.iteration} 轮。`,
        bestIteration: baseline.iteration,
        bestSimIterationId: strictBest.simIterationId,
        staleCount,
      };
    }
  }

  return {
    shouldStop: false,
    bestIteration: baseline.iteration,
    bestSimIterationId: strictBest.simIterationId,
    staleCount,
  };
}
