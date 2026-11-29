export * from "./environment-probes.js";
export { computeMetricDistribution } from "./seed-batch.js";
import { runSeedBatch } from "./seed-batch.js";
import { probeMuJoCoGlBackend } from "./environment-probes.js";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  SimReportSchema,
  type MetricDirection, type SimReport
} from "@simflow/protocol";


export interface MuJoCoRunOpts {
  condaBin?: string;
  condaEnv?: string;
  cwd: string;
  command: string;
  outDir: string;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  preferredGl?: "egl" | "osmesa" | "none";
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onProcessSpawn?: (info: { pid: number; pgid: number; outDir: string }) => void;
  onProcessExit?: (info: { pid: number; outDir: string }) => void;
}

export interface MuJoCoMultiSeedOpts extends Omit<MuJoCoRunOpts, "preferredGl" | "onProcessSpawn" | "onProcessExit"> {
  seeds?: number[];
  seedCount?: number;
  workers?: number;
  renderMode?: "anomalies_and_median" | "none" | "all";
  primaryMetric?: string;
  metricDirection?: MetricDirection;
  preferredGl?: "egl" | "osmesa" | "none";
  evaluateSeedPass?: (report: SimReport) => boolean;
  onProcessSpawn?: (info: { pid: number; pgid: number; seed: number; outDir: string }) => void;
  onProcessExit?: (info: { pid: number; seed: number; outDir: string }) => void;
  onProgress?: (progress: {
    completed: number;
    total: number;
    seed: number;
    passed: boolean;
    exploded: boolean;
    primaryMetricValue: number | null;
  }) => void;
}

export interface MuJoCoRunResult {
  runnerStatus: "completed" | "timeout" | "error" | "stalled";
  reportStatus: "valid" | "invalid" | "missing";
  exitCode: number | null;
  report: SimReport | null;
  diagnostics: string;
  stderrTail: string;
  glBackend: "egl" | "osmesa" | "none";
}

/**
 * Executes MuJoCo single or multi-seed concurrent rollouts inside isolated Linux process groups (PGID)
 * for clean Kill Switch termination (§5.3, §6.2).
 */
export class MuJoCoSimRunner {
  private readonly activeStops = new Set<() => void>();

  killActive(): void {
    for (const stop of this.activeStops) stop();
  }

  async run(opts: MuJoCoRunOpts): Promise<MuJoCoRunResult> {
    opts.signal?.throwIfAborted();
    mkdirSync(opts.outDir, { recursive: true });
    const metricsPath = join(opts.outDir, "metrics.json");
    const previousReport = statSync(metricsPath, { bigint: true, throwIfNoEntry: false });
    const glBackend = opts.preferredGl ?? await probeMuJoCoGlBackend(opts.condaBin ?? null, opts.condaEnv, opts.signal);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SIMFLOW_HOST_TIMEOUT_SECONDS: String(opts.timeoutSeconds),
      ...opts.env,
      SIMFLOW_OUT_DIR: opts.outDir,
      ...(glBackend !== "none" ? { MUJOCO_GL: glBackend } : {}),
    };

    const condaBin = opts.condaEnv ? opts.condaBin : undefined;
    const args = condaBin
      ? ["run", "--no-capture-output", "-n", opts.condaEnv!, "bash", "-c", opts.command]
      : ["-c", opts.command];

    let stderr = "";
    let timedOut = false;
    let spawnError = "";

    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(condaBin ?? "bash", args, {
        cwd: opts.cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid) {
        opts.onProcessSpawn?.({ pid: child.pid, pgid: child.pid, outDir: opts.outDir });
      }
      let escalation: NodeJS.Timeout | undefined;
      const stop = () => {
        if (escalation || !child.pid) return;
        signalProcessGroup(child, "SIGTERM");
        escalation = setTimeout(() => signalProcessGroup(child, "SIGKILL"), 2_000);
        escalation.unref();
      };
      this.activeStops.add(stop);
      opts.signal?.addEventListener("abort", stop, { once: true });
      if (opts.signal?.aborted) stop();
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutSeconds * 1000);

      child.stdout.on("data", (c: Buffer) => opts.onStdout?.(c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => {
        const s = c.toString("utf8");
        stderr = (stderr + s).slice(-4000);
        opts.onStderr?.(s);
      });

      child.on("error", (err) => { spawnError = err.message; });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (escalation) {
          clearTimeout(escalation);
          signalProcessGroup(child, "SIGKILL");
        }
        this.activeStops.delete(stop);
        opts.signal?.removeEventListener("abort", stop);
        if (child.pid) {
          opts.onProcessExit?.({ pid: child.pid, outDir: opts.outDir });
        }
        resolve(code);
      });
    });

    opts.signal?.throwIfAborted();
    const stderrTail = stderr.trim().slice(-4000);
    const runnerStatus: "completed" | "timeout" | "error" = timedOut
      ? "timeout"
      : exitCode === 0
        ? "completed"
        : "error";

    // Parse and strictly validate metrics.json (§6.2)
    const reportStat = statSync(metricsPath, { bigint: true, throwIfNoEntry: false });
    const stale = previousReport && reportStat && previousReport.ino === reportStat.ino &&
      previousReport.mtimeNs === reportStat.mtimeNs && previousReport.ctimeNs === reportStat.ctimeNs;
    if (!reportStat?.isFile() || stale) {
      return {
        runnerStatus,
        reportStatus: "missing",
        exitCode,
        report: null,
        diagnostics: spawnError || (timedOut
          ? `MuJoCo 仿真超时 (${opts.timeoutSeconds}s) 且未生成 metrics.json`
          : `仿真进程退出码=${exitCode}，缺少本次生成的 metrics.json 报告`),
        stderrTail: stderrTail || spawnError,
        glBackend,
      };
    }

    try {
      const rawJson = JSON.parse(readFileSync(metricsPath, "utf8")) as unknown;
      const parsed = SimReportSchema.safeParse(rawJson);
      if (!parsed.success) {
        return {
          runnerStatus,
          reportStatus: "invalid",
          exitCode,
          report: null,
          diagnostics: `metrics.json 格式校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`,
          stderrTail,
          glBackend,
        };
      }
      for (const [k, v] of Object.entries(parsed.data.metrics)) {
        if (v !== null && !Number.isFinite(v)) {
          return {
            runnerStatus,
            reportStatus: "invalid",
            exitCode,
            report: null,
            diagnostics: `指标 ${k} 为非有限值 (${String(v)})，禁止放行。`,
            stderrTail,
            glBackend,
          };
        }
      }
      return {
        runnerStatus: runnerStatus === "completed" ? parsed.data.status : runnerStatus,
        reportStatus: "valid",
        exitCode,
        report: parsed.data,
        diagnostics: parsed.data.diagnostics ?? "",
        stderrTail,
        glBackend,
      };
    } catch (err) {
      return {
        runnerStatus,
        reportStatus: "invalid",
        exitCode,
        report: null,
        diagnostics: `metrics.json 解析失败（可能被截断）: ${err instanceof Error ? err.message : String(err)}`,
        stderrTail,
        glBackend,
      };
    }
  }

  runMultiSeed(opts: MuJoCoMultiSeedOpts): Promise<MuJoCoRunResult> {
    return runSeedBatch(opts, seed => this.run(seed));
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
  }
}
