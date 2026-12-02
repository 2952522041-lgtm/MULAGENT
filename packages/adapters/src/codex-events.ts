import type {
  UnifiedAgentEvent
} from "@simflow/protocol";

export interface CodexTurnBuffer {
  text: string;
  reasoning: string;
  baseline?: { inputTokens: number; outputTokens: number };
  usage?: { inputTokens: number; outputTokens: number };
}

export function emitCodexNotification(method: string, params: unknown, epoch: number,
  turnBuffers: Map<string, CodexTurnBuffer>, emit: (event: UnifiedAgentEvent) => void): void {
  const p = (params ?? {}) as Record<string, unknown>;
  const sessionId = String(p.threadId ?? (p.thread as { id?: string } | undefined)?.id ?? "");
  const turnId = String(p.turnId ?? (p.turn as { id?: string } | undefined)?.id ?? "");

  if (method === "thread/tokenUsage/updated") {
    const usage = p.tokenUsage as { total?: CodexTurnBuffer["usage"]; last?: CodexTurnBuffer["usage"] } | undefined;
    const buf = turnBuffers.get(turnId);
    if (buf && usage?.total && usage.last && [usage.total.inputTokens, usage.total.outputTokens,
      usage.last.inputTokens, usage.last.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      buf.baseline ??= { inputTokens: usage.total.inputTokens - usage.last.inputTokens, outputTokens: usage.total.outputTokens - usage.last.outputTokens };
      buf.usage = { inputTokens: Math.max(0, usage.total.inputTokens - buf.baseline.inputTokens),
        outputTokens: Math.max(0, usage.total.outputTokens - buf.baseline.outputTokens) };
    }
    return;
  }

  if (method === "turn/started") {
    if (turnId && !turnBuffers.has(turnId)) {
      turnBuffers.set(turnId, { text: "", reasoning: "" });
    }
    emit({ type: "turn_started", runtime: "codex", sessionId, turnId });
    emit({ type: "status_changed", runtime: "codex", sessionId, status: "thinking" });
    return;
  }

  if (method === "item/agentMessage/delta" || method === "agentMessage/delta") {
    const delta = String(p.delta ?? p.text ?? "");
    const buf = turnBuffers.get(turnId) ?? { text: "", reasoning: "" };
    buf.text += delta;
    turnBuffers.set(turnId, buf);
    emit({
      type: "text_delta",
      runtime: "codex",
      sessionId,
      turnId,
      itemId: p.itemId ? String(p.itemId) : undefined,
      text: delta,
    });
    return;
  }

  if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
    const delta = String(p.delta ?? p.text ?? "");
    const buf = turnBuffers.get(turnId) ?? { text: "", reasoning: "" };
    buf.reasoning += delta;
    turnBuffers.set(turnId, buf);
    emit({
      type: "thinking_delta",
      runtime: "codex",
      sessionId,
      turnId,
      itemId: p.itemId ? String(p.itemId) : undefined,
      text: delta,
    });
    return;
  }

  if (method === "item/started") {
    const item = p.item as {
      id?: string;
      type?: string;
      command?: string;
      name?: string;
      tool?: string;
      arguments?: Record<string, unknown>;
      changes?: Record<string, unknown>;
    } | undefined;
    if (item?.type && item.type !== "agentMessage" && item.type !== "reasoning" && item.type !== "userMessage") {
      emit({
        type: "tool_call_start",
        runtime: "codex",
        sessionId,
        turnId,
        callId: String(item.id ?? p.itemId ?? ""),
        toolName: String(item.name ?? item.tool ?? item.type),
        args: {
          ...(item.command ? { command: item.command } : {}),
          ...(item.changes ? { files: Object.keys(item.changes) } : {}),
          ...(item.arguments ?? {}),
        },
      });
      emit({ type: "status_changed", runtime: "codex", sessionId, status: "tooling" });
    }
    return;
  }

  if (method === "item/completed") {
    const item = p.item as {
      id?: string;
      type?: string;
      text?: string;
      phase?: string;
      status?: string;
      exitCode?: number;
      aggregatedOutput?: string;
      command?: string;
      name?: string;
    } | undefined;
    if (item?.type === "agentMessage" && item.phase !== "commentary" && item.text) {
      const buf = turnBuffers.get(turnId) ?? { text: "", reasoning: "" };
      buf.text = item.text;
      turnBuffers.set(turnId, buf);
    } else if (item?.type && item.type !== "agentMessage" && item.type !== "reasoning" && item.type !== "userMessage") {
      const failed = item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0);
      emit({
        type: "tool_call_end",
        runtime: "codex",
        sessionId,
        turnId,
        callId: String(item.id ?? p.itemId ?? ""),
        ok: !failed,
        outputSummary: String(item.aggregatedOutput ?? item.command ?? item.name ?? item.type).slice(0, 300),
      });
    }
    return;
  }
  if (method === "turn/diff/updated") {
    const diff = String(p.diff ?? "");
    emit({
      type: "file_diff",
      runtime: "codex",
      sessionId,
      turnId: turnId || undefined,
      files: diff ? [{ path: "turn.diff", additions: 0, deletions: 0, patch: diff }] : [],
    });
    return;
  }

  if (method === "turn/completed") {
    const buf = turnBuffers.get(turnId);
    turnBuffers.delete(turnId);
    const turn = p.turn as { status?: string; error?: { message?: string } } | undefined;
    if (turn?.status && turn.status !== "completed") {
      emit({
        type: "error", runtime: "codex", connectionEpoch: epoch, sessionId, turnId,
        code: "TURN_ENDED", message: turn.error?.message ?? `Codex Turn ended (${turn.status})`, recoverable: false,
      });
      return;
    }
    emit({
      type: "turn_complete",
      runtime: "codex",
      sessionId,
      turnId,
      finalText: buf?.text ?? String(p.finalText ?? ""),
      reasoningSummary: buf?.reasoning || undefined,
      usage: buf?.usage,
    });
    emit({ type: "status_changed", runtime: "codex", sessionId, status: "done" });
    return;
  }

  if (method === "error") {
    emit({
      type: "error",
      runtime: "codex",
      connectionEpoch: epoch,
      sessionId: sessionId || undefined,
      turnId: turnId || undefined,
      code: String(p.code ?? "CODEX_ERROR"),
      message: String((p.error as { message?: string })?.message ?? p.message ?? "Unknown Codex error"),
      recoverable: Boolean(p.willRetry ?? false),
    });
  }
}

