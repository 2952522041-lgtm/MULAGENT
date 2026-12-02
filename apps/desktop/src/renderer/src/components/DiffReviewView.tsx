import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileDiff,
  GitBranch,
  GitMerge,
  Loader2,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type { DaemonMergeResult, DaemonRunDiffResult } from "@simflow/daemon";
import { useAppStore } from "../store/useAppStore";
import { FULL_SHA_RE } from "./mujoco/LabWidgets";

interface DiffLine {
  kind: "hunk" | "add" | "del" | "ctx" | "meta";
  oldNum?: number;
  newNum?: number;
  text: string;
}

interface ParsedDiffFile {
  id: string;
  filePath: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
  raw: string;
}

function parseUnifiedDiff(patch: string): ParsedDiffFile[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split(/\r?\n/);
  if (rawLines.at(-1) === "") rawLines.pop();
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (filePath: string) => {
    const entry: ParsedDiffFile = {
      id: `${files.length}-${filePath}`,
      filePath,
      additions: 0,
      deletions: 0,
      lines: [],
      raw: "",
    };
    files.push(entry);
    current = entry;
    return entry;
  };

  const chunkStartLines = new Map<ParsedDiffFile, string[]>();

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const filePath = m?.[2] ?? line.replace("diff --git ", "");
      const file = ensureFile(filePath);
      chunkStartLines.set(file, [line]);
      continue;
    }

    if (!current) {
      const file = ensureFile("Patch");
      chunkStartLines.set(file, []);
    }

    chunkStartLines.get(current!)?.push(line);

    if (
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("old mode") ||
      line.startsWith("new mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename from") ||
      line.startsWith("rename to") ||
      line.startsWith("Binary files")
    ) {
      if (line.startsWith("+++ b/") && current!.filePath === "Patch") {
        current!.filePath = line.slice(6);
      }
      if (line.startsWith("Binary files") || line.startsWith("rename ")) {
        current!.lines.push({ kind: "meta", text: line });
      }
      continue;
    }

    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      current!.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (line.startsWith("+")) {
      current!.additions += 1;
      current!.lines.push({ kind: "add", newNum: newLine++, text: line.slice(1) });
      continue;
    }

    if (line.startsWith("-")) {
      current!.deletions += 1;
      current!.lines.push({ kind: "del", oldNum: oldLine++, text: line.slice(1) });
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      current!.lines.push({ kind: "meta", text: line });
      continue;
    }

    current!.lines.push({
      kind: "ctx",
      oldNum: oldLine > 0 ? oldLine++ : undefined,
      newNum: newLine > 0 ? newLine++ : undefined,
      text: line.startsWith(" ") ? line.slice(1) : line,
    });
  }

  for (const file of files) {
    file.raw = (chunkStartLines.get(file) ?? []).join("\n");
  }

  return files;
}

const DiffStatBar: React.FC<{ additions: number; deletions: number }> = ({ additions, deletions }) => {
  const total = additions + deletions;
  if (total === 0) return null;
  const blocks = 5;
  const addBlocks = Math.round((additions / total) * blocks);
  const delBlocks = total > 0 && deletions > 0 && addBlocks === blocks ? 1 : blocks - addBlocks;
  const finalAdd = blocks - delBlocks;

  return (
    <span className="inline-flex items-center gap-[2px]" aria-hidden="true">
      {Array.from({ length: blocks }).map((_, idx) => (
        <span
          key={idx}
          className={`w-1.5 h-1.5 rounded-[2px] ${
            idx < finalAdd ? "bg-[#34d399]" : "bg-[#fb7185]"
          }`}
        />
      ))}
    </span>
  );
};

function fileStatusTone(status: string): string {
  const code = status.trim().toUpperCase()[0];
  if (code === "A") return "bg-[#113126] text-[#6ee7b7] border-[#24664e]";
  if (code === "D") return "bg-[#34161e] text-[#fda4af] border-[#6b2938]";
  if (code === "R") return "bg-[#251d3a] text-[#c4b5fd] border-[#4c3878]";
  return "bg-[#17243b] text-[#93c5fd] border-[#2c4470]";
}

