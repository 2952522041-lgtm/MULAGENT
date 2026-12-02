import type { AgentRuntimeAdapter } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";

export interface DaemonOptions {
  port?: number;
  dataDir?: string;
  dbPath?: string;
  authToken?: string;
  adapters?: { codex: AgentRuntimeAdapter; agy: AgentRuntimeAdapter };
}

export interface DaemonHandle {
  port: number;
  authToken: string;
  store: SimFlowStore;
  close: () => Promise<void>;
}
