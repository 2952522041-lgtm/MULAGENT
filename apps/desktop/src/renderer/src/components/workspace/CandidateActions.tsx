import { useState } from "react";
import { GitBranch, GitMerge, Play, ShieldCheck } from "lucide-react";
import type { RpcResult, WorkspaceDetails } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { errorText } from "../../store/useDaemonResource";
import { Modal } from "../StudioDialogs";

const states = { pending: "验证中", passed: "验证通过", failed: "验证失败", skipped: "未配置验证" };
export function CandidateActions({ details, onOpen }: { details: WorkspaceDetails; onOpen: (id: string) => void }) {
  const { workspace, tasks } = details;
  const solo = workspace.mode === "solo";
  const candidate = workspace.candidate;
  const review = tasks.find(task => task.id === candidate?.reviewTaskId);
  const reviewLabel = review?.report?.verdict === "approve" ? "审查通过" : review?.report?.verdict === "reject" ? "审查要求修改" : "等待独立审查";
  const idle = tasks.find(t => t.id === workspace.leadTaskId)?.status === "waiting_user";
  const canPrepare = solo && idle && ["active", "ready"].includes(workspace.status);
  const ready = workspace.status === "ready" && !!candidate;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const [branch, setBranch] = useState("simflow/export/" + workspace.id.slice(0, 8));
  const [exporting, setExporting] = useState(false);
  const [preview, setPreview] = useState<RpcResult<"workspace/previewMerge">>();
  const bridge = getBridge();
  const workspaceId = workspace.id;
  if (!candidate && !solo) return null;

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setFailure(""); setMessage("");
    try { await operation(); }
    catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  }
  function prepare() {
    return bridge.rpc("workspace/prepareCandidate", { workspaceId });
  }
  const safe = preview && preview.cleanWorktree && !preview.hasConflicts && preview.targetBranch === workspace.targetBranch &&
    ready && preview.sourceSha === candidate?.sha;
  const canExport = canPrepare || !!candidate && (ready || workspace.status === "merged");
  return <section className="ws-candidate" aria-label="候选与合入操作">
    <div className="ws-candidate-row">
      {candidate && <details className="ws-proof"><summary><ShieldCheck size={15} /><code>{candidate.sha.slice(0, 8)}</code>
        <span data-verdict={candidate.validation}>{states[candidate.validation]}</span>
        {candidate.reviewRequired && <span>{reviewLabel}</span>}</summary>
        {candidate.validationCommand && <code>$ {candidate.validationCommand}</code>}
        <p>{candidate.validationSummary || candidate.error || "正在准备候选提交。"}</p>
        {candidate.error && candidate.validationSummary !== candidate.error && <p className="aw-error">{candidate.error}</p>}
        {candidate.validationLog && <p>验证日志 <code>{candidate.validationLog}</code></p>}
        {review && <button className="aw-button" onClick={() => onOpen(review.id)}>打开审查会话</button>}
      </details>}
      <div className="sf-actions ws-candidate-buttons">
        {solo && workspace.status !== "merged" && <button className={"aw-button" + (!ready ? " aw-primary" : "")} disabled={busy || !canPrepare} onClick={() => void run(async () => {
          const result = await prepare();
          const version = result.workspace.candidate;
          setMessage(version ? states[version.validation] + " · " + version.sha.slice(0, 10) : "继续处理新消息");
        })}><Play size={14} />运行验证</button>}
        <button className="aw-button" disabled={busy || !canExport} onClick={() => { setFailure(""); setExporting(true); }}><GitBranch size={14} />导出分支</button>
        {workspace.status !== "merged" && <button className={"aw-button" + (ready ? " aw-primary" : "")} disabled={busy || (!ready && !canPrepare) || !workspace.targetBranch} onClick={() => void run(async () => {
          const version = ready ? candidate : (await prepare()).workspace.candidate;
          if (!version || !["passed", "skipped"].includes(version.validation)) throw new Error(version?.error || "请先通过候选验证");
          setPreview(await bridge.rpc("workspace/previewMerge", { workspaceId, expectedCandidateSha: version.sha }));
        })}><GitMerge size={14} />预览合入</button>}
      </div>
    </div>
    {busy && <p role="status">正在处理…</p>}{message && <p role="status">{message}</p>}
    {failure && !exporting && !preview && <p role="alert" className="aw-error">{failure}</p>}
    {exporting && <Modal title="导出分支" onClose={() => { if (!busy) setExporting(false); }}>
      <form className="sf-form" onSubmit={event => { event.preventDefault(); void run(async () => {
        const result = await bridge.rpc("workspace/exportBranch", { workspaceId, branch: branch.trim(),
          expectedCandidateSha: solo && workspace.status !== "merged" ? undefined : candidate?.sha });
        setMessage(`已导出 ${result.branch} · ${result.sha.slice(0, 10)}`); setExporting(false);
      }); }}>
        <label>本地分支名<input autoFocus value={branch} required maxLength={240} onChange={e => setBranch(e.target.value)} /></label>
        {failure && <p role="alert" className="aw-error">{failure}</p>}
        <div className="sf-form-actions"><button type="button" className="aw-button" onClick={() => setExporting(false)} disabled={busy}>取消</button>
          <button className="aw-button aw-primary" disabled={busy || !branch.trim()}>确认导出</button></div>
      </form></Modal>}
    {preview && <Modal title="合入预览" onClose={() => { if (!busy) setPreview(undefined); }}>
      <div className="sf-form"><p>将 <code>{preview.sourceSha.slice(0, 12)}</code> 合入 <strong>{workspace.targetBranch}</strong>。</p>
        <p>目标当前位于 <code>{preview.targetHeadSha.slice(0, 12)}</code>。{preview.alreadyMerged ? "目标已包含该候选。" :
          preview.canFastForward ? "可快进合入。" : "将创建三方合并提交。"}</p>
        {!preview.cleanWorktree && <p className="aw-error">目标工作区有未提交改动：{preview.dirtyFiles.join("、")}</p>}
        {preview.targetBranch !== workspace.targetBranch && <p className="aw-error">当前分支为 {preview.targetBranch}，请切换至 {workspace.targetBranch} 后重新预览。</p>}
        {preview.hasConflicts && <p className="aw-error">存在冲突：{preview.conflictFiles.join("、") || preview.conflictDetail}</p>}
        {preview.affectedFiles.length > 0 && <details><summary>{preview.affectedFiles.length} 个受影响文件</summary>
          <ul className="ws-merge-files">{preview.affectedFiles.map(f => <li key={f.path}><code>{f.path}</code> +{f.additions} −{f.deletions}</li>)}</ul></details>}
        {failure && <p className="aw-error" role="alert">{failure}</p>}
        <div className="sf-form-actions"><button className="aw-button" disabled={busy} onClick={() => setPreview(undefined)}>取消</button>
          <button className="aw-button aw-primary" disabled={busy || !safe} onClick={() => void run(async () => {
            const result = await bridge.rpc("workspace/merge", { workspaceId, expectedCandidateSha: preview.sourceSha,
              confirmation: { targetHeadSha: preview.targetHeadSha, mode: preview.canFastForward ? "ff" : "three-way" } });
            setMessage("已合入 " + result.targetBranch); setPreview(undefined);
          })}>确认合入</button></div>
      </div></Modal>}
  </section>;
}
