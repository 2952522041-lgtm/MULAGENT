import type { AgentRuntimeAdapter } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";
import type { RpcResult } from "@simflow/protocol";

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

export type DaemonRunDiffResult = RpcResult<"runs/diff">;
export type DaemonMergeResult = RpcResult<"runs/mergeToTarget">;
export type DaemonRunState = RpcResult<"runs/state">;
