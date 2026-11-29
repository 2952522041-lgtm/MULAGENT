import React, { useEffect, useId, useState } from "react";
import { Film, Image as ImageIcon, LineChart, Maximize2, TrendingDown, X } from "lucide-react";
import type { SeedBatchSummary } from "@simflow/protocol";

export const FULL_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export function parseSeedBatch(manifestJson: string): SeedBatchSummary | null {
  try {
    const parsed = JSON.parse(manifestJson) as { seedBatch?: SeedBatchSummary };
    if (parsed?.seedBatch && Array.isArray(parsed.seedBatch.seeds)) {
      return parsed.seedBatch;
    }
  } catch {
    // Ignore malformed legacy manifests
  }
  return null;
}

export function fmtNum(val: number | null | undefined): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "—";
  return Number(val.toPrecision(5)).toString();
}

export function artifactMediaUrl(filePath: string, cacheBust?: number | null): string {
  const base = `simflow-artifact://local?path=${encodeURIComponent(filePath)}`;
  return cacheBust ? `${base}&t=${cacheBust}` : base;
}

export function parseJsonPaths(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function extractNumericThreshold(passExpression: string | undefined, primaryMetric: string): number | null {
  if (!passExpression || !primaryMetric) return null;
  const escaped = primaryMetric.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = passExpression.match(new RegExp(`${escaped}\\s*(?:<=|<|>=|>)\\s*(-?\\d+(?:\\.\\d+)?)`));
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export const ArtifactMediaGallery: React.FC<{
  title: string;
  videoPath?: string | null;
  plots: string[];
  keyframes: string[];
}> = ({ title, videoPath, plots, keyframes }) => {
  const [zoomImage, setZoomImage] = useState<string | null>(null);

  useEffect(() => {
    if (!zoomImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zoomImage]);

  if (!videoPath && plots.length === 0 && keyframes.length === 0) return null;

  return (
    <section className="rounded-2xl border border-[#222b3d] bg-[#11151f] p-4 space-y-3.5 select-text shadow-sm">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-xs font-semibold text-[#f4f7fc]">{title}</h3>
        <div className="flex items-center gap-2 text-[10.5px] text-[#7f8ba1] font-mono tabular-nums">
          {videoPath && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/4 border border-white/6">
              <Film className="w-3 h-3 text-[#f59e0b]" /> 1 视频
            </span>
          )}
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/4 border border-white/6">
            <LineChart className="w-3 h-3 text-[#7ea6ff]" /> {plots.length} 曲线图
          </span>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/4 border border-white/6">
            <ImageIcon className="w-3 h-3 text-[#34d399]" /> {keyframes.length} 关键帧
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {videoPath && (
          <div className="rounded-xl border border-[#202838] bg-[#0a0d13] p-2.5 space-y-2">
            <div className="flex items-center gap-1.5 text-[10.5px] font-mono text-[#9aa7bd] truncate" title={videoPath}>
              <Film className="w-3 h-3 text-[#f59e0b] shrink-0" />
              <span className="truncate">仿真回放 · {videoPath.split(/[/\\]/).at(-1)}</span>
            </div>
            <video
              controls
              preload="metadata"
              src={artifactMediaUrl(videoPath)}
              className="w-full max-h-64 rounded-lg bg-black object-contain"
            />
          </div>
        )}

        {plots.map((plotPath) => (
          <div key={plotPath} className="group rounded-xl border border-[#202838] bg-[#0a0d13] p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono text-[#9aa7bd]">
              <span className="inline-flex items-center gap-1.5 truncate" title={plotPath}>
                <LineChart className="w-3 h-3 text-[#7ea6ff] shrink-0" />
                <span className="truncate">曲线图 · {plotPath.split(/[/\\]/).at(-1)}</span>
              </span>
              <button
                type="button"
                onClick={() => setZoomImage(plotPath)}
                title="放大查看"
                className="p-1 rounded-md text-[#6e7b91] hover:text-[#edf1f7] hover:bg-white/8 transition-colors cursor-pointer shrink-0"
              >
                <Maximize2 className="w-3 h-3" />
              </button>
            </div>
            <div className="relative overflow-hidden rounded-lg bg-[#0d1118]">
              <img
                src={artifactMediaUrl(plotPath)}
                alt="Evaluation summary plot"
                onClick={() => setZoomImage(plotPath)}
                className="w-full max-h-64 rounded-lg object-contain cursor-zoom-in transition-transform duration-200 group-hover:scale-[1.01]"
              />
            </div>
          </div>
        ))}
      </div>

      {keyframes.length > 0 && (
        <div className="space-y-2">
          <div className="text-[11px] text-[#7f8ba1]">关键帧快照（点击查看大图）</div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {keyframes.slice(0, 4).map((kfPath) => (
              <button
                key={kfPath}
                type="button"
                onClick={() => setZoomImage(kfPath)}
                className="group rounded-xl border border-[#212a3b] bg-[#0a0d13] p-1.5 text-left hover:border-[#5e8bff] transition-all cursor-pointer space-y-1.5"
              >
                <div className="relative overflow-hidden rounded-lg bg-[#10141c]">
                  <img
                    src={artifactMediaUrl(kfPath)}
                    alt={kfPath.split(/[/\\]/).at(-1)}
                    className="w-full h-24 object-cover transition-transform duration-200 group-hover:scale-105"
                  />
                  <span className="absolute right-1.5 bottom-1.5 p-1 rounded-md bg-black/65 text-white opacity-0 group-hover:opacity-100 transition-opacity backdrop-blur-sm">
                    <Maximize2 className="w-3 h-3" />
                  </span>
                </div>
                <div className="text-[10px] font-mono text-[#9aa7bd] truncate px-0.5" title={kfPath}>
                  {kfPath.split(/[/\\]/).at(-1)}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {zoomImage && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setZoomImage(null)}
          className="simflow-panel-in fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-6 cursor-zoom-out"
        >
          <div className="max-w-5xl max-h-full space-y-2.5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-4 text-xs font-mono text-[#dce4f2]">
              <span className="truncate">{zoomImage}</span>
              <button
                type="button"
                onClick={() => setZoomImage(null)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#1a2232] hover:bg-[#243046] border border-[#2e3c56] text-[#edf1f7] cursor-pointer shrink-0 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
                <span>关闭 (Esc)</span>
              </button>
            </div>
            <img
              src={artifactMediaUrl(zoomImage)}
              alt="Zoomed artifact"
              className="max-w-full max-h-[82vh] rounded-xl border border-[#2e3a52] bg-[#0a0c10] object-contain shadow-2xl"
            />
          </div>
        </div>
      )}
    </section>
  );
};

export const ConvergenceChart: React.FC<{
  rows: Array<{ id: string; iteration: number; attempt: number; value: number; passed: number | null }>;
  metricName: string;
  bestId: string | null;
  selectedId: string;
  threshold: number | null;
  onSelect: (id: string) => void;
}> = ({ rows, metricName, bestId, selectedId, threshold, onSelect }) => {
  const gradId = useId();
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  if (rows.length === 0) return null;

  const width = 580;
  const height = 160;
  const padL = 54;
  const padR = 20;
  const padT = 18;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const values = rows.map((r) => r.value);
  if (threshold !== null) values.push(threshold);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = Math.max(rawMax - rawMin, Math.abs(rawMax) * 0.1, 1e-6);
  const yMin = rawMin - span * 0.14;
  const yMax = rawMax + span * 0.14;
  const yMid = (yMin + yMax) / 2;

  const toX = (idx: number) =>
    rows.length === 1 ? padL + plotW / 2 : padL + (idx / (rows.length - 1)) * plotW;
  const toY = (val: number) => padT + ((yMax - val) / (yMax - yMin)) * plotH;

  const points = rows.map((r, idx) => ({ ...r, x: toX(idx), y: toY(r.value) }));
  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath =
    points.length > 1
      ? `${linePath} L ${points.at(-1)!.x.toFixed(1)} ${(height - padB).toFixed(1)} L ${points[0]!.x.toFixed(1)} ${(height - padB).toFixed(1)} Z`
      : "";

  const activePoint =
    points.find((p) => p.id === hoveredId) ??
    points.find((p) => p.id === selectedId) ??
    points.at(-1);

  return (
    <section className="rounded-2xl border border-[#222b3d] bg-[#11151f] p-4 space-y-2.5 shadow-sm">
      <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
        <div className="flex items-center gap-2">
          <TrendingDown className="w-3.5 h-3.5 text-[#7ea6ff]" />
          <span className="font-semibold text-[#f4f7fc]">
            跨轮指标收敛曲线 · <span className="font-mono text-[#93c5fd]">{metricName}</span>
          </span>
        </div>

        <div className="flex items-center gap-3 text-[10.5px] font-mono tabular-nums">
          {activePoint && (
            <span className="px-2 py-0.5 rounded-md bg-[#182236] border border-[#2c4066] text-[#dbeafe]">
              {activePoint.iteration}.{activePoint.attempt}: <strong>{fmtNum(activePoint.value)}</strong>
            </span>
          )}
          {threshold !== null && (
            <span className="inline-flex items-center gap-1.5 text-[#34d399]">
              <span className="w-3 border-t border-dashed border-[#34d399]" />
              目标 {threshold}
            </span>
          )}
          <span className="hidden sm:inline-flex items-center gap-1 text-[#9aa7bd]">
            <span className="w-2 h-2 rounded-full bg-[#34d399]" /> 最优
          </span>
        </div>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-40 overflow-visible">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#5e8bff" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#5e8bff" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {/* Horizontal Gridlines & Y Ticks */}
        {[yMax, yMid, yMin].map((tick, idx) => {
          const y = toY(tick);
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke="#1f2737"
                strokeWidth="1"
                strokeDasharray={idx === 2 ? undefined : "3 3"}
              />
              <text
                x={padL - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="#738099"
                fontSize="9.5"
                fontFamily="monospace"
              >
                {fmtNum(tick)}
              </text>
            </g>
          );
        })}

        {/* Y Axis Spine */}
        <line x1={padL} y1={padT} x2={padL} y2={height - padB} stroke="#263147" strokeWidth="1" />

        {/* Target Threshold Line */}
        {threshold !== null && (
          <line
            x1={padL}
            y1={toY(threshold)}
            x2={width - padR}
            y2={toY(threshold)}
            stroke="#34d399"
            strokeWidth="1.25"
            strokeDasharray="5 4"
            strokeOpacity="0.85"
          />
        )}

        {/* Gradient Area Fill & Trend Curve */}
        {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {points.length > 1 && (
          <path
            d={linePath}
            fill="none"
            stroke="#5e8bff"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {/* Data Points */}
        {points.map((p) => {
          const isBest = p.id === bestId;
          const isSel = p.id === selectedId;
          const isHover = p.id === hoveredId;
          const fill = isBest ? "#34d399" : p.passed === 1 ? "#60a5fa" : "#fbbf24";
          return (
            <g
              key={p.id}
              onClick={() => onSelect(p.id)}
              onMouseEnter={() => setHoveredId(p.id)}
              onMouseLeave={() => setHoveredId(null)}
              className="cursor-pointer"
            >
              {(isSel || isBest || isHover) && (
                <circle cx={p.x} cy={p.y} r={isSel ? 10 : 8.5} fill={fill} fillOpacity="0.18" />
              )}
              <circle
                cx={p.x}
                cy={p.y}
                r={isSel ? 5.2 : isBest ? 4.8 : isHover ? 4.5 : 3.6}
                fill={fill}
                stroke={isSel ? "#ffffff" : "#0b0e14"}
                strokeWidth={isSel ? 2 : 1.4}
              >
                <title>{`${p.iteration}.${p.attempt} · ${metricName}=${fmtNum(p.value)}${isBest ? " ★最优" : ""}`}</title>
              </circle>
              <text
                x={p.x}
                y={height - 8}
                textAnchor="middle"
                fill={isSel || isHover ? "#edf1f7" : "#738099"}
                fontSize="9.5"
                fontWeight={isSel ? 600 : 400}
                fontFamily="monospace"
              >
                {p.iteration}.{p.attempt}
              </text>
            </g>
          );
        })}
      </svg>
    </section>
  );
};
