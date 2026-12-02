import type { SimFlowBridge } from "../../../preload/index";

declare global {
  interface Window { simflow?: SimFlowBridge }
}

export function getBridge(): SimFlowBridge {
  if (!window.simflow) throw new Error("未连接 SimFlow 桌面后台");
  return window.simflow;
}
