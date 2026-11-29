import React, { memo, useMemo } from "react";
import { CheckCircle2, Radar, Terminal } from "lucide-react";
import { MAX_WORKFLOW_ITERATIONS, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../store/useAppStore";
import { getNodeTemplate } from "./nodeCatalog";
import { AgentCliFields } from "./AgentCliFields";

const selectClass =
  "simflow-select nodrag nopan nowheel min-w-0 w-full rounded-lg border border-[#252e40] bg-[#0c0f16] px-2.5 py-1 text-[11px] text-[#edf1f7] cursor-pointer hover:border-[#3c4a66] focus:border-[#5e8bff] focus:outline-none disabled:opacity-55 transition-colors";

const RouterBranchesPreview = memo(({ nodeId }: { nodeId: string }) => {
  const edges = useAppStore((s) => s.edges);
  const nodes = useAppStore((s) => s.nodes);
  const branches = useMemo(() => {
    const out = edges.filter((e) => e.source === nodeId);
    const conditioned = out.filter((e) => Boolean(e.condition?.trim()));
    const fallbacks = out.filter((e) => !e.condition?.trim());
    return [...conditioned, ...fallbacks].map((edge) => ({
      id: edge.id,
      isElse: !edge.condition?.trim(),
      condition: edge.condition?.trim() || "默认分支",
      targetLabel: nodes.find((n) => n.id === edge.target)?.label ?? edge.target,
    }));
  }, [edges, nodes, nodeId]);

  if (branches.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-[#273145] bg-[#0c0f16]/80 px-2.5 py-2 text-[10.5px] text-[#6d798f]">
        连线到下游节点并配置条件表达式即可启用分流
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {branches.slice(0, 3).map((b) => (
        <div
          key={b.id}
          className="rounded-lg bg-[#0c0f16]/90 border border-[#1f2737] px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-[10.5px]"
          title={`${b.isElse ? "ELSE" : `IF ${b.condition}`} → ${b.targetLabel}`}
        >
          <span className={`font-mono truncate ${b.isElse ? "text-[#8894aa]" : "text-[#a5b4fc]"}`}>
            <strong className="mr-1 font-semibold">{b.isElse ? "ELSE" : "IF"}</strong>
            {b.isElse ? "未命中回退" : b.condition}
          </span>
          <span className="shrink-0 text-[#cbd5e1] max-w-[84px] truncate">→ {b.targetLabel}</span>
        </div>
      ))}
      {branches.length > 3 && (
        <div className="text-[10px] text-[#7f8ba1] px-1">还有 {branches.length - 3} 条出口分支…</div>
      )}
    </div>
  );
});

export function NodeCardDetails({ spec, statusKey }: { spec: WorkflowNodeSpec; statusKey: string }) {
  const condaEnvs = useAppStore((s) => s.condaEnvs);
  const setCondaEnv = useAppStore((s) => s.setCondaEnv);
  const configuredEnv = useAppStore((s) => s.selectedCondaEnv);
  const meta = getNodeTemplate(spec);
  const isAgent = spec.type.startsWith("agent.");

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <>
      {isAgent && (
        <div className="mt-3 space-y-2">
          <AgentCliFields node={spec} className="space-y-1.5" fieldClass={selectClass} />

          {(spec.role === "reviewer" || spec.config.reuseSession === false || spec.config.timeoutSeconds) && (
            <div className="flex flex-wrap gap-1">
              {spec.role === "reviewer" && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#0c0f16] border border-[#1f2737] text-[10px] text-[#9aa7bd] font-mono tabular-nums">
                  打回上限 {spec.config.maxReviewRetries ?? 2} 次
                </span>
              )}
              {spec.config.reuseSession === false && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#0c0f16] border border-[#1f2737] text-[10px] text-[#9aa7bd]">
                  每轮新会话
                </span>
              )}
              {spec.config.timeoutSeconds && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#0c0f16] border border-[#1f2737] text-[10px] text-[#9aa7bd] font-mono tabular-nums">
                  群聊提醒 {spec.config.timeoutSeconds}s
                </span>
              )}
            </div>
          )}

          <div
            className="rounded-xl bg-[#0c0f16]/80 border border-white/6 px-2.5 py-2 text-[11px] leading-relaxed text-[#9aa7bd] line-clamp-2"
            title={spec.config.instructions || meta.defaultInstructionsHint}
          >
            {spec.config.instructions || (
              <span className="text-[#626e84] italic">{meta.defaultInstructionsHint}</span>
            )}
          </div>
        </div>
      )}

      {spec.type === "check.shell" && (
        <div className="mt-3 space-y-2">
          <label
            className="block text-[10px] text-[#7f8ba1] nodrag nopan nowheel"
            onPointerDown={stop}
            onClick={stop}
          >
            <span className="block mb-1">执行环境 (Conda 可选)</span>
            <select
              aria-label="Conda 环境"
              className={selectClass}
              value={spec.config.condaEnv ?? ""}
              onChange={(e) => void setCondaEnv(spec.id, e.target.value)}
            >
              <option value="">默认 Shell / 项目环境</option>
              {Array.from(new Set([configuredEnv, ...condaEnvs].filter(Boolean))).map((env) => (
                <option key={env}>{env}</option>
              ))}
            </select>
          </label>

          <div
            className="rounded-xl bg-[#0b0e15] border border-[#1e293b] px-2.5 py-2 flex items-start gap-2"
            title={spec.config.checkCommand || "pytest -q"}
          >
            <Terminal className="w-3.5 h-3.5 text-[#38bdf8] shrink-0 mt-0.5" />
            <code className="text-[10.5px] font-mono text-[#cfe0f5] leading-snug line-clamp-2 break-all">
              {spec.config.checkCommand || "pytest -q"}
            </code>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">失败策略</div>
              <div className="text-[10.5px] text-[#dce4f2] truncate mt-0.5">
                {spec.config.failMode === "hard_fail" ? "直接失败" : "打回/路由"}
              </div>
            </div>
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">超时上限</div>
              <div className="text-[10.5px] font-mono tabular-nums text-[#dce4f2] mt-0.5">
                {spec.config.timeoutSeconds ?? 120}s
              </div>
            </div>
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">打回上限</div>
              <div className="text-[10.5px] font-mono tabular-nums text-[#dce4f2] mt-0.5">
                {spec.config.maxReviewRetries ?? 2} 次
              </div>
            </div>
          </div>
        </div>
      )}

      {spec.type === "sim.mujoco" && (
        <div className="mt-3 space-y-2">
          <label
            className="block text-[10px] text-[#7f8ba1] nodrag nopan nowheel"
            onPointerDown={stop}
            onClick={stop}
          >
            <span className="block mb-1">Conda 环境</span>
            <select
              aria-label="Conda 环境"
              className={selectClass}
              value={spec.config.condaEnv ?? ""}
              onChange={(e) => void setCondaEnv(spec.id, e.target.value)}
            >
              <option value="">项目默认</option>
              {Array.from(new Set([configuredEnv, ...condaEnvs].filter(Boolean))).map((env) => (
                <option key={env}>{env}</option>
              ))}
            </select>
          </label>

          <div
            className="rounded-xl bg-[#0b0e15] border border-white/7 px-2.5 py-2 flex items-start gap-2"
            title={spec.config.simCommand || 'python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"'}
          >
            <Terminal className="w-3.5 h-3.5 text-[#f59e0b] shrink-0 mt-0.5" />
            <code className="text-[10.5px] font-mono text-[#d0d8e6] leading-snug line-clamp-2 break-all">
              {spec.config.simCommand || 'python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"'}
            </code>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2.5 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">主指标</div>
              <div className="text-[11px] font-mono text-[#edf1f7] truncate mt-0.5">
                {spec.config.primaryMetric || "由门控指定"}
              </div>
            </div>
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2.5 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">
                {spec.config.seedMode === "multi" ? "并发 / 单超时" : "超时上限"}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-[#edf1f7] mt-0.5">
                {spec.config.seedMode === "multi"
                  ? `${spec.config.seedWorkers ?? 4} 核 · ${spec.config.timeoutSeconds ?? 180}s`
                  : `${spec.config.timeoutSeconds ?? 180}s`}
              </div>
            </div>
          </div>

          {spec.config.seedMode === "multi" && (
            <div className="rounded-lg bg-[#1c170d] border border-[#473717] px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-[10px]">
              <span className="font-mono text-[#fcd34d] truncate">
                {spec.config.seedList?.length
                  ? `Seeds: [${spec.config.seedList.slice(0, 4).join(", ")}${spec.config.seedList.length > 4 ? ", …" : ""}]`
                  : `Seeds: 0..${(spec.config.seedCount ?? 10) - 1} (${spec.config.seedCount ?? 10} 个)`}
              </span>
              <span className="text-[#a8956a] shrink-0">
                {spec.config.seedRenderMode === "none"
                  ? "纯数值"
                  : spec.config.seedRenderMode === "all"
                    ? "全量录屏"
                    : "异常+中位"}
              </span>
            </div>
          )}

          {spec.config.passExpression && (
            <div
              className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2.5 py-1.5 text-[10px] font-mono text-[#fcd34d] truncate"
              title={spec.config.passExpression}
            >
              条件: {spec.config.passExpression}
            </div>
          )}

          <div className="rounded-lg bg-[#1d1218] border border-[#452330] px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-[10.5px]">
            <span className="inline-flex items-center gap-1.5 text-[#fda4af]">
              <Radar className="w-3 h-3 shrink-0" />
              <span>
                {spec.config.watchdogEnabled === false
                  ? "AI 监察已关闭"
                  : `AI 监察 ${spec.config.watchdogInitialDelaySeconds ?? 300}s 起`}
              </span>
            </span>
            {spec.config.watchdogEnabled !== false && (
              <span className="text-[#9e818c] shrink-0">
                {spec.config.watchdogOnStall === "warn_only" ? "仅告警" : "自动回流"}
              </span>
            )}
          </div>
        </div>
      )}

      {spec.type === "control.human_gate" && (
        <div className="mt-3 space-y-2">
          <div
            className="rounded-xl bg-[#0c0f16]/85 border border-[#32233b] px-2.5 py-2 text-[11px] leading-relaxed text-[#dce4f2] line-clamp-2"
            title={spec.config.approvalPrompt || "请核对上游产出与改动，填写批注后决定是否放行。"}
          >
            {spec.config.approvalPrompt || "请核对上游产出与改动，填写批注后决定是否放行。"}
          </div>

          {spec.config.checklist && spec.config.checklist.length > 0 && (
            <div className="space-y-1">
              {spec.config.checklist.slice(0, 3).map((item, idx) => (
                <div key={`${idx}-${item}`} className="flex items-center gap-1.5 text-[10.5px] text-[#a5b2c7]">
                  <CheckCircle2 className="w-3 h-3 text-[#f472b6] shrink-0" />
                  <span className="truncate">{item}</span>
                </div>
              ))}
              {spec.config.checklist.length > 3 && (
                <div className="text-[10px] text-[#7f8ba1] pl-4">
                  另有 {spec.config.checklist.length - 3} 项核对要点…
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-1">
            <span className="px-2 py-0.5 rounded-md bg-[#0c0f16] border border-white/8 text-[10px] text-[#9aa7bd]">
              {spec.config.allowReject === false ? "仅放行 / 中止" : "放行 / 打回 / 中止"}
            </span>
            {statusKey === "waiting_approval" && (
              <span className="px-2 py-0.5 rounded-md bg-[#2e220f] border border-[#7c5f1f] text-[10px] text-[#fcd34d] font-medium">
                请在顶部审批条处理
              </span>
            )}
          </div>
        </div>
      )}

      {spec.type === "control.router" && (
        <div className="mt-3 space-y-2">
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2.5 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">匹配模式</div>
              <div className="text-[10.5px] text-[#dce4f2] mt-0.5">
                {spec.config.routingMode === "all_matches" ? "全部命中" : "首个命中"}
              </div>
            </div>
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2.5 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">无匹配处理</div>
              <div className="text-[10.5px] text-[#dce4f2] mt-0.5">
                {spec.config.unmatchedBehavior === "complete" ? "直接结束" : "暂停报错"}
              </div>
            </div>
          </div>
          <RouterBranchesPreview nodeId={spec.id} />
        </div>
      )}

      {spec.type === "control.join" && (
        <div className="mt-3 rounded-xl bg-[#0c0f16]/85 border border-[#1d3240] px-2.5 py-2 flex items-center justify-between text-[11px]">
          <span className="text-[#8894aa]">汇合策略</span>
          <span className="font-mono text-[#67e8f9]">
            {spec.config.joinStrategy === "any" ? "任一到达 (any)" : "全部到达 (all)"}
          </span>
        </div>
      )}

      {spec.type === "control.loop_gate" && (
        <div className="mt-3 space-y-2">
          <div
            className="rounded-xl bg-[#0b0e15] border border-[#2c2a20] px-2.5 py-2"
            title={spec.config.passExpression || "所有检查通过"}
          >
            <div className="text-[9.5px] text-[#7f8ba1] mb-0.5">通过条件 (AST)</div>
            <code className="block text-[10.5px] font-mono text-[#fcd34d] leading-snug line-clamp-2 break-all">
              {spec.config.passExpression || "所有检查项通过即放行"}
            </code>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5 min-w-0">
              <div className="text-[9.5px] text-[#6d798f]">主指标</div>
              <div
                className="text-[10.5px] font-mono text-[#edf1f7] truncate mt-0.5"
                title={spec.config.primaryMetric || "traj_rmse_m"}
              >
                {spec.config.primaryMetric || "traj_rmse_m"}
              </div>
            </div>
            <div className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5">
              <div className="text-[9.5px] text-[#6d798f]">最大轮次</div>
              <div className="text-[10.5px] font-mono tabular-nums text-[#edf1f7] mt-0.5">
                {spec.config.maxIterations ?? MAX_WORKFLOW_ITERATIONS} 轮
              </div>
            </div>
            <div
              className="rounded-lg bg-[#0c0f16]/85 border border-white/6 px-2 py-1.5"
              title={`连续 ${spec.config.patience ?? 2} 轮改善低于 ${Math.round((spec.config.minImprovementRatio ?? 0.02) * 1000) / 10}% 时早停`}
            >
              <div className="text-[9.5px] text-[#6d798f]">早停耐心</div>
              <div className="text-[10.5px] font-mono tabular-nums text-[#edf1f7] mt-0.5">
                {spec.config.patience ?? 2} · {Math.round((spec.config.minImprovementRatio ?? 0.02) * 100)}%
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
