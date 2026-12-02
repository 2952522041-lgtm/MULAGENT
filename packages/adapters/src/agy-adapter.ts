export { AGY_CLI_EFFORTS, parseAgyModelsOutput } from "./agy-models.js";
export { runAgyStructuredTask } from "./agy-structured.js";
import { parseAgyModelsOutput, modelsFromConfigOptions, type AcpInitResult, type AcpConfigOption, type AcpSessionResult, type PendingApprovalResolver } from "./agy-models.js";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { randomUUID } from "node:crypto";
import { agentCliEnvironment, resolveNativeAgentExecutable } from "./agent-cli-discovery.js";
import { promisify } from "node:util";
import type {
  ApprovalDecision,
  CliAgentRuntime,
  ModelDescriptor,
  ReasoningEffort,
  UnifiedAgentEvent,
} from "@simflow/protocol";
import type {
  AgentRuntimeAdapter,
  SessionCreateOpts,
  SessionResumeOpts,
  TurnInput,
} from "./codex-adapter.js";
import { findConfiguredModel } from "@simflow/protocol";
import { cliAuthHint } from "./cli-auth.js";
import { NdjsonRpcClient } from "./ndjson-rpc.js";

const execFileAsync = promisify(execFile);

interface AcpOptions {
  binaryPath?: string;
  args?: string[];
  cwd?: string;
  sandbox?: boolean;
  processPerSession?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Manages an ACP server subprocess and translates its session and turn events. */
export class AcpAgentAdapter implements AgentRuntimeAdapter {
  readonly supportsWorkspaceMcp = true;
  private rpc: NdjsonRpcClient | null = null;
  private starting: Promise<void> | null = null;
  private listeners = new Set<(ev: UnifiedAgentEvent) => void>();
  private pendingApprovals = new Map<string, PendingApprovalResolver>();
  private sessionConfigOptions = new Map<string, AcpConfigOption[]>();
  private modelsBySession = new Map<string, NonNullable<AcpSessionResult["models"]>>();
  private activeTurns = new Map<string, { id: string; text: string; reasoning: string }>();
  private readonly pendingTurns = new Set<Promise<void>>();
  private initCapabilities: AcpInitResult | null = null;
  private cachedModels: ModelDescriptor[] = [];
  private loadingModels: Promise<ModelDescriptor[]> | null = null;

  constructor(
    private readonly options: AcpOptions = {},
    readonly runtime: "agy" | CliAgentRuntime = "agy",
    private readonly label = "AGY",
  ) {}

  private resolveBinary(): string {
    return this.options.binaryPath ?? resolveNativeAgentExecutable("agy", this.options.env);
  }

  get connectionEpoch(): number {
    return this.rpc?.connectionEpoch ?? 0;
  }

