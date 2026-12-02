import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { AgentRuntimeAdapter } from "@simflow/adapters";
import type { UnifiedAgentEvent } from "@simflow/protocol";

type TurnComplete = Extract<UnifiedAgentEvent, { type: "turn_complete" }>;

export class UnconfirmedTurnError extends Error {}

function snapshotContains(root: string, path: string): boolean {
  try {
    const actualRoot = realpathSync.native(root);
    const resolved = realpathSync.native(isAbsolute(path) ? path : actualRoot + sep + path);
    const inside = relative(actualRoot, resolved);
    return inside !== ".." && !inside.startsWith(".." + sep) && !isAbsolute(inside);
  } catch {
    return false;
  }
}

export class AgentTurnRunner {
  async runTurn(
    turn: {
      adapter: AgentRuntimeAdapter;
      sessionId: string;
      signal: AbortSignal;
      onEvent: (event: UnifiedAgentEvent) => void;
      onTurnAccepted?: (turnId: string) => void;
      readOnlyDiscussion?: boolean;
      readOnlyRoot?: string;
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
      const paths = [...(event.targetPaths ?? []), event.targetPath].filter((path): path is string => !!path);
      const root = turn.readOnlyRoot;
      const allowedRead = event.kind === "file_read" && root && paths.length > 0 &&
        paths.every(path => snapshotContains(root, path));
      const allow = !signal.aborted && (!turn.readOnlyDiscussion || allowedRead);
      void adapter.respondApproval(event.approvalId, { action: allow ? "allow_once" : "deny" }).catch(() => {});
    };

    const unsubscribe = adapter.onEvent((event) => {
      if (event.type === "error" && event.code === "PROCESS_EXIT" && (!event.sessionId || event.sessionId === sessionId)) {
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
