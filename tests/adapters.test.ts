import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgyAcpAdapter, CodexAppServerAdapter, LocalCliAdapter, NdjsonRpcClient, agentCliDirectories,
  discoverAgentClis, parseAgyModelsOutput, probeLogin, resolveDaemonNode,
} from "@simflow/adapters";
import { findConfiguredModel, type UnifiedAgentEvent } from "@simflow/protocol";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "simflow-regression-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("local runtimes", () => {
  it("diagnoses built-in CLI login status without executing a custom Claude profile", async () => {
    const dir = tempDir();
    const path = join(dir, "cli");
    const agent = { path, label: "fixture", runnable: true, acceptsModel: true };
    writeFileSync(path, '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n', { mode: 0o755 });
    expect((await probeLogin({ ...agent, runtime: "codex" })).loginStatus).toBe("unauthenticated");
    writeFileSync(path, `#!/bin/sh\necho '{"loggedIn":true}'\n`);
    expect((await probeLogin({ ...agent, runtime: "cli:claude", workspaceMcp: "claude" })).loginStatus).toBe("authenticated");
    writeFileSync(path, `#!/bin/sh\ntouch "${dir}/executed"\n`);
    expect((await probeLogin({ ...agent, runtime: "cli:claude" })).loginStatus).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
  });

  it("falls back from an old Node on PATH to an fnm installation", async () => {
    const home = tempDir();
    const old = join(home, "old");
    const supported = join(home, ".local", "share", "fnm", "node-versions", "v22.17.0", "installation", "bin");
    for (const [directory, version] of [[old, "v18.1.0"], [supported, "v22.17.0"]] as const) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "node"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    }
    expect(agentCliDirectories({ PATH: old }, home)).toContain(supported);
    // Explicit paths must pass the same version check.
    await expect(resolveDaemonNode({ PATH: old, SIMFLOW_NODE_PATH: join(old, "node") }, home)).rejects.toThrow("Node.js 22+");
    await expect(resolveDaemonNode({ PATH: [old, supported].join(":") }, home)).resolves.toBe(join(supported, "node"));
  });

  it("discovers CLI candidates without invoking executables", () => {
    const dir = tempDir();
    const bin = join(dir, "custom-agent");
    const config = join(dir, "agent-clis.json");
    const invoked = join(dir, "invoked");
    writeFileSync(bin, '#!/bin/sh\ntouch "' + invoked + '"', { mode: 0o755 });
    expect(discoverAgentClis(config, { PATH: dir }, dir).agents).toContainEqual(expect.objectContaining({
      runtime: "cli:custom-agent", path: bin, runnable: false,
    }));
    writeFileSync(config, JSON.stringify([{ id: "local-fixture", command: bin, promptViaStdin: true, modelFlag: "--model" }]));
    expect(discoverAgentClis(config, { PATH: dir }, dir).agents).toContainEqual(expect.objectContaining({
      runtime: "cli:local-fixture", path: bin, runnable: true, acceptsModel: true,
    }));
    expect(existsSync(invoked)).toBe(false);
  });

  it("resolves model IDs saved with reasoning effort suffixes", () => {
    const catalog = ["gemini-pro-orchestrator-neon", "gemini-4-neon", "gemini-4-carbon", "gpt-6.2-astra"].map((id) => ({ id }));
    expect(findConfiguredModel(catalog, "neon-extra-high")?.id).toBe("gemini-4-neon");
    expect(findConfiguredModel(catalog, "carbon-high")?.id).toBe("gemini-4-carbon");
    expect(findConfiguredModel(catalog, "gpt-6.2-astra-max")?.id).toBe("gpt-6.2-astra");
  });

  it("rejects startup cleanly when the provider binary is missing", async () => {
    const dir = tempDir();
    const client = new NdjsonRpcClient({
      command: join(dir, "missing"), args: [], cwd: dir, label: "test adapter",
      onNotification: () => {}, onServerRequest: async () => null,
    });
    client.start();
    await expect(client.request("initialize")).rejects.toThrow(/ENOENT/);
    expect(client.isRunning).toBe(false);
  });

  it("routes interleaved AGY text to its session and sends the advertised plan setting", async () => {
    const dir = tempDir();
    const binary = join(dir, "mock-agy");
    writeFileSync(binary, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({input:process.stdin});
let nextSession = 0;
let planSet = false;
const prompts = [];
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
rl.on("line", line => {
  const rpc = JSON.parse(line);
  if (rpc.method === "initialize") return send({id:rpc.id,result:{protocolVersion:1}});
  if (rpc.method === "session/new") return send({id:rpc.id,result:{
    sessionId:String(++nextSession),
    configOptions:[{id:"mode",category:"mode",currentValue:"accept-edits",options:[{value:"plan"},{value:"accept-edits"}]}],
  }});
  if (rpc.method === "session/set_config_option") {
    planSet = rpc.params.value === "plan";
    return send({id:rpc.id,result:{}});
  }
  if (rpc.method !== "session/prompt") return;
  prompts.push(rpc);
  if (prompts.length !== 2) return;
  for (const prompt of prompts) send({method:"session/update",params:{sessionId:prompt.params.sessionId,
    update:{sessionUpdate:"agent_message_chunk",content:{text:planSet ? prompt.params.prompt[0].text : "missing plan"}}}});
  for (const prompt of prompts) send({id:prompt.id,result:{stopReason:"end_turn"}});
});
`, { mode: 0o755 });
    const agy = new AgyAcpAdapter({ binaryPath: binary, cwd: dir });
    const completed = new Map<string, string>();
    agy.onEvent((event) => {
      if (event.type === "turn_complete") completed.set(event.sessionId, event.finalText);
    });
    try {
      const [a, b] = await Promise.all([agy.createSession({ cwd: dir, mode: "plan" }), agy.createSession({ cwd: dir })]);
      const [turnA, turnB] = await Promise.all([agy.sendTurn(a, { text: "A" }), agy.sendTurn(b, { text: "B" })]);
      expect(turnA).not.toBe(turnB);
      await expect.poll(() => Object.fromEntries(completed)).toEqual({ [a]: "A", [b]: "B" });
    } finally {
      await agy.stop();
    }
  });

  it("sends ACP image bytes, enforces plan on reload and limits one-time permissions to a single action", async () => {
    const dir = tempDir();
    const binary = join(dir, "fixture-acp");
    writeFileSync(binary, `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const fs = require("node:fs");
const send = msg => console.log(JSON.stringify(msg));
lines.on("line", line => {
  const m = JSON.parse(line);
  const respond = result => send({ id:m.id, result });
  if (m.method === "initialize") return respond({protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}});
  if (m.method === "session/new") return respond({sessionId:"s",modes:{currentModeId:"plan",availableModes:[{id:"plan"}]}});
  if (m.method === "session/load") return respond({modes:{currentModeId:"edit",availableModes:[{id:"edit"}]}});
  if (m.method === "session/prompt") {
    fs.writeFileSync("prompt.json", JSON.stringify(m.params.prompt));
    for (const [id,kinds] of [["permit",["allow_always","allow_once"]],["permanent_only",["allow_always"]]]) {
      send({id,method:"session/request_permission",params:{sessionId:"s",toolCall:{kind:"execute",title:"fixture"},
        options:kinds.map(kind=>({kind,optionId:kind+"-id"}))}});
    }
    return respond({stopReason:"end_turn"});
  }
  if (m.result) fs.writeFileSync(m.id+".json", JSON.stringify(m.result));
});
`, { mode: 0o755 });
    const adapter = new AgyAcpAdapter({ binaryPath: binary, cwd: dir, sandbox: true });
    adapter.onEvent(event => {
      if (event.type === "approval_request") void adapter.respondApproval(event.approvalId, { action: "allow_once" });
    });
    try {
      const session = await adapter.createSession({ cwd: dir, sandboxMode: "read-only", mode: "plan" });
      const path = join(dir, "figure.png");
      writeFileSync(path, Buffer.from([1, 2, 3]));
      await adapter.sendTurn(session, { text: "inspect", images: [path] });
      await expect.poll(() => existsSync(join(dir, "permanent_only.json"))).toBe(true);
      const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
      expect(read("prompt.json")[1]).toEqual({ type: "image", mimeType: "image/png", data: "AQID" });
      expect(read("permit.json").outcome).toEqual({ outcome: "selected", optionId: "allow_once-id" });
      expect(read("permanent_only.json").outcome).toEqual({ outcome: "cancelled" });
      await expect(adapter.resumeSession(session, { cwd: dir, sandboxMode: "read-only" })).rejects.toThrow("只读计划模式");
    } finally { await adapter.stop(); }
  });

  it("ends headless OAuth waits and reports CLI login instructions", async () => {
    const dir = tempDir();
    const acp = new AgyAcpAdapter({ binaryPath: process.execPath, cwd: dir,
      args: ["-e", 'process.stdout.write("Enter the authorization code: "); setInterval(() => {}, 1000)', "--"] });
    try { await expect(acp.start()).rejects.toThrow("登录"); }
    finally { await acp.stop(); }
    const cli = new LocalCliAdapter("cli:claude", "Claude", process.execPath, {
      args: ["-e", 'process.stderr.write("Not logged "); setTimeout(() => process.stderr.write("in"), 10); setInterval(() => {}, 1000)'],
      promptViaStdin: true,
    });
    let error = "";
    cli.onEvent(event => { if (event.type === "error") error = event.message; });
    try {
      const session = await cli.createSession({ cwd: dir });
      await cli.sendTurn(session, { text: "ping" });
      await expect.poll(() => error).toContain("claude auth login");
    } finally { await cli.stop(); }
  });

  it("uses the Claude and Gemini plan flags and delivers Claude images over stdin", async () => {
    const dir = tempDir();
    const binary = join(dir, "fixture-cli");
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync("args.json", JSON.stringify(args));
if (args.includes("--input-format")) {
  fs.writeFileSync("input.json", fs.readFileSync(0));
  console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"inspected"}]}}));
  console.log(JSON.stringify({type:"result",result:"inspected",is_error:false}));
} else { fs.readFileSync(0); console.log("inspected"); }
`, { mode: 0o755 });
    for (const [runtime, flag] of [["cli:claude", "--permission-mode"], ["cli:gemini", "--approval-mode"]] as const) {
      const adapter = new LocalCliAdapter(runtime, "fixture", binary, { args: ["--output-format", "text", flag, "default"],
        promptViaStdin: true }, false, flag);
      const image = join(dir, "figure.png");
      writeFileSync(image, Buffer.from([1, 2, 3]));
      let result = "";
      adapter.onEvent(event => { if (event.type === "turn_complete") result = event.finalText; });
      try {
        const session = await adapter.createSession({ cwd: dir, sandboxMode: "read-only" });
        await adapter.sendTurn(session, { text: "inspect", images: runtime === "cli:claude" ? [image] : undefined });
        await expect.poll(() => result).toBe("inspected");
        const args = JSON.parse(readFileSync(join(dir, "args.json"), "utf8"));
        expect(args[args.indexOf(flag) + 1]).toBe("plan");
        if (runtime === "cli:claude") {
          expect(JSON.parse(readFileSync(join(dir, "input.json"), "utf8")).message.content[1])
            .toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } });
        }
      } finally { await adapter.stop(); }
    }
  });

  it("extracts multi-file targetPaths from Codex file approval requests", async () => {
    const codex = new CodexAppServerAdapter();
    const events: UnifiedAgentEvent[] = [];
    codex.onEvent((ev) => events.push(ev));
    const pending = (codex as unknown as {
      handleServerRequest: (id: number, method: string, params: unknown, epoch: number) => Promise<unknown>;
    }).handleServerRequest(7, "item/fileChange/requestApproval", {
      threadId: "thr_1",
      changes: { "src/a.py": { type: "update" }, "src/b.py": { type: "create" } },
    }, 1);
    const req = events.find((e) => e.type === "approval_request");
    expect(req?.type === "approval_request" ? req.targetPath : undefined).toBe("src/a.py");
    expect(req?.type === "approval_request" ? req.targetPaths : undefined).toEqual(["src/a.py", "src/b.py"]);
    expect(pending).toBeInstanceOf(Promise);
    await codex.stop();
  });

  it("parses Codex reasoningEffort objects and normalizes legacy AGY model IDs over ACP", async () => {
    const dir = tempDir();
    const mockCodex = join(dir, "mock-codex");
    writeFileSync(mockCodex, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({input:process.stdin});
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
rl.on("line", (line) => {
  const rpc = JSON.parse(line);
  if (rpc.method === "initialize") return send({ id: rpc.id, result: {} });
  if (rpc.method === "model/list") return send({
    id: rpc.id,
    result: {
      data: [
        {
          id: "gpt-6.2-astra",
          model: "gpt-6.2-astra",
          displayName: "GPT-6.2-Astra",
          hidden: false,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "fast" },
            { reasoningEffort: "high", description: "deep" },
          ],
          inputModalities: ["text", "image"],
        },
      ],
    },
  });
});
`, { mode: 0o755 });

    const mockAgy = join(dir, "mock-agy");
    writeFileSync(mockAgy, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({input:process.stdin});
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const applied = [];
rl.on("line", (line) => {
  const rpc = JSON.parse(line);
  if (rpc.method === "initialize") return send({ id: rpc.id, result: { protocolVersion: 1 } });
  if (rpc.method === "session/new") return send({
    id: rpc.id,
    result: {
      sessionId: "s1",
      configOptions: [
        { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] },
        { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] },
      ],
    },
  });
  if (rpc.method === "session/close") return send({ id: rpc.id, result: {} });
  if (rpc.method === "session/set_config_option") {
    applied.push({ configId: rpc.params.configId, value: rpc.params.value });
    return send({ id: rpc.id, result: {} });
  }
  if (rpc.method === "session/prompt") {
    const failure = rpc.params.prompt[0].text === "region error";
    const text = failure ? "⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use." : JSON.stringify(applied);
    send({ method: "session/update", params: { sessionId: rpc.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
    return send({ id: rpc.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

    const codex = new CodexAppServerAdapter({ binaryPath: mockCodex, cwd: dir });
    const agy = new AgyAcpAdapter({ binaryPath: mockAgy, cwd: dir });
    try {
      const codexModels = await codex.listModels();
      expect(codexModels).toHaveLength(1);
      expect(codexModels[0]).toMatchObject({ id: "gpt-6.2-astra", supportedEfforts: ["low", "high"], defaultEffort: "high" });

      const agyModels = await agy.listModels();
      expect(agyModels.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
      expect(agyModels[0]?.supportedEfforts).toEqual(["low", "high", "xhigh"]);

      const sessionId = await agy.createSession({ cwd: dir, model: "carbon-high", effort: "xhigh" });
      await expect(agy.updateSessionModel(sessionId, "gemini-4-carbon", "max")).rejects.toThrow("max");
      let reply = "";
      agy.onEvent((ev) => { if (ev.type === "turn_complete") reply = ev.finalText; });
      await agy.sendTurn(sessionId, { text: "ping", model: "carbon-high", effort: "xhigh" });
      await expect.poll(() => reply).toContain("gemini-4-carbon");
      expect(reply).toContain("xhigh");
      let serviceError = "";
      agy.onEvent((ev) => { if (ev.type === "error") serviceError = ev.message; });
      await agy.sendTurn(sessionId, { text: "region error" });
      await expect.poll(() => serviceError).toContain("FAILED_PRECONDITION");
      expect(reply).not.toContain("FAILED_PRECONDITION");
    } finally {
      await codex.stop();
      await agy.stop();
    }
  });

  it("replays Codex and AGY events and model list output", () => {
    const codexEvents: UnifiedAgentEvent[] = [];
    const codex = new CodexAppServerAdapter();
    codex.onEvent((e) => codexEvents.push(e));
    codex.handleNotification("turn/started", { threadId: "thr_1", turn: { id: "t_1" } }, 1);
    codex.handleNotification("item/agentMessage/delta", { threadId: "thr_1", turnId: "t_1", delta: "Hello " }, 1);
    codex.handleNotification("item/agentMessage/delta", { threadId: "thr_1", turnId: "t_1", delta: "Astra" }, 1);
    codex.handleNotification("thread/tokenUsage/updated", { threadId: "thr_1", turnId: "t_1",
      tokenUsage: { total: { inputTokens: 110, outputTokens: 53 }, last: { inputTokens: 10, outputTokens: 3 } } }, 1);
    codex.handleNotification("thread/tokenUsage/updated", { threadId: "thr_1", turnId: "t_1",
      tokenUsage: { total: { inputTokens: 117, outputTokens: 55 }, last: { inputTokens: 7, outputTokens: 2 } } }, 1);
    codex.handleNotification("turn/completed", { threadId: "thr_1", turnId: "t_1" }, 1);

    const completeEv = codexEvents.find((e) => e.type === "turn_complete");
    expect(completeEv).toMatchObject({ usage: { inputTokens: 17, outputTokens: 5 } });
    expect(completeEv?.type === "turn_complete" ? completeEv.finalText : "").toBe("Hello Astra");

    const agyEvents: UnifiedAgentEvent[] = [];
    const agy = new AgyAcpAdapter();
    agy.onEvent((e) => agyEvents.push(e));
    agy.handleNotification(
      "session/update",
      { sessionId: "s_1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Neon ready" } } },
      1
    );
    expect(agyEvents.some((e) => e.type === "text_delta" && e.text === "Neon ready")).toBe(true);

    const parsedModels = parseAgyModelsOutput("neon-extra-high  Neon Extra High\ncarbon-high  Carbon High\n");
    expect(parsedModels).toHaveLength(2);
    expect(parsedModels[0]?.supportedEfforts).toEqual([]);
  });
  it("maps Codex tool lifecycle to start and completion events", () => {
    const adapter = new CodexAppServerAdapter();
    const emitted: Array<{ type: string; toolName?: string; ok?: boolean; callId?: string }> = [];
    adapter.onEvent((ev) => emitted.push(ev as typeof emitted[number]));

    adapter.handleNotification(
      "item/started",
      {
        threadId: "thr-1",
        turnId: "turn-1",
        item: { id: "call-1", type: "commandExecution", command: "pytest -q" },
      },
      1,
    );
    adapter.handleNotification(
      "item/completed",
      {
        threadId: "thr-1",
        turnId: "turn-1",
        item: { id: "call-1", type: "commandExecution", status: "completed", exitCode: 0, aggregatedOutput: "3 passed" },
      },
      1,
    );

    expect(emitted.some((e) => e.type === "tool_call_start" && e.callId === "call-1" && e.toolName === "commandExecution")).toBe(true);
    expect(emitted.some((e) => e.type === "tool_call_end" && e.callId === "call-1" && e.ok === true)).toBe(true);
  });
});
