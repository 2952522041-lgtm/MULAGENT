import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgyAcpAdapter, CodexAppServerAdapter, LocalCliAdapter, MuJoCoSimRunner, NdjsonRpcClient, SimTelemetryTracker, agentCliDirectories, resolveDaemonNode, discoverAgentClis, evaluateToolPolicy,
  type AgentRuntimeAdapter, type SessionCreateOpts, type TurnInput,
} from "@simflow/adapters";
import { startSimFlowDaemon, type DaemonRunState } from "@simflow/daemon";
import { SimFlowStore } from "@simflow/db";
import { WorkflowEngine, type NodeExecutionContext, type NodeExecutionOutcome } from "@simflow/engine";
import { findConfiguredModel, mentionedAgents, type ApprovalDecision, type RpcResult, type UnifiedAgentEvent, type WorkflowGraphSpec } from "@simflow/protocol";
import { WorktreeManager } from "@simflow/worktree";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "simflow-regression-"));
  dirs.push(dir);
  return dir;
};
const template = (): WorkflowGraphSpec => JSON.parse(readFileSync("templates/workflows/mujoco-dual-agent-loop.simflow.json", "utf8"));

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    execFileSync("chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

const passReport = (rmse: number, safe = true): NodeExecutionOutcome => ({
  ok: true,
  summary: "simulation finished",
  reportStatus: "valid",
  runnerStatus: "completed",
  report: {
    status: "completed", exploded: false, metrics: { traj_rmse_m: rmse },
    checks: [{ name: "safety_distance", passed: safe }],
    artifacts: { plots: [], keyframes: [] },
  },
});

function engineFixture(runNode: (ctx: NodeExecutionContext) => Promise<NodeExecutionOutcome>, maxIterations = 2) {
  const dir = tempDir();
  const store = new SimFlowStore(":memory:");
  const project = store.upsertProject({ name: "Fixture", repoPath: dir });
  const workflow = template();
  for (const edge of workflow.edges) edge.breakpoint = false;
  workflow.nodes.find((node) => node.type === "control.loop_gate")!.config.maxIterations = maxIterations;
  const run = store.createRun({ projectId: project.id, title: "Fixture", worktreePath: dir, branchName: "fixture", workflow });
  const engine = new WorkflowEngine(store, { runArtifactsBaseDir: () => dir, runNode });
  return { engine, store, run };
}

describe("runtime regressions", () => {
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

  it("discovers CLI candidates without running them and routes registered CLIs through chat and workflows", async () => {
    const dir = tempDir();
    const bin = join(dir, "custom-agent");
    const invoked = join(dir, "invoked.txt");
    const started = join(dir, "started.txt");
    const release = join(dir, "release");
    const configPath = join(dir, "agent-clis.json");
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(invoked)}, process.cwd());
const prompt = fs.readFileSync(0, 'utf8');
const workflow = prompt.includes('任务：启动工作流执行');
if (workflow || prompt.includes('WAIT-FOR-RELEASE')) {
  fs.writeFileSync(${JSON.stringify(started)}, workflow ? 'workflow' : 'private');
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    if (workflow) fs.writeFileSync('cli-result.txt', 'workflow');
    console.log(workflow ? 'workflow completed' : 'private reply');
  }, 20);
} else {
  console.log(prompt.includes('$(literal)') ? 'literal prompt' : 'reply', process.argv.slice(2).join('|') || 'default');
}
`, { mode: 0o755 });
    expect(discoverAgentClis(configPath, { PATH: dir }, dir).agents).toContainEqual(expect.objectContaining({
      runtime: "cli:custom-agent", path: bin, runnable: false,
    }));
    expect(existsSync(invoked)).toBe(false);

    const workflow = template();
    workflow.nodes = workflow.nodes.filter((node) => node.id === workflow.entryNodeId);
    workflow.edges = [];
    vi.stubEnv("SIMFLOW_AGENT_CLI_CONFIG", configPath);
    try {
      await withSimulationRun(workflow, "", async ({ store, runId, rpc }) => {
        const nodeId = workflow.entryNodeId;
        expect((await rpc<RpcResult<"system/agentClis">>("system/agentClis", {})).agents.map((entry) => entry.runtime)).not.toContain("cli:local-fixture");
        writeFileSync(configPath, JSON.stringify([{ id: "local-fixture", command: bin, promptViaStdin: true, modelFlag: "--model" }]));
        expect((await rpc<RpcResult<"system/agentClis">>("system/agentClis", { forceRefresh: true })).agents).toContainEqual({
          runtime: "cli:local-fixture", label: "local-fixture", path: bin, runnable: true, acceptsModel: true,
        });
        expect(existsSync(invoked)).toBe(false);
        await rpc("workflow/updateNodeModel", { runId, nodeId, runtime: "cli:local-fixture", modelId: "test-v1" });
        expect(store.getNodeSession(runId, nodeId)).toMatchObject({ runtime: "cli:local-fixture", model_id: "test-v1" });
        await rpc("room/post", { runId, content: "@local-fixture $(literal)" });
        await expect.poll(() => store.listRoomMessages(runId).at(-1)?.content).toBe("literal prompt --model=test-v1");
        expect(readFileSync(invoked, "utf8")).not.toBe(store.getRun(runId)?.worktree_path);

        writeFileSync(configPath, JSON.stringify([{ id: "local-fixture", command: bin, promptViaStdin: true, modelFlag: "--model", modelFlagFormat: "separate" }]));
        await rpc("system/agentClis", { forceRefresh: true });
        await rpc("room/post", { runId, content: "@local-fixture $(literal)" });
        await expect.poll(() => store.listRoomMessages(runId).at(-1)?.content).toBe("literal prompt --model|test-v1");

        await rpc("workflow/editGraph", { runId, nodeId, action: "editNode", label: "架构师", timeoutSeconds: 1 });
        await rpc("agent/post", { runId, nodeId, content: "WAIT-FOR-RELEASE" });
        await expect.poll(() => readFileSync(started, "utf8")).toBe("private");
        await delay(1_100);
        expect(store.listAgentTurns(runId, nodeId).at(-1)?.status).toBe("prepared");
        writeFileSync(release, "");
        await expect.poll(() => store.listAgentTurns(runId, nodeId).at(-1)).toMatchObject({
          status: "done", response_text: "private reply",
        });

        rmSync(release);
        await rpc("workflow/updateNodeModel", { runId, nodeId, runtime: "cli:local-fixture" });
        expect(store.getNodeSession(runId, nodeId)?.model_id).toBe("");
        expect(await rpc("workflow/start", { runId })).toMatchObject({ ok: true });
        await expect.poll(() => readFileSync(started, "utf8")).toBe("workflow");
        await delay(1_100);
        expect(store.listExecutions(runId).at(-1)?.state).toBe("running");
        writeFileSync(release, "");
        await expect.poll(() => store.listExecutions(runId).at(-1)?.state).toBe("done");
        const worktree = store.getRun(runId)!.worktree_path;
        expect(readFileSync(join(worktree, "cli-result.txt"), "utf8")).toBe("workflow");
        expect(readFileSync(invoked, "utf8")).toBe(worktree);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves legacy model selections and addresses the configured speaker in public chat", () => {
    const catalog = ["gemini-pro-orchestrator-neon", "gemini-4-neon", "gemini-4-carbon", "gpt-6.2-astra"].map((id) => ({ id }));
    expect(findConfiguredModel(catalog, "neon-extra-high")?.id).toBe("gemini-4-neon");
    expect(findConfiguredModel(catalog, "carbon-high")?.id).toBe("gemini-4-carbon");
    expect(findConfiguredModel(catalog, "gpt-6.2-astra-max")?.id).toBe("gpt-6.2-astra");
    const { nodes } = template();
    nodes[0]!.config.model = "gpt-6.2-astra-max";
    expect(mentionedAgents(nodes, "联系 a@b.com")).toEqual([]);
    expect(mentionedAgents(nodes, "@架构师看看 @gpt-6.2-astra.")).toEqual(["codex_architect"]);
    expect(() => mentionedAgents(nodes, "@AGY 看一下")).toThrow("多位成员");
    expect(mentionedAgents(nodes, "@全员")).toHaveLength(4);
    nodes[0]!.label = "Physics Lead";
    expect(mentionedAgents(nodes, "@Physics Lead 看下")).toEqual([nodes[0]!.id]);
  });

  it("adds one independent advisor to legacy graphs and preserves their layout, settings and history", async () => {
    const dir = tempDir();
    const initial = new SimFlowStore(join(dir, "simflow.db"));
    const project = initial.upsertProject({ name: "Legacy", repoPath: dir });
    const before = template();
    delete before.componentsVersion;
    before.nodes = before.nodes.filter((node) => node.role !== "advisor");
    before.nodes[0]!.config.model = "gpt-6.2-astra-max";
    before.nodes.find((node) => node.role === "gate")!.config.primaryMetric = "lock_face_gap_m";
    const run = initial.createRun({ projectId: project.id, title: "Legacy", worktreePath: dir, branchName: "legacy", workflow: before });
    initial.appendRoomMessage({ runId: run.id, sender: "user", target: "all", kind: "chat", content: "legacy" });
    initial.close();
    for (let restart = 0; restart < 2; restart++) {
      const daemon = await startSimFlowDaemon({ dataDir: dir });
      try {
        const row = daemon.store.getRun(run.id)!;
        const graph = JSON.parse(row.workflow_json) as WorkflowGraphSpec;
        expect(graph.nodes.filter((n) => n.role !== "advisor")).toEqual(before.nodes);
        expect(graph.edges).toEqual(before.edges);
        expect(graph.nodes.filter((n) => n.role === "advisor")).toHaveLength(1);
        expect(daemon.store.getNodeSession(run.id, graph.nodes.at(-1)!.id)?.runtime).toBe("codex");
        expect(daemon.store.listRoomMessages(run.id).map((m) => m.content)).toEqual(["legacy"]);
        expect(daemon.store.listExecutions(run.id)).toHaveLength(0);
      } finally { await daemon.close(); }
    }
  });

  it("records thrown execution errors and can retry in a new generation", async () => {
    const { engine, store, run } = engineFixture(async () => { throw new Error("temporary adapter error"); });
    try {
      expect(engine.startWorkflow(run.id).ok).toBe(true);
      await engine.runUntilBlocked(run.id);
      expect(store.getRun(run.id)?.status).toBe("failed");
      expect(store.listExecutions(run.id)[0]?.state).toBe("failed");
      expect(store.listAgentTurns(run.id)[0]?.status).toBe("failed");
      expect(engine.startWorkflow(run.id).ok).toBe(true);
      expect(store.listExecutions(run.id).at(-1)).toMatchObject({ generation: run.generation + 1, state: "ready" });
    } finally {
      store.close();
    }
  });

  it("rejects unsafe metrics and delivers deferred requirements to the next iteration", async () => {
    const { engine, store, run } = engineFixture(async (ctx) => {
      if (ctx.node.role === "reviewer") return { ok: true, summary: "approved", review: { approved: true, severity: "none", summary: "approved", issues: [] } };
      if (ctx.node.type === "sim.mujoco") {
        if (ctx.execution.iteration === 1) {
          engine.postGroupMessage({ runId: run.id, sender: "user", content: "next requirement", target: "all", steeringMode: "defer_next_iteration" });
          return passReport(0.0149, false);
        }
        return passReport(0.0149);
      }
      if (ctx.node.role === "architect" && ctx.execution.iteration === 2) {
        expect(ctx.roomDelta.map((message) => message.content)).toContain("next requirement");
      }
      return { ok: true, summary: "finished" };
    });
    try {
      expect(engine.startWorkflow(run.id).ok).toBe(true);
      await engine.runUntilBlocked(run.id);
      expect(store.listSimIterations(run.id).map((row) => row.passed)).toEqual([0, 1]);
      expect(store.getRun(run.id)).toMatchObject({ status: "awaiting_merge", current_iteration: 2, best_iteration: 2, deferred_room_seq_ceiling: null });
    } finally {
      store.close();
    }
  });

  it("rejects a metrics file that was not written by the current process", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "metrics.json"), JSON.stringify(passReport(0.0149).report));
    const result = await new MuJoCoSimRunner().run({
      cwd: dir, outDir: dir, command: "true", timeoutSeconds: 2, preferredGl: "none",
    });
    expect(result).toMatchObject({ runnerStatus: "completed", reportStatus: "missing", report: null });
  });

  it("retains a soft-timeout report when the simulation wrapper exits successfully", async () => {
    const dir = tempDir();
    const report = {
      ...passReport(0.0149).report,
      status: "timeout",
      metrics: { traj_rmse_m: null, partial_traj_rmse_m: 0.003 },
    };
    const result = await new MuJoCoSimRunner().run({
      cwd: dir,
      outDir: dir,
      command: `test "$SIMFLOW_HOST_TIMEOUT_SECONDS" = 42 && cat > metrics.json <<'EOF'\n${JSON.stringify(report)}\nEOF`,
      timeoutSeconds: 42,
      preferredGl: "none",
    });
    expect(result).toMatchObject({ runnerStatus: "timeout", reportStatus: "valid", exitCode: 0, report });
  });

  it("delivers the latest partial report after two unsuccessful rounds", async () => {
    const { engine, store, run } = engineFixture(async ({ node, execution }) => {
      if (node.role === "reviewer") {
        return { ok: true, summary: "approved", review: { approved: true, severity: "none", summary: "ok", issues: [] } };
      }
      if (node.type !== "sim.mujoco") return { ok: true, summary: "done" };
      return {
        ok: false,
        recoverableSimFailure: true,
        summary: "soft deadline reached",
        runnerStatus: "timeout",
        reportStatus: "valid",
        report: { status: "timeout", exploded: false, metrics: { traj_rmse_m: null }, checks: [], artifacts: { plots: [], keyframes: [] } },
        artifacts: [`/artifacts/round-${execution.iteration}/metrics.json`],
      };
    }, 5);
    try {
      expect(engine.startWorkflow(run.id).ok).toBe(true);
      await engine.runUntilBlocked(run.id);
      const sims = store.listSimIterations(run.id);
      expect(sims.map((sim) => sim.iteration)).toEqual([1, 2]);
      expect(store.getRun(run.id)).toMatchObject({ status: "exhausted", current_iteration: 2, best_sim_iteration_id: null });
      expect(store.getLastRunEvent(run.id)).toMatchObject({
        kind: "run_exhausted",
        payload: { bestSimIterationId: null, deliveredSimIterationId: sims[1]!.id },
      });
      expect(store.listRoomMessages(run.id).at(-1)).toMatchObject({
        content: expect.stringContaining("第 2 轮已有结果，仿真状态=timeout"),
        attachments: expect.arrayContaining(["/artifacts/round-2/metrics.json", expect.stringMatching(/summary_history\.json$/)]),
      });
      expect(engine.startWorkflow(run.id).ok).toBe(false);
    } finally {
      store.close();
    }
  });

  it("keeps concurrent process timeouts and cancellation isolated", async () => {
    const dir = tempDir();
    const runner = new MuJoCoSimRunner();
    const common = { cwd: dir, preferredGl: "none" as const };
    const first = runner.run({ ...common, outDir: join(dir, "timeout"), command: "sleep 3", timeoutSeconds: 0.1 });
    const second = runner.run({ ...common, outDir: join(dir, "neighbor"), command: "sleep 0.3", timeoutSeconds: 2 });
    await expect(first).resolves.toMatchObject({ runnerStatus: "timeout", exitCode: null });
    await expect(second).resolves.toMatchObject({ runnerStatus: "completed", exitCode: 0 });

    const cancellation = new AbortController();
    const cancelled = runner.run({ ...common, outDir: join(dir, "cancelled"), command: "sleep 3", timeoutSeconds: 2, signal: cancellation.signal });
    const neighbor = runner.run({ ...common, outDir: join(dir, "neighbor2"), command: "true", timeoutSeconds: 2 });
    cancellation.abort(new Error("cancel this run"));
    await expect(cancelled).rejects.toThrow("cancel this run");
    await expect(neighbor).resolves.toMatchObject({ runnerStatus: "completed" });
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

  it("denies writes through an unresolved symlink even with a valid lease", () => {
    const tree = tempDir();
    const artifacts = tempDir();
    const outside = tempDir();
    symlinkSync(join(outside, "does-not-exist"), join(tree, "alias"));
    expect(evaluateToolPolicy({
      role: "lead_dev", nodeId: "developer", mode: "accept-edits", worktreeRoot: tree,
      runArtifactsDir: artifacts, hasValidWorktreeLease: true,
    }, { kind: "write_file", targetPath: "alias" }).decision).toBe("AUTO_DENY_WITH_FEEDBACK");
  });

  it("reconciles an in-flight execution on startup and leaves retry to the user", () => {
    const dir = tempDir();
    const dbPath = join(dir, "test.db");
    const initial = new SimFlowStore(dbPath);
    const project = initial.upsertProject({ name: "Fixture", repoPath: dir });
    const run = initial.createRun({ projectId: project.id, title: "Fixture", worktreePath: dir, branchName: "fixture", workflow: template() });
    const engine = new WorkflowEngine(initial, { runArtifactsBaseDir: () => dir, runNode: async () => ({ ok: true, summary: "" }) });
    engine.startWorkflow(run.id);
    const inFlight = initial.claimNextReadyExecution(run.id)!;
    const lease = initial.acquireWorktreeLease(dir, inFlight.id);
    expect(lease).toMatchObject({ acquired: true, fencingToken: 1 });
    const prepared = initial.prepareAgentTurnWithRoomDelta({
      runId: run.id, nodeId: inFlight.node_id, executionId: inFlight.id, iteration: 1, promptSummary: "requested",
    });
    initial.close();
    const recovered = new SimFlowStore(dbPath);
    try {
      recovered.recoverInterruptedRuns();
      expect(recovered.getRun(run.id)?.status).toBe("failed");
      expect(recovered.getExecution(inFlight.id)?.state).toBe("interrupted");
      expect(recovered.listAgentTurns(run.id)[0]).toMatchObject({ id: prepared.turnId, status: "interrupted" });
      expect(recovered.claimNextReadyExecution(run.id)).toBeUndefined();
      // Orphaned worktree lease is released on recovery while preserving monotonic fencing_token
      const recoveredEngine = new WorkflowEngine(recovered, { runArtifactsBaseDir: () => dir, runNode: async () => ({ ok: true, summary: "" }) });
      expect(recoveredEngine.startWorkflow(run.id).ok).toBe(true);
      const retried = recovered.claimNextReadyExecution(run.id)!;
      expect(recovered.acquireWorktreeLease(dir, retried.id)).toMatchObject({ acquired: true, fencingToken: 2 });
    } finally {
      recovered.close();
    }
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

  it("keeps AGY replying after the group chat reminder and stops only on request", async () => {
    const dir = tempDir();
    const binary = join(dir, "mock-agy");
    const cancellations = join(dir, "cancellations.txt");
    const started = join(dir, "started.txt");
    const release = join(dir, "release");
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
let nextSession = 0;
const pending = new Map();
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const reply = (id, sessionId, text) => {
  send({ method: "session/update", params: { sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  send({ id, result: { stopReason: "end_turn" } });
};
setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)})) return;
  for (const [sessionId, id] of pending) {
    pending.delete(sessionId);
    reply(id, sessionId, "主开发稍后回复");
  }
}, 20).unref();
rl.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return send({ id, result: { sessionId: String(++nextSession) } });
  if (method === "session/prompt") {
    if (params.prompt[0].text.includes("（lead_dev）")) {
      fs.appendFileSync(${JSON.stringify(started)}, params.sessionId + "\\n");
      pending.set(params.sessionId, id);
      return;
    }
    return reply(id, params.sessionId, "审查已回复");
  }
  if (method === "session/cancel") {
    fs.appendFileSync(${JSON.stringify(cancellations)}, params.sessionId + "\\n");
    send({ id: pending.get(params.sessionId), result: { stopReason: "cancelled" } });
    pending.delete(params.sessionId);
  }
});
`, { mode: 0o755 });
    const graph = template();
    graph.nodes = graph.nodes.filter((node) => node.role === "lead_dev" || node.role === "reviewer");
    graph.entryNodeId = graph.nodes[0]!.id;
    graph.edges = [];
    for (const node of graph.nodes) {
      node.config = { reuseSession: true, timeoutSeconds: node.role === "lead_dev" ? 1 : 3 };
    }

    const agy = new AgyAcpAdapter({ binaryPath: binary, cwd: dir });
    await withSimulationRun(graph, "", async ({ store, runId, rpc }) => {
      const lead = graph.entryNodeId;
      await rpc("room/post", { runId, content: "@主开发 @审查员 请分别答复。" });
      await expect.poll(() => store.listRoomMessages(runId).map(({ content }) => content), { timeout: 5_000 })
        .toEqual(expect.arrayContaining(["审查已回复", "主开发 已处理 1 秒，仍在回复。"]));
      expect(store.listAgentTurns(runId, lead).at(-1)?.status).toBe("prepared");
      expect(existsSync(cancellations)).toBe(false);
      writeFileSync(release, "");
      await expect.poll(() => store.listRoomMessages(runId).at(-1)?.content).toBe("主开发稍后回复");
      expect(store.listAgentTurns(runId, lead).at(-1)?.status).toBe("done");

      rmSync(release);
      await rpc("room/post", { runId, content: "@主开发 再讨论一轮。" });
      await expect.poll(() => readFileSync(started, "utf8").trim().split("\n")).toHaveLength(2);
      expect(await rpc("room/cancelReplies", { runId })).toEqual({ ok: true });
      expect(readFileSync(cancellations, "utf8").trim().split("\n")).toHaveLength(1);
      expect(store.listAgentTurns(runId, lead).at(-1)?.status).toBe("interrupted");
      expect(store.getRun(runId)).toMatchObject({ status: "aligning", generation: 1 });
    }, undefined, agy);
  });

  it("automatically runs the built-in workflow and honors an explicitly enabled breakpoint on follow-up", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo with spaces");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "controller.txt"), "baseline");
    writeFileSync(join(repo, "scripts", "eval_sim.py"), `
import argparse, json
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--out-dir", required=True)
out = Path(parser.parse_args().out_dir)
assert Path("controller.txt").read_text() == "revised"
(out / "metrics.json").write_text(json.dumps({
  "status": "completed", "exploded": False,
  "metrics": {"traj_rmse_m": 0.0149},
  "checks": [{"name": "safety_distance", "passed": True}],
  "artifacts": {
    "video": str(out / "rollout.mp4"),
    "plots": ["plots/err.png", "../../escape.png"],
    "keyframes": []
  },
}))
`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "baseline");
    const base = git("rev-parse", "HEAD");

    let sawLease = false;
    let reviewCwd = "";
    let devCwd = "";
    let revisions = 0;
    let requestedApproval: string | undefined;
    const codex = new FixtureAdapter("codex", (ctx) => {
      expect(ctx.session.sandboxMode).toBe("danger-full-access");
      expect(ctx.text).toContain("完整仿真单列为仿真节点的验收步骤");
      return ctx.text.includes("follow-up experiment") ? "# Next experiment" : "# Plan";
    });
    const agy = new FixtureAdapter("agy", async (ctx) => {
      expect(ctx.session.mode).toBe("auto");
      if (ctx.text.includes("只返回一个 JSON 对象")) {
        reviewCwd = ctx.session.cwd;
        expect(readFileSync(join(reviewCwd, "controller.txt"), "utf8")).toBe(revisions === 1 ? "first draft" : "revised");
        return JSON.stringify({ approved: revisions > 1, severity: "none", summary: "reviewed", issues: [] });
      }
      expect(ctx.text).toContain("主开发以实现和修复代码为主");
      expect(ctx.text).toContain("单场景、单种子和少量步数");
      expect(ctx.text).toContain("作为下游验收事项交给仿真节点");
      expect(ctx.text).toContain("$SIMFLOW_OUT_DIR/metrics.json");
      expect(ctx.text).not.toContain("python3 scripts/eval_sim.py");
      devCwd = ctx.session.cwd;
      sawLease = Boolean(daemon.store.db.prepare("SELECT owner_execution_id FROM worktree_leases WHERE worktree_path = ?")
        .pluck().get(devCwd));
      revisions += 1;
      if (revisions === 1) {
        requestedApproval = `agy:1:${randomUUID()}`;
        const answer = await ctx.ask(requestedApproval);
        expect(answer.action).toBe("allow_once");
      }
      writeFileSync(join(devCwd, "controller.txt"), revisions === 1 ? "first draft" : "revised");
      return "implemented";
    });
    const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("daemon socket failed"));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
        const id = randomUUID();
        const handler = (event: MessageEvent) => {
          const reply = JSON.parse(String(event.data));
          if (reply.id !== id) return;
          socket.removeEventListener("message", handler);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.result);
        };
        socket.addEventListener("message", handler);
        socket.send(JSON.stringify({ id, method, params }));
      });
      const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Project" });
      const run = await rpc<{ id: string }>("runs/create", { projectId: project.id });
      await rpc("room/post", { runId: run.id, content: "revise the controller", clarify: false });
      await rpc("workflow/start", { runId: run.id });
      const runStatus = () => {
        const status = daemon.store.getRun(run.id)?.status;
        const reason = daemon.store.listRunEventsAfter(run.id, 0).at(-1)?.payload.reason;
        return status === "failed" ? `failed: ${reason}` : status;
      };
      await expect.poll(runStatus, { timeout: 12_000 }).toBe("awaiting_merge");
      const state = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(sawLease).toBe(true);
      expect(revisions).toBe(2);
      expect(reviewCwd).toBe(devCwd);
      expect(requestedApproval).toBeDefined();
      expect(state.pendingDecisions).toHaveLength(0);
      expect(daemon.store.listRunEventsAfter(run.id, 0).map(({ kind }) => kind)).not.toContain("breakpoint_waiting");
      expect((await rpc<{ patch: string }>("runs/diff", { runId: run.id, mode: "latest" })).patch).toContain("+revised");
      expect(state.simIterations[0]).toMatchObject({ commit_sha: execFileSync("git", ["-C", devCwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), passed: 1 });
      expect(state.simIterations[0]?.video_path).toMatch(/\/sim\/rollout\.mp4$/);
      expect(JSON.parse(state.simIterations[0]?.plots_json ?? "[]")).toHaveLength(1);
      expect(git("rev-parse", "HEAD")).toBe(base);
      expect(readFileSync(join(repo, "controller.txt"), "utf8")).toBe("baseline");

      // Continue from a pre-existing terminal run without losing its spec or simulation.
      expect(state.hasFollowUp).toBe(false);
      expect(await rpc("workflow/start", { runId: run.id })).toMatchObject({ ok: false });
      await rpc("room/post", { runId: run.id, content: "follow-up experiment", clarify: false });
      const pending = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(pending).toMatchObject({ hasFollowUp: true, run: { generation: 1, status: "awaiting_merge" } });
      await rpc("workflow/setBreakpoint", { runId: run.id, edgeId: "e_arch_to_dev", enabled: true });
      const starts = await Promise.all([rpc("workflow/start", { runId: run.id }), rpc("workflow/start", { runId: run.id })]);
      expect(starts).toEqual([{ ok: true }, { ok: true }]);
      await expect.poll(runStatus).toBe("paused");
      const next = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(next.run).toMatchObject({ generation: 2, current_iteration: 1, best_iteration: null, worktree_path: devCwd });
      expect(readFileSync(next.run.consensus_md_path!, "utf8")).toContain("follow-up experiment");
      const plans = next.executions.filter((e) => e.node_id === "codex_architect");
      expect(plans).toHaveLength(2);
      const [oldPlan, newPlan] = plans.map((e) => JSON.parse(e.result_json!).specPath as string);
      expect(oldPlan).not.toBe(newPlan);
      expect(readFileSync(oldPlan!, "utf8")).toBe("# Plan");
      expect(readFileSync(newPlan!, "utf8")).toBe("# Next experiment");
      await rpc("decisions/releaseBreakpoint", { runId: run.id, decisionId: next.pendingDecisions[0]!.id });
      await expect.poll(runStatus, { timeout: 12_000 }).toBe("awaiting_merge");
      const finished = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(finished.hasFollowUp).toBe(false);
      expect(finished.simIterations.map((row) => row.generation)).toEqual([1, 2]);
      expect(finished.simIterations[0]).toEqual(state.simIterations[0]);

    } finally {
      socket.close();
      await daemon.close();
    }
  });

  it("delivers the earlier best result at the two-round limit after engine restart and resets error history on retry", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "restart.db");
    const store1 = new SimFlowStore(dbPath);
    const project = store1.upsertProject({ name: "Fixture", repoPath: dir });
    const workflow = template();
    for (const edge of workflow.edges) edge.breakpoint = false;
    workflow.nodes.find((node) => node.type === "control.loop_gate")!.config.maxIterations = 4;
    const run = store1.createRun({ projectId: project.id, title: "Restart", worktreePath: dir, branchName: "restart", workflow });

    const makeRunNode = (rmseByIter: Record<number, number>) => async (ctx: NodeExecutionContext): Promise<NodeExecutionOutcome> => {
      if (ctx.node.role === "reviewer") return { ok: true, summary: "approved", review: { approved: true, severity: "none", summary: "ok", issues: [] } };
      if (ctx.node.type === "sim.mujoco") return passReport(rmseByIter[ctx.execution.iteration] ?? 0.03);
      return { ok: true, summary: "ok" };
    };

    const engine1 = new WorkflowEngine(store1, { runArtifactsBaseDir: () => dir, runNode: makeRunNode({ 1: 0.016 }) });
    expect(engine1.startWorkflow(run.id).ok).toBe(true);
    // Step through iteration 1 (architect -> dev -> review -> sim -> gate -> enqueues iter 2 architect)
    await engine1.runUntilBlocked(run.id, 5);
    expect(store1.getRun(run.id)).toMatchObject({ current_iteration: 2, best_iteration: 1 });
    store1.close();

    // Simulate daemon restart with a fresh WorkflowEngine instance on the same DB
    const store2 = new SimFlowStore(dbPath);
    try {
      const engine2 = new WorkflowEngine(store2, { runArtifactsBaseDir: () => dir, runNode: makeRunNode({ 2: 0.025 }) });
      await engine2.runUntilBlocked(run.id, 10);
      expect(store2.getRun(run.id)).toMatchObject({ status: "exhausted", current_iteration: 2, best_iteration: 1 });
      const lastEvent = store2.listRunEventsAfter(run.id, 0).at(-1);
      const firstSim = store2.listSimIterations(run.id)[0]!;
      expect(lastEvent).toMatchObject({
        kind: "run_exhausted",
        payload: { maxIterations: 2, deliveredSimIterationId: firstSim.id, bestIteration: 1 },
      });
      expect(store2.listRoomMessages(run.id).at(-1)?.content).toContain("已交付第 1 轮有效结果");
      expect(store2.listExecutions(run.id).every((execution) => execution.iteration <= 2)).toBe(true);
    } finally {
      store2.close();
    }

    // Verify retry in a new generation does not inherit previous generation's error signatures
    const { engine, store, run: failRun } = engineFixture(async () => { throw new Error("same transient error"); });
    try {
      expect(engine.startWorkflow(failRun.id).ok).toBe(true);
      await engine.runUntilBlocked(failRun.id);
      expect(store.getRun(failRun.id)?.status).toBe("failed");
      expect(engine.startWorkflow(failRun.id).ok).toBe(true);
      await engine.runUntilBlocked(failRun.id);
      // Should be "failed" (first failure in new generation), not "paused" (stagnant breaker from old generation)
      expect(store.getRun(failRun.id)?.status).toBe("failed");
    } finally {
      store.close();
    }
  });

  it("handles internal symlinks via symlinked parent and rejects dangling symlinks in read-only snapshots", () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "target.txt"), "hello");
    symlinkSync("target.txt", join(repo, "internal_link"));
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "internal link");
    const goodSha = git("rev-parse", "HEAD");

    const realSnapBase = join(dir, "real-snaps");
    mkdirSync(realSnapBase, { recursive: true });
    const linkedSnapBase = join(dir, "linked-snaps");
    symlinkSync(realSnapBase, linkedSnapBase);

    const store = new SimFlowStore(":memory:");
    try {
      const manager = new WorktreeManager(store, join(dir, "wt"));
      const snapDir = join(linkedSnapBase, goodSha);
      expect(manager.exportReadOnlySnapshot(repo, goodSha, snapDir)).toBe(snapDir);
      expect(readFileSync(join(snapDir, "internal_link"), "utf8")).toBe("hello");

      symlinkSync("missing.txt", join(repo, "dangling_link"));
      git("add", ".");
      git("commit", "-qm", "dangling link");
      const badSha = git("rev-parse", "HEAD");
      expect(() => manager.exportReadOnlySnapshot(repo, badSha, join(linkedSnapBase, badSha)))
        .toThrow(/符号链接目标不存在/);
    } finally {
      store.close();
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

  it("runs mentioned group chat agents in parallel over RPC and crystallizes consensus", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "planner.py"), "def plan(): return []\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "init");

    let holdNextAdvisor = false;
    let releaseAdvisor = () => {};
    const hold = new Promise<void>((resolve) => { releaseAdvisor = resolve; });
    let releaseReviewer = () => {};
    const holdReviewer = new Promise<void>((resolve) => { releaseReviewer = resolve; });
    const discussionDirs = new Map<string, string>();
    const codex = new FixtureAdapter("codex", async (ctx) => {
      expect(ctx.session.sandboxMode).toBe("danger-full-access");
      if (holdNextAdvisor && ctx.text.includes("你负责答疑")) {
        holdNextAdvisor = false;
        await hold;
        return "已查看运行";
      }
      if (ctx.text.includes("PRIVATE-Q")) {
        expect(ctx.text).toContain("用户私聊提问");
        return "PRIVATE-ANSWER";
      }
      if (ctx.text.includes("PUBLIC-Q")) {
        expect(ctx.text).not.toContain("PRIVATE-");
        expect(ctx.text).toContain('"status":"completed"');
        return "PUBLIC-ANSWER";
      }
      if (ctx.text.includes("FIRST-DUTY")) return "设计结果".repeat(130) + "END-OF-HANDOFF";
      if (ctx.text.includes("SECOND-DUTY")) {
        expect(ctx.text).toContain("END-OF-HANDOFF");
        return "接收完毕";
      }
      return "Codex: 建议优先引入 A* 启发式剪枝。";
    });
    const agy = new FixtureAdapter("agy", async (ctx) => {
      expect(ctx.session.mode).toBe("auto");
      if (!ctx.text.includes("请确认")) expect(ctx.text).toContain("NAV2");
      writeFileSync(join(ctx.session.cwd, "discussion-only.txt"), "shared room");
      if (ctx.text.includes("（architect）")) expect(ctx.session.model).toBe("gemini-test");
      for (const role of ["reviewer", "lead_dev"]) {
        if (!ctx.text.includes(`（${role}）`) || !ctx.text.includes("并行讨论")) continue;
        if (role === "lead_dev") expect(ctx.text).toContain("作为下游验收事项交给仿真节点");
        discussionDirs.set(role, ctx.session.cwd);
        if (role === "reviewer") await holdReviewer;
      }
      return "Neon: planner.py 可以用 Numba 加速碰撞检测。";
    });

    const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("daemon socket failed"));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
        const id = randomUUID();
        const handler = (event: MessageEvent) => {
          const reply = JSON.parse(String(event.data));
          if (reply.id !== id) return;
          socket.removeEventListener("message", handler);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.result);
        };
        socket.addEventListener("message", handler);
        socket.send(JSON.stringify({ id, method, params }));
      });

      const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Nav" });
      const run = await rpc<{ id: string }>("runs/create", { projectId: project.id });
      await rpc("room/post", { runId: run.id, content: "大家共享标记 NAV2" });
      expect(daemon.store.listAgentTurns(run.id)).toHaveLength(0);
      await rpc("workflow/updateNodeModel", { runId: run.id, nodeId: "codex_architect", runtime: "agy", modelId: "gemini-test", effort: "high" });
      expect(daemon.store.getNodeSession(run.id, "codex_architect")).toMatchObject({ runtime: "agy", model_id: "gemini-test", reasoning_effort: "high" });
      await expect(rpc("workflow/updateNodeModel", { runId: run.id, nodeId: "codex_architect", runtime: "codex", modelId: "does-not-exist" })).rejects.toThrow();
      await rpc("room/post", { runId: run.id, content: "@主架构师 路线规划怎么提速？" });
      const question = await rpc<{ seq: number }>("room/post", { runId: run.id, content: "@审查员 @主开发 请开始并行讨论。" });
      await expect.poll(() => discussionDirs.size).toBe(2);
      expect(discussionDirs.get("reviewer")).not.toBe(discussionDirs.get("lead_dev"));
      await expect.poll(() => daemon.store.listRoomMessages(run.id).at(-1)?.sender).toBe("agy_neon_dev");
      expect(daemon.store.listAgentTurns(run.id, "agy_carbon_review").at(-1)).toMatchObject({
        status: "prepared", room_seq_to: question.seq,
      });
      expect(daemon.store.listAgentTurns(run.id, "agy_neon_dev").at(-1)?.room_seq_to).toBe(question.seq);
      await expect(rpc("workflow/start", { runId: run.id })).rejects.toThrow("请等点名的成员回复完毕");
      releaseReviewer();
      await expect.poll(() => daemon.store.listRoomMessages(run.id).length, { timeout: 8_000 }).toBe(6);
      const msgs = daemon.store.listRoomMessages(run.id);
      expect(msgs.filter((m) => m.sender !== "user").map((m) => m.sender)).toEqual(["codex_architect", "agy_neon_dev", "agy_carbon_review"]);
      expect(daemon.store.listAgentTurns(run.id)).toHaveLength(3);
      await rpc("room/post", { runId: run.id, content: "@全员 请确认。" });
      await expect.poll(() => daemon.store.listRoomMessages(run.id).length).toBe(11);
      expect(daemon.store.listRoomMessages(run.id).slice(-4).map((m) => m.sender).sort()).toEqual(["advisor", "agy_carbon_review", "agy_neon_dev", "codex_architect"]);
      expect(existsSync(join(daemon.store.getRun(run.id)!.worktree_path, "discussion-only.txt"))).toBe(false);
      const consensus = await rpc<{ version: number; path: string }>("room/crystallizeConsensus", { runId: run.id });
      expect(consensus.version).toBe(1);
      expect(existsSync(consensus.path)).toBe(true);

      const draft = await rpc<{ id: string }>("runs/create", { projectId: project.id, copyRunId: run.id, blank: true });
      const graph = () => JSON.parse(daemon.store.getRun(draft.id)!.workflow_json) as WorkflowGraphSpec;
      const edit = (params: Record<string, unknown>) => rpc("workflow/editGraph", { runId: draft.id, ...params });
      const entry = graph().entryNodeId;
      await edit({ action: "editNode", nodeId: entry, label: "方案负责人", instructions: "FIRST-DUTY" });
      await edit({ action: "addNode", role: "custom", label: "验收负责人", instructions: "SECOND-DUTY" });
      const last = graph().nodes.find((n) => n.label === "验收负责人")!;
      await rpc("components/save", { runId: draft.id, nodeId: last.id, name: "验收组件" });
      const presets = await rpc<{id: string; name: string}[]>("components/list");
      expect(presets.map((p) => p.name)).toEqual(["验收组件"]);
      await edit({ action: "addNode", presetId: presets[0]!.id });
      const instance = graph().nodes.at(-1)!;
      expect(instance.config).toEqual(last.config);
      expect(instance.id).not.toBe(last.id);
      await edit({ action: "removeNode", nodeId: instance.id });
      await edit({ action: "connect", source: entry, target: last.id });
      await expect(edit({ action: "connect", source: last.id, target: entry })).rejects.toThrow();
      holdNextAdvisor = true;
      await rpc("room/post", { runId: draft.id, content: "@答疑助手 查看进度" });
      await expect.poll(() => holdNextAdvisor).toBe(false);
      await rpc("workflow/start", { runId: draft.id });
      await expect.poll(() => daemon.store.getRun(draft.id)?.status).toBe("completed");
      expect(daemon.store.listExecutions(draft.id).map((e) => e.node_id)).toEqual([entry, last.id]);
      await expect(edit({ action: "removeNode", nodeId: last.id })).rejects.toThrow("复制");
      releaseAdvisor();
      await expect.poll(() => daemon.store.listRoomMessages(draft.id).at(-1)?.content).toBe("已查看运行");
      const advisor = graph().nodes.find((node) => node.role === "advisor")!;
      await rpc("agent/post", { runId: draft.id, nodeId: advisor.id, content: "PRIVATE-Q" });
      await expect.poll(() => daemon.store.listAgentTurns(draft.id, advisor.id).at(-1)?.response_text).toBe("PRIVATE-ANSWER");
      await rpc("room/post", { runId: draft.id, content: "@答疑助手 PUBLIC-Q", steeringMode: "replan_now" });
      await expect.poll(() => daemon.store.listRoomMessages(draft.id).at(-1)?.content).toBe("PUBLIC-ANSWER");
      expect(daemon.store.firstFollowUpRoomSeq(draft.id)).toBeNull();
      expect(JSON.stringify(daemon.store.listRoomMessages(draft.id))).not.toContain("PRIVATE");
      expect(daemon.store.getRun(draft.id)?.status).toBe("completed");
      expect(daemon.store.listExecutions(draft.id)).toHaveLength(2);
    } finally {
      releaseReviewer();
      releaseAdvisor();
      socket.close();
      await daemon.close();
    }
  });

  it("supports full canvas editing across all built-in node types, duplication, edge editing, and preset deletion", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "app.py"), "print('ok')\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "init");

    const codex = new FixtureAdapter("codex", () => "ok");
    const agy = new FixtureAdapter("agy", () => "ok");
    const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("daemon socket failed"));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
        const id = randomUUID();
        const handler = (event: MessageEvent) => {
          const reply = JSON.parse(String(event.data));
          if (reply.id !== id) return;
          socket.removeEventListener("message", handler);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.result);
        };
        socket.addEventListener("message", handler);
        socket.send(JSON.stringify({ id, method, params }));
      });

      const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "CanvasEdit" });
      const run = await rpc<{ id: string }>("runs/create", { projectId: project.id, blank: true });
      const graph = () => JSON.parse(daemon.store.getRun(run.id)!.workflow_json) as WorkflowGraphSpec;
      const edit = (params: Record<string, unknown>) => rpc<{ ok: boolean; nodeId?: string; edgeId?: string }>(
        "workflow/editGraph",
        { runId: run.id, ...params },
      );

      // Add every built-in node archetype with explicit drop positions
      const roles = ["architect", "lead_dev", "reviewer", "advisor", "custom", "check", "sim", "gate", "human_gate", "router", "watchdog"] as const;
      const addedIds: Record<string, string> = {};
      for (let i = 0; i < roles.length; i++) {
        const role = roles[i]!;
        const res = await edit({ action: "addNode", role, position: { x: 100 + i * 50, y: 200 } });
        expect(res.ok).toBe(true);
        expect(res.nodeId).toBeTruthy();
        addedIds[role] = res.nodeId!;
      }

      const simId = addedIds.sim!;
      const gateId = addedIds.gate!;
      const reviewerId = addedIds.reviewer!;
      const customId = addedIds.custom!;

      // Edit extended fields across agent, sim, and gate nodes
      await edit({
        action: "editNode",
        nodeId: reviewerId,
        label: "严格审查员",
        role: "reviewer",
        instructions: "重点检查单位换算与边界条件",
        reuseSession: false,
        timeoutSeconds: 420,
        maxReviewRetries: 4,
      });
      await edit({
        action: "editNode",
        nodeId: simId,
        label: "高速仿真",
        simCommand: "python3 scripts/fast_sim.py --out-dir \"$SIMFLOW_OUT_DIR\"",
        primaryMetric: "tracking_err",
        passExpression: "report.exploded == false",
        timeoutSeconds: 240,
        watchdogEnabled: true,
        watchdogInitialDelaySeconds: 300,
        watchdogIntervalSeconds: 180,
        watchdogOnStall: "kill_and_feedback",
        watchdogConfidenceThreshold: 0.75,
      });
      await edit({
        action: "editNode",
        nodeId: gateId,
        label: "精度门控",
        primaryMetric: "tracking_err",
        passExpression: "report.exploded == false && report.metrics.tracking_err < 0.01",
        maxIterations: 8,
        patience: 3,
        minImprovementRatio: 0.05,
      });

      const updated = graph();
      expect(updated.nodes.find((n) => n.id === reviewerId)?.config).toMatchObject({
        instructions: "重点检查单位换算与边界条件",
        reuseSession: false,
        timeoutSeconds: 420,
        maxReviewRetries: 4,
      });
      expect(updated.nodes.find((n) => n.id === simId)).toMatchObject({
        label: "高速仿真",
        position: { x: 400, y: 200 },
        config: expect.objectContaining({
          primaryMetric: "tracking_err",
          passExpression: "report.exploded == false",
          timeoutSeconds: 240,
          watchdogEnabled: true,
          watchdogInitialDelaySeconds: 300,
          watchdogIntervalSeconds: 180,
          watchdogOnStall: "kill_and_feedback",
          watchdogConfidenceThreshold: 0.75,
        }),
      });
      expect(updated.nodes.find((n) => n.id === gateId)?.config).toMatchObject({
        primaryMetric: "tracking_err",
        maxIterations: 2,
        patience: 3,
        minImprovementRatio: 0.05,
      });
      expect(daemon.store.getRun(run.id)?.max_iterations).toBe(2);

      // Duplicate node preserves config and assigns new id & unique label
      const dup = await edit({ action: "duplicateNode", nodeId: gateId });
      expect(dup.nodeId).toBeTruthy();
      expect(dup.nodeId).not.toBe(gateId);
      const dupNode = graph().nodes.find((n) => n.id === dup.nodeId)!;
      expect(dupNode.config).toEqual(graph().nodes.find((n) => n.id === gateId)!.config);
      expect(dupNode.label).not.toBe("精度门控");

      // Self-loop rejected; valid edge created and edited cleanly
      await expect(edit({ action: "connect", source: simId, target: simId })).rejects.toThrow("自身");
      const conn = await edit({ action: "connect", source: simId, target: gateId, label: "指标输出" });
      expect(conn.edgeId).toBeTruthy();
      await edit({
        action: "editEdge",
        edgeId: conn.edgeId,
        kind: "iteration_feedback",
        label: "↻ 回流重算",
        condition: "gate.passed == false",
        breakpoint: true,
      });
      expect(graph().edges.find((e) => e.id === conn.edgeId)).toMatchObject({
        kind: "iteration_feedback",
        label: "↻ 回流重算",
        condition: "gate.passed == false",
        breakpoint: true,
        isFeedbackEdge: true,
      });

      // Save preset with rich metadata and delete preset
      await rpc("components/save", { runId: run.id, nodeId: reviewerId, name: "严格审查组件" });
      const listed = await rpc<Array<{ id: string; name: string; role?: string; type?: string }>>("components/list");
      const savedPreset = listed.find((p) => p.name === "严格审查组件");
      expect(savedPreset).toMatchObject({ name: "严格审查组件", role: "reviewer", type: "agent.agy" });
      await rpc("components/delete", { id: savedPreset!.id });
      const afterDelete = await rpc<Array<{ id: string; name: string }>>("components/list");
      expect(afterDelete.some((p) => p.id === savedPreset!.id)).toBe(false);

      // The two companion roles remain outside the execution entry path.
      const entryId = graph().entryNodeId;
      for (const role of ["watchdog", "advisor"] as const) {
        await expect(edit({ action: "setEntry", nodeId: addedIds[role] })).rejects.toThrow("不能作为入口节点");
        await expect(edit({ action: "editNode", nodeId: entryId, label: "任务负责人", role })).rejects.toThrow("不能作为入口节点");
      }
      expect(graph().entryNodeId).toBe(entryId);

      for (const role of ["watchdog", "advisor"] as const) {
        for (const kind of ["forward", "review_retry", "iteration_feedback"] as const) {
          await expect(edit({ action: "connect", source: simId, target: addedIds[role], kind })).rejects.toThrow("包含旁置节点");
          await expect(edit({ action: "connect", source: addedIds[role], target: simId, kind })).rejects.toThrow("包含旁置节点");
        }
      }
      await expect(edit({ action: "connect", source: customId, target: reviewerId })).resolves.toMatchObject({ ok: true });
      await expect(edit({ action: "editNode", nodeId: customId, label: "自定义 Agent", role: "watchdog" })).rejects.toThrow("包含旁置节点");

      await edit({ action: "editNode", nodeId: simId, label: "高速仿真", watchdogNodeId: customId });
      expect(graph().nodes.find((n) => n.id === simId)?.config.watchdogNodeId).toBe(customId);

      // Deleting a selected watchdog drops the binding and leaves automatic selection available.
      const watchdogId = addedIds.watchdog!;
      const replacement = await edit({ action: "duplicateNode", nodeId: watchdogId });
      await edit({ action: "editNode", nodeId: simId, label: "高速仿真", watchdogNodeId: watchdogId });
      expect(graph().nodes.find((n) => n.id === simId)?.config.watchdogNodeId).toBe(watchdogId);
      await edit({ action: "removeNode", nodeId: watchdogId });
      const remaining = graph();
      const simConfig = remaining.nodes.find((n) => n.id === simId)?.config;
      expect(simConfig?.watchdogNodeId).toBeUndefined();
      expect(simConfig?.watchdogEnabled).toBe(true);
      expect(remaining.nodes.some((n) => n.id === replacement.nodeId && n.role === "watchdog")).toBe(true);

      // Delete non-entry node works and cleans up
      await edit({ action: "removeNode", nodeId: customId });
      expect(graph().nodes.some((n) => n.id === customId)).toBe(false);

      // Graphs saved before the entry constraint also fail validation at start.
      daemon.store.updateRunWorkflow(run.id, { ...graph(), entryNodeId: replacement.nodeId! });
      const invalidStart = await rpc<{ ok: boolean; errors: string[] }>("workflow/start", { runId: run.id });
      expect(invalidStart).toEqual({ ok: false, errors: [expect.stringContaining("不能作为入口节点")] });
      expect(daemon.store.listExecutions(run.id)).toEqual([]);
    } finally {
      socket.close();
      await daemon.close();
    }
  });

  it("blocks legacy companion execution edges at startup and allows repairing a copied canvas one edge at a time", async () => {
    const workflow = simulationGraph();
    const obsoleteEdges = [
      { id: "legacy_out", source: "sim_watchdog", target: "mujoco_sim", kind: "forward" },
      { id: "legacy_in", source: "mujoco_sim", target: "sim_watchdog", kind: "review_retry" },
    ] as const;
    await withSimulationRun(workflow, "print('simulation fixture')", async ({ store, runId, rpc }) => {
      const projectId = store.getRun(runId)!.project_id;
      const legacy = structuredClone(workflow);
      for (const edge of obsoleteEdges) legacy.edges.push({ ...edge, sourcePort: "control", targetPort: "control", breakpoint: false });
      await expect(rpc("runs/create", { projectId, workflow: legacy })).rejects.toThrow("包含旁置节点");
      store.updateRunWorkflow(runId, legacy);

      const copy = await rpc<{ id: string; workflow_json: string }>("runs/create", { projectId, copyRunId: runId });
      expect(JSON.parse(copy.workflow_json).edges).toEqual(legacy.edges);
      for (const edge of obsoleteEdges) {
        const start = await rpc<{ ok: boolean; errors: string[] }>("workflow/start", { runId: copy.id });
        expect(start.ok).toBe(false);
        expect(start.errors).toEqual(expect.arrayContaining([expect.stringContaining("包含旁置节点")]));
        expect(store.listExecutions(copy.id)).toEqual([]);
        await expect(rpc("workflow/editGraph", { runId: copy.id, action: "removeEdge", edgeId: edge.id })).resolves.toMatchObject({ ok: true });
      }
      expect(JSON.parse(store.getRun(copy.id)!.workflow_json).edges).toEqual(workflow.edges);
      expect(JSON.parse(store.getRun(runId)!.workflow_json).edges).toEqual(legacy.edges);
    });
  });

  it("executes check.shell retry loop, durable control.human_gate with comments & restart recovery, and control.router branching", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "gain.txt"), "0.5");
    writeFileSync(join(repo, "verify.py"), `
import sys
from pathlib import Path
val = Path("gain.txt").read_text().strip()
if val != "2.0":
    print(f"expected gain 2.0, got {val}", file=sys.stderr)
    sys.exit(1)
print("verify ok")
`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "init");

    let devAttempts = 0;
    const seenPrompts: string[] = [];
    const codex = new FixtureAdapter("codex", (ctx) => {
      seenPrompts.push(ctx.text);
      devAttempts += 1;
      if (devAttempts === 1) {
        // First pass writes wrong gain -> shell check fails and retries with stderr
        writeFileSync(join(ctx.session.cwd, "gain.txt"), "1.0");
        return "attempt 1";
      }
      if (devAttempts === 2) {
        // Receives shell check stderr and fixes gain to 2.0
        expect(ctx.text).toContain("expected gain 2.0, got 1.0");
        writeFileSync(join(ctx.session.cwd, "gain.txt"), "2.0");
        return "attempt 2 fixed";
      }
      if (devAttempts === 3) {
        // Receives human gate rejection comment
        expect(ctx.text).toContain("请补充安全注释");
        writeFileSync(join(ctx.session.cwd, "README_NOTE.txt"), "safety verified");
        return "attempt 3 addressed human note";
      }
      // Downstream passTarget receives approval comment
      expect(ctx.text).toContain("验收通过");
      return "pass target done";
    });
    const agy = new FixtureAdapter("agy", () => "final branch done");

    const dataDir = join(dir, "app");
    let daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    let socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });

    const connectRpc = async (port: number, token: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${token}` } });
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("daemon socket failed"));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) =>
        new Promise<T>((resolve, reject) => {
          const id = randomUUID();
          const handler = (event: MessageEvent) => {
            const reply = JSON.parse(String(event.data));
            if (reply.id !== id) return;
            ws.removeEventListener("message", handler);
            if (reply.error) reject(new Error(reply.error));
            else resolve(reply.result);
          };
          ws.addEventListener("message", handler);
          ws.send(JSON.stringify({ id, method, params }));
        });
      return { ws, rpc };
    };

    try {
      socket.close();
      let conn = await connectRpc(daemon.port, daemon.authToken);
      socket = conn.ws;
      const project = await conn.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "P0Nodes" });
      const run = await conn.rpc<{ id: string }>("runs/create", { projectId: project.id, blank: true });
      const edit = (params: Record<string, unknown>) =>
        conn.rpc<{ ok: boolean; nodeId?: string; edgeId?: string }>("workflow/editGraph", { runId: run.id, ...params });

      const initialGraph = JSON.parse(daemon.store.getRun(run.id)!.workflow_json) as WorkflowGraphSpec;
      const devId = initialGraph.entryNodeId;

      const checkRes = await edit({ action: "addNode", role: "check", label: "单测门禁" });
      const humanRes = await edit({ action: "addNode", role: "human_gate", label: "人工确认" });
      const routerRes = await edit({ action: "addNode", role: "router", label: "分支路由" });
      const passTargetRes = await edit({ action: "addNode", role: "custom", label: "达标汇总" });
      const fallbackTargetRes = await edit({ action: "addNode", role: "custom", label: "兜底分支" });

      const checkId = checkRes.nodeId!;
      const humanId = humanRes.nodeId!;
      const routerId = routerRes.nodeId!;
      const passTargetId = passTargetRes.nodeId!;
      const fallbackTargetId = fallbackTargetRes.nodeId!;

      await edit({
        action: "editNode",
        nodeId: checkId,
        label: "单测门禁",
        checkCommand: "python3 verify.py",
        failMode: "retry_or_route",
        timeoutSeconds: 30,
        maxReviewRetries: 3,
      });
      await edit({
        action: "editNode",
        nodeId: humanId,
        label: "人工确认",
        approvalPrompt: "确认 gain=2.0 且已补充注释",
        checklist: ["gain 已验证", "注释完整"],
        allowReject: true,
      });
      await edit({
        action: "editNode",
        nodeId: routerId,
        label: "分支路由",
        routingMode: "first_match",
        unmatchedBehavior: "block",
      });

      // Topology: dev -> check -> (retry -> dev | pass -> human) -> (reject -> dev | approve -> router) -> (if check.passed & human.approved -> passTarget | else -> fallbackTarget)
      await edit({ action: "connect", source: devId, target: checkId, kind: "forward", label: "校验" });
      await edit({ action: "connect", source: checkId, target: devId, kind: "review_retry", label: "失败打回" });
      await edit({ action: "connect", source: checkId, target: humanId, kind: "forward", label: "进入审批" });
      await edit({ action: "connect", source: humanId, target: devId, kind: "review_retry", label: "审批打回" });
      await edit({ action: "connect", source: humanId, target: routerId, kind: "forward", label: "进入路由" });
      await edit({
        action: "connect",
        source: routerId,
        target: passTargetId,
        kind: "forward",
        label: "双通过分支",
        condition: "check.passed == true && human.approved == true",
      });
      await edit({
        action: "connect",
        source: routerId,
        target: fallbackTargetId,
        kind: "forward",
        label: "默认分支",
      });

      // Start workflow: dev(1) fails check -> auto-retries dev(2) -> passes check -> pauses at human_gate
      await conn.rpc("workflow/start", { runId: run.id });
      await expect.poll(() => daemon.store.getRun(run.id)?.status, { timeout: 10_000 }).toBe("paused");
      expect(devAttempts).toBe(2);
      const pending1 = daemon.store.listPendingDecisions(run.id);
      expect(pending1).toHaveLength(1);
      expect(pending1[0]?.kind).toBe("human_gate");

      // Simulate daemon restart while paused at human_gate -> MUST survive as paused + waiting, NOT failed!
      socket.close();
      await daemon.close();
      daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
      conn = await connectRpc(daemon.port, daemon.authToken);
      socket = conn.ws;

      expect(daemon.store.getRun(run.id)?.status).toBe("paused");
      const survivedDecisions = daemon.store.listPendingDecisions(run.id);
      expect(survivedDecisions).toHaveLength(1);
      expect(survivedDecisions[0]?.id).toBe(pending1[0]!.id);

      // Reject with comment; double-click second resolution must be rejected cleanly
      const [firstReject, secondReject] = await Promise.all([
        conn.rpc<{ resolved: boolean }>("decisions/resolveHumanGate", {
          runId: run.id,
          decisionId: survivedDecisions[0]!.id,
          action: "reject",
          comment: "请补充安全注释",
        }),
        conn.rpc<{ resolved: boolean }>("decisions/resolveHumanGate", {
          runId: run.id,
          decisionId: survivedDecisions[0]!.id,
          action: "approve",
        }),
      ]);
      expect([firstReject.resolved, secondReject.resolved].sort()).toEqual([false, true]);

      // Wait until dev(3) finishes -> check passes -> pauses at human_gate again
      await expect
        .poll(() => daemon.store.listPendingDecisions(run.id).length, { timeout: 10_000 })
        .toBe(1);
      expect(devAttempts).toBe(3);

      // Now approve -> router evaluates first_match -> takes passTarget (NOT fallbackTarget) -> completed
      const pending2 = daemon.store.listPendingDecisions(run.id)[0]!;
      const approved = await conn.rpc<{ resolved: boolean }>("decisions/resolveHumanGate", {
        runId: run.id,
        decisionId: pending2.id,
        action: "approve",
        comment: "验收通过",
      });
      expect(approved.resolved).toBe(true);

      await expect.poll(() => daemon.store.getRun(run.id)?.status, { timeout: 10_000 }).toBe("completed");
      const executedNodeIds = daemon.store.listExecutions(run.id).map((e) => e.node_id);
      expect(executedNodeIds).toContain(passTargetId);
      expect(executedNodeIds).not.toContain(fallbackTargetId);
    } finally {
      socket.close();
      await daemon.close();
    }
  });

  it("routes control.router fallback branch in first_match mode and fans out in all_matches mode", async () => {
    const dir = tempDir();
    const store = new SimFlowStore(":memory:");
    const project = store.upsertProject({ name: "RouterTest", repoPath: dir });

    const buildRouterGraph = (routingMode: "first_match" | "all_matches"): WorkflowGraphSpec => ({
      schemaVersion: "1.0",
      name: "Router",
      entryNodeId: "sim",
      worktreeMode: "shared_run_with_locks",
      nodes: [
        { id: "sim", type: "sim.mujoco", role: "sim", label: "Sim", position: { x: 0, y: 0 }, config: { reuseSession: false } },
        { id: "router", type: "control.router", role: "router", label: "Router", position: { x: 0, y: 120 }, config: { routingMode, unmatchedBehavior: "block", reuseSession: false } },
        { id: "exploded_branch", type: "agent.codex", role: "custom", label: "Exploded", position: { x: -120, y: 240 }, config: { reuseSession: false } },
        { id: "small_err_branch", type: "agent.codex", role: "custom", label: "SmallErr", position: { x: 0, y: 240 }, config: { reuseSession: false } },
        { id: "else_branch", type: "agent.codex", role: "custom", label: "Else", position: { x: 120, y: 240 }, config: { reuseSession: false } },
      ],
      edges: [
        { id: "e0", kind: "forward", source: "sim", sourcePort: "sim_report", target: "router", targetPort: "sim_report", breakpoint: false },
        { id: "e1", kind: "forward", source: "router", sourcePort: "control", target: "exploded_branch", targetPort: "control", condition: "report.exploded == true", breakpoint: false },
        { id: "e2", kind: "forward", source: "router", sourcePort: "control", target: "small_err_branch", targetPort: "control", condition: "report.exploded == false && report.metrics.traj_rmse_m < 0.05", breakpoint: false },
        { id: "e3", kind: "forward", source: "router", sourcePort: "control", target: "else_branch", targetPort: "control", breakpoint: false },
      ],
    });

    try {
      // Case 1: first_match with rmse=0.2 (neither exploded nor < 0.05) -> takes else_branch ONLY
      const run1 = store.createRun({ projectId: project.id, title: "Fallback", worktreePath: dir, branchName: "r1", workflow: buildRouterGraph("first_match") });
      const visited1: string[] = [];
      const engine1 = new WorkflowEngine(store, {
        runArtifactsBaseDir: () => dir,
        runNode: async ({ node }) => {
          visited1.push(node.id);
          if (node.id === "sim") return passReport(0.2);
          return { ok: true, summary: node.id };
        },
      });
      expect(engine1.startWorkflow(run1.id).ok).toBe(true);
      await engine1.runUntilBlocked(run1.id);
      expect(visited1).toEqual(["sim", "router", "else_branch"]);
      expect(store.getRun(run1.id)?.status).toBe("completed");

      // Case 2: all_matches with two matching conditions -> fires BOTH matching branches, NOT else_branch
      const wfAll = buildRouterGraph("all_matches");
      wfAll.edges[1]!.condition = "report.exploded == false";
      const run2 = store.createRun({ projectId: project.id, title: "AllMatches", worktreePath: dir, branchName: "r2", workflow: wfAll });
      const visited2: string[] = [];
      const engine2 = new WorkflowEngine(store, {
        runArtifactsBaseDir: () => dir,
        runNode: async ({ node }) => {
          visited2.push(node.id);
          if (node.id === "sim") return passReport(0.01);
          return { ok: true, summary: node.id };
        },
      });
      expect(engine2.startWorkflow(run2.id).ok).toBe(true);
      await engine2.runUntilBlocked(run2.id);
      expect(visited2).toEqual(["sim", "router", "exploded_branch", "small_err_branch"]);
      expect(store.getRun(run2.id)?.status).toBe("completed");
    } finally {
      store.close();
    }
  });

  it("runs concurrent multi-seed MuJoCo evaluation with selective rendering, statistical pass_rate/p95 gating, and worst-seed counterexample handoff", async () => {
    const dir = tempDir();

    // 1. Direct unit check on selective rendering (anomalies_and_median): 5 seeds numeric + only 2 rendered
    const renderCalls: string[] = [];
    const runner = new MuJoCoSimRunner();
    const directRes = await runner.runMultiSeed({
      cwd: dir,
      outDir: join(dir, "direct-multi"),
      seeds: [0, 3, 7, 13, 21],
      workers: 3,
      renderMode: "anomalies_and_median",
      preferredGl: "osmesa",
      timeoutSeconds: 10,
      command: `python3 -c '
import json, os
from pathlib import Path
seed = int(os.environ["SIMFLOW_SEED"])
render = os.environ.get("SIMFLOW_RENDER") == "1"
out = Path(os.environ["SIMFLOW_OUT_DIR"])
exploded = (seed == 13)
rmse = None if exploded else round(0.008 + seed * 0.0004, 6)
artifacts = {"plots": [], "keyframes": []}
if render:
    (out / "rollout.mp4").write_bytes(b"mp4")
    artifacts["video"] = "rollout.mp4"
(out / "metrics.json").write_text(json.dumps({
    "status": "error" if exploded else "completed",
    "exploded": exploded,
    "metrics": {"traj_rmse_m": rmse},
    "checks": [{"name": "finite", "passed": not exploded}],
    "artifacts": artifacts,
    "diagnostics": f"seed={seed} render={render}"
}))
'`,
      onStdout: (c) => renderCalls.push(c),
    });
    expect(directRes.reportStatus).toBe("valid");
    const directBatch = directRes.report?.seed_batch!;
    expect(directBatch.totalSeeds).toBe(5);
    expect(directBatch.explodedSeeds).toBe(1);
    expect(directBatch.worstSeed).toBe(13);
    expect(directBatch.medianSeed).not.toBeNull();
    // Only worstSeed (13) and medianSeed should have video rendered!
    const seedsWithVideo = directBatch.seeds.filter((s) => Boolean(s.video)).map((s) => s.seed);
    expect(seedsWithVideo).toContain(13);
    expect(seedsWithVideo).toContain(directBatch.medianSeed);
    expect(seedsWithVideo.length).toBeLessThanOrEqual(2);

    // 2. Full closed-loop over Daemon WebSocket RPC with statistical gate & counterexample handoff
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "ctrl_ver.txt"), "v1");
    writeFileSync(join(repo, "scripts", "eval_sim.py"), `
import json, os, sys
from pathlib import Path
seed = int(os.environ.get("SIMFLOW_SEED", "0"))
out = Path(os.environ["SIMFLOW_OUT_DIR"])
ver = Path("ctrl_ver.txt").read_text().strip()
# v1: seeds 13 and 21 explode (pass_rate = 3/5 = 0.6 < 0.8)
# v2: only seed 21 explodes, others have rmse <= 0.014 (pass_rate = 4/5 = 0.8 >= 0.8 & p95 < 0.02)
exploded = (seed in (13, 21)) if ver == "v1" else (seed == 21)
if exploded:
    print(f"seed {seed} unstable under initial yaw perturbation", file=sys.stderr)
rmse = None if exploded else (0.012 + (seed % 5) * 0.001)
(out / "metrics.json").write_text(json.dumps({
    "status": "error" if exploded else "completed",
    "exploded": exploded,
    "metrics": {"traj_rmse_m": rmse},
    "checks": [{"name": "finite", "passed": not exploded}],
    "artifacts": {"plots": [], "keyframes": []},
    "diagnostics": f"seed={seed} exploded={exploded}"
}))
`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "init");

    let archCalls = 0;
    let sawCounterexampleInIter2 = false;
    const codex = new FixtureAdapter("codex", (ctx) => {
      archCalls += 1;
      if (archCalls === 2) {
        expect(ctx.text).toContain('"mode":"multi_seed"');
        expect(ctx.text).toContain("worstSeedCounterexamples");
        expect(ctx.text).toContain("unstable under initial yaw perturbation");
        sawCounterexampleInIter2 = true;
      }
      return `# Spec iter ${archCalls}`;
    });
    let devCalls = 0;
    const agy = new FixtureAdapter("agy", (ctx) => {
      if (ctx.text.includes("只返回一个 JSON 对象")) {
        return JSON.stringify({ approved: true, severity: "none", summary: "ok", issues: [] });
      }
      devCalls += 1;
      writeFileSync(join(ctx.session.cwd, "ctrl_ver.txt"), devCalls === 1 ? "v1" : "v2");
      return `dev ${devCalls}`;
    });

    const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
    const progressEvents: number[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("daemon socket failed"));
      });
      socket.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "sim_seed_progress") progressEvents.push(Number(msg.seed));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) =>
        new Promise<T>((resolve, reject) => {
          const id = randomUUID();
          const handler = (event: MessageEvent) => {
            const reply = JSON.parse(String(event.data));
            if (reply.id !== id) return;
            socket.removeEventListener("message", handler);
            if (reply.error) reject(new Error(reply.error));
            else resolve(reply.result);
          };
          socket.addEventListener("message", handler);
          socket.send(JSON.stringify({ id, method, params }));
        });

      const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "MultiSeedLoop" });
      const run = await rpc<{ id: string }>("runs/create", { projectId: project.id });
      const wf = JSON.parse(daemon.store.getRun(run.id)!.workflow_json) as WorkflowGraphSpec;
      for (const edge of wf.edges) {
        if (edge.breakpoint) await rpc("workflow/setBreakpoint", { runId: run.id, edgeId: edge.id, enabled: false });
      }
      await rpc("workflow/editGraph", {
        runId: run.id,
        action: "editNode",
        nodeId: "mujoco_sim",
        label: "MuJoCo 多种子评测",
        simCommand: 'python3 scripts/eval_sim.py',
        seedMode: "multi",
        seedList: [0, 3, 7, 13, 21],
        seedWorkers: 3,
        seedRenderMode: "none",
      });
      await rpc("workflow/editGraph", {
        runId: run.id,
        action: "editNode",
        nodeId: "convergence_gate",
        label: "统计收敛门控",
        primaryMetric: "traj_rmse_m",
        passExpression: "report.metrics.pass_rate >= 0.8 && report.metrics.traj_rmse_m_p95 < 0.02",
        maxIterations: 4,
      });

      await rpc("workflow/start", { runId: run.id });
      await expect.poll(() => daemon.store.getRun(run.id)?.status, { timeout: 15_000 }).toBe("awaiting_merge");

      expect(sawCounterexampleInIter2).toBe(true);
      await expect.poll(() => progressEvents.length).toBe(10); // 5 seeds * 2 iterations
      const state = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(state.simIterations).toHaveLength(2);
      expect(state.simIterations.map((s) => s.passed)).toEqual([0, 1]);
      const iter2Manifest = JSON.parse(state.simIterations[1]!.manifest_json) as { seedBatch?: { passRate: number; totalSeeds: number } };
      expect(iter2Manifest.seedBatch).toMatchObject({ totalSeeds: 5, passRate: 0.8 });
    } finally {
      socket.close();
      await daemon.close();
    }
  });

  it.each([
    { gate: "95% pass rate", expression: "report.metrics.pass_rate >= 0.95 && report.metrics.traj_rmse_m_p95 < 0.02", passed: 0 },
    { gate: "strict P95", expression: "report.metrics.traj_rmse_m_p95 < 0.02", passed: 0 },
    { gate: "partial pass rate", expression: "report.metrics.pass_rate >= 0.2 && report.metrics.traj_rmse_m_p95 < 0.02", passed: 1 },
  ])("counts missing primary metrics as failed seeds under a $gate gate", async ({ expression, passed }) => {
    const workflow = simulationGraph();
    const sim = workflow.nodes.find((node) => node.type === "sim.mujoco")!;
    Object.assign(sim.config, { seedMode: "multi", seedCount: 5, seedRenderMode: "none", watchdogEnabled: false });
    workflow.nodes.find((node) => node.type === "control.loop_gate")!.config.passExpression = expression;
    const script = `
import json, os
from pathlib import Path
seed = int(os.environ["SIMFLOW_SEED"])
out = Path(os.environ["SIMFLOW_OUT_DIR"])
metrics = {"traj_rmse_m": 0.012} if seed == 0 else {"traj_rmse_m": None} if seed < 3 else {}
(out / "metrics.json").write_text(json.dumps({
    "status": "completed", "exploded": False, "metrics": metrics,
    "checks": [{"name": "physics_finite", "passed": True}],
}))
`;
    await withSimulationRun(workflow, script, async ({ store, runId, rpc }) => {
      expect(await rpc("workflow/start", { runId })).toMatchObject({ ok: true });
      await expect.poll(() => store.getRun(runId)?.status).toBe(passed ? "awaiting_merge" : "exhausted");
      const [iteration] = store.listSimIterations(runId);
      expect(iteration?.passed).toBe(passed);
      const { seedBatch } = JSON.parse(iteration!.manifest_json);
      expect(seedBatch).toMatchObject({ totalSeeds: 5, completedSeeds: 5, passedSeeds: 1, passRate: 0.2, p95: 0.012 });
      expect(seedBatch.seeds.map((seed: { passed: boolean }) => seed.passed)).toEqual([true, false, false, false, false]);
    });
  });

  it("prioritizes active seed heartbeats and previews over completed output beyond the scan limit", async () => {
    const dir = tempDir();
    for (let seed = 0; seed < 50; seed++) {
      const out = join(dir, "seeds", `seed_${String(seed).padStart(2, "0")}`);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "heartbeat.json"), JSON.stringify({ status: "completed", sim_time: 5 }));
      for (const file of ["live_preview.png", "stdout.log", "metrics.json"]) writeFileSync(join(out, file), "fixture");
    }
    const relativeHeartbeat = join("seeds", "seed_50_render", "heartbeat.json");
    const heartbeat = join(dir, relativeHeartbeat);
    const activeDir = join(dir, "seeds", "seed_50_render");
    const preview = join(activeDir, "live_preview.png");
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(preview, "preview");
    const olderThanCompleted = new Date(Date.now() - 60_000);
    utimesSync(preview, olderThanCompleted, olderThanCompleted);
    const writeHeartbeat = (time: number) => {
      writeFileSync(heartbeat, JSON.stringify({ status: "running", sim_time: time }));
      utimesSync(heartbeat, olderThanCompleted, olderThanCompleted);
    };
    const tracker = new SimTelemetryTracker("fixture", dir);
    tracker.recordProcessSpawn({ pid: process.pid, pgid: 0, seed: 50, outDir: activeDir });
    writeHeartbeat(1);
    const first = await tracker.collectSnapshot();
    expect(first.heartbeats[0]).toMatchObject({ relPath: relativeHeartbeat, data: { status: "running", sim_time: 1 } });
    expect(first.heartbeatPaths[0]).toBe(heartbeat);
    expect(first.previewImagePaths[0]).toBe(preview);
    expect(first.outputDir.fileCount).toBe(200);

    writeHeartbeat(1.5);
    const second = await tracker.collectSnapshot();
    expect(second.deltaSinceLastCheck?.simTimeDeltas[relativeHeartbeat]).toBe(0.5);
  });

  it.each([
    { binding: "automatic", selectedId: undefined },
    { binding: "stale saved", selectedId: "deleted_watchdog" },
    { binding: "explicit Agent", selectedId: "codex_architect" },
  ])("logs a warn verdict without stopping the simulation with an $binding watchdog binding", async ({ selectedId }) => {
    const releasePath = join(tempDir(), "finish-sim");
    const workflow = simulationGraph();
    const sim = workflow.nodes.find((node) => node.type === "sim.mujoco")!;
    sim.config.watchdogNodeId = selectedId;
    const architect = template().nodes.find((node) => node.role === "architect")!;
    if (selectedId === architect.id) workflow.nodes.push(architect);
    const codex = new FixtureAdapter("codex", () => JSON.stringify({
      status: "spinning", confidence: 0.95, reason: "需要继续观察", recommendedAction: "warn",
    }));
    await withSimulationRun(workflow, waitForSimulationRelease(releasePath), async ({ store, runId, rpc }) => {
      expect(await rpc("workflow/start", { runId })).toMatchObject({ ok: true });
      await expect.poll(() => store.listRoomMessages(runId).find((message) => message.kind === "watchdog_alert")?.content, {
        timeout: 5_000,
      }).toContain("仿真继续运行");
      writeFileSync(releasePath, "finish");
      await expect.poll(() => store.getRun(runId)?.status).toBe("awaiting_merge");
      expect(store.listSimIterations(runId)).toMatchObject([{ iteration: 1, runner_status: "completed", passed: 1 }]);
      const inspections = store.listAgentTurns(runId).filter((turn) => turn.prompt_ref === "watchdog/inspect");
      expect(inspections).toMatchObject([{ node_id: selectedId === architect.id ? architect.id : "sim_watchdog", status: "done" }]);
    }, codex);
  });

  it("uses the saved watchdog model, provider, and effort on the next inspection of the same simulation", async () => {
    const releasePath = join(tempDir(), "finish-sim");
    const workflow = simulationGraph();
    workflow.nodes.find((node) => node.type === "sim.mujoco")!.config.watchdogIntervalSeconds = 1;
    const sessions: Array<{ runtime: string; model?: string; effort?: string }> = [];
    const makeAdapter = (runtime: "codex" | "agy") => new FixtureAdapter(runtime, ({ session }) => {
      sessions.push({ runtime, model: session.model, effort: session.effort });
      return JSON.stringify({ status: "healthy", confidence: 1, reason: "持续推进", recommendedAction: "continue" });
    });
    await withSimulationRun(workflow, waitForSimulationRelease(releasePath), async ({ store, runId, rpc }) => {
      expect(await rpc("workflow/start", { runId })).toMatchObject({ ok: true });
      const inspections = () => store.listAgentTurns(runId, "sim_watchdog").filter((turn) => turn.status === "done");
      await expect.poll(() => inspections().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
      await rpc("workflow/updateNodeModel", { runId, nodeId: "sim_watchdog", runtime: "agy", modelId: "gemini-test", effort: "high" });
      await expect.poll(() => inspections().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      writeFileSync(releasePath, "finish");
      expect(sessions.slice(0, 2)).toEqual([
        { runtime: "codex", model: "gpt-6.2-sol", effort: "medium" },
        { runtime: "agy", model: "gemini-test", effort: "high" },
      ]);
      expect(inspections().slice(0, 2).map((turn) => turn.iteration)).toEqual([1, 1]);
      await expect.poll(() => store.getRun(runId)?.status).toBe("awaiting_merge");
    }, makeAdapter("codex"), makeAdapter("agy"));
  });

  it("inspects a spinning simulation via companion watchdog, aborts its PGID, and feeds diagnosis back to the architect for recovery", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "ctrl_mode.txt"), "init");
    writeFileSync(join(repo, "scripts", "eval_sim.py"), `
import argparse, json, os, sys, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--out-dir", required=True)
out = Path(parser.parse_args().out_dir)
out.mkdir(parents=True, exist_ok=True)
mode = Path("ctrl_mode.txt").read_text().strip()

if mode == "spinning":
    print("sim step 100: yaw oscillating around target", flush=True)
    (out / "heartbeat.json").write_text(json.dumps({
        "status": "running",
        "sim_time": 2.5,
        "step": 1250,
        "wall_time_sec": 1.2,
        "window_path_length_m": 4.8,
        "window_net_displacement_m": 0.02,
        "looping_ratio": 240.0,
        "error_trend": "stagnant",
        "recent_error_start_m": 0.42,
        "recent_error_end_m": 0.43,
        "live_preview": "live_preview.png",
    }))
    # Minimal valid 1x1 PNG header/payload bytes
    (out / "live_preview.png").write_bytes(b"\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR")
    time.sleep(30)
else:
    (out / "metrics.json").write_text(json.dumps({
        "status": "completed",
        "exploded": False,
        "metrics": {"traj_rmse_m": 0.0112},
        "checks": [{"name": "physics_finite", "passed": True}],
        "artifacts": {"plots": [], "keyframes": []},
        "diagnostics": "recovered after watchdog feedback",
    }))
`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "SimFlow Test");
    git("config", "user.email", "simflow@test.invalid");
    git("add", ".");
    git("commit", "-qm", "init");

    let archCalls = 0;
    let watchdogInspections = 0;
    let watchdogSawHeartbeat = false;
    let watchdogSawPreviewImage = false;
    let architectSawWatchdogFeedback = false;

    const codex = new FixtureAdapter("codex", (ctx) => {
      if (ctx.text.includes("simulation watchdog")) {
        watchdogInspections += 1;
        watchdogSawHeartbeat = ctx.text.includes('"looping_ratio": 240') || ctx.text.includes('"looping_ratio":240');
        watchdogSawPreviewImage = Boolean(ctx.images?.some((p) => p.endsWith("live_preview.png")));
        return JSON.stringify({
          status: "spinning",
          confidence: 0.94,
          reason: "机器人持续原地打转，looping_ratio=240 且误差长期停滞",
          recommendedAction: "kill_and_feedback",
          suspectedCause: "偏航角 PD 控制符号反转导致自转死循环",
          suggestedFix: "修正偏航角增益符号并限制角速度指令",
        });
      }
      if (ctx.text.includes("用户私聊提问")) {
        expect(ctx.text).toContain("偏航角 PD 控制符号反转");
        return "已确认第一轮因偏航符号反转导致原地打转并已自动回流。";
      }
      archCalls += 1;
      if (archCalls === 2) {
        architectSawWatchdogFeedback =
          ctx.text.includes("仿真监察员运行期诊断") &&
          ctx.text.includes("偏航角 PD 控制符号反转") &&
          ctx.text.includes("修正偏航角增益符号");
      }
      return `# Spec iteration ${archCalls}`;
    });

    let devCalls = 0;
    const agy = new FixtureAdapter("agy", (ctx) => {
      if (ctx.text.includes("只返回一个 JSON 对象")) {
        return JSON.stringify({ approved: true, severity: "none", summary: "ok", issues: [] });
      }
      devCalls += 1;
      writeFileSync(join(ctx.session.cwd, "ctrl_mode.txt"), devCalls === 1 ? "spinning" : "healthy");
      return `implemented iter ${devCalls}`;
    });

    const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("daemon socket failed"));
      });
      const rpc = <T>(method: string, params: Record<string, unknown> = {}) =>
        new Promise<T>((resolve, reject) => {
          const id = randomUUID();
          const handler = (event: MessageEvent) => {
            const reply = JSON.parse(String(event.data));
            if (reply.id !== id) return;
            socket.removeEventListener("message", handler);
            if (reply.error) reject(new Error(reply.error));
            else resolve(reply.result);
          };
          socket.addEventListener("message", handler);
          socket.send(JSON.stringify({ id, method, params }));
        });

      const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "WatchdogLoop" });
      const run = await rpc<{ id: string }>("runs/create", { projectId: project.id });
      const wf = JSON.parse(daemon.store.getRun(run.id)!.workflow_json) as WorkflowGraphSpec;
      expect(wf.nodes.some((n) => n.role === "watchdog")).toBe(true);
      for (const edge of wf.edges) {
        if (edge.breakpoint) await rpc("workflow/setBreakpoint", { runId: run.id, edgeId: edge.id, enabled: false });
      }

      // Configure fast 1s watchdog delay so the test verifies real mid-run detection & PGID abort without waiting 5 minutes
      await rpc("workflow/editGraph", {
        runId: run.id,
        action: "editNode",
        nodeId: "mujoco_sim",
        label: "MuJoCo 仿真实验",
        simCommand: 'python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"',
        timeoutSeconds: 25,
        watchdogEnabled: true,
        watchdogInitialDelaySeconds: 1,
        watchdogIntervalSeconds: 2,
        watchdogOnStall: "kill_and_feedback",
        watchdogConfidenceThreshold: 0.7,
      });

      const startedMs = Date.now();
      await rpc("workflow/start", { runId: run.id });
      await expect.poll(() => daemon.store.getRun(run.id)?.status, { timeout: 15_000 }).toBe("awaiting_merge");
      // Must finish far earlier than the 25s hard timeout because watchdog aborted iter 1 around 1s
      expect(Date.now() - startedMs).toBeLessThan(15_000);

      expect(watchdogInspections).toBe(1);
      expect(watchdogSawHeartbeat).toBe(true);
      expect(watchdogSawPreviewImage).toBe(true);
      expect(architectSawWatchdogFeedback).toBe(true);
      expect(archCalls).toBe(2);

      const state = await rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(state.simIterations).toHaveLength(2);
      expect(state.simIterations[0]).toMatchObject({
        iteration: 1,
        runner_status: "stalled",
        passed: null,
      });
      expect(state.simIterations[0]?.diagnostics).toContain("原地打转");
      expect(state.simIterations[1]).toMatchObject({
        iteration: 2,
        runner_status: "completed",
        passed: 1,
      });
      expect(state.run.best_iteration).toBe(2);

      const alertMsg = state.roomMessages.find((m) => m.kind === "watchdog_alert");
      expect(alertMsg).toBeDefined();
      expect(alertMsg?.sender).toBe("sim_watchdog");
      expect(alertMsg?.content).toContain("已自动终止当前仿真进程");

      const inspectTurns = state.turns.filter((t) => t.node_id === "sim_watchdog" && t.prompt_ref === "watchdog/inspect");
      expect(inspectTurns).toHaveLength(1);
      expect(inspectTurns[0]?.status).toBe("done");

      // Private follow-up question to watchdog sees previous inspection history
      await rpc("agent/post", { runId: run.id, nodeId: "sim_watchdog", content: "刚刚为什么中止第一轮仿真？" });
      await expect
        .poll(() => daemon.store.listAgentTurns(run.id, "sim_watchdog").at(-1)?.response_text, { timeout: 8_000 })
        .toContain("偏航符号反转");
    } finally {
      socket.close();
      await daemon.close();
    }
  });
});

