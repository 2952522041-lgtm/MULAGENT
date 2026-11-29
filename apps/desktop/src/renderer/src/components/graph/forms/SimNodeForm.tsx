import React from "react";
import { agentName, type MetricDirection, type WorkflowNodeSpec } from "@simflow/protocol";
import { inputClass, selectClass } from "../styles";

interface SimNodeFormProps {
  nodes: WorkflowNodeSpec[];
  paramsEditable: boolean;
  seedMode: "single" | "multi";
  setSeedMode: (val: "single" | "multi") => void;
  seedCount: string;
  setSeedCount: (val: string) => void;
  seedWorkers: string;
  setSeedWorkers: (val: string) => void;
  seedListText: string;
  setSeedListText: (val: string) => void;
  seedRenderMode: "anomalies_and_median" | "none" | "all";
  setSeedRenderMode: (val: "anomalies_and_median" | "none" | "all") => void;
  simCommand: string;
  setSimCommand: (val: string) => void;
  primaryMetric: string;
  setPrimaryMetric: (val: string) => void;
  metricDirection: "" | MetricDirection;
  setMetricDirection: (val: "" | MetricDirection) => void;
  timeoutSeconds: string;
  setTimeoutSeconds: (val: string) => void;
  passExpression: string;
  setPassExpression: (val: string) => void;
  watchdogEnabled: boolean;
  setWatchdogEnabled: (val: boolean) => void;
  selectedWatchdogId: string;
  setWatchdogNodeId: (val: string) => void;
  watchdogInitialDelaySeconds: string;
  setWatchdogInitialDelaySeconds: (val: string) => void;
  watchdogIntervalSeconds: string;
  setWatchdogIntervalSeconds: (val: string) => void;
  watchdogOnStall: "kill_and_feedback" | "warn_only";
  setWatchdogOnStall: (val: "kill_and_feedback" | "warn_only") => void;
  watchdogConfidenceThreshold: string;
  setWatchdogConfidenceThreshold: (val: string) => void;
}

