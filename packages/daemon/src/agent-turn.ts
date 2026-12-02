import {
  evaluateToolPolicy, type AgentRuntimeAdapter
} from "@simflow/adapters";
import {
  type SimFlowStore
} from "@simflow/db";
import {
  type PermissionPolicy, type UnifiedAgentEvent, type WorkflowNodeSpec
} from "@simflow/protocol";
import type { AgentExecutorOptions } from "./agent-executor.js";

type TurnComplete = Extract<UnifiedAgentEvent, { type: "turn_complete" }>;

export class UnconfirmedTurnError extends Error {}

interface PendingToolApprovalEntry {
  decisionId: string;
  runId: string;
  executionId: string;
  adapter: AgentRuntimeAdapter;
  approvalId: string;
  connectionEpoch: number;
  sessionId: string;
  kind: string;
}

export class AgentTurnRunner {
  private readonly pendingToolApprovals = new Map<string, PendingToolApprovalEntry>();
  private readonly sessionAllowedKinds = new Map<string, Set<string>>();

  constructor(private readonly store: SimFlowStore, private readonly options: AgentExecutorOptions) {}

  async respondToolApproval(
    runId: string,
    decisionId: string,
    action: "allow_once" | "allow_session" | "deny",
    reason?: string,
  ): Promise<{ resolved: boolean }> {
    const decision = this.store.getDecision(decisionId);
    if (!decision || decision.kind !== "approval" || decision.state !== "pending") {
      return { resolved: false };
    }
    const exec = this.store.getExecution(decision.execution_id);
    if (!exec || exec.run_id !== runId) {
      return { resolved: false };
    }
    const entry = this.pendingToolApprovals.get(decisionId);
    if (!entry || entry.connectionEpoch !== entry.adapter.connectionEpoch) {
      this.pendingToolApprovals.delete(decisionId);
      this.store.expireDecision(decisionId);
      return { resolved: false };
    }

    const resolved = this.store.resolvePendingDecision(decisionId, { action, reason });
    if (!resolved.won) {
      return { resolved: false };
    }
    this.pendingToolApprovals.delete(decisionId);

    try {
      await entry.adapter.respondApproval(
        entry.approvalId,
        action === "deny" ? { action: "deny", reason } : { action: "allow_once" },
      );
      if (action === "allow_session") {
        let allowed = this.sessionAllowedKinds.get(entry.sessionId);
        if (!allowed) {
          allowed = new Set();
          this.sessionAllowedKinds.set(entry.sessionId, allowed);
        }
        allowed.add(entry.kind);
      }
      this.store.markDecisionDelivered(decisionId);
      return { resolved: true };
    } catch {
      this.store.expireDecision(decisionId);
      return { resolved: false };
    }
  }

  expireExecutionToolApprovals(executionId: string): void {
    for (const [decisionId, entry] of this.pendingToolApprovals.entries()) {
      if (entry.executionId !== executionId) continue;
      this.pendingToolApprovals.delete(decisionId);
      this.store.expireDecision(decisionId);
    }
  }

