#!/usr/bin/env node
/**
 * Phase 0 Live Protocol Probe
 * Inspects local codex app-server, agy acp / agy models, and conda environments.
 * Writes redacted JSON samples to fixtures/protocol-samples/ for adapter alignment and regression tests.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

const ROOT = resolve(process.cwd());
const OUT_DIR = join(ROOT, "fixtures", "protocol-samples");
mkdirSync(OUT_DIR, { recursive: true });

function redact(value) {
  const home = homedir();
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return s
    .replaceAll(home, "<HOME>")
    .replace(/(sk-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{10,})/g, "<REDACTED_TOKEN>");
}

function safeExec(cmd, args, timeoutMs = 8000) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: out.trim() };
  } catch (err) {
    return {
      ok: false,
      code: err.status ?? err.code ?? -1,
      stdout: String(err.stdout ?? "").trim(),
      stderr: String(err.stderr ?? err.message ?? "").trim(),
    };
  }
}

function createJsonRpcSession(cmd, args, cwd, label) {
  const child = spawn(cmd, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });

  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const serverRequests = [];
  const stderrLines = [];

  child.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
          const entry = pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(msg.id);
            if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || "RPC Error"), { rpcError: msg.error }));
            else entry.resolve(msg.result);
          }
        } else if (msg.id !== undefined && msg.method) {
          serverRequests.push(msg);
        } else if (msg.method) {
          notifications.push(msg);
        }
      } catch {
        stderrLines.push(`[non-json stdout] ${line.slice(0, 300)}`);
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrLines.push(chunk.toString("utf8").trim());
  });

  function sendRaw(obj) {
    child.stdin.write(JSON.stringify(obj) + "\n");
  }

  function request(method, params, timeoutMs = 15000) {
    const id = nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`${label} RPC timeout on ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  function notify(method, params) {
    sendRaw({ jsonrpc: "2.0", method, params });
  }

  function close() {
    try {
      child.stdin.end();
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  return { child, request, notify, close, notifications, serverRequests, stderrLines };
}

async function probeCodex() {
  const result = {
    tool: "codex",
    probedAt: new Date().toISOString(),
    version: null,
    initialize: null,
    models: [],
    modelsError: null,
    schemaExported: false,
    stderrTail: [],
  };

  const codexBin = existsSync(join(homedir(), ".local/bin/codex"))
    ? join(homedir(), ".local/bin/codex")
    : "codex";

  const ver = safeExec(codexBin, ["--version"]);
  result.version = ver.ok ? ver.stdout : ver;
  if (!ver.ok) return result;

  // Try exporting JSON schema into fixtures/protocol-samples/codex-schema
  const schemaDir = join(OUT_DIR, "codex-schema");
  const gen = safeExec(codexBin, ["app-server", "generate-json-schema", "--out", schemaDir], 12000);
  result.schemaExported = gen.ok;
  if (!gen.ok) result.schemaExportError = gen.stderr;

  const rpc = createJsonRpcSession(codexBin, ["app-server"], ROOT, "codex");
  try {
    result.initialize = await rpc.request("initialize", {
      clientInfo: { name: "simflow-studio", title: "SimFlow Studio", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});

    // Paginate model/list
    let cursor = undefined;
    let pages = 0;
    while (pages < 10) {
      const params = { includeHidden: true };
      if (cursor) params.cursor = cursor;
      const page = await rpc.request("model/list", params);
      if (Array.isArray(page?.data)) {
        result.models.push(...page.data);
      }
      cursor = page?.nextCursor;
      pages++;
      if (!cursor) break;
    }
  } catch (err) {
    result.modelsError = err.rpcError ?? err.message;
  } finally {
    result.notificationsSample = rpc.notifications.slice(0, 10);
    result.stderrTail = rpc.stderrLines.filter(Boolean).slice(-10);
    rpc.close();
  }
  return result;
}

async function probeAgy() {
  const result = {
    tool: "agy",
    probedAt: new Date().toISOString(),
    version: null,
    cliModels: null,
    acpInitialize: null,
    acpSessionNew: null,
    acpError: null,
    stderrTail: [],
  };

  const agyBin = existsSync(join(homedir(), ".local/bin/agy"))
    ? join(homedir(), ".local/bin/agy")
    : "agy";

  const ver = safeExec(agyBin, ["--version"]);
  result.version = ver.ok ? ver.stdout : ver;
  if (!ver.ok) return result;

  const modelsOut = safeExec(agyBin, ["models"], 15000);
  result.cliModels = modelsOut.ok ? modelsOut.stdout : modelsOut;

  const rpc = createJsonRpcSession(agyBin, ["acp", "--stdio", "--sandbox"], ROOT, "agy");
  try {
    result.acpInitialize = await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "simflow-studio", version: "0.1.0" },
    }, 20000);

    result.acpSessionNew = await rpc.request("session/new", {
      cwd: ROOT,
      mcpServers: [],
    }, 20000);
  } catch (err) {
    result.acpError = err.rpcError ?? err.message;
  } finally {
    result.notificationsSample = rpc.notifications.slice(0, 10);
    result.stderrTail = rpc.stderrLines.filter(Boolean).slice(-10);
    rpc.close();
  }
  return result;
}

function probeConda() {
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
    const out = safeExec(bin, ["info", "--envs", "--json"], 10000);
    if (out.ok) {
      try {
        const parsed = JSON.parse(out.stdout);
        return { ok: true, condaBin: bin, envs: parsed.envs ?? [] };
      } catch {
        return { ok: true, condaBin: bin, raw: out.stdout };
      }
    }
  }
  return { ok: false, envs: [] };
}

async function main() {
  console.log("[Phase 0] Probing local codex, agy, and conda...");
  const [codex, agy] = await Promise.all([probeCodex(), probeAgy()]);
  const conda = probeConda();

  writeFileSync(join(OUT_DIR, "codex-probe.json"), redact(JSON.stringify(codex, null, 2)) + "\n");
  writeFileSync(join(OUT_DIR, "agy-probe.json"), redact(JSON.stringify(agy, null, 2)) + "\n");
  writeFileSync(join(OUT_DIR, "conda-probe.json"), redact(JSON.stringify(conda, null, 2)) + "\n");

  console.log("=== SUMMARY ===");
  console.log("Codex:", codex.version, "| models:", codex.models.length, "| schemaExported:", codex.schemaExported, "| err:", codex.modelsError);
  console.log("AGY:  ", agy.version, "| acpInit:", Boolean(agy.acpInitialize), "| acpSession:", Boolean(agy.acpSessionNew), "| err:", agy.acpError);
  console.log("Conda:", conda.ok, "| envs:", conda.envs?.length ?? 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
