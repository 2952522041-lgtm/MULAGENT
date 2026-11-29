import { emitCodexNotification } from "./codex-events.js";
import { agentCliEnvironment, resolveNativeAgentExecutable } from "./agent-cli-discovery.js";
import { z } from "zod";
import { findConfiguredModel } from "@simflow/protocol";
import type {
  AgentRuntime,
  ApprovalDecision,
  ModelDescriptor,
  ReasoningEffort,
  UnifiedAgentEvent,
} from "@simflow/protocol";
import { NdjsonRpcClient } from "./ndjson-rpc.js";

export interface AgentRuntimeAdapter {
  readonly runtime: AgentRuntime;
  readonly connectionEpoch: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  listModels(): Promise<ModelDescriptor[]>;
  createSession(opts: SessionCreateOpts): Promise<string>;
  resumeSession(sessionId: string, opts?: SessionResumeOpts): Promise<void>;
  updateSessionModel(sessionId: string, model: string, effort?: ReasoningEffort): Promise<void>;
  sendTurn(sessionId: string, input: TurnInput): Promise<string>;
  cancelTurn(sessionId: string, turnId: string): Promise<void>;
  respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void>;
  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void;
}

export interface SessionCreateOpts {
  cwd: string;
  model?: string;
  effort?: ReasoningEffort;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "on-request" | "untrusted";
  systemPromptAppend?: string;
  additionalDirs?: string[];
  mode?: "plan" | "accept-edits" | "auto";
}

export interface SessionResumeOpts {
  cwd?: string;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "on-request" | "untrusted";
}

export interface TurnInput {
  text: string;
  images?: string[];
  model?: string;
  effort?: ReasoningEffort;
  signal?: AbortSignal;
  /** A null limit keeps waiting for the provider's completed reply until the turn is cancelled. */
  replyTimeoutMs?: number | null;
}

const CodexReasoningEffortItemSchema = z.union([
  z.string(),
  z.object({ effort: z.string() }).passthrough(),
  z.object({ reasoningEffort: z.string() }).passthrough(),
]);

const CodexModelItemSchema = z
  .object({
    id: z.string().optional(),
    model: z.string().optional(),
    displayName: z.string().optional(),
    supportedReasoningEfforts: z.array(CodexReasoningEffortItemSchema).optional(),
    defaultReasoningEffort: z.string().optional(),
    inputModalities: z.array(z.string()).optional(),
    hidden: z.boolean().optional(),
  })
  .passthrough();

const CodexModelListResponseSchema = z
  .object({
    data: z.array(CodexModelItemSchema).default([]),
    nextCursor: z.string().nullable().optional(),
  })
  .passthrough();

interface PendingApprovalResolver {
  epoch: number;
  rpcRequestId: string | number;
  resolve: (result: unknown) => void;
}

/**
 * OpenAI Codex App Server Adapter (§2.3, verified against codex-cli 0.172.0):
 * - Handshake: initialize -> initialized
 * - Model discovery: paginated model/list with includeHidden
 * - Thread/Turn lifecycle: thread/start, thread/resume, turn/start, turn/interrupt
 * - Streaming: text/reasoning deltas, turn/diff/updated, bidirectional approvals with connectionEpoch
 */
export class CodexAppServerAdapter implements AgentRuntimeAdapter {
  public readonly runtime = "codex" as const;
  private rpc: NdjsonRpcClient | null = null;
  private starting: Promise<void> | null = null;
  private listeners = new Set<(ev: UnifiedAgentEvent) => void>();
  private pendingApprovals = new Map<string, PendingApprovalResolver>();
  private sessionConfig = new Map<string, { model?: string; effort?: ReasoningEffort }>();
  private turnBuffers = new Map<string, { text: string; reasoning: string }>();
  private cachedModels: ModelDescriptor[] = [];
  private loadingModels: Promise<ModelDescriptor[]> | null = null;

  constructor(
    private readonly options: {
      binaryPath?: string;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
    } = {}
  ) {}

