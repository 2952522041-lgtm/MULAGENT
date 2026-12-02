import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyAcpAdapter, CodexAppServerAdapter } from "@simflow/adapters";
import { SimFlowStore } from "@simflow/db";
import { WorktreeManager } from "@simflow/worktree";
import { agentCliConfigPath, AgentRegistry } from "./agent-registry.js";
import { createRpcDispatcher } from "./rpc-router.js";
import type { DaemonHandle, DaemonOptions } from "./types.js";
import { WorkspaceService } from "./workspace-service.js";
import { startWsTransport } from "./ws-transport.js";

export * from "./types.js";

export async function startSimFlowDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const dataDir = opts.dataDir ?? join(homedir(), ".simflow");
  mkdirSync(dataDir, { recursive: true });
  const authToken = opts.authToken ?? randomBytes(24).toString("hex");
  const store = new SimFlowStore(opts.dbPath ?? join(dataDir, "simflow.db"));
  const worktrees = new WorktreeManager(join(dataDir, "worktrees"));
  const adapters = opts.adapters ?? { codex: new CodexAppServerAdapter(), agy: new AgyAcpAdapter() };
  const registry = new AgentRegistry(adapters, agentCliConfigPath(dataDir));
  const readOnlyAgy = opts.adapters ? undefined : new AgyAcpAdapter({ sandbox: true });
  let transport: Awaited<ReturnType<typeof startWsTransport>> | undefined;
  let closing: Promise<void> | undefined;
  const broadcast = (event: Record<string, unknown>) => transport?.broadcast(event);
  const workspace = new WorkspaceService({ dataDir, store, worktrees, registry, readOnlyAgy, broadcast });
  const close = () => closing ??= (async () => {
    // Drain active tasks before releasing their adapters and SQLite connection.
    try { await Promise.all([workspace.close(), transport?.close()]); }
    finally {
      await Promise.allSettled([registry.stop(), readOnlyAgy?.stop()]);
      store.close();
    }
  })();
  try {
    await workspace.recover();
    transport = await startWsTransport({
      port: opts.port, authToken, isClosing: () => Boolean(closing),
      dispatch: createRpcDispatcher({ workspace, store, registry, broadcast }),
      getHealthPayload: () => ({ ok: true, codexEpoch: adapters.codex.connectionEpoch, agyEpoch: adapters.agy.connectionEpoch }),
    });
    return { port: transport.port, authToken, store, close };
  } catch (error) {
    await close();
    throw error;
  }
}
