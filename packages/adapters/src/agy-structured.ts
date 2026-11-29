import { spawn } from "node:child_process";
import { agentCliEnvironment, resolveNativeAgentExecutable } from "./agent-cli-discovery.js";
import { StringDecoder } from "node:string_decoder";
import type {
  ReasoningEffort
} from "@simflow/protocol";
/**
 * Structured single-shot print-mode runner (`agy -p --output-format stream-json --json-schema`) (§2.4).
 * Ideal for Carbon review verdict JSON and consensus extraction.
 */
export async function runAgyStructuredTask<T>(opts: {
  binaryPath?: string;
  cwd: string;
  prompt: string;
  jsonSchemaPath: string;
  signal?: AbortSignal;
  model?: string;
  effort?: ReasoningEffort;
  mode?: "plan" | "accept-edits" | "auto";
  timeoutMs?: number;
}): Promise<{ ok: true; data: T; rawEvents: unknown[] } | { ok: false; diagnostics: string }> {
  const bin = opts.binaryPath ?? resolveNativeAgentExecutable("agy");
  const args = [
    "-p",
    opts.prompt,
    "--output-format",
    "stream-json",
    "--json-schema",
    opts.jsonSchemaPath,
    "--dangerously-skip-permissions",
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.mode) args.push("--mode", opts.mode);

  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: opts.cwd, signal: opts.signal, env: agentCliEnvironment(process.env, bin), stdio: ["ignore", "pipe", "pipe"] });
    const decoder = new StringDecoder("utf8");
    let buf = "";
    const events: unknown[] = [];
    let stderr = "";
    let settled = false;

    const { timeoutMs } = opts;
    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill("SIGTERM");
          resolve({ ok: false, diagnostics: `agy print mode timeout (${timeoutMs}ms)` });
        }, timeoutMs);

    child.once("error", error => {
      clearTimeout(timer);
      settled = true;
      resolve({ ok: false, diagnostics: error.message });
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buf += decoder.write(chunk);
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          // keep diagnostic note
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, diagnostics: `agy exited with code ${code}: ${stderr.slice(-500)}` });
        return;
      }
      // Find final result frame
      const finalFrame = [...events]
        .reverse()
        .find((e) => typeof e === "object" && e !== null && ("result" in e || "structured_output" in e)) as
        | { result?: unknown; structured_output?: unknown }
        | undefined;
      if (!finalFrame) {
        resolve({ ok: false, diagnostics: "Missing final structured result frame in agy stream-json output" });
        return;
      }
      const rawData = finalFrame.structured_output ?? finalFrame.result;
      try {
        const parsed = typeof rawData === "string" ? (JSON.parse(rawData) as T) : (rawData as T);
        resolve({ ok: true, data: parsed, rawEvents: events });
      } catch (err) {
        resolve({
          ok: false,
          diagnostics: `Failed to parse structured JSON result: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  });
}