  get connectionEpoch(): number {
    return this.rpc?.connectionEpoch ?? 0;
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
    const command = this.options.binaryPath ?? resolveNativeAgentExecutable("codex", this.options.env);
    this.rpc ??= new NdjsonRpcClient({
      command,
      args: ["app-server"],
      cwd: this.options.cwd ?? process.cwd(),
      env: agentCliEnvironment(this.options.env, command),
      label: "codex-app-server",
      onNotification: (method, params, epoch) => this.handleNotification(method, params, epoch),
      onServerRequest: (id, method, params, epoch) => this.handleServerRequest(id, method, params, epoch),
      onProtocolError: (detail, epoch) => {
        this.emit({
          type: "error",
          runtime: "codex",
          connectionEpoch: epoch,
          code: "PROTOCOL_ERROR",
          message: detail,
          recoverable: true,
        });
      },
      onUnexpectedExit: (_code, _signal, epoch, error) => {
        this.turnBuffers.clear();
        // Expire approvals belonging to dead epoch (§2.2)
        for (const [approvalId, entry] of this.pendingApprovals.entries()) {
          if (entry.epoch === epoch) {
            this.pendingApprovals.delete(approvalId);
          }
        }
        this.emit({
          type: "error",
          runtime: "codex",
          connectionEpoch: epoch,
          code: "PROCESS_EXIT",
          message: error?.message ?? "Codex app-server 已退出",
          recoverable: false,
        });
      },
    });

    this.rpc.start();
    try {
      await this.rpc.request("initialize", {
        clientInfo: { name: "simflow-studio", title: "SimFlow Studio", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.rpc.notify("initialized", {});
    } catch (error) {
      await this.rpc.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.pendingApprovals.clear();
    await this.rpc?.stop();
  }

  async listModels(): Promise<ModelDescriptor[]> {
    if (this.loadingModels) return this.loadingModels;
    this.loadingModels = this.fetchModels();
    try {
      return await this.loadingModels;
    } finally {
      this.loadingModels = null;
    }
  }

  private async fetchModels(): Promise<ModelDescriptor[]> {
    await this.start();
    const models: ModelDescriptor[] = [];
    let cursor: string | undefined;
    let guard = 0;

    while (guard < 20) {
      guard += 1;
      const raw = await this.rpc!.request("model/list", {
        includeHidden: true,
        ...(cursor ? { cursor } : {}),
      });
      const parsed = CodexModelListResponseSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`无法解析 Codex 模型目录：${parsed.error.message}`);

      for (const item of parsed.data.data) {
        const id = item.model ?? item.id;
        if (!id) continue;
        const efforts = (item.supportedReasoningEfforts ?? [])
          .map((e) => (typeof e === "string" ? e : "reasoningEffort" in e ? e.reasoningEffort : e.effort))
          .filter((e): e is string => Boolean(e));
        models.push({
          id,
          displayName: item.displayName ?? id,
          provider: "codex",
          supportedEfforts: efforts,
          defaultEffort: item.defaultReasoningEffort,
          supportsVision: (item.inputModalities ?? []).includes("image"),
          hidden: item.hidden,
        });
      }
      cursor = parsed.data.nextCursor ?? undefined;
      if (!cursor) break;
    }

    models.sort((a, b) => Number(Boolean(a.hidden)) - Number(Boolean(b.hidden)));
    if (models.length > 0) this.cachedModels = models;
    return models;
  }

  private resolveModelAndEffort(model?: string, effort?: ReasoningEffort): { model?: string; effort?: ReasoningEffort } {
    if (!model || this.cachedModels.length === 0) return { model, effort };
    const desc = findConfiguredModel(this.cachedModels, model);
    if (!desc) throw new Error(`Codex 不支持模型 ${model}`);
    if (effort && !desc.supportedEfforts.includes(effort)) {
      throw new Error(`${desc.id} 不支持思考强度 ${effort}`);
    }
    return { model: desc.id, effort };
  }

  async createSession(opts: SessionCreateOpts): Promise<string> {
    await this.start();
    if (!this.cachedModels.length && opts.model?.match(/-(?:extra-high|xhigh|high|medium|low|max|ultra)$/i)) await this.listModels();
    const resolved = this.resolveModelAndEffort(opts.model, opts.effort);
    const res = (await this.rpc!.request("thread/start", {
      cwd: opts.cwd,
      ...(resolved.model ? { model: resolved.model } : {}),
      sandbox: opts.sandboxMode ?? "danger-full-access",
      approvalPolicy: opts.approvalPolicy ?? "never",
      ...(opts.systemPromptAppend ? { developerInstructions: opts.systemPromptAppend } : {}),
    })) as { thread?: { id: string }; threadId?: string };

    const sessionId = res.thread?.id ?? res.threadId;
    if (!sessionId) throw new Error("codex thread/start did not return a thread ID");
    this.sessionConfig.set(sessionId, { model: resolved.model, effort: resolved.effort });
    this.emit({
      type: "session_ready",
      runtime: "codex",
      connectionEpoch: this.connectionEpoch,
      sessionId,
    });
    return sessionId;
  }

  async resumeSession(sessionId: string, opts?: SessionResumeOpts): Promise<void> {
    await this.start();
    await this.rpc!.request("thread/resume", {
      threadId: sessionId,
      sandbox: opts?.sandboxMode ?? "danger-full-access",
      approvalPolicy: opts?.approvalPolicy ?? "never",
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    });
    this.emit({
      type: "session_ready",
      runtime: "codex",
      connectionEpoch: this.connectionEpoch,
      sessionId,
    });
  }

  async updateSessionModel(sessionId: string, model: string, effort?: ReasoningEffort): Promise<void> {
    // Validate effort against discovered options when catalog is loaded (§2.1)
    const desc = this.cachedModels.find((m) => m.id === model);
    if (desc && effort && desc.supportedEfforts.length > 0 && !desc.supportedEfforts.includes(effort)) {
      throw new Error(
        `Effort "${effort}" not supported by Codex model "${model}". Supported: ${desc.supportedEfforts.join(", ")}`
      );
    }
    this.sessionConfig.set(sessionId, { model, effort });
  }

  async sendTurn(sessionId: string, input: TurnInput): Promise<string> {
    await this.start();
    input.signal?.throwIfAborted();
    const cfg = this.sessionConfig.get(sessionId);
    const resolved = this.resolveModelAndEffort(input.model ?? cfg?.model, input.effort ?? cfg?.effort);
    const model = resolved.model;
    const effort = resolved.effort;

    const items: Array<Record<string, unknown>> = [{ type: "text", text: input.text }];
    for (const imgPath of input.images ?? []) {
      items.push({ type: "localImage", path: imgPath });
    }

    const res = (await this.rpc!.request("turn/start", {
      threadId: sessionId,
      input: items,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }, null)) as { turn?: { id: string }; turnId?: string };

    const turnId = res.turn?.id ?? res.turnId;
    if (!turnId) throw new Error("codex turn/start did not return a turn ID");
    return turnId;
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<void> {
    if (!this.rpc?.isRunning) return;
    await this.rpc.request("turn/interrupt", { threadId: sessionId, turnId });
  }

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) {
      throw new Error(`Approval ${approvalId} not found or expired`);
    }
    if (entry.epoch !== this.connectionEpoch) {
      this.pendingApprovals.delete(approvalId);
      throw new Error(`Approval ${approvalId} belonged to stale connectionEpoch ${entry.epoch}`);
    }
    this.pendingApprovals.delete(approvalId);
    const codexDecision =
      decision.action === "allow_once"
        ? "accept"
        : decision.action === "allow_session"
          ? "acceptForSession"
          : "decline";
    entry.resolve({ decision: codexDecision });
  }

  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: UnifiedAgentEvent): void {
    for (const fn of this.listeners) fn(ev);
  }

  /**
   * Maps Codex app-server streaming notifications into UnifiedAgentEvent (lenient parsing per §9).
   */
  handleNotification(method: string, params: unknown, epoch: number): void {
    emitCodexNotification(method, params, epoch, this.turnBuffers, event => this.emit(event));
  }

  private handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
    epoch: number
  ): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    const sessionId = String(p.threadId ?? "");
    const approvalId = `codex:${epoch}:${String(id)}`;
    const kind =
      method.includes("command") || method.includes("exec")
        ? "command"
        : method.includes("file") || method.includes("patch")
          ? "file_write"
          : "other";

