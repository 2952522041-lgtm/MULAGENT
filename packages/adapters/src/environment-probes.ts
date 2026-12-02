import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LocalAgentCli } from "@simflow/protocol";

import { agentCliEnvironment, type DiscoveredAgentCli } from "./agent-cli-discovery.js";

const run = promisify(execFile);
export async function probeEnvironment() {
  const git = await run("git", ["--version"], { timeout: 3000 }).catch(() => null);
  // git help writes the supported flags even when the synopsis exits with 129.
  const help = await run("git", ["merge-tree", "-h"], { timeout: 3000 })
    .then(({ stdout }) => stdout, error => String(error.stdout ?? "") + String(error.stderr ?? ""));
  return { nodeVersion: process.version, nodePath: process.execPath, gitVersion: git?.stdout.trim() ?? null,
    gitMergeTree: help.includes("--write-tree") };
}

export async function probeLogin(agent: DiscoveredAgentCli): Promise<LocalAgentCli> {
  let loginStatus: LocalAgentCli["loginStatus"] = "unknown";
  const codex = agent.runtime === "codex";
  if (codex || agent.workspaceMcp === "claude") {
    try {
      const { stdout, stderr } = await run(agent.path, codex ? ["login", "status"] : ["auth", "status", "--json"],
        { env: agentCliEnvironment(process.env, agent.path), timeout: 3000, maxBuffer: 64 * 1024 });
      if (codex && /not logged in/i.test(stdout + stderr)) loginStatus = "unauthenticated";
      else if (codex && /logged in/i.test(stdout + stderr)) loginStatus = "authenticated";
      if (!codex) {
        const state = JSON.parse(stdout).loggedIn;
        if (typeof state === "boolean") loginStatus = state ? "authenticated" : "unauthenticated";
      }
    } catch (error) {
      const result = error as { stdout?: string; stderr?: string };
      if (/not logged in|"loggedIn"\s*:\s*false/i.test((result.stdout ?? "") + (result.stderr ?? ""))) loginStatus = "unauthenticated";
    }
  }
  return { ...agent, loginStatus };
}