  async runTurn(
    turn: {
      adapter: AgentRuntimeAdapter;
      sessionId: string;
      signal: AbortSignal;
      onEvent: (event: UnifiedAgentEvent) => void;
      onTurnAccepted?: (turnId: string) => void;
      readOnlyDiscussion?: boolean;
      readOnlyRoot?: string;
      onApproval?: (event: Extract<UnifiedAgentEvent, { type: "approval_request" }>) => void;
      policyGuard?: {
        runId: string;
        executionId: string;
        node: WorkflowNodeSpec;
        cwd: string;
        artifactsRoot: string;
        policy: PermissionPolicy;
        isReadOnlyRole: boolean;
      };
    },
    text: string,
    model?: string,
    effort?: string,
    images?: string[],
  ): Promise<TurnComplete> {
    const { adapter, sessionId, signal } = turn;
    let turnId: string | undefined;
    let cancelSent = false;
    let cancelTimeout: NodeJS.Timeout | undefined;
    let finish!: (event: TurnComplete | Error) => void;
    const completion = new Promise<TurnComplete | Error>((resolve) => {
      finish = resolve;
    });

    const cancel = () => {
      cancelTimeout ??= setTimeout(() => {
        const reason = signal.reason;
        const detail = reason instanceof Error ? `${reason.message}。 ` : "";
        finish(new UnconfirmedTurnError(`${detail}未收到 CLI 停止回执。`));
      }, 5_000);
      if (!turnId || cancelSent) return;
      cancelSent = true;
      void adapter.cancelTurn(sessionId, turnId).catch(() => {});
    };

    const handleApprovalEvent = (event: Extract<UnifiedAgentEvent, { type: "approval_request" }>) => {
      if (signal.aborted) {
        void adapter.respondApproval(event.approvalId, { action: "deny", reason: "执行已中止" }).catch(() => {});
        return;
      }
      if (turn.readOnlyDiscussion) {
        const root = turn.readOnlyRoot;
        const paths = [...(event.targetPaths ?? []), event.targetPath].filter((path): path is string => !!path);
        const allowedRead = event.kind === "file_read" && (!root || (paths.length > 0 && paths.every(targetPath =>
          evaluateToolPolicy({ worktreeRoot: root, runArtifactsDir: root, nodeId: sessionId, role: "reviewer" },
            { kind: "read_file", targetPath }).decision === "AUTO_ALLOW")));
        const action = allowedRead ? "allow_once" : "deny";
        void adapter.respondApproval(event.approvalId, { action }).catch(() => {});
        return;
      }
      if (turn.onApproval) { turn.onApproval(event); return; }
      const guard = turn.policyGuard;
      if (!guard || guard.policy === "full_access") {
        void adapter.respondApproval(event.approvalId, { action: "allow_once" }).catch(() => {});
        return;
      }

      const mappedKind =
        event.kind === "file_read"
          ? "read_file"
          : event.kind === "file_write"
            ? "write_file"
            : event.kind === "command"
              ? "command"
              : event.kind === "network"
                ? "network"
                : "other";

      const paths =
        event.targetPaths && event.targetPaths.length > 0
          ? event.targetPaths
          : event.targetPath
            ? [event.targetPath]
            : [undefined];

      let finalDecision: "AUTO_ALLOW" | "ASK_HUMAN" | "AUTO_DENY_WITH_FEEDBACK" = "AUTO_ALLOW";
      let reasonOrFeedback = "";

      for (const targetPath of paths) {
        const verdict = evaluateToolPolicy(
          {
            role: guard.node.role,
            nodeId: guard.node.id,
            executionId: guard.executionId,
            mode: guard.isReadOnlyRole ? "plan" : (guard.node.config.mode ?? "auto"),
            worktreeRoot: guard.cwd,
            runArtifactsDir: guard.artifactsRoot,
            writeScope: guard.node.config.writeScope,
            hasValidWorktreeLease: !guard.isReadOnlyRole,
          },
          { kind: mappedKind, targetPath, command: event.command },
        );
        if (verdict.decision === "AUTO_DENY_WITH_FEEDBACK") {
          finalDecision = "AUTO_DENY_WITH_FEEDBACK";
          reasonOrFeedback = verdict.feedback;
          break;
        }
        if (verdict.decision === "ASK_HUMAN") {
          finalDecision = "ASK_HUMAN";
          reasonOrFeedback = verdict.reason;
        }
      }

      if (finalDecision === "AUTO_ALLOW" || (finalDecision === "ASK_HUMAN" && this.sessionAllowedKinds.get(sessionId)?.has(event.kind))) {
        void adapter.respondApproval(event.approvalId, { action: "allow_once" }).catch(() => {});
        return;
      }
      if (finalDecision === "AUTO_DENY_WITH_FEEDBACK") {
        void adapter.respondApproval(event.approvalId, { action: "deny", reason: reasonOrFeedback }).catch(() => {});
        return;
      }

      // ASK_HUMAN -> persist durable pending_decisions(kind='approval') and wait for human RPC response
      const { created, decision } = this.store.createPendingDecision({
        executionId: guard.executionId,
        kind: "approval",
        requestKey: `appr:${event.runtime}:${event.connectionEpoch}:${event.approvalId}`,
        payload: {
          approvalId: event.approvalId,
          runtime: event.runtime,
          connectionEpoch: event.connectionEpoch,
          nodeId: guard.node.id,
          kind: event.kind,
          targetPath: event.targetPath,
          targetPaths: event.targetPaths,
          command: event.command,
          detail: event.detail,
          reason: reasonOrFeedback,
        },
      });
      this.pendingToolApprovals.set(decision.id, {
        decisionId: decision.id,
        runId: guard.runId,
        executionId: guard.executionId,
        adapter,
        approvalId: event.approvalId,
        connectionEpoch: event.connectionEpoch,
        sessionId,
        kind: event.kind,
      });
      if (created) {
        this.options.onApprovalRequested?.(guard.runId, {
          decisionId: decision.id,
          executionId: guard.executionId,
          nodeId: guard.node.id,
          kind: event.kind,
          detail: event.detail,
          reason: reasonOrFeedback,
        });
      }
    };

    const unsubscribe = adapter.onEvent((event) => {
      if (event.type === "error" && event.code === "PROCESS_EXIT") {
        finish(new UnconfirmedTurnError(event.message));
        return;
      }
      if (event.sessionId !== sessionId) return;
      if ("turnId" in event && event.turnId && turnId && event.turnId !== turnId) return;
      turn.onEvent(event);
      if (event.type === "turn_started") {
        turnId = event.turnId;
        if (signal.aborted) cancel();
      } else if (event.type === "approval_request") {
        handleApprovalEvent(event);
      } else if (event.type === "turn_complete") {
        finish(event);
      } else if (event.type === "error" && !event.recoverable) {
        finish(event.code === "TURN_ENDED" ? new Error(event.message) : new UnconfirmedTurnError(event.message));
      }
    });

    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      void adapter
        .sendTurn(sessionId, {
          text, images: images?.length ? images : undefined, model, effort, signal,
        })
        .then(
          (id) => {
            turnId = id;
            if (signal.aborted) cancel();
            else turn.onTurnAccepted?.(id);
          },
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            finish(message.includes("RPC timeout") ? new UnconfirmedTurnError(message) : new Error(message));
          },
        );
      const result = await completion;
      if (result instanceof UnconfirmedTurnError) throw result;
      signal.throwIfAborted();
      if (result instanceof Error) throw result;
      return result;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", cancel);
      clearTimeout(cancelTimeout);
    }
  }
}