    const targetPaths = extractCodexApprovalPaths(p);
    return new Promise((resolve) => {
      this.pendingApprovals.set(approvalId, { epoch, rpcRequestId: id, resolve });
      this.emit({
        type: "approval_request",
        runtime: "codex",
        connectionEpoch: epoch,
        sessionId,
        approvalId,
        rpcRequestId: id,
        kind,
        targetPath: targetPaths[0],
        targetPaths,
        command: Array.isArray(p.command) ? p.command.join(" ") : typeof p.command === "string" ? p.command : undefined,
        detail: JSON.stringify(p),
        raw: p,
      });
      this.emit({ type: "status_changed", runtime: "codex", sessionId, status: "waiting_approval" });
    });
  }
}

function extractCodexApprovalPaths(params: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  const addPath = (value: unknown) => {
    if (typeof value === "string" && value.trim()) paths.add(value);
  };
  addPath(params.path);
  addPath(params.filePath);
  for (const key of ["paths", "files"] as const) {
    const list = params[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") addPath(item);
      else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        addPath(obj.path);
        addPath(obj.filePath);
      }
    }
  }
  const changes = params.changes;
  if (Array.isArray(changes)) {
    for (const item of changes) {
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        addPath(obj.path);
        addPath(obj.filePath);
      }
    }
  } else if (changes && typeof changes === "object") {
    for (const key of Object.keys(changes as Record<string, unknown>)) addPath(key);
  }
  return Array.from(paths);
}
