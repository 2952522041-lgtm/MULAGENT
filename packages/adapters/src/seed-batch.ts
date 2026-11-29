import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type MetricDirection,
  type SeedBatchSummary,
  type SeedRunRecord,
  type SimReport
} from "@simflow/protocol";
import type { MuJoCoRunOpts, MuJoCoRunResult, MuJoCoMultiSeedOpts } from "./mujoco-runner.js";
import { probeMuJoCoGlBackend } from "./environment-probes.js";
export function safeResolveArtifact(baseDir: string, artifactPath: string): string | null {
  const full = resolve(baseDir, artifactPath);
  const rel = relative(baseDir, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return full;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

interface MetricDistribution {
  mean: number;
  std: number;
  min: number;
  median: number;
  p95: number;
  max: number;
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const weight = pos - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

export function computeMetricDistribution(values: number[]): MetricDistribution | null {
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mean = finite.reduce((acc, v) => acc + v, 0) / finite.length;
  const variance = finite.reduce((acc, v) => acc + (v - mean) ** 2, 0) / finite.length;
  const round = (n: number) => Number(n.toPrecision(8));
  return {
    mean: round(mean),
    std: round(Math.sqrt(variance)),
    min: round(sorted[0]!),
    median: round(quantileSorted(sorted, 0.5)),
    p95: round(quantileSorted(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]!),
  };
}

/**
 * Executes a deterministic set of seeds concurrently using a bounded worker pool,
 * optionally re-rendering only the worst/diverged + median seeds, and produces a unified SimReport.
 */
export async function runSeedBatch(opts: MuJoCoMultiSeedOpts, run: (opts: MuJoCoRunOpts) => Promise<MuJoCoRunResult>): Promise<MuJoCoRunResult> {
  opts.signal?.throwIfAborted();
  mkdirSync(opts.outDir, { recursive: true });
  const seedList =
    opts.seeds && opts.seeds.length > 0
      ? Array.from(new Set(opts.seeds.map((s) => Math.trunc(s))))
      : Array.from({ length: Math.max(2, opts.seedCount ?? 10) }, (_, idx) => idx);
  const totalSeeds = seedList.length;
  const workers = Math.min(totalSeeds, Math.max(1, opts.workers ?? 4));
  const renderMode = opts.renderMode ?? "anomalies_and_median";
  const primaryMetric = opts.primaryMetric?.trim() || "traj_rmse_m";
  const metricDirection: MetricDirection = opts.metricDirection ?? "minimize";
  const isWorseValue = (a: number | null, b: number | null): boolean => {
    if (a === null) return b !== null;
    if (b === null) return false;
    return metricDirection === "maximize" ? a < b : a > b;
  };
  const startedAt = Date.now();

  const glBackend =
    renderMode === "none"
      ? "none"
      : opts.preferredGl ?? (await probeMuJoCoGlBackend(opts.condaBin ?? null, opts.condaEnv, opts.signal));

  const records: Array<SeedRunRecord | undefined> = new Array(totalSeeds);
  const validReports = new Map<number, SimReport>();
  let nextIndex = 0;
  let completedCount = 0;

  const runSingleSeed = async (seed: number, renderPass: boolean): Promise<{ res: MuJoCoRunResult; dir: string; durationSec: number }> => {
    const dir = join(opts.outDir, "seeds", renderPass ? `seed_${seed}_render` : `seed_${seed}`);
    const t0 = Date.now();
    const useGl = renderPass ? glBackend : renderMode === "all" ? glBackend : "none";
    const res = await run({
      condaBin: opts.condaBin,
      condaEnv: opts.condaEnv,
      cwd: opts.cwd,
      command: opts.command,
      outDir: dir,
      timeoutSeconds: opts.timeoutSeconds,
      preferredGl: useGl,
      signal: opts.signal,
      env: {
        ...opts.env,
        SIMFLOW_SEED: String(seed),
        SIMFLOW_RENDER: useGl !== "none" ? "1" : "0",
      },
      onStdout: (chunk) => opts.onStdout?.(`[seed=${seed}] ${chunk}`),
      onStderr: (chunk) => opts.onStderr?.(`[seed=${seed}] ${chunk}`),
      onProcessSpawn: (info) => opts.onProcessSpawn?.({ ...info, seed }),
      onProcessExit: (info) => opts.onProcessExit?.({ ...info, seed }),
    });
    return { res, dir, durationSec: Number(((Date.now() - t0) / 1000).toFixed(3)) };
  };

  const workerTask = async (): Promise<void> => {
    while (true) {
      opts.signal?.throwIfAborted();
      const idx = nextIndex++;
      if (idx >= totalSeeds) return;
      const seed = seedList[idx]!;
      const { res, dir, durationSec } = await runSingleSeed(seed, false);
      const rep = res.report;
      const exploded = rep ? rep.exploded : res.runnerStatus !== "completed";
      const physicallyValid =
        res.runnerStatus === "completed" &&
        res.reportStatus === "valid" &&
        rep !== null &&
        rep.status === "completed" &&
        !rep.exploded &&
        rep.checks.every((c) => c.passed);
      const rawPrimary = rep?.metrics?.[primaryMetric];
      const primaryMetricValue = typeof rawPrimary === "number" && Number.isFinite(rawPrimary) ? rawPrimary : null;
      const passed = physicallyValid && primaryMetricValue !== null && (opts.evaluateSeedPass?.(rep) ?? true);

      const video = rep?.artifacts.video ? safeResolveArtifact(dir, rep.artifacts.video) : null;
      const plots = (rep?.artifacts.plots ?? []).map((p) => safeResolveArtifact(dir, p)).filter((p): p is string => p !== null);
      const keyframes = (rep?.artifacts.keyframes ?? []).map((p) => safeResolveArtifact(dir, p)).filter((p): p is string => p !== null);

      if (rep && res.reportStatus === "valid") {
        validReports.set(seed, rep);
      }

      const record: SeedRunRecord = {
        seed,
        runnerStatus: res.runnerStatus,
        reportStatus: res.reportStatus,
        passed,
        exploded,
        primaryMetricValue,
        metrics: rep?.metrics ?? {},
        video,
        plots,
        keyframes,
        diagnostics: res.diagnostics || rep?.diagnostics || undefined,
        stderrTail: res.stderrTail ? res.stderrTail.slice(-1200) : undefined,
        durationSec,
      };
      records[idx] = record;
      completedCount += 1;
      opts.onProgress?.({
        completed: completedCount,
        total: totalSeeds,
        seed,
        passed,
        exploded,
        primaryMetricValue,
      });
    }
  };

  await Promise.all(Array.from({ length: workers }, () => workerTask()));
  opts.signal?.throwIfAborted();

  const seedRecords = records.filter((r): r is SeedRunRecord => r !== undefined);
  const completedSeeds = seedRecords.filter((r) => r.runnerStatus === "completed" && r.reportStatus === "valid").length;
  const passedSeeds = seedRecords.filter((r) => r.passed).length;
  const explodedSeeds = seedRecords.filter((r) => r.exploded).length;
  const passRate = Number((passedSeeds / totalSeeds).toPrecision(6));

  // Compute primary metric distribution across non-exploded seeds with finite metric
  const validPrimaryEntries = seedRecords.filter(
    (r): r is SeedRunRecord & { primaryMetricValue: number } => !r.exploded && typeof r.primaryMetricValue === "number",
  );
  const primaryDist = computeMetricDistribution(validPrimaryEntries.map((r) => r.primaryMetricValue));

  // Identify worstSeed (prefer exploded/failed seed, else worst primaryMetric by direction) and medianSeed
  const failedOrExploded = seedRecords.filter((r) => r.exploded || !r.passed);
  let worstSeed: number | null = null;
  if (failedOrExploded.length > 0) {
    const explodedFirst = failedOrExploded.find((r) => r.exploded);
    if (explodedFirst) {
      worstSeed = explodedFirst.seed;
    } else {
      worstSeed = failedOrExploded.reduce((worst, cur) =>
        isWorseValue(cur.primaryMetricValue, worst.primaryMetricValue) ? cur : worst
      ).seed;
    }
  } else if (validPrimaryEntries.length > 0) {
    worstSeed = validPrimaryEntries.reduce((worst, cur) =>
      isWorseValue(cur.primaryMetricValue, worst.primaryMetricValue) ? cur : worst
    ).seed;
  }

  let medianSeed: number | null = null;
  if (validPrimaryEntries.length > 0 && primaryDist) {
    medianSeed = validPrimaryEntries.reduce((best, cur) =>
      Math.abs(cur.primaryMetricValue - primaryDist.median) < Math.abs(best.primaryMetricValue - primaryDist.median)
        ? cur
        : best
    ).seed;
  }

  // Phase 2: Smart selective rendering for representative seeds (worst + median) when GL is available
  if (renderMode === "anomalies_and_median" && glBackend !== "none") {
    const renderTargets = Array.from(
      new Set([worstSeed, medianSeed].filter((s): s is number => s !== null))
    );
    for (const targetSeed of renderTargets) {
      opts.signal?.throwIfAborted();
      const rec = seedRecords.find((r) => r.seed === targetSeed);
      if (!rec || rec.video || rec.keyframes.length > 0) continue;
      try {
        const { res, dir } = await runSingleSeed(targetSeed, true);
        if (res.report) {
          rec.video = res.report.artifacts.video ? safeResolveArtifact(dir, res.report.artifacts.video) : rec.video;
          const plots = res.report.artifacts.plots.map((p) => safeResolveArtifact(dir, p)).filter((p): p is string => p !== null);
          const keyframes = res.report.artifacts.keyframes.map((p) => safeResolveArtifact(dir, p)).filter((p): p is string => p !== null);
          if (plots.length) rec.plots = plots;
          if (keyframes.length) rec.keyframes = keyframes;
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
      }
    }
  }

  // Aggregate all metric keys across valid non-exploded seeds
  const allMetricKeys = new Set<string>();
  for (const r of seedRecords) {
    if (r.exploded) continue;
    for (const k of Object.keys(r.metrics)) allMetricKeys.add(k);
  }

  const aggregatedMetrics: Record<string, number | null> = {
    pass_rate: passRate,
    exploded_count: explodedSeeds,
    seed_count: totalSeeds,
    worst_seed: worstSeed,
  };

  for (const key of allMetricKeys) {
    const vals = seedRecords
      .filter((r) => !r.exploded)
      .map((r) => r.metrics[key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const dist = computeMetricDistribution(vals);
    aggregatedMetrics[key] = dist ? dist.mean : null;
    aggregatedMetrics[`${key}_mean`] = dist ? dist.mean : null;
    aggregatedMetrics[`${key}_std`] = dist ? dist.std : null;
    aggregatedMetrics[`${key}_min`] = dist ? dist.min : null;
    aggregatedMetrics[`${key}_median`] = dist ? dist.median : null;
    aggregatedMetrics[`${key}_p95`] = dist ? dist.p95 : null;
    aggregatedMetrics[`${key}_max`] = dist ? dist.max : null;
  }

  const batchSummary: SeedBatchSummary = {
    totalSeeds,
    completedSeeds,
    passedSeeds,
    explodedSeeds,
    passRate,
    primaryMetric,
    mean: primaryDist?.mean ?? null,
    std: primaryDist?.std ?? null,
    min: primaryDist?.min ?? null,
    median: primaryDist?.median ?? null,
    p95: primaryDist?.p95 ?? null,
    max: primaryDist?.max ?? null,
    worstSeed,
    medianSeed,
    workers,
    renderMode,
    seeds: seedRecords,
  };

  const wallSec = Number(((Date.now() - startedAt) / 1000).toFixed(3));
  const worstRecord = worstSeed !== null ? seedRecords.find((r) => r.seed === worstSeed) : undefined;
  const medianRecord = medianSeed !== null ? seedRecords.find((r) => r.seed === medianSeed) : undefined;
  const repVideo = worstRecord?.video ?? medianRecord?.video ?? null;
  const repPlots = Array.from(new Set([...(worstRecord?.plots ?? []), ...(medianRecord?.plots ?? [])]));
  const repKeyframes = Array.from(new Set([...(worstRecord?.keyframes ?? []), ...(medianRecord?.keyframes ?? [])]));

  const allPhysicalChecksPassed = seedRecords.every(
    (r) => r.runnerStatus === "completed" && r.reportStatus === "valid" && !r.exploded &&
      (validReports.get(r.seed)?.checks.every((c) => c.passed) ?? false)
  );
  const seedsWithPrimaryMetric = seedRecords.filter((r) => r.primaryMetricValue !== null).length;

  const diagnostics = [
    `多种子评测 ${passedSeeds}/${totalSeeds} 通过 (${Math.round(passRate * 100)}%)`,
    explodedSeeds > 0 ? `物理发散 ${explodedSeeds} 个` : "0 发散",
    primaryDist
      ? `${primaryMetric}: mean=${primaryDist.mean}, p95=${primaryDist.p95}, max=${primaryDist.max}`
      : `${primaryMetric}: 无有效数值`,
    worstSeed !== null ? `最差 Seed #${worstSeed}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  if (completedSeeds === 0 && explodedSeeds === totalSeeds) {
    const anyTimedOut = seedRecords.some((r) => r.runnerStatus === "timeout");
    const allMissing = seedRecords.every((r) => r.reportStatus === "missing");
    if (allMissing) {
      return {
        runnerStatus: anyTimedOut ? "timeout" : "error",
        reportStatus: "missing",
        exitCode: 1,
        report: null,
        diagnostics: `全部 ${totalSeeds} 个种子均未生成有效 metrics.json。${worstRecord?.diagnostics ?? ""}`,
        stderrTail: worstRecord?.stderrTail ?? "",
        glBackend,
      };
    }
  }

  const aggregatedReport: SimReport = {
    status: completedSeeds > 0 ? "completed" : "error",
    exploded: explodedSeeds > 0,
    wall_time_sec: wallSec,
    metrics: aggregatedMetrics,
    checks: [
      {
        name: "all_seeds_finite",
        passed: explodedSeeds === 0,
        detail: `${totalSeeds - explodedSeeds}/${totalSeeds} 个种子未发散`,
      },
      {
        name: "all_seeds_checks_passed",
        passed: allPhysicalChecksPassed,
        detail: allPhysicalChecksPassed ? "全部种子子检查项通过" : "存在未通过子检查项的种子",
      },
      {
        name: "all_seeds_have_primary_metric",
        passed: seedsWithPrimaryMetric === totalSeeds,
        detail: `${seedsWithPrimaryMetric}/${totalSeeds} 个种子提供有效 ${primaryMetric}`,
      },
    ],
    artifacts: {
      video: repVideo,
      plots: repPlots,
      keyframes: repKeyframes,
    },
    diagnostics,
    seed_batch: batchSummary,
  };

  writeJsonAtomic(join(opts.outDir, "metrics.json"), aggregatedReport);
  writeJsonAtomic(join(opts.outDir, "seed_summary.json"), batchSummary);

  return {
    runnerStatus: "completed",
    reportStatus: "valid",
    exitCode: explodedSeeds === 0 ? 0 : 1,
    report: aggregatedReport,
    diagnostics,
    stderrTail: worstRecord?.stderrTail ?? "",
    glBackend,
  };
}
