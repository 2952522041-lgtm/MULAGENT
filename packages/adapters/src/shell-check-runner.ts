import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "@simflow/protocol";

export interface ShellCheckRunOpts {
  condaBin?: string;
  condaEnv?: string;
  cwd: string;
  command: string;
  outDir: string;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ShellCheckRunResult {
  check: CheckResult;
  logPath: string;
  diagnostics: string;
}

/**
 * Runs deterministic shell/build/test gate commands inside an isolated process group (PGID)
 * so timeouts and Kill Switch cancellation terminate the entire subprocess tree cleanly.
 */
export class ShellCheckRunner {
  private readonly activeStops = new Set<() => void>();

  killActive(): void {
    for (const stop of this.activeStops) stop();
  }

  async run(opts: ShellCheckRunOpts): Promise<ShellCheckRunResult> {
    opts.signal?.throwIfAborted();
    mkdirSync(opts.outDir, { recursive: true });
    const startedAt = Date.now();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      SIMFLOW_OUT_DIR: opts.outDir,
    };

    const condaBin = opts.condaEnv ? opts.condaBin : undefined;
    const args = condaBin
      ? ["run", "--no-capture-output", "-n", opts.condaEnv!, "bash", "-c", opts.command]
      : ["-c", opts.command];

    let stdout = "";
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

      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout = (stdout + text).slice(-16_000);
        opts.onStdout?.(text);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr = (stderr + text).slice(-16_000);
        opts.onStderr?.(text);
      });

      child.on("error", (err) => {
        spawnError = err.message;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (escalation) {
          clearTimeout(escalation);
          signalProcessGroup(child, "SIGKILL");
        }
        this.activeStops.delete(stop);
        opts.signal?.removeEventListener("abort", stop);
        resolve(code);
      });
    });

    opts.signal?.throwIfAborted();
    const durationMs = Date.now() - startedAt;
    const passed = !timedOut && !spawnError && exitCode === 0;
    const stdoutTail = stdout.trim().slice(-4000);
    const stderrTail = (stderr.trim() || spawnError).slice(-4000);

    const logPath = join(opts.outDir, "check.log");
    const logContent = [
      `$ ${opts.command}`,
      `cwd: ${opts.cwd}`,
      `exitCode: ${exitCode === null ? "null" : String(exitCode)}`,
      `timedOut: ${String(timedOut)}`,
      `durationMs: ${durationMs}`,
      stdout ? `\n--- STDOUT ---\n${stdout}` : "",
      stderr || spawnError ? `\n--- STDERR ---\n${stderr || spawnError}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    writeFileSync(logPath, logContent, "utf8");

    const diagnostics = passed
      ? `命令门禁通过 (${(durationMs / 1000).toFixed(1)}s)`
      : timedOut
        ? `命令门禁超时 (${opts.timeoutSeconds}s)`
        : spawnError
          ? `命令启动失败：${spawnError}`
          : `命令门禁失败 (退出码 ${exitCode})${stderrTail ? `：${stderrTail.split("\n").at(-1)}` : ""}`;

    return {
      check: {
        passed,
        exitCode,
        timedOut,
        command: opts.command,
        durationMs,
        stdoutTail,
        stderrTail,
      },
      logPath,
      diagnostics,
    };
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
