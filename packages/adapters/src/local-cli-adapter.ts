import { cliAuthHint } from "./cli-auth.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { CliAgentRuntime, ModelDescriptor, UnifiedAgentEvent } from "@simflow/protocol";
import type { AgentRuntimeAdapter, SessionCreateOpts, SessionResumeOpts, TurnInput } from "./codex-adapter.js";
import { agentCliEnvironment, type CliInvocation } from "./agent-cli-discovery.js";

interface CliSession {
  cwd: string;
  model?: string;
  history: string[];
  readOnly: boolean;
  workspaceMcp?: SessionCreateOpts["workspaceMcp"];
}

interface RunningTurn {
  id: string;
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  termination?: string;
  escalation?: NodeJS.Timeout;
}

function signalProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
  }
}

const MAX_OUTPUT_LENGTH = 2_000_000;

/** Runs one headless process per turn and carries recent conversation context between turns. */
export class LocalCliAdapter implements AgentRuntimeAdapter {
  private readonly sessions = new Map<string, CliSession>();
  private readonly running = new Map<string, RunningTurn>();
  private readonly listeners = new Set<(event: UnifiedAgentEvent) => void>();
  private epoch = 1;
  private stopping?: Promise<void>;

  constructor(
    readonly runtime: CliAgentRuntime,
    private readonly label: string,
    private readonly command: string,
    private readonly invocation: CliInvocation,
    readonly supportsWorkspaceMcp = false,
    private readonly planFlag?: "--permission-mode" | "--approval-mode",
  ) {}

  get connectionEpoch(): number { return this.epoch; }

  async start(): Promise<void> { await this.stopping; }

  async stop(): Promise<void> {
    this.stopping ??= (async () => {
      const turns = [...this.running.values()];
      for (const turn of turns) this.terminate(turn, "Agent CLI 已停止");
      await Promise.all(turns.map((turn) => turn.closed));
      this.sessions.clear();
      this.epoch++;
    })().finally(() => { this.stopping = undefined; });
    await this.stopping;
  }

  async listModels(): Promise<ModelDescriptor[]> { return []; }

  async createSession(opts: SessionCreateOpts): Promise<string> {
    await this.start();
    const readOnly = opts.sandboxMode === "read-only";
    if ((readOnly && !this.planFlag) || (opts.approvalPolicy && opts.approvalPolicy !== "never")) {
      throw new Error(`${this.label} 无法执行此运行的角色只读与工具审批策略`);
    }
    const sessionId = randomUUID();
    this.sessions.set(sessionId, { cwd: opts.cwd, model: opts.model, readOnly, history: [], workspaceMcp: opts.workspaceMcp });
    return sessionId;
  }

  async resumeSession(sessionId: string, opts?: SessionResumeOpts): Promise<void> {
    const session = this.session(sessionId);
    if ((opts?.cwd && opts.cwd !== session.cwd) || this.running.has(sessionId)) {
      throw new Error(`${this.label} 会话无法在当前工作目录或运行状态下恢复`);
    }
  }

  getSessionModel(sessionId: string): { model?: string; effort?: string } {
    return { model: this.sessions.get(sessionId)?.model };
  }

  async updateSessionModel(sessionId: string, model: string): Promise<void> {
    this.session(sessionId).model = model;
  }

