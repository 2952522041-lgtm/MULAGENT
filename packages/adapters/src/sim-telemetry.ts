import { execFile } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SimProcessInfo {
  pid: number;
  pgid: number;
  seed?: number;
  outDir: string;
  startedAt: number;
}

export interface SimProcessStats {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  cpuPercent: number;
  rssMb: number;
  etime: string;
  command: string;
}

export interface SimDirFileEntry {
  relPath: string;
  sizeBytes: number;
  ageSec: number;
}

export interface SimHeartbeatSnapshot {
  relPath: string;
  ageSec: number;
  data: Record<string, unknown>;
}

export interface SimTelemetrySnapshot {
  capturedAt: number;
  elapsedSec: number;
  command: string;
  activeProcessCount: number;
  processes: SimProcessStats[];
  totalStdoutBytes: number;
  totalStderrBytes: number;
  secondsSinceLastLog: number | null;
  stdoutTail: string;
  stderrTail: string;
  multiSeedProgress?: {
    completed: number;
    total: number;
    lastSeed: number | null;
    secondsSinceLastSeed: number | null;
  };
  outputDir: {
    fileCount: number;
    secondsSinceLastFileWrite: number | null;
    recentFiles: SimDirFileEntry[];
  };
  heartbeats: SimHeartbeatSnapshot[];
  previewImagePaths: string[];
  heartbeatPaths: string[];
  deltaSinceLastCheck?: {
    intervalSec: number;
    logBytesDelta: number;
    newFileWrites: boolean;
    simTimeDeltas: Record<string, number>;
  };
  evidenceSummary: string;
}

interface ScannedOutput {
  fileCount: number;
  latestMtimeMs: number | null;
  recentFiles: SimDirFileEntry[];
  heartbeats: SimHeartbeatSnapshot[];
  previewImagePaths: string[];
  heartbeatPaths: string[];
}

export function scanOutputDir(rootDir: string, nowMs: number, activeDirs: string[]): ScannedOutput {
  if (!existsSync(rootDir)) {
    return {
      fileCount: 0,
      latestMtimeMs: null,
      recentFiles: [],
      heartbeats: [],
      previewImagePaths: [],
      heartbeatPaths: [],
    };
  }

  const files = new Map<string, { absPath: string; relPath: string; sizeBytes: number; mtimeMs: number }>();
  const recordFile = (absPath: string): void => {
    if (files.has(absPath)) return;
    try {
      const stat = lstatSync(absPath, { throwIfNoEntry: false });
      if (stat?.isFile()) {
        files.set(absPath, { absPath, relPath: relative(rootDir, absPath), sizeBytes: stat.size, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // The file may have been replaced while the simulation was writing.
    }
  };

  // Capture live evidence before the broader scan hits its file limit.
  const livePaths = new Set<string>();
  for (const dir of new Set(activeDirs.map((dir) => resolve(dir)))) {
    const rel = relative(rootDir, dir);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    for (const name of ["heartbeat.json", "live_preview.png"]) {
      const path = join(dir, name);
      livePaths.add(path);
      recordFile(path);
    }
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || files.size >= 200) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.size >= 200) break;
      if (entry.name.includes(".tmp.")) continue;
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath, depth + 1);
      } else if (entry.isFile()) {
        recordFile(absPath);
      }
    }
  };
  walk(resolve(rootDir), 0);
  const allFiles = [...files.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);

  const latestMtimeMs = allFiles[0]?.mtimeMs ?? null;
  const recentFiles: SimDirFileEntry[] = allFiles.slice(0, 20).map((f) => ({
    relPath: f.relPath,
    sizeBytes: f.sizeBytes,
    ageSec: Number(Math.max(0, (nowMs - f.mtimeMs) / 1000).toFixed(1)),
  }));

  const heartbeats: SimHeartbeatSnapshot[] = [];
  const heartbeatPaths: string[] = [];
  const evidenceFiles = [...allFiles].sort((a, b) => Number(livePaths.has(b.absPath)) - Number(livePaths.has(a.absPath)));
  for (const f of evidenceFiles) {
    if (heartbeats.length >= 6) break;
    if (!f.relPath.endsWith("heartbeat.json") || f.sizeBytes === 0 || f.sizeBytes > 256 * 1024) continue;
    try {
      const parsed = JSON.parse(readFileSync(f.absPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        heartbeats.push({
          relPath: f.relPath,
          ageSec: Number(Math.max(0, (nowMs - f.mtimeMs) / 1000).toFixed(1)),
          data: parsed as Record<string, unknown>,
        });
        heartbeatPaths.push(f.absPath);
      }
    } catch {
      // Ignore partially written or invalid heartbeat
    }
  }

  const previewImagePaths = evidenceFiles
    .filter((f) => f.relPath.endsWith("live_preview.png") && f.sizeBytes > 0 && f.sizeBytes <= 10 * 1024 * 1024)
    .slice(0, 2)
    .map((f) => f.absPath);

  return {
    fileCount: allFiles.length,
    latestMtimeMs,
    recentFiles,
    heartbeats,
    previewImagePaths,
    heartbeatPaths,
  };
}

