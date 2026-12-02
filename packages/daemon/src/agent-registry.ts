import { resolve } from "node:path";
import { AcpAgentAdapter, discoverAgentClis, LocalCliAdapter, type AgentRuntimeAdapter } from "@simflow/adapters";
import { agentRuntimeLabel, type AgentRuntime } from "@simflow/protocol";

export function agentCliConfigPath(dataDir: string): string {
  return resolve(process.env.SIMFLOW_AGENT_CLI_CONFIG || resolve(dataDir, "agent-clis.json"));
}

export class AgentRegistry {
  private discovery?: ReturnType<typeof discoverAgentClis>;
  private readonly local = new Map<AgentRuntime, { signature: string; adapter: AgentRuntimeAdapter }>();
  private readonly workspaceLeads = new Map<string, AgentRuntimeAdapter>();
  private readonly retired = new Set<AgentRuntimeAdapter>();

  constructor(
    readonly native: { codex: AgentRuntimeAdapter; agy: AgentRuntimeAdapter },
    private readonly configPath: string,
  ) {}

  scan(forceRefresh = false): ReturnType<typeof discoverAgentClis> {
    if (forceRefresh || !this.discovery) this.discovery = discoverAgentClis(this.configPath);
    return this.discovery;
  }

  get(runtime: AgentRuntime): AgentRuntimeAdapter {
    if (runtime === "codex" || runtime === "agy") return this.native[runtime];
    let entry = this.scan().agents.find((item) => item.runtime === runtime);
    if (!entry?.runnable) entry = this.scan(true).agents.find((item) => item.runtime === runtime);
    if (!entry?.runnable || (!entry.acp && !entry.invocation)) {
      throw new Error(`找不到可调用的 ${agentRuntimeLabel(runtime)} CLI，请检查本机安装和 ${this.configPath} 后重新扫描`);
    }
    const signature = JSON.stringify([entry.path, entry.label, entry.acp, entry.invocation, entry.supportsReadOnly]);
    const previous = this.local.get(runtime);
    if (previous?.signature === signature) return previous.adapter;
    // A refresh can arrive while a node is finishing its old turn.
    if (previous) this.retired.add(previous.adapter);
    const adapter = entry.invocation
      ? new LocalCliAdapter(runtime, entry.label, entry.path, entry.invocation, false,
        entry.supportsReadOnly ? (runtime === "cli:claude" ? "--permission-mode" : "--approval-mode") : undefined)
      : new AcpAgentAdapter({ binaryPath: entry.path }, runtime, entry.label);
    this.local.set(runtime, { signature, adapter });
    return adapter;
  }

  workspaceLead(runtime: AgentRuntime, readOnly = false): AgentRuntimeAdapter {
    if (runtime === "agy" || runtime === "codex") return this.native[runtime];
    let entry = this.scan().agents.find(item => item.runtime === runtime);
    if (!entry?.runnable) entry = this.scan(true).agents.find(item => item.runtime === runtime);
    if (!entry?.workspaceMcp || !entry.invocation || !runtime.startsWith("cli:")) return this.get(runtime);
    const key = JSON.stringify([runtime, entry.path, entry.invocation, readOnly]);
    const existing = this.workspaceLeads.get(key);
    if (existing) return existing;
    const adapter = entry.workspaceMcp === "claude"
      ? new LocalCliAdapter("cli:claude", entry.label, entry.path, entry.invocation, true)
      : new AcpAgentAdapter({ binaryPath: entry.path, args: entry.workspaceMcp === "gemini" ? ["--acp", ...(readOnly ? ["--approval-mode", "plan"] : [])] : ["acp"] }, `cli:${entry.workspaceMcp}`, entry.label);
    this.workspaceLeads.set(key, adapter);
    return adapter;
  }

  async stop(): Promise<void> {
    const adapters = new Set([
      ...Object.values(this.native), ...this.workspaceLeads.values(), ...[...this.local.values()].map(({ adapter }) => adapter), ...this.retired,
    ]);
    await Promise.allSettled([...adapters].map((adapter) => adapter.stop()));
  }
}
