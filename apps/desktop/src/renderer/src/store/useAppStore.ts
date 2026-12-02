import { create } from "zustand";
import type { AgentRuntime, ModelDescriptor, ProjectRow, RpcResult } from "@simflow/protocol";
import { getBridge } from "./app-state";

interface AppState {
  projects: ProjectRow[];
  daemonConnected: boolean;
  sidebarCollapsed: boolean;
  codexModels: ModelDescriptor[];
  agyModels: ModelDescriptor[];
  agentCliScan: RpcResult<"system/agentClis"> | null;
  capabilitiesLoading: boolean;
  catalogErrors: Partial<Record<AgentRuntime, string>>;
  error: string;
  refreshCapabilities: () => Promise<void>;
  toggleSidebar: () => void;
  clearError: () => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  projects: [], daemonConnected: true, sidebarCollapsed: false, error: "",
  codexModels: [], agyModels: [], agentCliScan: null, capabilitiesLoading: false, catalogErrors: {},
  toggleSidebar: () => set(state => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  clearError: () => set({ error: "" }),
  async refreshCapabilities() {
    if (get().capabilitiesLoading) return;
    set({ capabilitiesLoading: true, catalogErrors: {} });
    const bridge = getBridge();
    async function models(runtime: "codex" | "agy") {
      try {
        const catalog = await bridge.rpc("system/models", { runtime });
        set(runtime === "codex" ? { codexModels: catalog } : { agyModels: catalog });
      } catch (error) {
        set(state => ({ catalogErrors: { ...state.catalogErrors, [runtime]: String(error) } }));
      }
    }
    try {
      await Promise.all([models("codex"), models("agy"),
        bridge.rpc("system/agentClis", { forceRefresh: true }).then(agentCliScan => set({ agentCliScan }))]);
    } catch (error) { set({ error: String(error) }); }
    finally { set({ capabilitiesLoading: false }); }
  },
}));
