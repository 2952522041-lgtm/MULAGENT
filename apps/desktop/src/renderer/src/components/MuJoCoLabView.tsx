import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Award,
  Box,
  Check,
  CheckCircle2,
  Copy,
  FlaskConical,
  GitBranch,
  History,
  Terminal,
  Trash2,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import {
  ArtifactMediaGallery,
  artifactMediaUrl,
  ConvergenceChart,
  extractNumericThreshold,
  fmtNum,
  FULL_SHA_RE,
  parseJsonPaths,
  parseSeedBatch,
} from "./mujoco/LabWidgets";
import { SeedBatchInspector } from "./mujoco/SeedBatchInspector";

export const MuJoCoLabView: React.FC = () => {
  const history = useAppStore((s) => s.simHistory);
  const generation = useAppStore((s) => s.generation);
  const nodes = useAppStore((s) => s.nodes);
  const nodeRuntime = useAppStore((s) => s.nodeRuntime);
  const bestSimIterationId = useAppStore((s) => s.bestSimIterationId);
  const lastCandidateCheckout = useAppStore((s) => s.lastCandidateCheckout);
  const checkoutCandidate = useAppStore((s) => s.checkoutCandidate);
  const simLogs = useAppStore((s) => s.simLogs);
  const clearSimLogs = useAppStore((s) => s.clearSimLogs);
  const simLiveStatus = useAppStore((s) => s.simLiveStatus);
  const fetchSimLiveStatus = useAppStore((s) => s.fetchSimLiveStatus);
  const openMujocoViewer = useAppStore((s) => s.openMujocoViewer);
  const multipleGenerations = new Set(history.map((row) => row.generation)).size > 1;
  const conda = useAppStore((s) => s.selectedCondaEnv);

  const isSimRunning = nodes.some(
    (n) => n.type === "sim.mujoco" && ["thinking", "tooling"].includes(nodeRuntime[n.id]?.status ?? ""),
  );

  useEffect(() => {
    if (!isSimRunning) return;
    void fetchSimLiveStatus();
    const timer = setInterval(() => {
      void fetchSimLiveStatus();
    }, 2_000);
    return () => clearInterval(timer);
  }, [isSimRunning, fetchSimLiveStatus]);

  const parsedRows = useMemo(
    () =>
      history.map((row) => ({
        row,
        seedBatch: parseSeedBatch(row.manifest_json),
        plots: parseJsonPaths(row.plots_json),
        keyframes: parseJsonPaths(row.keyframes_json),
      })),
    [history],
  );

  const [selectedRowId, setSelectedRowId] = useState<string>("");
  const [checkingOut, setCheckingOut] = useState(false);
  const [launchingViewer, setLaunchingViewer] = useState(false);
  const [copiedSha, setCopiedSha] = useState(false);
  const [logFilter, setLogFilter] = useState<"all" | "stdout" | "stderr">("all");

  const defaultRowId =
    bestSimIterationId && parsedRows.some((item) => item.row.id === bestSimIterationId)
      ? bestSimIterationId
      : parsedRows.at(-1)?.row.id ?? "";

  const activeItem =
    parsedRows.find((item) => item.row.id === selectedRowId) ??
    parsedRows.find((item) => item.row.id === defaultRowId) ??
    parsedRows.at(-1);

  const bestItem = bestSimIterationId ? parsedRows.find((item) => item.row.id === bestSimIterationId) : undefined;
  const latestItem = parsedRows.at(-1);
  const passedCount = history.filter((r) => r.passed === 1).length;
  const activeShaValid = Boolean(activeItem && FULL_SHA_RE.test(activeItem.row.commit_sha));
  const isSelectedBest = Boolean(activeItem && bestSimIterationId && activeItem.row.id === bestSimIterationId);

  const gateNode = nodes.find((n) => n.type === "control.loop_gate");
  const simNode = nodes.find((n) => n.type === "sim.mujoco");
  const primaryMetricName = gateNode?.config.primaryMetric ?? simNode?.config.primaryMetric ?? "traj_rmse_m";
  const passExpression = gateNode?.config.passExpression ?? simNode?.config.passExpression;
  const passThreshold = extractNumericThreshold(passExpression, primaryMetricName);

  const chartRows = useMemo(
    () =>
      history
        .filter(
          (r) =>
            r.generation === generation &&
            r.primary_metric_name === primaryMetricName &&
            typeof r.primary_metric_value === "number" &&
            Number.isFinite(r.primary_metric_value),
        )
        .map((r) => ({
          id: r.id,
          iteration: r.iteration,
          attempt: r.attempt,
          value: r.primary_metric_value!,
          passed: r.passed,
        })),
    [history, generation, primaryMetricName],
  );

  const filteredLogs = useMemo(
    () => (logFilter === "all" ? simLogs : simLogs.filter((entry) => entry.stream === logFilter)),
    [simLogs, logFilter],
  );

  const handleCheckout = async () => {
    if (!activeItem || checkingOut) return;
    setCheckingOut(true);
    try {
      await checkoutCandidate(activeItem.row.id);
    } finally {
      setCheckingOut(false);
    }
  };

  const handleOpenViewer = async () => {
    if (launchingViewer) return;
    setLaunchingViewer(true);
    try {
      await openMujocoViewer(activeItem?.row.id);
    } finally {
      setLaunchingViewer(false);
    }
  };

  const handleCopySha = (sha: string) => {
    void navigator.clipboard?.writeText(sha).then(() => {
      setCopiedSha(true);
      setTimeout(() => setCopiedSha(false), 1400);
    });
  };

  return (
    <div className="h-full overflow-y-auto custom-scroll p-5 space-y-4 bg-[#0a0c10]">
      {/* Header */}
      <header className="pb-3.5 border-b border-[#1e2534] flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[#f59e0b]/12 border border-[#f59e0b]/25 text-[#fbbf24] flex items-center justify-center shrink-0">
            <FlaskConical className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#f4f7fc]">MuJoCo 仿真实验台</h2>
            <p className="text-[11px] text-[#7f8ba1] font-mono mt-0.5">
              {conda ? `Conda · ${conda}` : "项目默认 Python 环境"}
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={launchingViewer}
          onClick={() => void handleOpenViewer()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#2b3850] bg-[#131926] hover:bg-[#1a2335] hover:border-[#43587d] text-xs font-medium text-[#dbeafe] disabled:opacity-50 cursor-pointer transition-colors"
        >
          <Box className="w-3.5 h-3.5 text-[#7ea6ff]" />
          <span>{launchingViewer ? "启动中…" : "打开本地 3D Viewer"}</span>
        </button>
      </header>

      {/* Live Telemetry Banner */}
      {isSimRunning && simLiveStatus && (
        <section className="rounded-2xl border border-[#5a451f] bg-gradient-to-b from-[#1d180e] to-[#14110b] p-4 space-y-3 text-xs select-text shadow-lg">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="inline-flex items-center gap-2 font-semibold text-[#fcd34d]">
              <span className="w-2 h-2 rounded-full bg-[#fbbf24] animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.8)]" />
              仿真运行中 · 实时监看（Iter #{simLiveStatus.iteration ?? "-"}）
            </span>
            {simLiveStatus.heartbeat && (
              <div className="flex items-center gap-2 flex-wrap font-mono text-[11px] tabular-nums">
                <span className="px-2 py-0.5 rounded-md bg-black/35 border border-[#4a3b1b] text-[#fde68a]">
                  sim_time: {String(simLiveStatus.heartbeat.sim_time ?? "—")}s
                </span>
                <span className="px-2 py-0.5 rounded-md bg-black/35 border border-[#4a3b1b] text-[#e2e8f0]">
                  looping_ratio: {String(simLiveStatus.heartbeat.looping_ratio ?? "—")}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-black/35 border border-[#4a3b1b] text-[#e2e8f0]">
                  trend: {String(simLiveStatus.heartbeat.error_trend ?? "—")}
                </span>
              </div>
            )}
          </div>
          {simLiveStatus.livePreviewPath && (
            <img
              src={artifactMediaUrl(simLiveStatus.livePreviewPath, simLiveStatus.updatedAt)}
              alt="Live simulation preview"
              className="w-full max-h-60 rounded-xl border border-[#3d321c] bg-black object-contain"
            />
          )}
        </section>
      )}

      {/* Top KPI Summary Strip */}
      {history.length > 0 && (
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
          <div className="rounded-xl border border-[#1f3d32] bg-gradient-to-b from-[#10241d] to-[#0d1915] p-3 space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-[#7fc4a8]">
              <span>当前最优指标</span>
              <Award className="w-3.5 h-3.5 text-[#34d399]" />
            </div>
            <div className="text-base font-semibold font-mono text-[#6ee7b7]">
              {bestItem ? fmtNum(bestItem.row.primary_metric_value) : "—"}
            </div>
            <div className="text-[10.5px] font-mono text-[#6da38e]">
              {bestItem ? `G${bestItem.row.generation} · 轮次 ${bestItem.row.iteration}.${bestItem.row.attempt}` : primaryMetricName}
            </div>
          </div>

          <div className="rounded-xl border border-[#202838] bg-[#11151f] p-3 space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-[#7f8ba1]">
              <span>最新尝试指标</span>
              <Activity className="w-3.5 h-3.5 text-[#7ea6ff]" />
            </div>
            <div className="text-base font-semibold font-mono text-[#f4f7fc]">
              {latestItem ? fmtNum(latestItem.row.primary_metric_value) : "—"}
            </div>
            <div className="text-[10.5px] font-mono text-[#7f8ba1] truncate" title={primaryMetricName}>
              {primaryMetricName}
            </div>
          </div>

          <div className="rounded-xl border border-[#202838] bg-[#11151f] p-3 space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-[#7f8ba1]">
              <span>达标尝试</span>
              <CheckCircle2 className="w-3.5 h-3.5 text-[#34d399]" />
            </div>
            <div className="text-base font-semibold font-mono text-[#f4f7fc]">
              {passedCount}{" "}
              <span className="text-xs font-normal text-[#7f8ba1]">/ {history.length}</span>
            </div>
            <div className="text-[10.5px] text-[#7f8ba1]">
              通过率 {Math.round((passedCount / Math.max(1, history.length)) * 100)}%
            </div>
          </div>

          <div className="rounded-xl border border-[#202838] bg-[#11151f] p-3 space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-[#7f8ba1]">
              <span>当前批次</span>
              <History className="w-3.5 h-3.5 text-[#a78bfa]" />
            </div>
            <div className="text-base font-semibold font-mono text-[#f4f7fc]">G{generation}</div>
            <div className="text-[10.5px] text-[#7f8ba1]">
              目标阈值 {passThreshold !== null ? passThreshold : "按表达式判定"}
            </div>
          </div>
        </section>
      )}

      {/* Convergence Curve */}
      {chartRows.length > 0 && (
        <ConvergenceChart
          rows={chartRows}
          metricName={primaryMetricName}
          bestId={bestSimIterationId}
          selectedId={activeItem?.row.id ?? ""}
          threshold={passThreshold}
          onSelect={setSelectedRowId}
        />
      )}

      {history.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[#242e42] bg-[#0e121a]/60 py-14 flex flex-col items-center justify-center gap-2 text-center">
          <FlaskConical className="w-7 h-7 text-[#3b4760]" />
          <p className="text-xs font-medium text-[#9aa7bd]">暂无仿真实验记录</p>
          <p className="text-[11px] text-[#606d84] max-w-sm">
            启动工作流并运行 MuJoCo 仿真节点后，此处将实时展示收敛曲线、关键帧、回放视频与候选分支恢复入口。
          </p>
        </div>
      ) : (
        <>
          {/* Candidate Checkout Card */}
          {activeItem && (
            <section className="rounded-2xl border border-[#253147] bg-[#111622] p-4 space-y-3 select-text shadow-sm">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="space-y-1.5 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <span className="font-semibold text-[#f4f7fc]">候选版本恢复</span>
                    {isSelectedBest ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#113126] border border-[#257054] text-[#6ee7b7] text-[10.5px] font-medium">
                        ★ 当前最优尝试
                      </span>
                    ) : bestItem ? (
                      <button
                        type="button"
                        onClick={() => setSelectedRowId(bestItem.row.id)}
                        className="px-2 py-0.5 rounded-full bg-[#17233b] border border-[#2d4470] text-[#93c5fd] hover:bg-[#1e2e4d] text-[10.5px] cursor-pointer transition-colors"
                      >
                        切回最优（G{bestItem.row.generation} · {bestItem.row.iteration}.{bestItem.row.attempt}）
                      </button>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap text-[11px] font-mono tabular-nums text-[#9aa7bd]">
                    <span className="px-2 py-0.5 rounded-md bg-white/4 border border-white/6">
                      G{activeItem.row.generation} · {activeItem.row.iteration}.{activeItem.row.attempt}
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-white/4 border border-white/6">
                      {activeItem.row.primary_metric_name ?? "主指标"}:{" "}
                      <strong className="text-[#f4f7fc]">{fmtNum(activeItem.row.primary_metric_value)}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopySha(activeItem.row.commit_sha)}
                      title={`点击复制完整 SHA：${activeItem.row.commit_sha}`}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-white/4 hover:bg-white/8 border border-white/6 text-[#cbd5e1] cursor-pointer transition-colors"
                    >
                      <span>
                        SHA:{" "}
                        {FULL_SHA_RE.test(activeItem.row.commit_sha)
                          ? activeItem.row.commit_sha.slice(0, 10)
                          : activeItem.row.commit_sha}
                      </span>
                      {copiedSha ? (
                        <Check className="w-3 h-3 text-[#34d399]" />
                      ) : (
                        <Copy className="w-3 h-3 opacity-60" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!activeShaValid || checkingOut}
                  onClick={() => void handleCheckout()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-gradient-to-b from-[#6a95ff] to-[#4f7bf0] hover:from-[#79a0ff] hover:to-[#5b86f5] text-white shadow-[0_4px_14px_rgba(94,139,255,0.28),inset_0_1px_0_rgba(255,255,255,0.2)] disabled:opacity-40 cursor-pointer shrink-0 transition-all"
                >
                  <GitBranch className="w-3.5 h-3.5" />
                  <span>
                    {checkingOut
                      ? "正在创建候选分支…"
                      : isSelectedBest
                        ? "从最优结果创建候选分支"
                        : "从所选记录创建候选分支"}
                  </span>
                </button>
              </div>

              {!activeShaValid && (
                <p className="text-[11px] text-[#fcd34d]">
                  该历史记录仅保存了非固定引用（{activeItem.row.commit_sha || "空"}），无法精确恢复候选分支。
                </p>
              )}

              {lastCandidateCheckout?.ok && (
                <div className="rounded-xl border border-[#23634b] bg-[#0f241d] px-3.5 py-2.5 text-[11px] font-mono text-[#a7f3d0] space-y-1">
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#34d399] shrink-0" />
                    <span>已创建独立候选分支（原工作树未受影响）：{lastCandidateCheckout.branchName}</span>
                  </div>
                  <div className="text-[#86efac] truncate pl-5" title={lastCandidateCheckout.worktreePath}>
                    工作树目录：{lastCandidateCheckout.worktreePath}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Iteration History Table */}
          <div className="rounded-2xl border border-[#222b3d] bg-[#11151f] overflow-hidden shadow-sm">
            <div className="overflow-x-auto custom-scroll">
              <table className="w-full text-xs text-left border-collapse">
                <thead>
                  <tr className="bg-[#151b28] text-[#8894aa] border-b border-[#222b3d] text-[11px]">
                    {multipleGenerations && <th className="px-3.5 py-2.5 font-medium">批次</th>}
                    <th className="px-3.5 py-2.5 font-medium">轮次.尝试</th>
                    <th className="px-3.5 py-2.5 font-medium">提交 SHA</th>
                    <th className="px-3.5 py-2.5 font-medium">主指标 / 分布</th>
                    <th className="px-3.5 py-2.5 font-medium">判定</th>
                    <th className="px-3.5 py-2.5 font-medium">诊断摘要</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1c2333] tabular-nums">
                  {parsedRows.map(({ row, seedBatch }) => {
                    const isSelected = activeItem?.row.id === row.id;
                    const isBest = bestSimIterationId === row.id;
                    const verdictBadge =
                      row.runner_status === "stalled"
                        ? { text: "监察中止", cls: "bg-[#34161e] border-[#6e2939] text-[#fda4af]", dot: "#fb7185" }
                        : row.passed === 1
                          ? { text: "通过", cls: "bg-[#113025] border-[#256b52] text-[#6ee7b7]", dot: "#34d399" }
                          : row.passed === 0
                            ? { text: "未通过", cls: "bg-[#312510] border-[#6b511c] text-[#fcd34d]", dot: "#fbbf24" }
                            : { text: "报告无效", cls: "bg-[#222836] border-[#384359] text-[#9aa7bd]", dot: "#8894aa" };

                    return (
                      <tr
                        key={row.id}
                        onClick={() => setSelectedRowId(row.id)}
                        className={`cursor-pointer transition-colors ${
                          isSelected
                            ? "bg-[#172136] shadow-[inset_3px_0_0_#5e8bff]"
                            : "hover:bg-[#151b28]"
                        }`}
                      >
                        {multipleGenerations && (
                          <td className="px-3.5 py-2.5 font-mono text-[#8e9bb2]">G{row.generation}</td>
                        )}
                        <td className="px-3.5 py-2.5 font-mono whitespace-nowrap" title={row.commit_sha}>
                          <span className={isSelected ? "text-[#f4f7fc] font-semibold" : "text-[#dce4f2]"}>
                            {row.iteration}.{row.attempt}
                          </span>
                          {isBest && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded-md text-[10px] bg-[#113126] text-[#6ee7b7] border border-[#257054]">
                              ★ 最优
                            </span>
                          )}
                          {seedBatch && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded-md text-[10px] bg-[#2e230f] text-[#fcd34d] border border-[#61491b]">
                              ×{seedBatch.totalSeeds}
                            </span>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono whitespace-nowrap text-[#8894aa]" title={row.commit_sha}>
                          {FULL_SHA_RE.test(row.commit_sha) ? row.commit_sha.slice(0, 8) : row.commit_sha}
                        </td>
                        <td
                          className="px-3.5 py-2.5 font-mono whitespace-nowrap text-[#edf1f7]"
                          title={row.primary_metric_name ?? undefined}
                        >
                          {seedBatch ? (
                            <span>
                              {fmtNum(seedBatch.mean)}{" "}
                              <span className="text-[#7f8ba1]">(P95 {fmtNum(seedBatch.p95)})</span>
                            </span>
                          ) : (
                            fmtNum(row.primary_metric_value)
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10.5px] font-medium ${verdictBadge.cls}`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full" style={{ background: verdictBadge.dot }} />
                            <span>{verdictBadge.text}</span>
                            {seedBatch && (
                              <span className="font-mono opacity-80">
                                {seedBatch.passedSeeds}/{seedBatch.totalSeeds}
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 select-text text-[#b7c1d4] max-w-md">
                          {row.diagnostics || `${row.runner_status} · ${row.report_status}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {activeItem && !activeItem.seedBatch && (
            <ArtifactMediaGallery
              title={`轮次 ${activeItem.row.iteration}.${activeItem.row.attempt} 仿真媒体预览`}
              videoPath={activeItem.row.video_path}
              plots={activeItem.plots}
              keyframes={activeItem.keyframes}
            />
          )}

          {activeItem?.seedBatch && (
            <SeedBatchInspector
              key={activeItem.row.id}
              iterationLabel={`${activeItem.row.iteration}.${activeItem.row.attempt}`}
              batch={activeItem.seedBatch}
            />
          )}
        </>
      )}

      {/* Live Terminal Output Drawer */}
      <details
        open={simLogs.length > 0 && isSimRunning}
        className="rounded-2xl border border-[#202838] bg-[#0e1118] overflow-hidden text-xs"
      >
        <summary className="px-3.5 py-2.5 cursor-pointer select-none flex items-center justify-between gap-2 text-[#9aa7bd] hover:text-[#f4f7fc] bg-[#121621] transition-colors">
          <span className="inline-flex items-center gap-2 font-medium">
            <Terminal className="w-3.5 h-3.5 text-[#7ea6ff]" />
            <span className="tabular-nums">实时仿真 / 门禁终端输出 ({simLogs.length} 行)</span>
          </span>
          <div className="flex items-center gap-1.5" onClick={(e) => e.preventDefault()}>
            {simLogs.length > 0 && (
              <>
                <div className="inline-flex rounded-lg border border-[#232c3d] bg-[#0b0e14] p-0.5 text-[10.5px]">
                  {(
                    [
                      ["all", "全部"],
                      ["stdout", "stdout"],
                      ["stderr", "stderr"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLogFilter(key);
                      }}
                      className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                        logFilter === key ? "bg-[#1d2638] text-[#f4f7fc]" : "text-[#7f8ba1] hover:text-[#edf1f7]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    clearSimLogs();
                  }}
                  title="清空日志缓冲"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#1a2130] hover:bg-[#252f44] text-[10.5px] text-[#9aa7bd] hover:text-white cursor-pointer transition-colors"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>清空</span>
                </button>
              </>
            )}
          </div>
        </summary>
        <div className="p-3 max-h-60 overflow-y-auto custom-scroll bg-[#080a0f] border-t border-[#1c2333] font-mono text-[11px] leading-5 space-y-0.5 select-text">
          {filteredLogs.length === 0 ? (
            <div className="text-[#5a667c]">暂无实时日志输出。</div>
          ) : (
            filteredLogs.map((entry) => (
              <div key={entry.id} className={entry.stream === "stderr" ? "text-[#fda4af]" : "text-[#cbd5e1]"}>
                <span className="text-[#566278] mr-1.5">[{entry.source}]</span>
                {entry.text}
              </div>
            ))
          )}
        </div>
      </details>
    </div>
  );
};
