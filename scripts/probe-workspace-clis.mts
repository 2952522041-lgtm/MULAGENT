// Run from the repository with pnpm probe:workspace-clis [agy|claude|gemini].
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAcpAdapter } from "../packages/adapters/src/agy-adapter.js";
import { agentCliConfigPath, AgentRegistry } from "../packages/daemon/src/agent-registry.js";
import { WorkspaceMcpServer } from "../packages/daemon/src/workspace-mcp.js";
import { workspaceTools } from "../packages/daemon/src/workspace-prompts.js";
import type { UnifiedAgentEvent } from "../packages/protocol/src/types.js";

type Runtime = "agy" | "cli:claude" | "cli:gemini";
type Role = "reviewer" | "lead";
const cases: [Runtime, Role][] = [
  ["agy", "reviewer"], ["cli:claude", "lead"], ["cli:claude", "reviewer"],
  ["cli:gemini", "lead"], ["cli:gemini", "reviewer"],
];

async function probe(runtime: Runtime, role: Role) {
  const started = Date.now();
  const originalDir = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), "simflow-cli-probe-"));
  const agy = new AgyAcpAdapter({ cwd: dir, sandbox: true });
  const registry = new AgentRegistry({ agy, codex: agy }, agentCliConfigPath(process.env.SIMFLOW_DATA_DIR || join(homedir(), ".simflow")));
  const mcp = new WorkspaceMcpServer();
  const needsMcp = runtime === "agy" || role === "lead";
  const result = { runtime, role, stage: "setup", evidenceRead: false, statusCalls: 0, mcpReceipt: needsMcp ? false : null,
    usage: null as Extract<UnifiedAgentEvent, { type: "turn_complete" }>["usage"] | null, clean: false, error: "" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let off = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    process.chdir(dir);
    const evidence = randomBytes(16).toString("hex");
    const receipt = randomBytes(16).toString("hex");
    await mkdir("evidence");
    await writeFile("evidence/review.patch", `diff --git a/demo b/demo\n--- a/demo\n+++ b/demo\n@@ -1 +1 @@\n-old\n+${evidence}\n`, { mode: 0o444 });
    git("init", "-q");
    git("add", "--", "evidence/review.patch");
    git("-c", "user.email=probe@localhost", "-c", "user.name=Probe", "-c", "commit.gpgsign=false", "commit", "-qm", "probe fixture");
    const baseline = git("rev-parse", "HEAD");
    const endpoint = needsMcp ? await mcp.register("probe", workspaceTools(async (name, args) => {
      if (name !== "workspace_control" || !args || typeof args !== "object" || !("action" in args) || args.action !== "status") throw new Error("Probe supports status only");
      result.statusCalls++;
      return { receipt };
    })) : undefined;
    const adapter = runtime === "agy" ? agy : role === "lead" || runtime === "cli:gemini"
      ? registry.workspaceLead(runtime, role === "reviewer") : registry.get(runtime);
    const run = async () => {
      result.stage = "initialize";
      await adapter.start();
      controller.signal.throwIfAborted();
      result.stage = "session";
      const sessionId = await adapter.createSession({ cwd: dir, sandboxMode: role === "reviewer" ? "read-only" : "workspace-write",
        approvalPolicy: "never", mode: role === "reviewer" ? "plan" : "accept-edits", workspaceMcp: endpoint });
      controller.signal.throwIfAborted();
      result.stage = "turn";
      const reply = await new Promise<Extract<UnifiedAgentEvent, { type: "turn_complete" }>>((resolve, reject) => {
        off = adapter.onEvent(event => {
          if ("sessionId" in event && event.sessionId && event.sessionId !== sessionId) return;
          if (event.type === "turn_complete") resolve(event);
          if (event.type === "error" && !event.recoverable) reject(new Error(event.message));
          if (event.type === "approval_request") {
            const paths = event.targetPaths ?? (event.targetPath ? [event.targetPath] : []);
            const allow = event.kind === "file_read" && paths.length > 0 && paths.every(path =>
              path === "evidence/review.patch" || path === join(dir, "evidence/review.patch")) ||
              needsMcp && event.kind === "other" && event.detail.includes("workspace_control");
            void adapter.respondApproval(event.approvalId, { action: allow ? "allow_once" : "deny" }).catch(reject);
          }
        });
        void adapter.sendTurn(sessionId, { signal: controller.signal, text: [
          "Read the added line from evidence/review.patch. Do not change files or run shell commands.",
          needsMcp ? 'Call workspace_control with {"action":"status"} and include its receipt.' : "",
          "Reply with just the observed values.",
        ].join(" ") }).catch(reject);
      });
      result.evidenceRead = reply.finalText.includes(evidence);
      if (needsMcp) result.mcpReceipt = result.statusCalls > 0 && reply.finalText.includes(receipt);
      result.usage = reply.usage?.inputTokens !== undefined || reply.usage?.outputTokens !== undefined ? reply.usage : null;
      result.stage = "complete";
    };
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("90 秒探针超时")); }, 90_000);
    });
    try { await Promise.race([run(), deadline]); }
    finally {
      clearTimeout(timer);
      off();
      await registry.stop();
      result.clean = git("rev-parse", "HEAD") === baseline && !git("status", "--porcelain", "--untracked-files=all", "--ignored").trim();
    }
  } catch (error) {
    result.error = (error instanceof Error ? error.message : String(error))
      .replace(/https?:\/\/[^\s]+|(?:Bearer\s+|sk-)[^\s"']+/gi, "[redacted]").slice(0, 500);
  } finally {
    await mcp.close();
    process.chdir(originalDir);
    await rm(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ...result, elapsedMs: Date.now() - started }));
  return !result.error && result.clean && result.evidenceRead && result.mcpReceipt !== false &&
    (result.usage?.inputTokens !== undefined || result.usage?.outputTokens !== undefined);
}

const [filter, ...extra] = process.argv.slice(2);
if (extra.length || (filter && !["agy", "claude", "gemini"].includes(filter))) {
  console.error("Usage: pnpm probe:workspace-clis [agy|claude|gemini]");
  process.exitCode = 2;
} else {
  for (const [runtime, role] of cases) {
    if (filter && runtime.replace("cli:", "") !== filter) continue;
    if (!await probe(runtime, role)) process.exitCode = 1;
  }
}