const DiffFileCard: React.FC<{ file: ParsedDiffFile; defaultExpanded?: boolean }> = ({
  file,
  defaultExpanded = true,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(file.raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="rounded-xl border border-[#222b3d] bg-[#0d1017] overflow-hidden shadow-sm">
      <div
        onClick={() => setExpanded((v) => !v)}
        className="px-3.5 py-2 bg-[#131823] border-b border-[#1f2737] flex items-center justify-between gap-3 cursor-pointer hover:bg-[#171d2b] transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[#7f8ba1] shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[#7f8ba1] shrink-0" />
          )}
          <FileCode2 className="w-3.5 h-3.5 text-[#7ea6ff] shrink-0" />
          <span className="font-mono text-xs font-medium text-[#edf1f7] truncate select-text" title={file.filePath}>
            {file.filePath}
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0 text-[11px] font-mono tabular-nums">
          {(file.additions > 0 || file.deletions > 0) && (
            <div className="flex items-center gap-1.5">
              <span className="text-[#34d399]">+{file.additions}</span>
              <span className="text-[#fb7185]">-{file.deletions}</span>
              <DiffStatBar additions={file.additions} deletions={file.deletions} />
            </div>
          )}
          <button
            type="button"
            onClick={handleCopy}
            title="复制此文件补丁"
            className="p-1 rounded-md text-[#7f8ba1] hover:text-[#edf1f7] hover:bg-white/6 transition-colors cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-[#34d399]" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="overflow-x-auto custom-scroll select-text font-mono text-[11.5px] leading-[1.55]">
          <table className="w-full border-collapse">
            <tbody>
              {file.lines.map((line, idx) => {
                if (line.kind === "hunk") {
                  return (
                    <tr key={idx} className="bg-[#121c30] text-[#8eb4ff] border-y border-[#1e2d4d]">
                      <td className="w-10 px-2 py-1 text-right text-[#4f6794] select-none text-[10.5px]">…</td>
                      <td className="w-10 px-2 py-1 text-right text-[#4f6794] select-none text-[10.5px] border-r border-[#1e2d4d]">
                        …
                      </td>
                      <td className="px-3 py-1 whitespace-pre">{line.text}</td>
                    </tr>
                  );
                }

                if (line.kind === "meta") {
                  return (
                    <tr key={idx} className="bg-[#0b0e14] text-[#6d798f]">
                      <td colSpan={3} className="px-3 py-1 whitespace-pre text-[11px]">
                        {line.text}
                      </td>
                    </tr>
                  );
                }

                const isAdd = line.kind === "add";
                const isDel = line.kind === "del";
                const rowClass = isAdd
                  ? "bg-[#0e261d]/75 text-[#d1fae5]"
                  : isDel
                    ? "bg-[#2c131a]/75 text-[#ffe4e6]"
                    : "text-[#bac4d6] hover:bg-white/[0.02]";
                const gutterClass = isAdd
                  ? "bg-[#113125]/70 text-[#52b890]"
                  : isDel
                    ? "bg-[#381822]/70 text-[#d46b7d]"
                    : "text-[#4e5a70]";

                return (
                  <tr key={idx} className={rowClass}>
                    <td className={`w-10 px-2 py-[1px] text-right select-none text-[10.5px] tabular-nums ${gutterClass}`}>
                      {line.oldNum ?? ""}
                    </td>
                    <td
                      className={`w-10 px-2 py-[1px] text-right select-none text-[10.5px] tabular-nums border-r border-white/6 ${gutterClass}`}
                    >
                      {line.newNum ?? ""}
                    </td>
                    <td className="px-2.5 py-[1px] whitespace-pre">
                      <span
                        className={`inline-block w-4 select-none ${
                          isAdd ? "text-[#34d399]" : isDel ? "text-[#fb7185]" : "text-[#49556b]"
                        }`}
                      >
                        {isAdd ? "+" : isDel ? "-" : " "}
                      </span>
                      {line.text}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export function DiffPatch({ patch }: { patch: string }) {
  const parsedFiles = useMemo(() => parseUnifiedDiff(patch), [patch]);
  return parsedFiles.length > 0 ? (
        <div className="space-y-3">
          {parsedFiles.map((file) => (
            <DiffFileCard key={file.id} file={file} />
          ))}
        </div>
      ) : (
        <pre className="rounded-xl border border-[#222b3d] bg-[#0d1017] p-4 text-xs leading-relaxed overflow-x-auto select-text font-mono text-[#cbd5e1]">
          {patch}
        </pre>
  );
}

export const DiffReviewView: React.FC = () => {
  const activeRunId = useAppStore((s) => s.activeRunId);
  const branchName = useAppStore((s) => s.branchName);
  const runStatus = useAppStore((s) => s.runStatus);
  const diffRevision = useAppStore((s) => s.diffRevision);
  const simHistory = useAppStore((s) => s.simHistory);
  const bestSimIterationId = useAppStore((s) => s.bestSimIterationId);
  const fetchRunDiff = useAppStore((s) => s.fetchRunDiff);
  const mergeToTarget = useAppStore((s) => s.mergeToTarget);

  const [mode, setMode] = useState<"cumulative" | "latest" | "iteration">("cumulative");
  const [selectedSimId, setSelectedSimId] = useState<string>("");
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [diffData, setDiffData] = useState<DaemonRunDiffResult | null>(null);
  const [fileList, setFileList] = useState<DaemonRunDiffResult["files"]>([]);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [mergeTargetSimId, setMergeTargetSimId] = useState<string>("");
  const [mergePreview, setMergePreview] = useState<Extract<DaemonMergeResult, { dryRun: true }> | null>(null);
  const [mergeDone, setMergeDone] = useState<Extract<DaemonMergeResult, { dryRun: false }> | null>(null);
  const [merging, setMerging] = useState(false);

  const effectiveSimId = selectedSimId || bestSimIterationId || simHistory.at(-1)?.id || "";
  const canMerge = runStatus === "awaiting_merge" || runStatus === "exhausted";

  useEffect(() => {
    setSelectedFile("");
    setSelectedSimId("");
    setMergeTargetSimId("");
    setFileList([]);
    setDiffData(null);
    setMergePreview(null);
    setMergeDone(null);
  }, [activeRunId]);

  useEffect(() => {
    if (!activeRunId) return;
    let cancelled = false;
    setLoadingDiff(true);
    void fetchRunDiff({
      mode,
      simIterationId: mode === "iteration" && effectiveSimId ? effectiveSimId : undefined,
      filePath: selectedFile || undefined,
    }).then((res) => {
      if (!cancelled) {
        if (!selectedFile) setFileList(res?.files ?? []);
        setDiffData(res);
        setLoadingDiff(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeRunId, mode, effectiveSimId, selectedFile, diffRevision, simHistory.length, fetchRunDiff]);

  const handlePreviewMerge = async () => {
    if (merging) return;
    setMerging(true);
    setMergeDone(null);
    try {
      const res = await mergeToTarget({ simIterationId: mergeTargetSimId || undefined, dryRun: true });
      if (res?.dryRun === true) setMergePreview(res);
    } finally {
      setMerging(false);
    }
  };

  const handleConfirmMerge = async () => {
    if (merging || !mergePreview) return;
    setMerging(true);
    try {
      const res = await mergeToTarget({
        targetSha: mergePreview.sourceSha,
        confirm: true,
        expectedTargetBranch: mergePreview.targetBranch,
        expectedTargetHeadSha: mergePreview.targetHeadSha,
      });
      if (res?.dryRun === false) {
        setMergeDone(res);
        setMergePreview(null);
      }
    } finally {
      setMerging(false);
    }
  };

  const displayPatch = diffData?.patch ?? "";


  return (
    <div className="h-full overflow-y-auto custom-scroll p-5 space-y-4 bg-[#0a0c10]">
      {/* Header */}
      <header className="pb-3.5 border-b border-[#1e2534] flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[#5e8bff]/12 border border-[#5e8bff]/25 text-[#7ea6ff] flex items-center justify-center shrink-0">
            <FileDiff className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold tracking-tight text-[#f4f7fc]">代码变更审阅与安全合并</h2>
            <p className="inline-flex items-center gap-1.5 text-[11px] text-[#7f8ba1] font-mono mt-0.5 truncate">
              <GitBranch className="w-3 h-3 shrink-0" />
              <span className="truncate">{branchName}</span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap text-xs">
          <div className="inline-flex rounded-xl border border-[#222b3d] bg-[#0e121a] p-0.5">
            {(
              [
                ["cumulative", "累计变更"],
                ["latest", "最新提交"],
                ["iteration", "单轮仿真"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setMode(key);
                  setSelectedFile("");
                }}
                className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                  mode === key
                    ? "bg-[#1a2232] text-[#f4f7fc] font-medium shadow-sm"
                    : "text-[#7f8ba1] hover:text-[#edf1f7]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {mode === "iteration" && simHistory.length > 0 && (
            <select
              value={effectiveSimId}
              onChange={(e) => {
                setSelectedSimId(e.target.value);
                setSelectedFile("");
              }}
              className="simflow-select rounded-xl border border-[#263044] bg-[#121620] px-2.5 py-1.5 text-xs font-mono text-[#edf1f7] cursor-pointer focus:border-[#5e8bff] focus:outline-none"
            >
              {simHistory.map((row) => (
                <option key={row.id} value={row.id}>
                  G{row.generation} · {row.iteration}.{row.attempt} ({row.commit_sha.slice(0, 8)})
                  {row.id === bestSimIterationId ? " ★最优" : ""}
                </option>
              ))}
            </select>
          )}
        </div>
      </header>

      {/* Safe Merge Card */}
      {canMerge && (
        <section className="rounded-2xl border border-[#273c5e] bg-gradient-to-b from-[#131b2b] to-[#0f1522] p-4 space-y-3 text-xs select-text shadow-lg">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-start gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-[#34d399]/12 border border-[#34d399]/25 text-[#34d399] flex items-center justify-center shrink-0 mt-0.5">
                <GitMerge className="w-4 h-4" />
              </div>
              <div>
                <div className="font-semibold text-[#f4f7fc]">安全合并到目标仓库</div>
                <p className="text-[11px] text-[#8894aa] mt-0.5">
                  先校验目标工作区状态并无损预演 3-way 合并冲突，确认无误后再执行正式合并。
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <select
                value={mergeTargetSimId}
                onChange={(e) => {
                  setMergeTargetSimId(e.target.value);
                  setMergePreview(null);
                }}
                className="simflow-select rounded-lg border border-[#2b3952] bg-[#0b0f18] px-2.5 py-1.5 text-[11px] font-mono text-[#dce4f2] cursor-pointer focus:border-[#5e8bff] focus:outline-none"
              >
                <option value="">默认最优候选 / 当前 HEAD</option>
                {simHistory
                  .filter((row) => FULL_SHA_RE.test(row.commit_sha))
                  .map((row) => (
                    <option key={row.id} value={row.id}>
                      G{row.generation} · {row.iteration}.{row.attempt} ({row.commit_sha.slice(0, 8)})
                      {row.id === bestSimIterationId ? " ★最优" : ""}
                    </option>
                  ))}
              </select>

              <button
                type="button"
                disabled={merging}
                onClick={() => void handlePreviewMerge()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#20304f] hover:bg-[#2a3f66] border border-[#3e598c] text-[#dbeafe] font-medium disabled:opacity-50 cursor-pointer transition-colors"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{merging ? "检查中…" : "预检合并冲突"}</span>
              </button>
            </div>
          </div>

          {mergePreview && (
            <div className="simflow-panel-in rounded-xl border border-[#26344b] bg-[#0c1018] p-3.5 space-y-2.5">
              <div className="flex items-center gap-2.5 flex-wrap font-mono text-[11px]">
                <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/8 text-[#b7c1d4]">
                  目标分支 <strong className="text-[#f4f7fc]">{mergePreview.targetBranch}</strong>
                </span>
                <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/8 text-[#b7c1d4]">
                  提交 <strong className="text-[#93c5fd]">{mergePreview.sourceSha.slice(0, 10)}</strong>
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border ${
                    mergePreview.cleanWorktree
                      ? "bg-[#102920] border-[#215c46] text-[#6ee7b7]"
                      : "bg-[#31151d] border-[#662938] text-[#fda4af]"
                  }`}
                >
                  {mergePreview.cleanWorktree ? (
                    <CheckCircle2 className="w-3 h-3" />
                  ) : (
                    <XCircle className="w-3 h-3" />
                  )}
                  {mergePreview.cleanWorktree
                    ? "工作区干净"
                    : `工作区未提交 (${mergePreview.dirtyFiles.length})`}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border ${
                    !mergePreview.hasConflicts
                      ? "bg-[#102920] border-[#215c46] text-[#6ee7b7]"
                      : "bg-[#31151d] border-[#662938] text-[#fda4af]"
                  }`}
                >
                  {!mergePreview.hasConflicts ? (
                    <CheckCircle2 className="w-3 h-3" />
                  ) : (
                    <XCircle className="w-3 h-3" />
                  )}
                  {mergePreview.alreadyMerged
                    ? "已包含该提交"
                    : !mergePreview.hasConflicts
                      ? "无合并冲突"
                      : `发现冲突 (${mergePreview.conflictFiles.length})`}
                </span>
              </div>

              {mergePreview.affectedFiles.length > 0 && (
                <div className="text-[11px] text-[#9aa7bd] space-y-1.5">
                  <div>影响文件清单（{mergePreview.affectedFiles.length} 个）：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {mergePreview.affectedFiles.map((f) => (
                      <span
                        key={f.path}
                        className="px-2 py-0.5 rounded-md bg-[#141a26] border border-[#242e42] font-mono text-[10.5px] tabular-nums"
                      >
                        {f.path} <span className="text-[#34d399]">+{f.additions}</span>{" "}
                        <span className="text-[#fb7185]">-{f.deletions}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {!mergePreview.cleanWorktree && (
                <p className="text-[11px] text-[#fda4af]">
                  目标仓库有未提交文件：{mergePreview.dirtyFiles.join(", ")}。请先提交或暂存后再合并。
                </p>
              )}

              {mergePreview.hasConflicts && (
                <pre className="rounded-lg bg-[#1d1015] border border-[#592634] p-2.5 text-[11px] font-mono text-[#fecdd3] whitespace-pre-wrap max-h-36 overflow-y-auto custom-scroll">
                  {mergePreview.conflictDetail || mergePreview.conflictFiles.join("\n")}
                </pre>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={merging || !mergePreview.cleanWorktree || mergePreview.hasConflicts}
                  onClick={() => void handleConfirmMerge()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#18644a] hover:bg-[#1f7d5d] border border-[#2ca379]/50 text-[#ecfdf5] font-medium disabled:opacity-40 cursor-pointer transition-colors"
                >
                  <GitMerge className="w-3.5 h-3.5" />
                  <span>确认合并到 {mergePreview.targetBranch}</span>
                </button>
                <button
                  type="button"
                  disabled={merging}
                  onClick={() => setMergePreview(null)}
                  className="px-3 py-1.5 rounded-lg bg-[#1a2130] hover:bg-[#232c40] text-[#9aa7bd] hover:text-[#f4f7fc] cursor-pointer transition-colors"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {mergeDone && (
            <div className="rounded-xl border border-[#23634b] bg-[#0f241d] px-3.5 py-2.5 text-[11px] font-mono text-[#a7f3d0] flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#34d399] shrink-0" />
              <span>
                合并成功：分支 {mergeDone.targetBranch} 当前提交 {mergeDone.mergeCommitSha.slice(0, 10)}（状态已更新为已完成）。
              </span>
            </div>
          )}
        </section>
      )}

      {/* Missing Baseline Warning */}
      {diffData?.missingBaseline && (
        <div className="rounded-xl border border-[#59441f] bg-[#1e180e] px-3.5 py-2.5 text-xs text-[#fcd34d] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-[#fbbf24] shrink-0" />
          <span>{diffData.message}</span>
        </div>
      )}

      {/* File Filter & Summary Strip */}
      {diffData && fileList.length > 0 && (
        <div className="rounded-xl border border-[#202838] bg-[#11151f] p-3.5 space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2.5 font-mono tabular-nums text-[#9aa7bd]">
              <span className="text-[#edf1f7] font-medium">
                {selectedFile || `共 ${fileList.length} 个变更文件`}
              </span>
              <span className="text-[#34d399]">+{diffData.totalAdditions}</span>
              <span className="text-[#fb7185]">-{diffData.totalDeletions}</span>
              <DiffStatBar additions={diffData.totalAdditions} deletions={diffData.totalDeletions} />
              {diffData.fromSha && diffData.toSha && (
                <span className="px-1.5 py-0.5 rounded bg-white/4 text-[10.5px] text-[#748299]">
                  {diffData.fromSha.slice(0, 7)}..{diffData.toSha.slice(0, 7)}
                </span>
              )}
            </div>
            {selectedFile && (
              <button
                type="button"
                onClick={() => setSelectedFile("")}
                className="text-[11px] text-[#7ea6ff] hover:text-[#a6c3ff] hover:underline cursor-pointer"
              >
                显示全部文件
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {fileList.map((file) => {
              const active = selectedFile === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => setSelectedFile(active ? "" : file.path)}
                  className={`px-2 py-1 rounded-lg border text-[11px] font-mono tabular-nums flex items-center gap-1.5 cursor-pointer transition-all ${
                    active
                      ? "bg-[#1a2640] border-[#5e8bff] text-[#f4f7fc] shadow-[0_0_0_2px_rgba(94,139,255,0.16)]"
                      : "bg-[#0c0f16] border-[#21293a] text-[#cbd5e1] hover:border-[#394866] hover:bg-[#131824]"
                  }`}
                >
                  <span className={`px-1 rounded text-[9.5px] border ${fileStatusTone(file.status)}`}>
                    {file.status}
                  </span>
                  <span className="truncate max-w-[260px]">{file.path}</span>
                  {file.binary ? (
                    <span className="text-[#7f8ba1]">bin</span>
                  ) : (
                    <>
                      <span className="text-[#34d399]">+{file.additions}</span>
                      <span className="text-[#fb7185]">-{file.deletions}</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Diff Patch Body */}
      {loadingDiff ? (
        <div className="rounded-2xl border border-[#1e2636] bg-[#11151e] py-12 flex flex-col items-center justify-center gap-2 text-xs text-[#7f8ba1]">
          <Loader2 className="w-5 h-5 text-[#5e8bff] animate-spin" />
          <span>正在解析代码差异…</span>
        </div>
      ) : displayPatch ? (
        <DiffPatch patch={displayPatch} />
      ) : (
        <div className="rounded-2xl border border-dashed border-[#242e42] bg-[#0e121a]/60 py-14 flex flex-col items-center justify-center gap-2 text-center">
          <FileDiff className="w-7 h-7 text-[#3b4760]" />
          <p className="text-xs font-medium text-[#9aa7bd]">{diffData?.message || "暂无已提交的代码改动"}</p>
          <p className="text-[11px] text-[#606d84]">主开发节点提交运行快照后，可在此逐文件审阅累计变更并安全合并。</p>
        </div>
      )}
    </div>
  );
};
