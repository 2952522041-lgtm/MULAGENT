import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, sep } from "node:path";
import {
  type SimIterationRow,
  type WorkflowRunRow
} from "@simflow/db";
import {
  type NodeExecutionContext
} from "@simflow/engine";
import {
  ReviewVerdictSchema,
  WatchdogVerdictSchema,
  type MetricDirection, type ReviewVerdict, type SimReport,
  type SimWatchdogSummary, type WatchdogVerdict
} from "@simflow/protocol";

export function buildRecoveryContextSummary(run: WorkflowRunRow, artifactsRoot: string, recentArtifacts: string[]): string | undefined {
  const parts: string[] = [];
  if (run.consensus_md_path) {
    const consensusExcerpt = readArtifactExcerpt(artifactsRoot, run.consensus_md_path);
    if (consensusExcerpt) {
      parts.push(`最近共识基线（v${run.consensus_version}）：\n${consensusExcerpt.slice(0, 4000)}`);
    }
  }
  if (recentArtifacts.length > 0) {
    parts.push(`最近关联工件：${recentArtifacts.slice(-8).join(", ")}`);
  }
  if (parts.length === 0) return undefined;
  return `[会话自动重建上下文摘要]\n${parts.join("\n\n")}`;
}

function parseJsonStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function resolveSafeArtifactImage(artifactsRoot: string, rawPath: string): string | null {
  if (!rawPath || !existsSync(rawPath) || !existsSync(artifactsRoot)) return null;
  try {
    const realRoot = realpathSync(artifactsRoot);
    const realFile = realpathSync(rawPath);
    const rel = relative(realRoot, realFile);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    if (!statSync(realFile).isFile()) return null;
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(realFile)) return null;
    return realFile;
  } catch {
    return null;
  }
}

/**
 * Selects up to 5 visual feedback images within `artifactsRoot` whitelist (OPT-01):
 * - Prioritizes `eval_summary.png` (or first valid plot) + up to 4 valid keyframes
 * - Strictly sources images from `triggerSimRecord` when available so feedback aligns with the exact attempt
 */
export function collectVisualFeedbackImages(
  ctx: Pick<NodeExecutionContext, "incomingEnvelope">,
  artifactsRoot: string,
  supportsVision: boolean,
  triggerSimRecord?: SimIterationRow,
): string[] {
  if (!supportsVision || !existsSync(artifactsRoot)) return [];

  const rawPlots = triggerSimRecord
    ? parseJsonStringList(triggerSimRecord.plots_json)
    : (ctx.incomingEnvelope.report?.artifacts?.plots ?? []);
  const rawKeyframes = triggerSimRecord
    ? parseJsonStringList(triggerSimRecord.keyframes_json)
    : (ctx.incomingEnvelope.report?.artifacts?.keyframes ?? []);

  const validPlots = Array.from(
    new Set(rawPlots.map((p) => resolveSafeArtifactImage(artifactsRoot, p)).filter((p): p is string => p !== null)),
  );
  const validKeyframes = Array.from(
    new Set(rawKeyframes.map((p) => resolveSafeArtifactImage(artifactsRoot, p)).filter((p): p is string => p !== null)),
  );

  const selected: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | undefined): boolean => {
    if (!p || seen.has(p) || selected.length >= 5) return false;
    seen.add(p);
    selected.push(p);
    return true;
  };

  const evalSummary = validPlots.find((p) => basename(p).toLowerCase() === "eval_summary.png");
  add(evalSummary ?? validPlots[0]);

  let addedKeyframes = 0;
  for (const kf of validKeyframes) {
    if (addedKeyframes >= 4 || selected.length >= 5) break;
    if (add(kf)) addedKeyframes += 1;
  }

  for (const plot of validPlots) {
    if (selected.length >= 5) break;
    add(plot);
  }

  return selected;
}

/**
 * Extracts candidate JSON object strings using fenced blocks and balanced-brace scanning
 * (tolerating surrounding explanation text, escaped quotes, and nested objects).
 */