export const SimNodeForm: React.FC<SimNodeFormProps> = ({
  nodes,
  paramsEditable,
  seedMode,
  setSeedMode,
  seedCount,
  setSeedCount,
  seedWorkers,
  setSeedWorkers,
  seedListText,
  setSeedListText,
  seedRenderMode,
  setSeedRenderMode,
  simCommand,
  setSimCommand,
  primaryMetric,
  setPrimaryMetric,
  metricDirection,
  setMetricDirection,
  timeoutSeconds,
  setTimeoutSeconds,
  passExpression,
  setPassExpression,
  watchdogEnabled,
  setWatchdogEnabled,
  selectedWatchdogId,
  setWatchdogNodeId,
  watchdogInitialDelaySeconds,
  setWatchdogInitialDelaySeconds,
  watchdogIntervalSeconds,
  setWatchdogIntervalSeconds,
  watchdogOnStall,
  setWatchdogOnStall,
  watchdogConfidenceThreshold,
  setWatchdogConfidenceThreshold,
}) => {
  const watchdogs = nodes.filter((n) => n.role === "watchdog" && n.type.startsWith("agent."));
  const allAgents = nodes.filter((n) => n.type.startsWith("agent."));

  return (
    <>
      <div className="space-y-1">
        <span className="block text-[11px] text-[#9aa4b4]">评测运行模式</span>
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#2a3242] bg-[#0e1218] p-0.5">
          {([["single", "单次运行"], ["multi", "多种子并发"]] as const).map(([m, title]) => (
            <button
              key={m}
              type="button"
              disabled={!paramsEditable}
              onClick={() => setSeedMode(m)}
              className={`rounded-md py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-55 ${
                seedMode === m ? "bg-[#263145] text-[#fbbf24]" : "text-[#8b94a3] hover:text-[#e6e8ec]"
              }`}
            >
              {title}
            </button>
          ))}
        </div>
      </div>

      {seedMode === "multi" && (
        <div className="rounded-lg border border-[#3a3220] bg-[#141310] p-2.5 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
              <span>种子数量 (0..N-1)</span>
              <input
                type="number"
                min={2}
                max={500}
                className={inputClass}
                value={seedCount}
                disabled={!paramsEditable}
                onChange={(e) => setSeedCount(e.target.value)}
              />
            </label>
            <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
              <span>并发进程数</span>
              <input
                type="number"
                min={1}
                max={32}
                className={inputClass}
                value={seedWorkers}
                disabled={!paramsEditable}
                onChange={(e) => setSeedWorkers(e.target.value)}
              />
            </label>
          </div>
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>指定种子列表（可选，填后覆盖数量）</span>
            <input
              className={`${inputClass} font-mono text-[11px]`}
              value={seedListText}
              disabled={!paramsEditable}
              placeholder="如 0, 7, 42, 108（通过 $SIMFLOW_SEED 注入）"
              onChange={(e) => setSeedListText(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
            <span>视频与关键帧渲染策略</span>
            <select
              className={selectClass}
              value={seedRenderMode}
              disabled={!paramsEditable}
              onChange={(e) => setSeedRenderMode(e.target.value as "anomalies_and_median" | "none" | "all")}
            >
              <option value="anomalies_and_median">智能省流：仅重跑最差/发散与中位数种子录屏</option>
              <option value="none">极速纯数值：全部关闭离屏渲染</option>
              <option value="all">全量渲染：每个种子均录制视频</option>
            </select>
          </label>
        </div>
      )}

      <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
        <span>仿真入口命令</span>
        <textarea
          rows={3}
          required
          disabled={!paramsEditable}
          className={`${inputClass} font-mono text-[11px] resize-y`}
          value={simCommand}
          onChange={(e) => setSimCommand(e.target.value)}
          placeholder='python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"'
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>主优化指标名</span>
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
            <option value="">自动推断（按指标名）</option>
            <option value="minimize">越小越好 (minimize)</option>
            <option value="maximize">越大越好 (maximize)</option>
          </select>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>超时上限 (秒)</span>
          <input
            type="number"
            min={1}
            className={inputClass}
            value={timeoutSeconds}
            disabled={!paramsEditable}
            placeholder="180"
            onChange={(e) => setTimeoutSeconds(e.target.value)}
          />
        </label>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>兜底通过条件</span>
          <input
            className={`${inputClass} font-mono text-[11px]`}
            value={passExpression}
            disabled={!paramsEditable}
            placeholder="优先下游门控"
            onChange={(e) => setPassExpression(e.target.value)}
          />
        </label>
      </div>

      <div className="rounded-lg border border-[#3a2630] bg-[#151115] p-2.5 space-y-2">
        <label className="inline-flex items-center gap-2 text-xs text-[#fda4af] font-medium cursor-pointer select-none">
          <input
            type="checkbox"
            checked={watchdogEnabled}
            disabled={!paramsEditable}
            onChange={(e) => setWatchdogEnabled(e.target.checked)}
            className="accent-[#fb7185]"
          />
          <span>启用运行期 AI 卡死 / 打转监察</span>
        </label>
        {watchdogEnabled && (
          <>
            <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
              <span>旁置监察员节点</span>
              <select
                className={selectClass}
                value={selectedWatchdogId}
                disabled={!paramsEditable}
                onChange={(e) => setWatchdogNodeId(e.target.value)}
              >
                <option value="">
                  {watchdogs[0]
                    ? `自动匹配画布监察员（${agentName(watchdogs[0])}）`
                    : "自动匹配（当前画布暂无监察员节点）"}
                </option>
                {allAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {agentName(a)} ({a.role})
                  </option>
                ))}
              </select>
            </label>
            {!selectedWatchdogId && watchdogs.length === 0 && (
              <p className="text-[10.5px] text-[#fbbf24] leading-snug">
                当前画布尚无「仿真监察员」节点，可从左侧组件面板拖入一个或上方手动指定 Agent。
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                <span>首次巡检 (秒)</span>
                <input
                  type="number"
                  min={1}
                  max={7200}
                  className={inputClass}
                  value={watchdogInitialDelaySeconds}
                  disabled={!paramsEditable}
                  placeholder="300"
                  onChange={(e) => setWatchdogInitialDelaySeconds(e.target.value)}
                />
              </label>
              <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                <span>复检间隔 (秒, 0=仅1次)</span>
                <input
                  type="number"
                  min={0}
                  max={7200}
                  className={inputClass}
                  value={watchdogIntervalSeconds}
                  disabled={!paramsEditable}
                  placeholder="300"
                  onChange={(e) => setWatchdogIntervalSeconds(e.target.value)}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                <span>异常处置策略</span>
                <select
                  className={selectClass}
                  value={watchdogOnStall}
                  disabled={!paramsEditable}
                  onChange={(e) => setWatchdogOnStall(e.target.value as "kill_and_feedback" | "warn_only")}
                >
                  <option value="kill_and_feedback">中止并回流架构师</option>
                  <option value="warn_only">仅在群聊告警</option>
                </select>
              </label>
              <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                <span>中止置信度阈值</span>
                <input
                  type="number"
                  min={0.1}
                  max={1}
                  step={0.05}
                  className={inputClass}
                  value={watchdogConfidenceThreshold}
                  disabled={!paramsEditable}
                  onChange={(e) => setWatchdogConfidenceThreshold(e.target.value)}
                />
              </label>
            </div>
          </>
        )}
      </div>
    </>
  );
};