  async sendTurn(sessionId: string, input: TurnInput): Promise<string> {
    input.signal?.throwIfAborted();
    if (this.stopping) throw new Error(`${this.label} 正在停止`);
    const session = this.session(sessionId);
    if (this.running.has(sessionId)) throw new Error(`${this.label} 会话已有正在运行的任务`);
    const prompt = session.history.length
      ? `本会话的前序上下文：\n${session.history.join("\n\n")}\n\n当前任务：\n${input.text}`
      : input.text;
    const model = input.model ?? session.model;
    const args = this.invocation.args.map((arg) => arg === "{prompt}" ? prompt : arg);
    if (session.readOnly) {
      const index = args.indexOf(this.planFlag!);
      if (index < 0 || !args[index + 1]) throw new Error("CLI 未配置只读计划模式");
      args[index + 1] = "plan";
    }
    if (model && this.invocation.modelFlag) {
      const separator = this.invocation.args.indexOf("--");
      const modelArgs = this.invocation.modelFlagFormat === "separate"
        ? [this.invocation.modelFlag, model]
        : [`${this.invocation.modelFlag}=${model}`];
      args.splice(separator < 0 ? args.length : separator, 0, ...modelArgs);
    }

    const env = { ...agentCliEnvironment(process.env, this.command), NO_COLOR: "1" } as NodeJS.ProcessEnv;
    if (this.supportsWorkspaceMcp && session.workspaceMcp) {
      env.SIMFLOW_MCP_AUTH = "Bearer " + session.workspaceMcp.token;
      args.unshift("--mcp-config", JSON.stringify({ mcpServers: { simflow: { type: "http", url: session.workspaceMcp.url,
        headers: { Authorization: "${SIMFLOW_MCP_AUTH}" } } } }));
    }
    let stdin = this.invocation.promptViaStdin ? prompt : undefined;
    const imageInput = input.images?.length && this.runtime === "cli:claude" && (this.supportsWorkspaceMcp || this.planFlag === "--permission-mode");
    if (imageInput) {
      // Claude print mode accepts image blocks in a user message over its JSON stream.
      args[args.indexOf("--output-format") + 1] = "stream-json";
      args.push("--input-format", "stream-json", "--verbose");
      const images = await Promise.all(input.images!.map(async path => ({
        type: "image", source: { type: "base64", media_type: "image/png", data: (await readFile(path)).toString("base64") },
      })));
      stdin = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }, ...images] } }) + "\n";
      input.signal?.throwIfAborted();
      if (this.stopping || this.running.has(sessionId)) throw new Error("会话已进入其他执行状态");
    }
    const id = randomUUID();
    const child = spawn(this.command, args, {
      cwd: session.cwd,
      env,
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
    });
    let confirmClose!: () => void;
    const closed = new Promise<void>((resolve) => { confirmClose = resolve; });
    const turn: RunningTurn = { id, child, closed };
    this.running.set(sessionId, turn);
    const eventBase = { runtime: this.runtime, sessionId, turnId: id };
    let stdout = "";
    let stderr = "";
    let resultError = "";
    let resultText = "";
    let frames = "";
    let spawnError: Error | undefined;

    child.on("error", (error) => { spawnError = error; });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") this.terminate(turn, error.message);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (turn.termination) return;
      if (stdout.length + chunk.length > MAX_OUTPUT_LENGTH) {
        this.terminate(turn, `${this.label} 输出超过长度上限`);
        return;
      }
      if (!imageInput) {
        stdout += chunk;
        this.emit({ ...eventBase, type: "text_delta", text: chunk });
        return;
      }
      frames += chunk;
      if (frames.length > MAX_OUTPUT_LENGTH) { this.terminate(turn, "CLI 消息过大"); return; }
      let boundary: number;
      while ((boundary = frames.indexOf("\n")) >= 0) {
        const line = frames.slice(0, boundary);
        frames = frames.slice(boundary + 1);
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line);
          if (frame.type === "result" && typeof frame.result === "string") {
            if (frame.is_error) {
              resultError = frame.result;
              const hint = cliAuthHint(this.runtime, resultError);
              if (hint) this.terminate(turn, hint);
            } else resultText = frame.result;
          } else if (frame.type === "assistant" && Array.isArray(frame.message?.content)) {
            for (const block of frame.message.content) {
              if (block.type === "text" && typeof block.text === "string") this.emit({ ...eventBase, type: "text_delta", text: block.text });
              if (block.type === "thinking" && typeof block.thinking === "string") this.emit({ ...eventBase, type: "thinking_delta", text: block.thinking });
            }
          }
        } catch { this.terminate(turn, "Claude CLI 返回了无效的 JSON 消息"); return; }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000);
      const hint = cliAuthHint(this.runtime, stderr);
      if (hint) this.terminate(turn, hint);
    });
    child.once("close", (code, signal) => {
      clearTimeout(turn.escalation);
      if (turn.termination) signalProcess(child, "SIGKILL");
      this.running.delete(sessionId);
      confirmClose();
      const finalText = imageInput ? resultText.trim() : stdout.trim();
      if (turn.termination || spawnError || code !== 0 || !finalText) {
        const detail = turn.termination ?? spawnError?.message ?? (cliAuthHint(this.runtime, resultError || stderr || finalText) || resultError || stderr.trim() || finalText.slice(-2_000) || (code === 0 ? "未返回文本" : `退出状态 ${code ?? signal}`));
        this.emit({ ...eventBase, type: "error", connectionEpoch: this.epoch, code: "TURN_ENDED", message: `${this.label}: ${detail}`, recoverable: false });
        this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "error" });
        return;
      }
      session.history.push(`上一轮任务：\n${input.text.slice(-6_000)}\n\nAgent 回复：\n${finalText.slice(-6_000)}`);
      if (session.history.length > 2) session.history.shift();
      this.emit({ ...eventBase, type: "turn_complete", finalText });
      this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "done" });
    });

    this.emit({ ...eventBase, type: "turn_started" });
    this.emit({ type: "status_changed", runtime: this.runtime, sessionId, status: "thinking" });
    child.stdin.end(stdin);
    return id;
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<void> {
    const turn = this.running.get(sessionId);
    if (turn?.id !== turnId) return;
    this.terminate(turn, "Agent CLI 任务已取消");
    await turn.closed;
  }

  async respondApproval(): Promise<void> {
    throw new Error(`${this.label} 不支持 SimFlow 工具审批`);
  }

  onEvent(listener: (event: UnifiedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private session(id: string): CliSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`${this.label} 会话已结束`);
    return session;
  }

  private terminate(turn: RunningTurn, reason: string): void {
    if (turn.termination) return;
    turn.termination = reason;
    signalProcess(turn.child, "SIGTERM");
    turn.escalation = setTimeout(() => signalProcess(turn.child, "SIGKILL"), 2_000);
  }

  private emit(event: UnifiedAgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
