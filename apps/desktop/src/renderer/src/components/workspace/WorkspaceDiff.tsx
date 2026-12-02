import { useState, useEffect } from "react";
import type { RpcResult } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { DiffPatch } from "../DiffReviewView";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ExportBranch({ workspaceId, sha, evalId }: { workspaceId: string; sha: string; evalId?: string }) {
  const [branch, setBranch] = useState(`simflow/export/${evalId ?? workspaceId}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit() {
    setBusy(true);
    try {
      const result = await getBridge().rpc("workspace/exportBranch", { workspaceId, branch, expectedCandidateSha: sha, evalId });
      setMessage(`已导出 ${result.branch} · ${result.sha.slice(0, 12)}`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return <details><summary>导出为独立分支</summary>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>本地分支名 <input required value={branch} disabled={busy} onChange={event => { setBranch(event.target.value); setMessage(""); }} /></label>
      <button className="aw-button" disabled={busy || !branch.trim()}>{busy ? "正在导出…" : "导出分支"}</button>
    </form>
    {message && <p role="status">{message}</p>}
  </details>;
}

export function WorkspaceDiff({ workspaceId, expectedSha, taskId, filePath, evalId, expanded = false }: {
  workspaceId: string; expectedSha: string; taskId?: string; filePath?: string; evalId?: string; expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const [diff, setDiff] = useState<RpcResult<"workspace/diff">>();
  const [selected, setSelected] = useState<string>();
  const [pages, setPages] = useState<number[]>([0]);
  const offset = pages.at(-1)!;
  const loadPage = !!selected || offset > 0;
  const [single, setSingle] = useState<RpcResult<"workspace/diff">>();
  const [fileError, setFileError] = useState("");
  useEffect(() => {
    setSingle(undefined);
    setFileError("");
    if (!loadPage || !open) return;
    let active = true;
    void getBridge().rpc("workspace/diff", { workspaceId, expectedSha, taskId, evalId, filePath: selected ?? filePath, offset }).then(
      result => { if (active) setSingle(result); }, error => { if (active) setFileError(errorText(error)); });
    return () => { active = false; };
  }, [workspaceId, expectedSha, taskId, evalId, filePath, selected, loadPage, offset, open]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFailure("");
    void getBridge().rpc("workspace/diff", { workspaceId, expectedSha, taskId, filePath, evalId }).then(
      result => { if (active) setDiff(result); },
      reason => { if (active) setFailure(errorText(reason)); },
    );
    return () => { active = false; };
  }, [workspaceId, expectedSha, taskId, filePath, evalId, open]);
  function selectFile(path?: string) {
    setPages([0]);
    setSelected(path);
  }
  const visible = loadPage ? single : diff;
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{filePath ?? "查看改动"}</summary>
    {failure ? <p role="alert">{failure}</p> : !diff ? <p>正在读取差异…</p> : <>
      <code>{diff.fromSha.slice(0, 12)} → {diff.toSha.slice(0, 12)}</code>
      <p>{diff.files.length} 个变更文件 · +{diff.totalAdditions} / −{diff.totalDeletions}</p>
      {filePath && !diff.files.length && <p>此提交范围内没有该文件的改动。</p>}
      {!filePath && diff.truncated && <p>补丁已截断，以下清单包含所有变更文件。</p>}
      <div className="aw-diff-layout"><nav aria-label="变更文件">
        <button type="button" aria-pressed={!selected} onClick={() => selectFile()}>{filePath ?? "全部补丁"}</button>
        {!filePath && diff.files.map(file => <button type="button" key={file.path} aria-pressed={selected === file.path}
          onClick={() => selectFile(file.path)}>{file.status} {file.path}{file.binary && " · 二进制"}</button>)}
      </nav><div>{fileError ? <p role="alert">{fileError}</p> : loadPage && !single ? "正在读取文件差异…" :
        <>{(selected || filePath) && (offset > 0 || visible?.nextOffset !== undefined) && <div className="aw-inline">
          <button type="button" disabled={!offset} onClick={() => setPages(current => current.slice(0, -1))}>上一页</button>
          <span>第 {pages.length} 页</span>
          <button type="button" disabled={visible?.nextOffset === undefined} onClick={() => setPages([...pages, visible!.nextOffset!])}>下一页</button>
        </div>}{offset ? <pre>{visible?.patch}</pre> : <DiffPatch patch={visible?.patch ?? ""} />}</>}</div></div>
    </>}
  </details>;
}
