export const NODE_DRAG_MIME = "application/simflow-node";

export type InspectorTab = "node" | "edge";

export const inputClass =
  "w-full rounded-lg border border-[#263044] bg-[#0b0e15] px-2.5 py-1.5 text-xs text-[#edf1f7] placeholder-[#5a657a] hover:border-[#364460] focus:border-[#5e8bff] focus:ring-2 focus:ring-[#5e8bff]/15 focus:outline-none disabled:opacity-55 transition-all";

export const selectClass = `${inputClass} simflow-select cursor-pointer`;

export const btnClass =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2a3448] bg-[#161c28] px-2.5 py-1.5 text-xs text-[#dce4f2] hover:border-[#435375] hover:bg-[#1e2638] disabled:opacity-40 disabled:pointer-events-none transition-colors cursor-pointer";

export const primaryBtnClass =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#527ee0] bg-gradient-to-b from-[#5e8bff] to-[#4672e0] px-3 py-1.5 text-xs font-medium text-white hover:from-[#6d97ff] hover:to-[#527de8] shadow-[0_2px_10px_rgba(94,139,255,0.25),inset_0_1px_0_rgba(255,255,255,0.18)] disabled:opacity-45 disabled:pointer-events-none transition-all cursor-pointer";

export const dangerBtnClass =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#5a2934] bg-[#251318] px-2.5 py-1.5 text-xs text-[#fda4af] hover:border-[#853949] hover:bg-[#331a21] disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer";

export const CONDITION_EXAMPLES = [
  { label: "RMSE < 0.015", expr: "report.exploded == false && report.metrics.traj_rmse_m < 0.015" },
  { label: "多种子 P95 < 0.02", expr: "report.exploded == false && report.metrics.traj_rmse_m_p95 < 0.02" },
  { label: "通过率 ≥ 95%", expr: "report.metrics.pass_rate >= 0.95 && report.metrics.traj_rmse_m_p95 < 0.02" },
];

export const CHECK_CMD_EXAMPLES = [
  { label: "pytest", cmd: "pytest -q" },
  { label: "ruff", cmd: "ruff check ." },
  { label: "colcon", cmd: "colcon build --event-handlers console_direct+" },
  { label: "pnpm test", cmd: "pnpm test" },
];

export const EDGE_CONDITION_EXAMPLES = [
  { label: "审查通过", expr: "review.approved == true" },
  { label: "审查打回", expr: "review.approved == false" },
  { label: "门控达标", expr: "gate.passed == true" },
  { label: "门控未达标", expr: "gate.passed == false" },
  { label: "单测通过", expr: "check.passed == true" },
  { label: "单测失败", expr: "check.passed == false" },
  { label: "审批通过", expr: "human.approved == true" },
  { label: "审批打回", expr: "human.approved == false" },
  { label: "物理发散", expr: "report.exploded == true" },
];
