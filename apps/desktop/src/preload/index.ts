import { contextBridge, ipcRenderer } from "electron";

import type { RpcClient, RpcMethod } from "@simflow/protocol";

export interface SimFlowBridge {
  rpc: RpcClient;
  pickRepoDir: () => Promise<string | null>;
  onEvent: (listener: (ev: Record<string, unknown>) => void) => () => void;
}

const bridge: SimFlowBridge = {
  rpc: (method: RpcMethod, params?: Record<string, unknown>) => ipcRenderer.invoke("simflow:rpc", method, params),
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
