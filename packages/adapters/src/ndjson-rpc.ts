import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message: string; data?: unknown };
}

export interface NdjsonRpcOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  label: string;
  maxLineBytes?: number;
  onNotification: (method: string, params: unknown, epoch: number) => void;
  onServerRequest: (id: string | number, method: string, params: unknown, epoch: number) => Promise<unknown>;
  onProtocolError?: (detail: string, epoch: number) => void;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null, epoch: number, error?: Error) => void;
  diagnosticError?: (text: string) => string | undefined;
  onStderr?: (line: string) => void;
}

interface PendingEntry {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  method: string;
}

/**
 * Hardened NDJSON JSON-RPC 2.0 stdio transport (§2.2):
 * - StringDecoder('utf8') for safe multibyte framing
 * - Max line size guard to protect against runaway malformed frames
 * - Monotonic connectionEpoch so stale approvals/requests never leak across restarts
 */
export class NdjsonRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private decoder = new StringDecoder("utf8");
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, PendingEntry>();
  private intentionalStop = false;
  private _epoch = 0;

  constructor(private readonly opts: NdjsonRpcOptions) {}

  get connectionEpoch(): number {
    return this._epoch;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    if (this.isRunning) return;
    this.intentionalStop = false;
    this._epoch += 1;
    const epoch = this._epoch;
    this.decoder = new StringDecoder("utf8");
    this.buffer = "";

    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.opts.env },
    });
    this.child = child;
    const maxLineBytes = this.opts.maxLineBytes ?? 4 * 1024 * 1024;

    let stderrTail = "";
    let diagnosticFailure: Error | undefined;
    const failOnDiagnostic = (text: string) => {
      const hint = this.opts.diagnosticError?.(text);
      if (!hint) return false;
      if (!diagnosticFailure) {
        diagnosticFailure = new Error(hint);
        this.rejectAllPending(diagnosticFailure);
        child.kill("SIGKILL");
      }
      return true;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (epoch !== this._epoch) return;
      this.buffer += this.decoder.write(chunk);

      if (this.buffer.length > maxLineBytes && !this.buffer.includes("\n")) {
        const preview = this.buffer.slice(0, 256);
        this.buffer = "";
        this.opts.onProtocolError?.(
          `[${this.opts.label}] Oversized unterminated stdout frame (> ${maxLineBytes} bytes): ${preview}`,
          epoch
        );
        return;
      }

      let nlIdx: number;
      while ((nlIdx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nlIdx).trim();
        this.buffer = this.buffer.slice(nlIdx + 1);
        if (!line) continue;
        if (!line.startsWith("{") && failOnDiagnostic(line)) return;
        this.handleLine(line, epoch);
      }
      if (this.buffer && !this.buffer.trimStart().startsWith("{")) failOnDiagnostic(this.buffer);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (epoch !== this._epoch) return;
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-4096);
      // Turn errors are session-scoped RPC replies. A tool's stderr must not stop other active sessions.
      if (![...this.pending.values()].some(entry => entry.method === "session/prompt") && failOnDiagnostic(stderrTail)) return;
      if (text.trim()) this.opts.onStderr?.(text.trim());
    });

    const finish = (code: number | null, signal: NodeJS.Signals | null, cause?: Error) => {
      if (epoch !== this._epoch || this.child !== child) return;
      const error = diagnosticFailure ?? cause ?? new Error(`[${this.opts.label}] Process exited (code=${code}, signal=${signal})`);
      this.rejectAllPending(error);
      this.child = null;
      if (!this.intentionalStop) {
        this.opts.onUnexpectedExit?.(code, signal, epoch, error);
      }
    };
    child.once("error", (error) => finish(null, null, error));
    child.stdin.on("error", () => child.kill());
    child.once("close", (code, signal) => finish(code, signal));
  }

  private handleLine(line: string, epoch: number): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw new Error("Expected a JSON-RPC object");
    } catch {
      this.opts.onProtocolError?.(
        `[${this.opts.label}] Malformed JSON frame on stdout: ${line.slice(0, 200)}`,
        epoch
      );
      return;
    }

    // Case 1: Response to client-initiated request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const entry = this.pending.get(numericId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(numericId);
        if (msg.error) {
          const detail = String(msg.error.message || `RPC error on ${entry.method}`);
          const hint = this.opts.diagnosticError?.(detail) ?? this.opts.diagnosticError?.("code " + msg.error.code);
          const err = new Error(hint ?? detail);
          (err as Error & { rpcError?: unknown }).rpcError = msg.error;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // Case 2: Server-initiated bidirectional request (e.g. tool approval)
    if (msg.id !== undefined && msg.method) {
      const reqId = msg.id;
      void this.opts
        .onServerRequest(reqId, msg.method, msg.params, epoch)
        .then((result) => {
          if (epoch === this._epoch && this.isRunning) {
            this.sendRaw({ jsonrpc: "2.0", id: reqId, result });
          }
        })
        .catch((err: unknown) => {
          if (epoch === this._epoch && this.isRunning) {
            this.sendRaw({
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            });
          }
        });
      return;
    }

    // Case 3: Async notification
    if (msg.method) {
      this.opts.onNotification(msg.method, msg.params, epoch);
    }
  }

  sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.isRunning) {
      throw new Error(`[${this.opts.label}] Cannot write: RPC transport is not running`);
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs: number | null = 30_000): Promise<T> {
    if (!this.isRunning) {
      return Promise.reject(new Error(`[${this.opts.label}] Transport not running for ${method}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`[${this.opts.label}] RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        method,
      });

      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async stop(): Promise<void> {
    this.intentionalStop = true;
    this.rejectAllPending(new Error(`[${this.opts.label}] Transport intentionally stopped`));
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
      child.kill("SIGTERM");
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}
