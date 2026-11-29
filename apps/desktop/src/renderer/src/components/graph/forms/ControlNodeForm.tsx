import React from "react";
import { MAX_WORKFLOW_ITERATIONS, type MetricDirection, type WorkflowEdgeSpec, type WorkflowNodeSpec } from "@simflow/protocol";
import { EDGE_KIND_META } from "../../nodeCatalog";
import { CONDITION_EXAMPLES, inputClass, selectClass } from "../styles";

interface ControlNodeFormProps {
  node: WorkflowNodeSpec;
  nodes: WorkflowNodeSpec[];
  routerOutEdges: WorkflowEdgeSpec[];
  graphEditable: boolean;
  paramsEditable: boolean;
  onOpenEdge: (edgeId: string) => void;
  onStartConnectFrom: (nodeId: string) => void;
  approvalPrompt: string;
  setApprovalPrompt: (val: string) => void;
  checklistText: string;
  setChecklistText: (val: string) => void;
  allowReject: boolean;
  setAllowReject: (val: boolean) => void;
  routingMode: "first_match" | "all_matches";
  setRoutingMode: (val: "first_match" | "all_matches") => void;
  unmatchedBehavior: "block" | "complete";
  setUnmatchedBehavior: (val: "block" | "complete") => void;
  joinStrategy: "all" | "any";
  setJoinStrategy: (val: "all" | "any") => void;
  primaryMetric: string;
  setPrimaryMetric: (val: string) => void;
  metricDirection: "" | MetricDirection;
  setMetricDirection: (val: "" | MetricDirection) => void;
  passExpression: string;
  setPassExpression: (val: string) => void;
  maxIterations: string;
  setMaxIterations: (val: string) => void;
  patience: string;
  setPatience: (val: string) => void;
  minImprovementPct: string;
  setMinImprovementPct: (val: string) => void;
}