function parsePsOutput(stdout: string): SimProcessStats[] {
  const rows: SimProcessStats[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      stat: match[4]!,
      cpuPercent: Number(match[5]),
      rssMb: Number((Number(match[6]) / 1024).toFixed(1)),
      etime: match[7]!,
      command: (match[8] ?? "").slice(0, 220),
    });
  }
  return rows;
}

async function sampleProcessGroupStats(procs: SimProcessInfo[]): Promise<SimProcessStats[]> {
  if (procs.length === 0 || process.platform === "win32") return [];
  const pgids = Array.from(new Set(procs.map((p) => p.pgid).filter((n) => Number.isInteger(n) && n > 0)));
  const pids = Array.from(new Set(procs.map((p) => p.pid).filter((n) => Number.isInteger(n) && n > 0)));
  const format = "pid=,ppid=,pgid=,stat=,%cpu=,rss=,etime=,args=";

  if (pgids.length > 0) {
    try {
      const { stdout } = await execFileAsync("ps", ["-o", format, "-g", pgids.join(",")], {
        encoding: "utf8",
        timeout: 3_000,
      });
      const parsed = parsePsOutput(stdout);
      if (parsed.length > 0) return parsed;
    } catch {
      // Fallback to PID lookup below
    }
  }

  if (pids.length > 0) {
    try {
      const { stdout } = await execFileAsync("ps", ["-o", format, "-p", pids.join(",")], {
        encoding: "utf8",
        timeout: 3_000,
      });
      return parsePsOutput(stdout);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Tracks live stdout/stderr, active process groups, multi-seed progress, and output directory
 * heartbeat/preview files during a MuJoCo simulation execution so a companion AI watchdog can
 * diagnose hangs or spinning loops mid-run.
 */
export class SimTelemetryTracker {
  public readonly startedAt: number;
  private lastStdoutAt: number | null = null;
  private lastStderrAt: number | null = null;
  private totalStdoutBytes = 0;
  private totalStderrBytes = 0;
  private stdoutTail = "";
  private stderrTail = "";
  private readonly activeProcs = new Map<number, SimProcessInfo>();
  private multiSeedState: { completed: number; total: number; lastSeed: number | null; lastAt: number | null } | null = null;

  private prevCheck: {
    atMs: number;
    totalLogBytes: number;
    latestFileMtimeMs: number | null;
    simTimes: Map<string, number>;
  } | null = null;

  constructor(
    private readonly command: string,
    private readonly outDir: string,
    nowMs = Date.now(),
  ) {
    this.startedAt = nowMs;
  }

  recordStdout(chunk: string): void {
    this.lastStdoutAt = Date.now();
    this.totalStdoutBytes += Buffer.byteLength(chunk, "utf8");
    this.stdoutTail = (this.stdoutTail + chunk).slice(-4000);
  }

  recordStderr(chunk: string): void {
    this.lastStderrAt = Date.now();
    this.totalStderrBytes += Buffer.byteLength(chunk, "utf8");
    this.stderrTail = (this.stderrTail + chunk).slice(-4000);
  }

  recordProcessSpawn(info: { pid: number; pgid: number; seed?: number; outDir: string }): void {
    this.activeProcs.set(info.pid, { ...info, startedAt: Date.now() });
  }

  recordProcessExit(pid: number): void {
    this.activeProcs.delete(pid);
  }

  recordMultiSeedProgress(completed: number, total: number, seed: number): void {
    this.multiSeedState = { completed, total, lastSeed: seed, lastAt: Date.now() };
  }

  getStderrTail(): string {
    return this.stderrTail.trim().slice(-4000);
  }

  getStdoutTail(): string {
    return this.stdoutTail.trim().slice(-4000);
  }

  async collectSnapshot(nowMs = Date.now()): Promise<SimTelemetrySnapshot> {
    const elapsedSec = Number(Math.max(0, (nowMs - this.startedAt) / 1000).toFixed(1));
    const lastLogAt = Math.max(this.lastStdoutAt ?? 0, this.lastStderrAt ?? 0) || null;
    const secondsSinceLastLog = lastLogAt !== null ? Number(Math.max(0, (nowMs - lastLogAt) / 1000).toFixed(1)) : null;

    const procs = Array.from(this.activeProcs.values());
    const processes = await sampleProcessGroupStats(procs);
    const scanned = scanOutputDir(this.outDir, nowMs, Array.from(this.activeProcs.values(), (p) => p.outDir));
    const secondsSinceLastFileWrite =
      scanned.latestMtimeMs !== null ? Number(Math.max(0, (nowMs - scanned.latestMtimeMs) / 1000).toFixed(1)) : null;

    const totalLogBytes = this.totalStdoutBytes + this.totalStderrBytes;
    const currentSimTimes = new Map<string, number>();
    for (const hb of scanned.heartbeats) {
      const simTime = hb.data.sim_time;
      if (typeof simTime === "number" && Number.isFinite(simTime)) {
        currentSimTimes.set(hb.relPath, simTime);
      }
    }

    let deltaSinceLastCheck: SimTelemetrySnapshot["deltaSinceLastCheck"];
    if (this.prevCheck) {
      const simTimeDeltas: Record<string, number> = {};
      for (const [relPath, simTime] of currentSimTimes.entries()) {
        const prev = this.prevCheck.simTimes.get(relPath);
        if (prev !== undefined) {
          simTimeDeltas[relPath] = Number((simTime - prev).toFixed(4));
        }
      }
      deltaSinceLastCheck = {
        intervalSec: Number(Math.max(0, (nowMs - this.prevCheck.atMs) / 1000).toFixed(1)),
        logBytesDelta: totalLogBytes - this.prevCheck.totalLogBytes,
        newFileWrites:
          scanned.latestMtimeMs !== null &&
          (this.prevCheck.latestFileMtimeMs === null || scanned.latestMtimeMs > this.prevCheck.latestFileMtimeMs),
        simTimeDeltas,
      };
    }

    this.prevCheck = {
      atMs: nowMs,
      totalLogBytes,
      latestFileMtimeMs: scanned.latestMtimeMs,
      simTimes: currentSimTimes,
    };

    const totalCpu = processes.reduce((acc, p) => acc + p.cpuPercent, 0);
    const primaryHb = scanned.heartbeats[0]?.data;
    const hbSummary = primaryHb
      ? [
          typeof primaryHb.sim_time === "number" ? `sim_t=${primaryHb.sim_time.toFixed(2)}s` : undefined,
          typeof primaryHb.looping_ratio === "number" ? `loop_ratio=${primaryHb.looping_ratio.toFixed(1)}` : undefined,
          typeof primaryHb.error_trend === "string" ? `err=${primaryHb.error_trend}` : undefined,
        ]
          .filter(Boolean)
          .join(", ")
      : undefined;

    const evidenceParts = [
      `运行 ${elapsedSec}s`,
      `活跃进程 ${processes.length || procs.length} 个 (CPU ${totalCpu.toFixed(0)}%)`,
      secondsSinceLastLog !== null ? `距上次日志 ${secondsSinceLastLog}s` : "无日志输出",
      secondsSinceLastFileWrite !== null ? `距上次落盘 ${secondsSinceLastFileWrite}s` : "输出目录为空",
      hbSummary ? `心跳(${hbSummary})` : undefined,
      scanned.previewImagePaths.length > 0 ? `实时截图 ${scanned.previewImagePaths.length} 张` : undefined,
    ].filter(Boolean);

    return {
      capturedAt: nowMs,
      elapsedSec,
      command: this.command,
      activeProcessCount: processes.length || procs.length,
      processes,
      totalStdoutBytes: this.totalStdoutBytes,
      totalStderrBytes: this.totalStderrBytes,
      secondsSinceLastLog,
      stdoutTail: this.stdoutTail.slice(-2000),
      stderrTail: this.stderrTail.slice(-2000),
      ...(this.multiSeedState
        ? {
            multiSeedProgress: {
              completed: this.multiSeedState.completed,
              total: this.multiSeedState.total,
              lastSeed: this.multiSeedState.lastSeed,
              secondsSinceLastSeed:
                this.multiSeedState.lastAt !== null
                  ? Number(Math.max(0, (nowMs - this.multiSeedState.lastAt) / 1000).toFixed(1))
                  : null,
            },
          }
        : {}),
      outputDir: {
        fileCount: scanned.fileCount,
        secondsSinceLastFileWrite,
        recentFiles: scanned.recentFiles,
      },
      heartbeats: scanned.heartbeats,
      previewImagePaths: scanned.previewImagePaths,
      heartbeatPaths: scanned.heartbeatPaths,
      deltaSinceLastCheck,
      evidenceSummary: evidenceParts.join("，"),
    };
  }
}