export function extractJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  const trimmed = text.trim();
  push(trimmed);

  // Check fenced ```json ... ``` blocks
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)\n```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    if (match[1]) push(match[1]);
  }

  // Balanced-brace scan across text
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          push(trimmed.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return candidates;
}

export function formatSimReportForPrompt(report: SimReport, direction: MetricDirection = "minimize"): string {
  if (!report.seed_batch) return JSON.stringify(report);
  const batch = report.seed_batch;
  const worstCandidates = [...batch.seeds]
    .sort((a, b) => {
      if (a.exploded !== b.exploded) return a.exploded ? -1 : 1;
      if (a.passed !== b.passed) return a.passed ? 1 : -1;
      if (direction === "maximize") {
        return (a.primaryMetricValue ?? Infinity) - (b.primaryMetricValue ?? Infinity);
      }
      return (b.primaryMetricValue ?? -Infinity) - (a.primaryMetricValue ?? -Infinity);
    })
    .slice(0, 3)
    .map((s) => ({
      seed: s.seed,
      passed: s.passed,
      exploded: s.exploded,
      [batch.primaryMetric]: s.primaryMetricValue,
      diagnostics: s.diagnostics,
      stderrTail: s.stderrTail,
      video: s.video,
      keyframes: s.keyframes,
    }));
  return JSON.stringify({
    mode: "multi_seed",
    totalSeeds: batch.totalSeeds,
    passedSeeds: batch.passedSeeds,
    explodedSeeds: batch.explodedSeeds,
    passRate: batch.passRate,
    primaryMetric: batch.primaryMetric,
    distribution: {
      mean: batch.mean,
      std: batch.std,
      min: batch.min,
      median: batch.median,
      p95: batch.p95,
      max: batch.max,
      worstSeed: batch.worstSeed,
      medianSeed: batch.medianSeed,
    },
    aggregatedMetrics: report.metrics,
    worstSeedCounterexamples: worstCandidates,
  });
}

export function formatWatchdogForPrompt(summary: SimWatchdogSummary): string {
  return JSON.stringify({
    watchdogNodeId: summary.nodeId,
    checkIndex: summary.checkIndex,
    elapsedSec: summary.elapsedSec,
    abortedSim: summary.abortedSim,
    status: summary.verdict.status,
    confidence: summary.verdict.confidence,
    reason: summary.verdict.reason,
    suspectedCause: summary.verdict.suspectedCause,
    suggestedFix: summary.verdict.suggestedFix,
    evidenceSummary: summary.evidenceSummary,
  });
}

export function parseWatchdogVerdict(text: string): WatchdogVerdict {
  const candidates = extractJsonObjects(text);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return WatchdogVerdictSchema.parse(JSON.parse(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`仿真监察员未返回有效 JSON 判定：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export function parseReview(text: string): ReviewVerdict {
  const candidates = extractJsonObjects(text);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return ReviewVerdictSchema.parse(JSON.parse(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`审查节点未返回有效审查结论：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export function readArtifactExcerpt(root: string, path?: string): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  const file = realpathSync(path);
  const subpath = relative(realpathSync(root), file);
  if (subpath === ".." || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) return undefined;
  if (!statSync(file).isFile()) return undefined;
  const descriptor = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(32_001);
    const count = readSync(descriptor, buffer);
    const text = buffer.toString("utf8", 0, Math.min(count, 32_000));
    return count > 32_000 ? `${text}\n[工件预览已截断]` : text;
  } finally {
    closeSync(descriptor);
  }
}

export const REVIEW_VERDICT_JSON_SCHEMA = {
  type: "object",
  required: ["approved", "summary"],
  properties: {
    approved: { type: "boolean" },
    severity: { type: "string", enum: ["none", "low", "medium", "high", "critical"] },
    summary: { type: "string" },
    issues: {
      type: "array",
      items: {
        type: "object",
        required: ["description"],
        properties: {
          file: { type: "string" },
          line: { type: "number" },
          description: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
  },
};