  get capabilities(): AcpInitResult | null {
    return this.initCapabilities;
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.rpc?.isRunning) return;
    this.starting = this.initialize();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async initialize(): Promise<void> {
    const command = this.resolveBinary();
    const args = [...(this.options.args ?? [])];
    if (this.runtime === "agy") {
      args.push("acp", "--stdio");
      if (this.options.processPerSession ?? true) args.push("--process-per-session");
      args.push(this.options.sandbox ? "--sandbox" : "--dangerously-skip-permissions");
    }

    this.rpc ??= new NdjsonRpcClient({
      command,
      args,
      cwd: this.options.cwd ?? process.cwd(),
      env: agentCliEnvironment(this.options.env, command),
      label: `${this.label} ACP`,
      diagnosticError: text => cliAuthHint(this.runtime, text),
      onNotification: (method, params, epoch) => this.handleNotification(method, params, epoch),
      onServerRequest: (id, method, params, epoch) => this.handleServerRequest(id, method, params, epoch),
      onProtocolError: (detail, epoch) => {
        this.emit({
          type: "error",
          runtime: this.runtime,
          connectionEpoch: epoch,
          code: "PROTOCOL_ERROR",
          message: detail,
          recoverable: true,
        });
      },
      onUnexpectedExit: (_code, _signal, epoch, error) => {
        this.activeTurns.clear();
        this.sessionConfigOptions.clear();
        this.modelsBySession.clear();
        for (const [approvalId, entry] of this.pendingApprovals.entries()) {
          if (entry.epoch === epoch) this.pendingApprovals.delete(approvalId);
        }
        this.emit({
          type: "error",
          runtime: this.runtime,
          connectionEpoch: epoch,
          code: "PROCESS_EXIT",
          message: error?.message ?? `${this.label} ACP 已退出`,
          recoverable: false,
        });
      },
    });

    this.rpc.start();
    try {
      this.initCapabilities = await this.rpc.request<AcpInitResult>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { terminal: false },
        clientInfo: { name: "simflow-studio", version: "0.1.0" },
      });
    } catch (error) {
      await this.rpc.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.runtime !== "agy" && this.pendingTurns.size && this.rpc?.isRunning) {
      for (const sessionId of this.activeTurns.keys()) this.rpc.notify("session/cancel", { sessionId });
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([...this.pendingTurns]),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, 2_000); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    this.pendingApprovals.clear();
    this.activeTurns.clear();
    await this.rpc?.stop();
    this.sessionConfigOptions.clear();
    this.modelsBySession.clear();
  }

  async listModels(): Promise<ModelDescriptor[]> {
    if (this.runtime !== "agy") return [];
    if (this.cachedModels.length > 0) return this.cachedModels;
    if (this.loadingModels) return this.loadingModels;

    this.loadingModels = (async () => {
      // 2. Probe ACP session/new configOptions for authoritative base model IDs & thought_level options
      try {
        await this.start();
        const res = (await this.rpc!.request("session/new", {
          cwd: this.options.cwd ?? process.cwd(),
          mcpServers: [],
        }, 25_000)) as AcpSessionResult;
        if (res?.sessionId) {
          void this.rpc?.request("session/close", { sessionId: res.sessionId }).catch(() => {});
        }
        if (Array.isArray(res?.configOptions)) {
          const models = modelsFromConfigOptions(this.initCapabilities, res.configOptions, res.models?.availableModels);
          if (models.length > 0) {
            this.cachedModels = models;
            return models;
          }
        }
      } catch {
        // Fall back to CLI discovery below
      }

      // 3. Fall back to `agy models` CLI output (non-blocking)
      try {
        const command = this.resolveBinary();
        const { stdout } = await execFileAsync(command, ["models"], {
          encoding: "utf8",
          timeout: 30_000,
          env: agentCliEnvironment(this.options.env, command),
        });
        const models = parseAgyModelsOutput(stdout);
        if (models.length > 0) this.cachedModels = models;
        return models;
      } catch (error) {
        throw new Error(`AGY 模型目录读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();

    try {
      return await this.loadingModels;
    } finally {
      this.loadingModels = null;
    }
  }

  private mcpServers(endpoint?: SessionCreateOpts["workspaceMcp"]) {
    if (!endpoint) return [];
    if (this.initCapabilities?.agentCapabilities?.mcpCapabilities?.http) {
      return [{ type: "http", name: "simflow", url: endpoint.url, headers: [{ name: "Authorization", value: "Bearer " + endpoint.token }] }];
    }
    // All ACP agents support stdio MCP. Forward newline-delimited JSON-RPC to the session's loopback endpoint.
    const relay = `
      const readline = require("node:readline");
      const lines = readline.createInterface({ input: process.stdin });
      (async () => {
        for await (const line of lines) {
          if (!line.trim()) continue;
          const response = await fetch(process.env.SIMFLOW_MCP_URL, { method: "POST", redirect: "error",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + process.env.SIMFLOW_MCP_TOKEN },
            body: line });
          if (!response.ok) throw new Error("Workspace MCP HTTP " + response.status);
          const body = await response.text();
          if (body) console.log(body);
        }
      })().catch(error => { console.error(error.message); process.exitCode = 1; lines.close(); process.stdin.destroy(); });
    `;
    return [{ name: "simflow", command: process.execPath, args: ["-e", relay], env: [
      { name: "SIMFLOW_MCP_URL", value: endpoint.url }, { name: "SIMFLOW_MCP_TOKEN", value: endpoint.token },
    ] }];
  }

  async createSession(opts: SessionCreateOpts): Promise<string> {
    await this.start();
    const meta: Record<string, unknown> = {};
    if (opts.systemPromptAppend && this.initCapabilities?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append) {
      meta.antigravity = { systemPrompt: { append: opts.systemPromptAppend } };
    }

    const res = (await this.rpc!.request("session/new", {
      cwd: opts.cwd,
      mcpServers: this.mcpServers(opts?.workspaceMcp),
      ...(opts.additionalDirs ? { additionalDirectories: opts.additionalDirs } : {}),
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    })) as AcpSessionResult;

    if (!res.sessionId) throw new Error(`${this.label} session/new did not return a sessionId`);
    if (res.models) this.modelsBySession.set(res.sessionId, res.models);
    if (Array.isArray(res.configOptions)) {
      this.sessionConfigOptions.set(res.sessionId, res.configOptions);
    }

    await this.applyMode(res.sessionId, res, opts.mode ?? (opts.sandboxMode === "read-only" ? "plan" : undefined), opts.sandboxMode === "read-only");
    if (this.runtime === "agy") await this.updateSessionModel(res.sessionId, opts.model ?? "", opts.effort);

    this.emit({
      type: "session_ready",
      runtime: this.runtime,
      connectionEpoch: this.connectionEpoch,
      sessionId: res.sessionId,
      capabilities: this.initCapabilities as Record<string, unknown>,
    });
    return res.sessionId;
  }

  private async applyMode(sessionId: string, result: Partial<AcpSessionResult>, requested?: string, required = false) {
    if (!requested) return;
    const mode = result.configOptions?.find(option => option.category === "mode" || option.id === "mode");
    if (mode?.currentValue === requested || result.modes?.currentModeId === requested) return;
    if (mode?.options?.some(option => option.value === requested)) {
      await this.setConfigOption(sessionId, mode, requested);
    } else if (result.modes?.availableModes.some(option => option.id === requested)) {
      await this.rpc!.request("session/set_mode", { sessionId, modeId: requested });
    } else if (required) throw new Error(`${this.label} 未提供所需的只读计划模式`);
  }

  async resumeSession(sessionId: string, opts?: SessionResumeOpts): Promise<void> {
    await this.start();
    if (!this.initCapabilities?.agentCapabilities?.loadSession) {
      throw new Error("Current ACP server does not declare loadSession capability");
    }
    const res = (await this.rpc!.request("session/load", {
      sessionId,
      cwd: opts?.cwd ?? this.options.cwd ?? process.cwd(),
      mcpServers: this.mcpServers(opts?.workspaceMcp),
    })) as Partial<AcpSessionResult>;
    if (res?.models) this.modelsBySession.set(sessionId, res.models);
    if (Array.isArray(res?.configOptions)) {
      this.sessionConfigOptions.set(sessionId, res.configOptions);
    }
    await this.applyMode(sessionId, res ?? {}, opts?.mode ?? (opts?.sandboxMode === "read-only" ? "plan" : undefined), opts?.sandboxMode === "read-only");
    this.emit({
      type: "session_ready",
      runtime: this.runtime,
      connectionEpoch: this.connectionEpoch,
      sessionId,
    });
  }

  getSessionModel(sessionId: string) {
    const options = this.sessionConfigOptions.get(sessionId);
    return {
      model: options?.find(option => option.category === "model" || option.id === "model")?.currentValue
        ?? this.modelsBySession.get(sessionId)?.currentModelId,
      effort: options?.find(option => option.category === "thought_level" ||
        ["thought_level", "effort", "reasoning_effort"].includes(option.id))?.currentValue,
    };
  }

  async updateSessionModel(sessionId: string, model: string, effort?: ReasoningEffort): Promise<void> {
    if (!this.rpc?.isRunning) return;
    const options = this.sessionConfigOptions.get(sessionId);
    const models = this.modelsBySession.get(sessionId);
    if (this.runtime !== "agy" && model && models && !options?.some((item) => item.category === "model" || item.id === "model")) {
      if (models.currentModelId !== model) {
        await this.rpc.request("session/set_model", { sessionId, modelId: model });
        models.currentModelId = model;
      }
      return;
    }
    if (!options && (model || effort)) throw new Error(`${this.label} 未提供会话配置选项`);

    let resolvedEffort = effort;
    if (model) {
      const target = options?.find((o) => o.category === "model" || o.id === "model");
      if (!target) throw new Error(`${this.label} 未提供模型选项`);
      let value: string | undefined = model;
      if (target.options && target.options.length > 0 && !target.options.some((x) => x.value === value)) {
        const suffixMatch = model.match(/-(extra-high|xhigh|high|medium|low|max)$/i);
        if (suffixMatch && !resolvedEffort) {
          const rawSuffix = suffixMatch[1]!.toLowerCase();
          resolvedEffort = rawSuffix === "extra-high" ? "xhigh" : rawSuffix;
        }
        value = findConfiguredModel(target.options.map((opt) => ({ id: opt.value })), model)?.id;
      }
      if (!value) throw new Error(`${this.label} 不支持模型 ${model}`);
      await this.setConfigOption(sessionId, target, value);
    }
    if (resolvedEffort) {
      const target = this.sessionConfigOptions.get(sessionId)?.find(
        (o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "effort" || o.id === "reasoning_effort"
      );
      if (!target?.options?.some((o) => o.value === resolvedEffort)) {
        throw new Error(`${model} 不支持思考强度 ${resolvedEffort}`);
      }
      await this.setConfigOption(sessionId, target, resolvedEffort);
    }
  }

  private async setConfigOption(sessionId: string, option: AcpConfigOption, value: string): Promise<void> {
    if (option.currentValue === value) return;
    const result = await this.rpc!.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
      sessionId,
      configId: option.id,
      value,
    });
    if (Array.isArray(result?.configOptions)) this.sessionConfigOptions.set(sessionId, result.configOptions);
    else option.currentValue = value;
  }

  async sendTurn(sessionId: string, input: TurnInput): Promise<string> {
    await this.start();
    input.signal?.throwIfAborted();
    if (this.activeTurns.has(sessionId)) throw new Error(`${this.label} 会话已有正在执行的任务`);
    const turnId = `${this.runtime}_turn_${randomUUID()}`;
    const turn = { id: turnId, text: "", reasoning: "" };
    this.activeTurns.set(sessionId, turn);
    const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: input.text }];
    try {
      await this.updateSessionModel(sessionId, input.model ?? "", input.effort);
      if (this.initCapabilities?.agentCapabilities?.promptCapabilities?.image) {
        const types: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
        for (const path of input.images ?? []) {
          const mimeType = types[extname(path).toLowerCase()];
          if (mimeType) promptBlocks.push({ type: "image", mimeType, data: (await readFile(path)).toString("base64") });
        }
      }
      input.signal?.throwIfAborted();
    } catch (error) {
      this.activeTurns.delete(sessionId);
      throw error;
    }

    // ACP session/prompt resolves when the prompt turn finishes; stream updates arrive as session/update notifications.
    let receivedResult = false;
    const pending = this.rpc!
      .request<{ stopReason?: string; usage?: { inputTokens?: number; outputTokens?: number } }>("session/prompt", { sessionId, prompt: promptBlocks }, input.replyTimeoutMs ?? null)
      .then((result) => {
        receivedResult = true;
        if (result?.stopReason && result.stopReason !== "end_turn") {
          throw new Error(`${this.label} Turn 提前结束 (${result.stopReason})`);
        }
        // ACP 1.5 can return end_turn with the entire upstream failure in one message chunk.
        const finalText = turn.text.trim();
        if (/^⚠\s+(?:FAILED_PRECONDITION|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL) \(code \d{3}\): [^\n]+$/u.test(finalText)) {
          throw new Error(cliAuthHint(this.runtime, finalText) ?? finalText);
        }
        this.activeTurns.delete(sessionId);
        this.emit({
          type: "turn_complete",
          runtime: this.runtime,
          sessionId,
          turnId,
          finalText: turn.text,
          reasoningSummary: turn.reasoning || undefined,
          usage: result?.usage && {
            inputTokens: Number.isSafeInteger(result.usage.inputTokens) && result.usage.inputTokens! >= 0 ? result.usage.inputTokens : undefined,
            outputTokens: Number.isSafeInteger(result.usage.outputTokens) && result.usage.outputTokens! >= 0 ? result.usage.outputTokens : undefined,
          },
        });
        this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "done" });
      })
      .catch((err: unknown) => {
        this.activeTurns.delete(sessionId);
        this.emit({
          type: "error",
          runtime: this.runtime,
          connectionEpoch: this.connectionEpoch,
          sessionId,
          turnId,
          code: receivedResult || (err instanceof Error && "rpcError" in err) ? "TURN_ENDED" : "PROMPT_FAILED",
          message: err instanceof Error ? err.message : String(err),
          recoverable: false,
        });
      }).finally(() => { this.pendingTurns.delete(pending); });
    this.pendingTurns.add(pending);
    this.emit({ type: "turn_started", runtime: this.runtime, sessionId, turnId });
    this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "thinking" });

    return turnId;
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<void> {
    if (!this.rpc?.isRunning || this.activeTurns.get(sessionId)?.id !== turnId) return;
    this.rpc.notify("session/cancel", { sessionId });
  }

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) throw new Error(`${this.label} approval ${approvalId} not found or expired`);
    if (entry.epoch !== this.connectionEpoch) {
      this.pendingApprovals.delete(approvalId);
      throw new Error(`${this.label} approval ${approvalId} belonged to stale connectionEpoch ${entry.epoch}`);
    }
    this.pendingApprovals.delete(approvalId);

    const permitted = decision.action === "allow_session" ? ["allow_always", "allow_once"]
      : decision.action === "deny" ? ["reject_once"] : ["allow_once"];
    const optionId = permitted.map(kind => entry.options?.find(option => option.kind === kind)?.optionId).find(Boolean);
    entry.resolve({ outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
  }

  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: UnifiedAgentEvent): void {
    for (const fn of this.listeners) fn(ev);
  }

  public handleNotification(method: string, params: unknown, _epoch: number): void {
    if (method !== "session/update") return;
    const p = (params ?? {}) as Record<string, unknown>;
    const sessionId = String(p.sessionId ?? "");
    const update = (p.update ?? {}) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");
    const turn = this.activeTurns.get(sessionId);
    const activeTurnId = turn?.id ?? "";

    if (kind === "config_options_update" && Array.isArray(update.configOptions)) {
      this.sessionConfigOptions.set(sessionId, update.configOptions as AcpConfigOption[]);
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = (update.content ?? {}) as { text?: string };
      const text = String(content.text ?? "");
      if (turn) turn.text += text;
      this.emit({ type: "text_delta", runtime: this.runtime, sessionId, turnId: activeTurnId, text });
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = (update.content ?? {}) as { text?: string };
      const text = String(content.text ?? "");
      if (turn) turn.reasoning += text;
      this.emit({ type: "thinking_delta", runtime: this.runtime, sessionId, turnId: activeTurnId, text });
      return;
    }

    if (kind === "tool_call") {
      this.emit({
        type: "tool_call_start",
        runtime: this.runtime,
        sessionId,
        turnId: activeTurnId,
        callId: String(update.toolCallId ?? ""),
        toolName: String(update.title ?? update.kind ?? "tool"),
        args: (update.rawInput as Record<string, unknown>) ?? {},
      });
      this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "tooling" });
      return;
    }

    if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
      this.emit({
        type: "tool_call_end",
        runtime: this.runtime,
        sessionId,
        turnId: activeTurnId,
        callId: String(update.toolCallId ?? ""),
        ok: update.status === "completed",
        outputSummary: String(update.title ?? ""),
      });
    }
  }

  private handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
    epoch: number
  ): Promise<unknown> {
    if (method !== "session/request_permission") {
      return Promise.reject(new Error(`Unsupported ACP client request: ${method}`));
    }
    const p = (params ?? {}) as Record<string, unknown>;
    const sessionId = String(p.sessionId ?? "");
    const approvalId = `${this.runtime}:${epoch}:${String(id)}`;
    const toolCall = (p.toolCall ?? {}) as Record<string, unknown>;
    const options = Array.isArray(p.options)
      ? (p.options as Array<{ optionId: string; kind?: string }>)
      : undefined;

    const locations = Array.isArray(toolCall.locations) ? toolCall.locations as Array<{ path?: unknown }> : [];
    const targetPaths = locations.flatMap((location) => typeof location?.path === "string" ? [location.path] : []);
    const kind = toolCall.kind === "edit" || toolCall.kind === "delete" || toolCall.kind === "move"
      ? "file_write"
      : toolCall.kind === "execute" ? "command" : toolCall.kind === "read" ? "file_read" : "other";
    return new Promise((resolve) => {
      this.pendingApprovals.set(approvalId, { epoch, rpcRequestId: id, resolve, options });
      this.emit({
        type: "approval_request",
        runtime: this.runtime,
        connectionEpoch: epoch,
        sessionId,
        approvalId,
        rpcRequestId: id,
        kind,
        targetPath: targetPaths[0],
        targetPaths,
        detail: String(toolCall.title ?? JSON.stringify(p)),
        raw: p,
      });
      this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "waiting_approval" });
    });
  }
}

/** Antigravity uses `agy acp --process-per-session` and its own model catalog. */
export class AgyAcpAdapter extends AcpAgentAdapter {
  constructor(options?: AcpOptions) { super(options); }
}
