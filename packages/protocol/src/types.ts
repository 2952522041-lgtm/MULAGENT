import { z } from "zod";
import { CliAgentRuntimeSchema, type AgentRuntime } from "./models.js";
export * from "./models.js";

// ============================================================
// 2. Workflow Graph & Typed Ports (§5.1)
// ============================================================
export const MAX_WORKFLOW_ITERATIONS = 2;

export const PortTypeSchema = z.enum([
  "goal",
  "spec",
  "worktree",
  "review",
  "check_report",
  "sim_report",
  "control",
]);
export type PortType = z.infer<typeof PortTypeSchema>;

export const EdgeKindSchema = z.enum([
  "forward",
  "review_retry",
  "iteration_feedback",
]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const NodeTypeSchema = z.enum([
  "agent.codex",
  "agent.agy",
  "agent.cli",
  "check.shell",
  "sim.mujoco",
  "control.loop_gate",
  "control.human_gate",
  "control.router",
  "control.join",
]);
export type NodeType = z.infer<typeof NodeTypeSchema>;

export const NodeRoleSchema = z.enum([
  "custom",
  "advisor",
  "watchdog",
  "architect",
  "lead_dev",
  "reviewer",
  "check",
  "sim",
  "gate",
  "human_gate",
  "router",
  "join",
]);
export type NodeRole = z.infer<typeof NodeRoleSchema>;

export const PermissionPolicySchema = z.enum(["full_access", "role_read_only"]);
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

export const MetricDirectionSchema = z.enum(["minimize", "maximize"]);
export type MetricDirection = z.infer<typeof MetricDirectionSchema>;

const MAXIMIZE_METRIC_PATTERN = /(?:^|_)(?:pass_rate|success_rate|reward|score|realtime_factor)(?:$|_)/;

/**
 * Infers optimization direction for a primary metric when not explicitly configured.
 * Metrics representing pass_rate / success_rate / reward / score / realtime_factor default to maximize;
 * error/loss/distance metrics default to minimize.
 */
export function inferMetricDirection(
  primaryMetric: string | null | undefined,
  configured?: MetricDirection | null,
): MetricDirection {
  if (configured === "minimize" || configured === "maximize") return configured;
  const normalized = (primaryMetric ?? "").trim().toLowerCase();
  if (!normalized) return "minimize";
  if (/(?:_loss|_error|_err|_rmse|_mse|_mae)$/.test(normalized)) return "minimize";
  return MAXIMIZE_METRIC_PATTERN.test(normalized) ? "maximize" : "minimize";
}

export const WorkflowNodeSchema = z.object({
  id: z.string().min(1),
  type: NodeTypeSchema,
  role: NodeRoleSchema,
  label: z.string().min(1),
  position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
  config: z
    .object({
      instructions: z.string().max(16000).optional(),
      model: z.string().optional(),
      reasoningEffort: z.string().optional(),
      transport: z.enum(["app-server", "acp", "stream-json", "cli"]).optional(),
      agentRuntime: CliAgentRuntimeSchema.optional(),
      mode: z.enum(["plan", "accept-edits", "auto", "refactor"]).optional(),
      writeScope: z.array(z.string()).optional(),
      reuseSession: z.boolean().default(true),
      condaEnv: z.string().optional(),
      simConfigPath: z.string().optional().describe("预留的仿真配置路径；当前运行器使用 simCommand 和节点参数。"),
      simCommand: z.string().optional(),
      seedMode: z.enum(["single", "multi"]).optional(),
      seedCount: z.number().int().min(2).max(500).optional(),
      seedList: z.array(z.number().int()).max(500).optional(),
      seedWorkers: z.number().int().min(1).max(32).optional(),
      seedRenderMode: z.enum(["anomalies_and_median", "none", "all"]).optional(),
      watchdogEnabled: z.boolean().optional(),
      watchdogInitialDelaySeconds: z.number().int().min(1).max(7200).optional(),
      watchdogIntervalSeconds: z.number().int().min(0).max(7200).optional(),
      watchdogOnStall: z.enum(["kill_and_feedback", "warn_only"]).optional(),
      watchdogConfidenceThreshold: z.number().min(0.1).max(1).optional(),
      watchdogNodeId: z.string().optional(),
      checkCommand: z.string().optional(),
      failMode: z.enum(["retry_or_route", "hard_fail"]).optional(),
      approvalPrompt: z.string().max(4000).optional(),
      checklist: z.array(z.string().max(300)).max(20).optional(),
      allowReject: z.boolean().optional(),
      routingMode: z.enum(["first_match", "all_matches"]).optional(),
      unmatchedBehavior: z.enum(["block", "complete"]).optional(),
      joinStrategy: z.enum(["all", "any"]).optional(),
      structuredOutput: z.boolean().optional(),
      // Agent nodes use this legacy field only for the group chat reminder.
      timeoutSeconds: z.number().int().positive().optional(),
      maxIterations: z.number().int().positive().optional(),
      maxReviewRetries: z.number().int().nonnegative().optional(),
      passExpression: z.string().optional(),
      primaryMetric: z.string().optional(),
      metricDirection: MetricDirectionSchema.optional(),
      patience: z.number().int().positive().optional(),
      minImprovementRatio: z.number().nonnegative().optional(),
      supportsVision: z.boolean().optional(),
    })
    .passthrough(),
}).refine((node) => node.type !== "agent.cli" || node.config.agentRuntime !== undefined, {
  path: ["config", "agentRuntime"], message: "Agent CLI 节点需要指定运行时",
});
export type WorkflowNodeSpec = z.infer<typeof WorkflowNodeSchema>;

export function agentRuntimeForNode(node: WorkflowNodeSpec): AgentRuntime | undefined {
  if (node.type === "agent.codex") return "codex";
  if (node.type === "agent.agy") return "agy";
  if (node.type === "agent.cli") return node.config.agentRuntime;
  return undefined;
}

export function isReadOnlyAgent(node: WorkflowNodeSpec): boolean {
  return node.role === "architect" || (node.role === "reviewer" && node.config.mode !== "refactor");
}

export const WorkflowEdgeSchema = z.object({
  id: z.string().min(1),
  kind: EdgeKindSchema,
  source: z.string().min(1),
  sourcePort: PortTypeSchema,
  target: z.string().min(1),
  targetPort: PortTypeSchema,
  condition: z.string().optional(),
  breakpoint: z.boolean().default(false),
  isFeedbackEdge: z.boolean().optional(), // Purely visual hint (§5.1)
  label: z.string().optional(),
});
export type WorkflowEdgeSpec = z.infer<typeof WorkflowEdgeSchema>;

export const WorkflowGraphSchema = z.object({
  componentsVersion: z.literal(1).optional(),
  schemaVersion: z.string().default("1.0"),
  name: z.string().min(1),
  entryNodeId: z.string().min(1),
  worktreeMode: z.enum(["shared_run_with_locks", "per_dev_branch"]).default("shared_run_with_locks"),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  nodes: z.array(WorkflowNodeSchema).min(1),
  edges: z.array(WorkflowEdgeSchema),
});
export type WorkflowGraphSpec = z.infer<typeof WorkflowGraphSchema>;

// ============================================================
// 3. Unified Agent Events & Approvals (§2.1, §2.2)
// ============================================================
export type AgentNodeStatus =
  | "idle"
  | "aligning"
  | "thinking"
  | "tooling"
  | "waiting_approval"
  | "waiting_breakpoint"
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

// ============================================================
// 4. Shared Group Chat & Handoff Contracts (§4, §6.2)
// ============================================================
export const RoomSenderSchema = z.string().min(1);
export type RoomSender = z.infer<typeof RoomSenderSchema>;

export const RoomTargetSchema = z.string().min(1);
export type RoomTarget = z.infer<typeof RoomTargetSchema>;

export const RoomMessageKindSchema = z.enum([
  "chat",
  "advisor_question",
  "clarification_q",
  "consensus",
  "milestone",
  "sim_summary",
  "deferred_requirement",
  "watchdog_alert",
]);
export type RoomMessageKind = z.infer<typeof RoomMessageKindSchema>;

export interface RoomMessage {
  id: string;
  runId: string;
  seq: number;
  sender: RoomSender;
  target: RoomTarget;
  kind: RoomMessageKind;
  content: string;
  attachments: string[];
  createdAt: number;
}

export const ReviewVerdictSchema = z.object({
  approved: z.boolean(),
  severity: z.enum(["none", "low", "medium", "high", "critical"]).default("none"),
  summary: z.string(),
  issues: z
    .array(
      z.object({
        file: z.string().optional(),
        line: z.number().optional(),
        description: z.string(),
        suggestion: z.string().optional(),
      })
    )
    .default([]),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const SimCheckSchema = z.object({
  name: z.string(),
  passed: z.boolean(),
  detail: z.string().optional(),
});

export const WatchdogStatusSchema = z.enum(["healthy", "spinning", "hung", "uncertain"]);
export type WatchdogStatus = z.infer<typeof WatchdogStatusSchema>;

export const WatchdogActionSchema = z.enum(["continue", "warn", "kill_and_feedback"]);
export type WatchdogAction = z.infer<typeof WatchdogActionSchema>;

export const WatchdogVerdictSchema = z.object({
  status: WatchdogStatusSchema,
  confidence: z.number().min(0).max(1).default(0.5),
  reason: z.string().min(1),
  recommendedAction: WatchdogActionSchema.default("continue"),
  suspectedCause: z.string().optional(),
  suggestedFix: z.string().optional(),
});
export type WatchdogVerdict = z.infer<typeof WatchdogVerdictSchema>;

export const SimWatchdogSummarySchema = z.object({
  nodeId: z.string(),
  checkedAt: z.number().int(),
  elapsedSec: z.number().nonnegative(),
  checkIndex: z.number().int().positive(),
  verdict: WatchdogVerdictSchema,
  abortedSim: z.boolean().default(false),
  evidenceSummary: z.string().optional(),
});
export type SimWatchdogSummary = z.infer<typeof SimWatchdogSummarySchema>;

export const SeedRunRecordSchema = z.object({
  seed: z.number().int(),
  runnerStatus: z.enum(["completed", "timeout", "error", "stalled"]),
  reportStatus: z.enum(["valid", "invalid", "missing"]),
  passed: z.boolean(),
  exploded: z.boolean(),
  primaryMetricValue: z.number().nullable(),
  metrics: z.record(z.string(), z.number().nullable()).default({}),
  video: z.string().nullable().optional(),
  plots: z.array(z.string()).default([]),
  keyframes: z.array(z.string()).default([]),
  diagnostics: z.string().optional(),
  stderrTail: z.string().optional(),
  durationSec: z.number().nonnegative().optional(),
});
export type SeedRunRecord = z.infer<typeof SeedRunRecordSchema>;

export const SeedBatchSummarySchema = z.object({
  totalSeeds: z.number().int().positive(),
  completedSeeds: z.number().int().nonnegative(),
  passedSeeds: z.number().int().nonnegative(),
  explodedSeeds: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1),
  primaryMetric: z.string(),
  mean: z.number().nullable(),
  std: z.number().nullable(),
  min: z.number().nullable(),
  median: z.number().nullable(),
  p95: z.number().nullable(),
  max: z.number().nullable(),
  worstSeed: z.number().int().nullable(),
  medianSeed: z.number().int().nullable(),
  workers: z.number().int().positive(),
  renderMode: z.enum(["anomalies_and_median", "none", "all"]),
  seeds: z.array(SeedRunRecordSchema),
});
export type SeedBatchSummary = z.infer<typeof SeedBatchSummarySchema>;

export const SimReportSchema = z.object({
  status: z.enum(["completed", "timeout", "error", "stalled"]),
  exploded: z.boolean(),
  sim_duration_sec: z.number().nullable().optional(),
  wall_time_sec: z.number().nullable().optional(),
  realtime_factor: z.number().nullable().optional(),
  metrics: z.record(z.string(), z.number().nullable()),
  checks: z.array(SimCheckSchema).default([]),
  artifacts: z
    .object({
      video: z.string().nullable().optional(),
      plots: z.array(z.string()).default([]),
      keyframes: z.array(z.string()).default([]),
    })
    .default({ plots: [], keyframes: [] }),
  diagnostics: z.string().optional(),
  warnings: z
    .object({
      badqpos: z.number().int().nonnegative().default(0),
      badqvel: z.number().int().nonnegative().default(0),
      badqacc: z.number().int().nonnegative().default(0),
    })
    .optional(),
  seed_batch: SeedBatchSummarySchema.optional(),
  watchdog: SimWatchdogSummarySchema.optional(),
});
export type SimReport = z.infer<typeof SimReportSchema>;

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

export const HumanDecisionSchema = z.object({
  approved: z.boolean(),
  action: z.enum(["approve", "reject", "abort"]),
  comment: z.string().default(""),
  decidedAt: z.number().int().optional(),
});
export type HumanDecision = z.infer<typeof HumanDecisionSchema>;

export interface HandoffEnvelope {
  fromNodeId: string;
  portType: PortType;
  iteration: number;
  generation: number;
  consensusVersion: number;
  commitSha?: string;
  specPath?: string;
  summary: string;
  review?: ReviewVerdict;
  check?: CheckResult;
  human?: HumanDecision;
  report?: SimReport;
  simIterationId?: string;
  reportStatus?: "valid" | "invalid" | "missing";
  runnerStatus?: "completed" | "timeout" | "error" | "stalled";
  watchdog?: SimWatchdogSummary;
  joinedEnvelopes?: HandoffEnvelope[];
  artifacts: string[];
  metadata?: Record<string, unknown>;
}

// ============================================================
// 5. Run States & Execution Records (§8, §8.1)
// ============================================================
export type RunStatus =
  | "aligning"
  | "running"
  | "paused"
  | "awaiting_merge"
  | "completed"
  | "exhausted"
  | "failed"
  | "cancelled";

export type NodeExecutionState =
  | "ready"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface RunEventEnvelope {
  runId: string;
  seq: number;
  kind: string;
  payload: Record<string, unknown>;
}
