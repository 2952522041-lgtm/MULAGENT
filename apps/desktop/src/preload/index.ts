import { contextBridge, ipcRenderer } from "electron";

import type { RpcClient, RpcMethod } from "@simflow/protocol";

export interface SimFlowBridge {
  rpc: RpcClient;
  openWorktree: (workspaceId: string, taskId: string | undefined, app: "code" | "cursor" | "terminal" | "directory") => Promise<void>;
  pickRepoDir: () => Promise<string | null>;
  onEvent: (listener: (ev: Record<string, unknown>) => void) => () => void;
}

const bridge: SimFlowBridge = {
  rpc: (method: RpcMethod, params?: Record<string, unknown>) => ipcRenderer.invoke("simflow:rpc", method, params),
  openWorktree: (workspaceId, taskId, app) => ipcRenderer.invoke("simflow:openWorktree", workspaceId, taskId, app),
  pickRepoDir: () => ipcRenderer.invoke("simflow:pickRepoDir"),
  onEvent: (listener) => {
    const handler = (_evt: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      listener(payload);
    };
    ipcRenderer.on("simflow:event", handler);
    return () => ipcRenderer.removeListener("simflow:event", handler);
  },
};

contextBridge.exposeInMainWorld("simflow", bridge);
