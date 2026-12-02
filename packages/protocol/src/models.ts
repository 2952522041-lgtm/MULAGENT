import { z } from "zod";

// ============================================================
// 1. Models & Runtime Descriptors (§2.1)
// ============================================================
export const CliAgentRuntimeSchema = z.custom<`cli:${string}`>(
  (value) => typeof value === "string" && /^cli:[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
  "无效的 Agent CLI ID",
);
export type CliAgentRuntime = z.infer<typeof CliAgentRuntimeSchema>;
export const AgentRuntimeSchema = z.union([z.enum(["codex", "agy"]), CliAgentRuntimeSchema]);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;
export type ReasoningEffort = string; // Vendor-native value validated against discovered model options

export const LocalAgentCliSchema = z.object({
  runtime: AgentRuntimeSchema,
  label: z.string(),
  path: z.string(),
  runnable: z.boolean(),
  loginStatus: z.enum(["authenticated", "unauthenticated", "unknown"]).optional(),
  acceptsModel: z.boolean().default(false),
  supportsReadOnly: z.boolean().optional(),
});
export type LocalAgentCli = z.infer<typeof LocalAgentCliSchema>;

export function agentRuntimeLabel(runtime: AgentRuntime): string {
  if (runtime === "codex") return "Codex";
  if (runtime === "agy") return "AGY";
  return runtime.slice(4);
}

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  provider: AgentRuntimeSchema,
  supportedEfforts: z.array(z.string()),
  defaultEffort: z.string().optional(),
  supportsVision: z.boolean().default(false),
  hidden: z.boolean().optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

/** Older run templates embedded the effort in the model ID (e.g. neon-extra-high). */
export function findConfiguredModel<T extends { id: string }>(catalog: T[], configuredId: string): T | undefined {
  const exact = catalog.find((model) => model.id === configuredId);
  if (exact) return exact;
  const base = configuredId.replace(/-(?:extra-high|xhigh|high|medium|low|max|ultra)$/i, "");
  if (base === configuredId) return undefined;
  const historicalId = base === "neon" || base === "carbon" ? `gemini-4-${base}` : base;
  return catalog.find((model) => model.id === historicalId);
}
