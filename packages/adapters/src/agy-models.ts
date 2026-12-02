import type {
  ModelDescriptor,
  ReasoningEffort
} from "@simflow/protocol";
export const AGY_CLI_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string }>;
}

export interface AcpInitResult {
  protocolVersion?: number;
  agentCapabilities?: {
    loadSession?: boolean;
    mcpCapabilities?: { http?: boolean };
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
    _meta?: { antigravity?: { tier?: boolean; systemPrompt?: { append?: boolean } } };
  };
  agentInfo?: { name?: string; version?: string };
}

export interface AcpSessionResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: { currentModelId?: string; availableModels?: { modelId: string; name?: string }[] };
  modes?: { currentModeId: string; availableModes: Array<{ id: string }> };
}

export interface PendingApprovalResolver {
  epoch: number;
  rpcRequestId: string | number;
  resolve: (result: unknown) => void;
  options?: Array<{ optionId: string; kind?: string }>;
}

/**
 * Parses `agy models` CLI text/JSON output into normalized ModelDescriptor[].
 */
export function parseAgyModelsOutput(rawOutput: string): ModelDescriptor[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];
  // Handle JSON array if CLI outputs JSON
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { models?: unknown[] }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      return list
        .map((item) => {
          const obj = item as Record<string, unknown>;
          const id = String(obj.id ?? obj.model ?? obj.name ?? "");
          if (!id) return null;
          return {
            id,
            displayName: String(obj.displayName ?? obj.label ?? id),
            provider: "agy" as const,
            supportedEfforts: Array.isArray(obj.supportedEfforts)
              ? obj.supportedEfforts.map(String)
              : [],
            defaultEffort: typeof obj.defaultEffort === "string" ? obj.defaultEffort : undefined,
            supportsVision: Boolean(obj.supportsVision ?? true),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
    } catch {
      // fall through to line parser
    }
  }

  // Line-based table parser
  const models: ModelDescriptor[] = [];
  for (const line of trimmed.split("\n")) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#") || clean.startsWith("-") || /^model\b/i.test(clean)) continue;
    const parts = clean.split(/\s{2,}|\t|\|/).map((s) => s.trim()).filter(Boolean);
    const id = parts[0];
    if (!id) continue;
    models.push({
      id,
      displayName: parts[1] || id,
      provider: "agy",
      supportedEfforts: [],
      supportsVision: true,
    });
  }
  return models;
}

export function modelsFromConfigOptions(capabilities: AcpInitResult | null, opts: AcpConfigOption[], variants?: { modelId: string }[]): ModelDescriptor[] {
  const modelOpt = opts.find((o) => o.category === "model" || o.id === "model");
  const effortOpt = opts.find(
    (o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "effort" || o.id === "reasoning_effort"
  );
  if (!modelOpt?.options || modelOpt.options.length === 0) return [];
  return modelOpt.options.map((m) => {
    const levels = new Set(variants?.filter((v) => v.modelId.startsWith(m.value + "-"))
      .map((v) => v.modelId.slice(m.value.length + 1)) ?? []);
    const efforts = m.value === modelOpt.currentValue
      ? effortOpt?.options?.map((e) => e.value) ?? []
      : AGY_CLI_EFFORTS.filter((effort) => levels.has(effort));
    const preferred = m.value === modelOpt.currentValue ? effortOpt?.currentValue : undefined;
    return {
      id: m.value, displayName: m.name ?? m.value, provider: "agy",
      supportedEfforts: efforts,
      defaultEffort: preferred ?? (efforts.includes("medium") ? "medium" : efforts[0]),
      supportsVision: Boolean(capabilities?.agentCapabilities?.promptCapabilities?.image),
    };
  });
}

