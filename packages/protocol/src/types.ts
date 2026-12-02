import { z } from "zod";
import type { AgentRuntime } from "./models.js";
export * from "./models.js";

export const ProjectRowSchema = z.object({
  id: z.string(), name: z.string(), repo_path: z.string(), created_at: z.number(),
});
export type ProjectRow = z.infer<typeof ProjectRowSchema>;

export type AgentNodeStatus =
  | "idle"
  | "thinking"
  | "tooling"
  | "waiting_approval"
  | "done"
  | "error";

export type ApprovalDecision =
  | { action: "allow_once" }
  | { action: "allow_session" }
  | { action: "deny"; reason?: string };

export interface FileDiffItem {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
}

export type UnifiedAgentEvent =
  | {
      type: "session_ready";
      runtime: AgentRuntime;
      connectionEpoch: number;
      sessionId: string;
      capabilities?: Record<string, unknown>;
    }
  | {
      type: "status_changed";
      runtime: AgentRuntime;
      sessionId: string;
      status: AgentNodeStatus;
    }
  | {
      type: "turn_started";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
    }
  | {
      type: "thinking_delta";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
      itemId?: string;
      text: string;
    }
  | {
      type: "text_delta";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
      itemId?: string;
      text: string;
    }
  | {
      type: "tool_call_start";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      type: "tool_call_end";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
      callId: string;
      ok: boolean;
      outputSummary: string;
    }
  | {
      type: "approval_request";
      runtime: AgentRuntime;
      connectionEpoch: number;
      sessionId: string;
      approvalId: string;
      rpcRequestId: string | number;
      kind: "command" | "file_read" | "file_write" | "network" | "other";
      targetPath?: string;
      targetPaths?: string[];
      command?: string;
      detail: string;
      raw?: unknown;
    }
  | {
      type: "file_diff";
      runtime: AgentRuntime;
      sessionId: string;
      turnId?: string;
      files: FileDiffItem[];
    }
  | {
      type: "turn_complete";
      runtime: AgentRuntime;
      sessionId: string;
      turnId: string;
      finalText: string;
      reasoningSummary?: string;
      usage?: { inputTokens?: number; outputTokens?: number };
      artifacts?: string[];
    }
  | {
      type: "error";
      runtime: AgentRuntime;
      connectionEpoch: number;
      sessionId?: string;
      turnId?: string;
      code: string;
      message: string;
      recoverable: boolean;
    };

export const CheckResultSchema = z.object({
  passed: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean().default(false),
  command: z.string(),
  durationMs: z.number().nonnegative().optional(),
  stdoutTail: z.string().default(""),
  stderrTail: z.string().default(""),
});
export type CheckResult = z.infer<typeof CheckResultSchema>;
