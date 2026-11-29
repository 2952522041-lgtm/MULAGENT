import type {
  CheckResult,
  HandoffEnvelope,
  ReviewVerdict,
  SimReport,
  WorkflowEdgeSpec,
  WorkflowNodeSpec,
} from "@simflow/protocol";
import { evaluateSafeCondition } from "./safe-eval.js";

export function mergeJoinedEnvelopes(
  joinNode: WorkflowNodeSpec,
  envelopes: HandoffEnvelope[],
  ctx: { iteration: number; generation: number; consensusVersion: number; strategy: "all" | "any" },
): HandoffEnvelope {
  const summaries = envelopes.map((env) => `[${env.fromNodeId}] ${env.summary}`);
  const artifacts = Array.from(new Set(envelopes.flatMap((env) => env.artifacts ?? [])));
  const checks = envelopes.map((env) => env.check).filter((c): c is CheckResult => Boolean(c));
  const mergedCheck: CheckResult | undefined =
    checks.length > 0
      ? {
          passed: checks.every((c) => c.passed),
          exitCode: checks.every((c) => c.passed) ? 0 : (checks.find((c) => !c.passed)?.exitCode ?? 1),
          timedOut: checks.some((c) => c.timedOut),
          command: checks.map((c) => c.command).join(" && "),
          durationMs: Math.max(...checks.map((c) => c.durationMs ?? 0)),
          stdoutTail: checks.map((c) => c.stdoutTail).filter(Boolean).join("\n---\n").slice(-4000),
          stderrTail: checks.map((c) => c.stderrTail).filter(Boolean).join("\n---\n").slice(-4000),
        }
      : undefined;

  const reviews = envelopes.map((env) => env.review).filter((r): r is ReviewVerdict => Boolean(r));
  const mergedReview: ReviewVerdict | undefined =
    reviews.length > 0
      ? {
          approved: reviews.every((r) => r.approved),
          severity: reviews.some((r) => r.severity === "critical")
            ? "critical"
            : reviews.some((r) => r.severity === "high")
              ? "high"
              : reviews.some((r) => r.severity === "medium")
                ? "medium"
                : reviews.some((r) => r.severity === "low")
                  ? "low"
                  : "none",
          summary: reviews.map((r) => r.summary).join(" | "),
          issues: reviews.flatMap((r) => r.issues),
        }
      : undefined;

  const lastWithCommit = [...envelopes].reverse().find((e) => e.commitSha);
  const lastWithSpec = [...envelopes].reverse().find((e) => e.specPath);
  const lastWithReport = [...envelopes].reverse().find((e) => e.report);
  const lastWithHuman = [...envelopes].reverse().find((e) => e.human);

  return {
    fromNodeId: joinNode.id,
    portType: "control",
    iteration: ctx.iteration,
    generation: ctx.generation,
    consensusVersion: ctx.consensusVersion,
    commitSha: lastWithCommit?.commitSha,
    specPath: lastWithSpec?.specPath,
    summary: `已汇合 ${envelopes.length} 路分支：\n${summaries.join("\n")}`,
    review: mergedReview,
    check: mergedCheck,
    human: lastWithHuman?.human,
    report: lastWithReport?.report,
    simIterationId: lastWithReport?.simIterationId,
    reportStatus: lastWithReport?.reportStatus,
    runnerStatus: lastWithReport?.runnerStatus,
    watchdog: lastWithReport?.watchdog,
    joinedEnvelopes: envelopes,
    artifacts,
    metadata: {
      joinedCount: envelopes.length,
      joinStrategy: ctx.strategy,
      joinedSources: envelopes.map((e) => e.fromNodeId),
    },
  };
}

export function parseJsonRecord<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function isEligibleSimReport(
  report: SimReport | null | undefined,
  reportStatus: string | undefined,
  runnerStatus: string | undefined,
  primaryMetric: string,
  passExpr?: string,
): report is SimReport {
  if (!report || reportStatus !== "valid" || runnerStatus !== "completed" || report.status !== "completed") {
    return false;
  }
  const allowsPartialSeedPass =
    Boolean(report.seed_batch && report.seed_batch.completedSeeds > 0) &&
    Boolean(passExpr && /\b(?:pass_rate|exploded_count)\b/.test(passExpr));
  if (!allowsPartialSeedPass && report.exploded) {
    return false;
  }
  const metric = report.metrics[primaryMetric];
  if (typeof metric !== "number" || !Number.isFinite(metric)) {
    return false;
  }
  return allowsPartialSeedPass || report.checks.every((check) => check.passed);
}

export function matchesEdge(edge: WorkflowEdgeSpec, scope: Record<string, unknown>): boolean {
  if (!edge.condition) return true;
  const result = evaluateSafeCondition(edge.condition, scope);
  return result.ok && result.value;
}