function simulationGraph(): WorkflowGraphSpec {
  const graph = template();
  const sim = graph.nodes.find((node) => node.type === "sim.mujoco")!;
  const gate = graph.nodes.find((node) => node.type === "control.loop_gate")!;
  const watchdog = graph.nodes.find((node) => node.role === "watchdog")!;
  graph.nodes = [sim, gate, watchdog];
  graph.edges = graph.edges.filter(({ source, target }) => source === sim.id && target === gate.id);
  graph.entryNodeId = sim.id;
  Object.assign(sim.config, { timeoutSeconds: 12, watchdogInitialDelaySeconds: 1, watchdogIntervalSeconds: 0 });
  gate.config.maxIterations = 1;
  return graph;
}

function waitForSimulationRelease(releasePath: string): string {
  return `
import os, time
from pathlib import Path
release = Path(${JSON.stringify(releasePath)})
while not release.exists():
    time.sleep(0.05)
out = Path(os.environ["SIMFLOW_OUT_DIR"])
(out / "metrics.json").write_text(${JSON.stringify(JSON.stringify(passReport(0.012).report))})
`;
}

type FixtureRpc = <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;

async function withSimulationRun(
  workflow: WorkflowGraphSpec,
  script: string,
  test: (ctx: { store: SimFlowStore; runId: string; rpc: FixtureRpc }) => Promise<void>,
  codex: AgentRuntimeAdapter = new FixtureAdapter("codex", () => "ok"),
  agy: AgentRuntimeAdapter = new FixtureAdapter("agy", () => "ok"),
): Promise<void> {
  const dir = tempDir();
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  writeFileSync(join(repo, "scripts", "eval_sim.py"), script);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=SimFlow Test", "-c", "user.email=simflow@test.invalid", "commit", "-qm", "init");

  const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex, agy } });
  const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/`, { headers: { Authorization: `Bearer ${daemon.authToken}` } });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("daemon socket failed"));
    });
    const rpc: FixtureRpc = (method, params) => new Promise((resolve, reject) => {
      const id = randomUUID();
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id) return;
        socket.removeEventListener("message", receive);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      };
      socket.addEventListener("message", receive);
      socket.send(JSON.stringify({ id, method, params }));
    });
    const project = await rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Simulation fixture" });
    const run = await rpc<{ id: string }>("runs/create", { projectId: project.id, workflow });
    await test({ store: daemon.store, runId: run.id, rpc });
  } finally {
    socket.close();
    await daemon.close();
  }
}

class FixtureAdapter implements AgentRuntimeAdapter {
  readonly connectionEpoch = 1;
  private listeners = new Set<(event: UnifiedAgentEvent) => void>();
  private sessions = new Map<string, SessionCreateOpts>();
  private approvals = new Map<string, (decision: ApprovalDecision) => void>();

  constructor(readonly runtime: "codex" | "agy", private readonly respond: (ctx: {
    session: SessionCreateOpts; text: string; images?: string[]; ask: (id: string) => Promise<ApprovalDecision>;
  }) => string | Promise<string>) {}

  async start() {}
  async stop() { for (const resolve of this.approvals.values()) resolve({ action: "deny" }); }
  async listModels() { return [{ id: this.runtime === "agy" ? "gemini-test" : "gpt-test", displayName: "Test", provider: this.runtime, supportedEfforts: ["low", "high"], supportsVision: true }]; }
  async createSession(opts: SessionCreateOpts) {
    const id = randomUUID();
    this.sessions.set(id, opts);
    return id;
  }
  async resumeSession() {}
  async updateSessionModel() {}
  async sendTurn(sessionId: string, { text, images }: TurnInput) {
    const turnId = randomUUID();
    const runtime = this.runtime;
    this.emit({ type: "turn_started", runtime, sessionId, turnId });
    void Promise.resolve(this.respond({
      session: this.sessions.get(sessionId)!, text, images,
      ask: (id) => new Promise((resolve) => {
        this.approvals.set(id, resolve);
        this.emit({ type: "approval_request", runtime, connectionEpoch: 1, sessionId, approvalId: id,
          rpcRequestId: id, kind: "command", command: "run fixture", detail: "Fixture approval" });
      }),
    })).then((finalText) => {
      this.emit({ type: "turn_complete", runtime, sessionId, turnId, finalText });
    }, (error: unknown) => {
      this.emit({ type: "error", runtime, connectionEpoch: 1, sessionId, turnId,
        message: String(error), recoverable: false, code: "TURN_ENDED" });
    });
    return turnId;
  }
  async cancelTurn(sessionId: string, turnId: string) {
    this.emit({ type: "error", runtime: this.runtime, connectionEpoch: 1, sessionId, turnId,
      message: "Cancelled", recoverable: false, code: "TURN_ENDED" });
  }
  async respondApproval(id: string, decision: ApprovalDecision) {
    this.approvals.get(id)?.(decision);
    this.approvals.delete(id);
  }
  onEvent(listener: (event: UnifiedAgentEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(event: UnifiedAgentEvent) { for (const listener of this.listeners) listener(event); }
}
