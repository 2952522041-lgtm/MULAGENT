import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CondaEnvInfo {
  name: string;
  path: string;
}

const CONDA_AND_GL_CACHE_TTL_MS = 5 * 60_000;
let condaEnvCache: { fetchedAt: number; value: { condaBin: string | null; envs: CondaEnvInfo[] } } | null = null;
const glBackendCache = new Map<string, { fetchedAt: number; value: "egl" | "osmesa" | "none" }>();

export function clearEnvironmentProbeCache(): void {
  condaEnvCache = null;
  glBackendCache.clear();
}

/**
 * Auto-discovers local Conda binary and environments with 5-minute TTL cache (§6.1, OPT-10).
 */
export async function discoverCondaEnvironments(
  opts: { forceRefresh?: boolean } = {},
): Promise<{ condaBin: string | null; envs: CondaEnvInfo[] }> {
  const now = Date.now();
  if (!opts.forceRefresh && condaEnvCache && now - condaEnvCache.fetchedAt < CONDA_AND_GL_CACHE_TTL_MS) {
    return condaEnvCache.value;
  }

  const candidates = [
    "conda",
    join(homedir(), "miniconda3/bin/conda"),
    join(homedir(), "anaconda3/bin/conda"),
    join(homedir(), "miniforge3/bin/conda"),
    join(homedir(), "mambaforge/bin/conda"),
    "/opt/conda/bin/conda",
  ];

  for (const bin of candidates) {
    if (bin !== "conda" && !existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(bin, ["info", "--envs", "--json"], {
        encoding: "utf8",
        timeout: 8000,
      });
      const parsed = JSON.parse(stdout) as { envs?: string[] };
      const envs = (parsed.envs ?? []).map((p) => ({
        name: p.endsWith("miniconda3") || p.endsWith("anaconda3") ? "base" : basename(p),
        path: p,
      }));
      const value = { condaBin: bin, envs };
      condaEnvCache = { fetchedAt: Date.now(), value };
      return value;
    } catch {
      // try next candidate
    }
  }
  const empty = { condaBin: null, envs: [] };
  condaEnvCache = { fetchedAt: Date.now(), value: empty };
  return empty;
}

/**
 * Probes offscreen rendering in a fresh subprocess of the selected Conda env with 5-minute TTL cache (§6.1, OPT-10):
 * EGL -> OSMesa -> none (numeric metrics only).
 */
export async function probeMuJoCoGlBackend(
  condaBin: string | null,
  condaEnv?: string,
  signal?: AbortSignal,
  opts: { forceRefresh?: boolean } = {},
): Promise<"egl" | "osmesa" | "none"> {
  const cacheKey = `${condaBin ?? ""}::${condaEnv ?? ""}`;
  const now = Date.now();
  const cached = glBackendCache.get(cacheKey);
  if (!opts.forceRefresh && cached && now - cached.fetchedAt < CONDA_AND_GL_CACHE_TTL_MS) {
    return cached.value;
  }

  const probePy =
    "import mujoco; m=mujoco.MjModel.from_xml_string('<mujoco><worldbody><geom type=\"sphere\" size=\".1\"/></worldbody></mujoco>'); d=mujoco.MjData(m); r=mujoco.Renderer(m,64,64); r.update_scene(d); r.render(); print('OK')";

  for (const gl of ["egl", "osmesa"] as const) {
    signal?.throwIfAborted();
    try {
      const cmd = condaBin && condaEnv ? condaBin : "python3";
      const args =
        condaBin && condaEnv
          ? ["run", "--no-capture-output", "-n", condaEnv, "python", "-c", probePy]
          : ["-c", probePy];
      const { stdout } = await execFileAsync(cmd, args, {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, MUJOCO_GL: gl },
        signal,
      });
      if (stdout.includes("OK")) {
        glBackendCache.set(cacheKey, { fetchedAt: Date.now(), value: gl });
        return gl;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      // try fallback
    }
  }
  glBackendCache.set(cacheKey, { fetchedAt: Date.now(), value: "none" });
  return "none";
}