export const ControlNodeForm: React.FC<ControlNodeFormProps> = ({
  node,
  nodes,
  routerOutEdges,
  graphEditable,
  paramsEditable,
  onOpenEdge,
  onStartConnectFrom,
  approvalPrompt,
  setApprovalPrompt,
  checklistText,
  setChecklistText,
  allowReject,
  setAllowReject,
  routingMode,
  setRoutingMode,
  unmatchedBehavior,
  setUnmatchedBehavior,
  joinStrategy,
  setJoinStrategy,
  primaryMetric,
  setPrimaryMetric,
  metricDirection,
  setMetricDirection,
  passExpression,
  setPassExpression,
  maxIterations,
  setMaxIterations,
  patience,
  setPatience,
  minImprovementPct,
  setMinImprovementPct,
}) => {
  if (node.type === "control.human_gate") {
    return (
      <>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>审批说明 / 提示语</span>
          <textarea
            rows={3}
            className={`${inputClass} resize-y leading-relaxed`}
            value={approvalPrompt}
            disabled={!paramsEditable}
            placeholder="例如：请核对架构方案与代码改动范围，确认无误后放行仿真。"
            onChange={(e) => setApprovalPrompt(e.target.value)}
          />
        </label>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>核对清单（每行一项）</span>
          <textarea
            rows={4}
            className={`${inputClass} resize-y leading-relaxed`}
            value={checklistText}
            disabled={!paramsEditable}
            placeholder={"参数单位与物理量纲一致\n单测与边界条件均已覆盖"}
            onChange={(e) => setChecklistText(e.target.value)}
          />
        </label>
        <label className="inline-flex items-center gap-2 text-xs text-[#c7d0dd] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={allowReject}
            disabled={!paramsEditable}
            onChange={(e) => setAllowReject(e.target.checked)}
            className="accent-[#f472b6]"
          />
          <span>允许审批人「打回修改」（触发打回/反馈连线）</span>
        </label>
      </>
    );
  }

  if (node.type === "control.router") {
    return (
      <>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>分支匹配模式</span>
          <select
            className={selectClass}
            value={routingMode}
            disabled={!paramsEditable}
            onChange={(e) => setRoutingMode(e.target.value as "first_match" | "all_matches")}
          >
            <option value="first_match">首个命中分支（if / else if / else）</option>
            <option value="all_matches">全部命中分支（多路并行派发）</option>
          </select>
        </label>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>无匹配分支时的行为</span>
          <select
            className={selectClass}
            value={unmatchedBehavior}
            disabled={!paramsEditable}
            onChange={(e) => setUnmatchedBehavior(e.target.value as "block" | "complete")}
          >
            <option value="block">报错并停止（防止静默漏流转）</option>
            <option value="complete">视为正常结束当前路径</option>
          </select>
        </label>
        <div className="rounded-lg border border-[#262e3c] bg-[#10141b] p-2.5 space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#9aa4b4]">出口分支规则 ({routerOutEdges.length})</span>
            {graphEditable && (
              <button
                type="button"
                onClick={() => onStartConnectFrom(node.id)}
                className="text-[10.5px] text-[#83b3ff] hover:text-[#adc9ff] cursor-pointer"
              >
                + 添加分支连线
              </button>
            )}
          </div>
          {routerOutEdges.length === 0 ? (
            <p className="text-[10.5px] text-[#6d788b] leading-snug">
              暂无出口分支。在画布拖拽连线到目标节点，再点击连线填写条件（留空即默认 else 分支）。
            </p>
          ) : (
            <div className="space-y-1.5">
              {routerOutEdges.map((edge) => {
                const targetName = nodes.find((n) => n.id === edge.target)?.label ?? edge.target;
                return (
                  <button
                    key={edge.id}
                    type="button"
                    onClick={() => onOpenEdge(edge.id)}
                    className="w-full text-left rounded-md border border-[#262f3f] bg-[#161c26] hover:border-[#5b8cff] px-2 py-1.5 space-y-0.5 cursor-pointer transition-colors"
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#e6e8ec] truncate">→ {targetName}</span>
                      <span className="text-[10px] text-[#8b94a3] shrink-0">{EDGE_KIND_META[edge.kind].shortLabel}</span>
                    </div>
                    <div className="text-[10px] font-mono text-[#a5b4fc] truncate">
                      {edge.condition?.trim() ? `IF ${edge.condition}` : "ELSE（默认回退分支）"}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </>
    );
  }

  if (node.type === "control.join") {
    return (
      <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
        <span>并行分支汇合策略</span>
        <select
          className={selectClass}
          value={joinStrategy}
          disabled={!paramsEditable}
          onChange={(e) => setJoinStrategy(e.target.value as "all" | "any")}
        >
          <option value="all">全部到达 (all) — 等待所有上游分支完成并汇总信封</option>
          <option value="any">任一到达 (any) — 首个完成分支立即触发下游</option>
        </select>
      </label>
    );
  }

  if (node.type === "control.loop_gate") {
    return (
      <>
        <div className="space-y-1">
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>通过条件表达式 (Safe AST)</span>
            <textarea
              rows={2}
              className={`${inputClass} font-mono text-[11px] resize-y`}
              value={passExpression}
              disabled={!paramsEditable}
              placeholder="report.exploded == false && report.metrics.traj_rmse_m < 0.015"
              onChange={(e) => setPassExpression(e.target.value)}
            />
          </label>
          {paramsEditable && (
            <div className="flex flex-wrap gap-1">
              {CONDITION_EXAMPLES.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => setPassExpression(item.expr)}
                  className="px-1.5 py-0.5 rounded bg-[#181e28] border border-[#2b3444] text-[10px] text-[#9aa4b4] hover:text-[#e6e8ec] hover:border-[#4b5b76] cursor-pointer"
                >
                  填入：{item.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>主优化指标</span>
            <input
              className={`${inputClass} font-mono`}
              value={primaryMetric}
              disabled={!paramsEditable}
              placeholder="traj_rmse_m"
              onChange={(e) => setPrimaryMetric(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>指标优化方向</span>
            <select
              className={selectClass}
              value={metricDirection}
              disabled={!paramsEditable}
              onChange={(e) => setMetricDirection(e.target.value as "" | MetricDirection)}
            >
              <option value="">自动推断</option>
              <option value="minimize">越小越好</option>
              <option value="maximize">越大越好</option>
            </select>
          </label>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>最大轮次</span>
            <input
              type="number"
              min={1}
              max={MAX_WORKFLOW_ITERATIONS}
              required
              className={inputClass}
              value={maxIterations}
              disabled={!paramsEditable}
              onChange={(e) => setMaxIterations(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>早停耐心</span>
            <input
              type="number"
              min={1}
              className={inputClass}
              value={patience}
              disabled={!paramsEditable}
              placeholder="2"
              onChange={(e) => setPatience(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>最小改善%</span>
            <input
              type="number"
              min={0}
              step="0.1"
              className={inputClass}
              value={minImprovementPct}
              disabled={!paramsEditable}
              placeholder="2"
              onChange={(e) => setMinImprovementPct(e.target.value)}
            />
          </label>
        </div>
      </>
    );
  }

  return null;
};
