import React, { useState } from "react";
import { Cpu } from "lucide-react";
import type { SeedBatchSummary, SeedRunRecord } from "@simflow/protocol";
import { ArtifactMediaGallery, fmtNum } from "./LabWidgets";

export const SeedBatchInspector: React.FC<{
  iterationLabel: string;
  batch: SeedBatchSummary;
}> = ({ iterationLabel, batch }) => {
  const defaultSeed = batch.worstSeed ?? batch.seeds[0]?.seed ?? null;
  const [activeSeed, setActiveSeed] = useState<number | null>(defaultSeed);

  const selectedRecord: SeedRunRecord | undefined =
    batch.seeds.find((s) => s.seed === activeSeed) ??
    batch.seeds.find((s) => s.seed === defaultSeed) ??
    batch.seeds[0];

  const passPct = Math.round(batch.passRate * 100);

  return (
    <section className="rounded-2xl border border-[#232d40] bg-[#11151f] p-4 space-y-4 select-text shadow-sm">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-lg bg-[#f59e0b]/12 border border-[#f59e0b]/25 text-[#fbbf24] flex items-center justify-center shrink-0">
            <Cpu className="w-3.5 h-3.5" />
          </div>
          <div>
            <h3 className="text-xs font-semibold text-[#f4f7fc]">
              多种子并发分布 · 轮次 {iterationLabel}
            </h3>
            <p className="text-[11px] text-[#7f8ba1] mt-0.5 tabular-nums">
              共 {batch.totalSeeds} 个确定性种子（{batch.workers} 进程并发），点击任意方块查看独立指标与异常日志
            </p>
          </div>
        </div>
        <span className="px-2.5 py-1 rounded-lg bg-[#161d2b] border border-[#28344c] text-[11px] font-mono text-[#dbeafe]">
          主指标: {batch.primaryMetric}
        </span>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 text-xs tabular-nums">
        <div className="rounded-xl border border-[#1f2839] bg-[#0c1018] p-3 space-y-1.5">
          <div className="text-[10.5px] text-[#7f8ba1]">种子通过率</div>
          <div className="text-base font-semibold font-mono text-[#34d399]">
            {passPct}%{" "}
            <span className="text-[11px] font-normal text-[#8e9bb2]">
              ({batch.passedSeeds}/{batch.totalSeeds})
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-[#1a2233] overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#10b981] to-[#34d399]"
              style={{ width: `${Math.min(100, Math.max(0, passPct))}%` }}
            />
          </div>
          <div className="text-[10px] text-[#7f8ba1]">
            物理发散:{" "}
            <span className={batch.explodedSeeds > 0 ? "text-[#fb7185] font-medium" : "text-[#9aa7bd]"}>
              {batch.explodedSeeds}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-[#1f2839] bg-[#0c1018] p-3 space-y-1">
          <div className="text-[10.5px] text-[#7f8ba1]">均值 ± 标准差</div>
          <div className="text-base font-semibold font-mono text-[#f4f7fc]">
            {fmtNum(batch.mean)} <span className="text-xs font-normal text-[#7f8ba1]">± {fmtNum(batch.std)}</span>
          </div>
          <div className="text-[10px] text-[#7f8ba1] pt-1">有效样本: {batch.completedSeeds}</div>
        </div>

        <div className="rounded-xl border border-[#1f2839] bg-[#0c1018] p-3 space-y-1">
          <div className="text-[10.5px] text-[#7f8ba1]">中位数 / P95</div>
          <div className="text-base font-semibold font-mono text-[#fbbf24]">
            {fmtNum(batch.median)}{" "}
            <span className="text-xs font-normal text-[#8e9bb2]">/ {fmtNum(batch.p95)}</span>
          </div>
          <div className="text-[10px] text-[#7f8ba1] pt-1">
            中位代表: {batch.medianSeed !== null ? `Seed #${batch.medianSeed}` : "—"}
          </div>
        </div>

        <div className="rounded-xl border border-[#1f2839] bg-[#0c1018] p-3 space-y-1">
          <div className="text-[10.5px] text-[#7f8ba1]">极值区间 (Min / Max)</div>
          <div className="text-base font-semibold font-mono text-[#f4f7fc]">
            {fmtNum(batch.min)} <span className="text-xs font-normal text-[#7f8ba1]">~ {fmtNum(batch.max)}</span>
          </div>
          <div className="text-[10px] text-[#fda4af] pt-1">
            最差种子: {batch.worstSeed !== null ? `Seed #${batch.worstSeed}` : "—"}
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between text-[11px] text-[#8894aa]">
          <span className="font-medium">种子矩阵</span>
          <div className="flex items-center gap-3 text-[10.5px]">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded bg-[#143a2d] border border-[#2ea077]" /> 通过
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded bg-[#3b2c12] border border-[#d99b26]" /> 未达标
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded bg-[#3d1720] border border-[#e15b70]" /> 发散/异常
            </span>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {batch.seeds.map((item) => {
            const isSelected = selectedRecord?.seed === item.seed;
            const isWorst = batch.worstSeed === item.seed;
            const isMedian = batch.medianSeed === item.seed;
            const tone = item.exploded
              ? "bg-[#34161e] border-[#a83e4f] text-[#fecdd3]"
              : item.passed
                ? "bg-[#113025] border-[#267357] text-[#a7f3d0]"
                : "bg-[#312510] border-[#8c6b24] text-[#fde68a]";
            return (
              <button
                key={item.seed}
                type="button"
                onClick={() => setActiveSeed(item.seed)}
                title={`Seed #${item.seed} · ${item.exploded ? "物理发散" : item.passed ? "通过" : "未达标"} · ${batch.primaryMetric}=${fmtNum(item.primaryMetricValue)}`}
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums flex items-center gap-1.5 transition-all cursor-pointer ${tone} ${
                  isSelected
                    ? "ring-2 ring-[#5e8bff] ring-offset-1 ring-offset-[#11151f] brightness-110"
                    : "hover:brightness-115"
                }`}
              >
                <span>#{item.seed}</span>
                {isWorst && <span className="text-[9.5px] px-1 rounded bg-black/40 text-[#fda4af]">最差</span>}
                {!isWorst && isMedian && (
                  <span className="text-[9.5px] px-1 rounded bg-black/40 text-[#93c5fd]">中位</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {selectedRecord && (
        <div className="rounded-xl border border-[#232d40] bg-[#0c1018] p-3.5 space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="font-mono font-semibold text-[#f4f7fc]">Seed #{selectedRecord.seed}</span>
              <span
                className={`px-2 py-0.5 rounded-full border text-[10.5px] font-medium ${
                  selectedRecord.exploded
                    ? "bg-[#34161e] border-[#6e2939] text-[#fda4af]"
                    : selectedRecord.passed
                      ? "bg-[#112f24] border-[#24694f] text-[#6ee7b7]"
                      : "bg-[#312510] border-[#6b511c] text-[#fcd34d]"
                }`}
              >
                {selectedRecord.exploded ? "物理发散 / 报错" : selectedRecord.passed ? "通过" : "未达标"}
              </span>
              {selectedRecord.durationSec !== undefined && (
                <span className="text-[11px] font-mono tabular-nums text-[#7f8ba1]">
                  {selectedRecord.durationSec}s
                </span>
              )}
            </div>
            <span className="font-mono text-[11px] tabular-nums text-[#9aa7bd]">
              {batch.primaryMetric}:{" "}
              <strong className="text-[#f4f7fc]">{fmtNum(selectedRecord.primaryMetricValue)}</strong>
            </span>
          </div>

          {Object.keys(selectedRecord.metrics).length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
              {Object.entries(selectedRecord.metrics).map(([k, v]) => (
                <div
                  key={k}
                  className="rounded-lg bg-[#131824] border border-[#1f2737] px-2.5 py-1.5 flex items-center justify-between gap-2"
                >
                  <span className="text-[10.5px] font-mono text-[#8894aa] truncate" title={k}>
                    {k}
                  </span>
                  <span className="text-[11px] font-mono tabular-nums text-[#edf1f7] shrink-0">{fmtNum(v)}</span>
                </div>
              ))}
            </div>
          )}

          {(selectedRecord.diagnostics || selectedRecord.stderrTail) && (
            <pre className="rounded-lg bg-[#090b10] border border-[#1d2433] p-2.5 text-[11px] font-mono text-[#cbd5e1] whitespace-pre-wrap max-h-36 overflow-y-auto custom-scroll">
              {[selectedRecord.diagnostics, selectedRecord.stderrTail].filter(Boolean).join("\n")}
            </pre>
          )}

          {(selectedRecord.video || selectedRecord.plots.length > 0 || selectedRecord.keyframes.length > 0) && (
            <ArtifactMediaGallery
              title={`Seed #${selectedRecord.seed} 仿真媒体预览`}
              videoPath={selectedRecord.video}
              plots={selectedRecord.plots}
              keyframes={selectedRecord.keyframes}
            />
          )}
        </div>
      )}
    </section>
  );
};
