import { useEffect, useState } from "react";
import { FileDiff, RefreshCw } from "lucide-react";
import type { RpcResult, Workspace, WorkspaceTask } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { errorText, useDaemonResource } from "../../store/useDaemonResource";
import { DiffPatch, type CommentSender } from "./DiffPatch";
import { WorktreeActions } from "./WorktreeActions";

type Diff = RpcResult<"workspace/taskLiveDiff">;
export function useWorkspaceDiffSummary(workspace: Workspace, task?: WorkspaceTask, enabled = true) {
  const candidateSha = workspace.candidate?.sha;
  const available = task ? !!(task.worktreePath || task.commitSha) : !!candidateSha;
  return useDaemonResource<Diff>(enabled && available ? workspace.id + "/" + (task?.id ?? candidateSha) : undefined,
    () => task ? getBridge().rpc("workspace/taskLiveDiff", { workspaceId: workspace.id, taskId: task.id, summaryOnly: true })
      : getBridge().rpc("workspace/diff", { workspaceId: workspace.id, expectedSha: candidateSha!, summaryOnly: true }),
    e => e.type === "workspace_changed" && e.workspaceId === workspace.id && (!task || !e.taskId || e.taskId === task.id),
    task?.worktreePath && ["running", "validating", "waiting_user"].includes(task.status) ? 4000 : 0, true);
}
export function WorkspaceDiff({
  workspace,
  task,
  reference,
  onComment,
  sharedSummary,
}: {
  workspace: Workspace;
  task?: WorkspaceTask;
  reference?: { path?: string; revision: number };
  onComment?: CommentSender;
  sharedSummary?: ReturnType<typeof useWorkspaceDiffSummary>;
}) {
  const [selected, setSelected] = useState<string>(),
    [reload, setReload] = useState(0);
  const [page, setPage] = useState<Diff>(),
    [pageError, setPageError] = useState(""),
    [offset, setOffset] = useState(0);
  const [reviewSnapshot, setReviewSnapshot] = useState<Diff>();
  const candidateSha = workspace.candidate?.sha;
  const available = task ? !!(task.worktreePath || task.commitSha) : !!candidateSha;
  const scope = workspace.id + "/" + (task?.id ?? candidateSha);
  const localSummary = useWorkspaceDiffSummary(workspace, task, !sharedSummary);
  const summary = sharedSummary ?? localSummary;
  const visible = reviewSnapshot ?? summary.value;
  const file = visible?.files.find((f) => f.path === selected) ?? visible?.files[0];
  const path = file?.path;
  useEffect(() => {
    if (reference?.path) setSelected(reference.path);
  }, [reference]);
  const version = visible?.toSha;
  const [retryPage, setRetryPage] = useState(0);
  useEffect(() => {
    setOffset(0);
    setPage(undefined);
    setPageError("");
  }, [scope, path, version, reload]);
  useEffect(() => {
    if (!path || file?.binary || !version) return;
    let active = true;
    const firstPage = offset === 0;
    if (!firstPage && (page?.toSha !== version || page.nextOffset !== offset)) return;
    const params = { workspaceId: workspace.id, filePath: path, offset };
    const read = task ? getBridge().rpc("workspace/taskLiveDiff", { ...params, taskId: task.id, snapshotToken: visible?.snapshotToken })
      : getBridge().rpc("workspace/diff", { ...params, expectedSha: version });
    void read
      .then((result) => {
        if (!active) return;
        if (result.toSha !== version) {
          setPageError("工作树已更新，请在完成评论后刷新差异。");
          summary.refresh();
          return;
        }
        setPage((previous) => (firstPage ? result : { ...result, patch: (previous?.patch ?? "") + result.patch }));
        setPageError("");
      })
      .catch((err) => {
        if (active) setPageError(errorText(err));
      });
    return () => {
      active = false;
    };
  }, [scope, path, file?.binary, version, visible?.snapshotToken, offset, reload, retryPage]);
  const worktree = task ? task.worktreePath : workspace.candidate?.worktreePath;
  return (
    <section className="sf-diff" aria-label="Worktree Diff">
      <div className="sf-diff-head">
        <div className="sf-diff-heading sf-section-title">
          <h3>
            <FileDiff /> {task ? "代码变更" : "候选代码差异"}
          </h3>
          {visible && (
            <div className="sf-diff-stat">
              <span>{visible.files.length} 个文件</span>
              <b>+{visible.totalAdditions}</b>
              <em>−{visible.totalDeletions}</em>
            </div>
          )}
        </div>
        <div className="sf-actions">
          <button
            className="sf-icon"
            aria-label="刷新 Diff"
            title="刷新 Diff"
            onClick={() => {
              summary.refresh();
              if (!reviewSnapshot) setReload((n) => n + 1);
            }}
          >
            <RefreshCw />
          </button>
          {worktree && <WorktreeActions path={worktree} workspaceId={workspace.id} taskId={task?.id} />}
        </div>
      </div>
      {summary.error && <p className="aw-error" role="alert">{summary.error}</p>}
      {!available ? (
        <p className="sf-empty">工作树就绪后可查看改动。</p>
      ) : !visible ? (
        summary.error ? null : <p className="sf-empty">正在读取工作树…</p>
      ) : (
        <>
          {visible.files.length > 0 && (
            <nav className="sf-file-list" aria-label="变更文件">
              {visible.files.map((f) => (
                <button
                  key={f.path}
                  title={f.path}
                  aria-pressed={f.path === path}
                  onClick={() => {
                    setReviewSnapshot(undefined);
                    setSelected(f.path);
                  }}
                >
                  <strong className="sf-file-badge" data-status={f.status}>{f.status}</strong>
                  <span>{f.path}</span>
                  <b>+{f.additions}</b>
                  <em>−{f.deletions}</em>
                </button>
              ))}
            </nav>
          )}
          {reference?.path && !visible.files.some((f) => f.path === reference.path) && (
            <p className="sf-empty">此比较范围内没有 {reference.path} 的改动。</p>
          )}
          {reviewSnapshot && summary.value?.toSha !== reviewSnapshot.toSha && (
            <p role="status" className="sf-diff-notice">
              工作树已更新，当前行内评论仍引用打开时的代码版本。
            </p>
          )}
          {pageError && (
            <p role="alert" className="aw-error">
              <span>{pageError}</span>
              <button className="aw-link" onClick={() => setRetryPage((n) => n + 1)}>重试</button>
            </p>
          )}
          {file?.binary ? (
            <p className="sf-empty">二进制文件</p>
          ) : (
            path &&
            (page && page.files.some((f) => f.path === path) && page.toSha === version ? (
              <>
                <DiffPatch
                  key={scope + path + version}
                  path={path}
                  patch={page.patch}
                  truncated={page.truncated}
                  onComment={onComment}
                  onEditing={(editing) => setReviewSnapshot(editing ? visible : undefined)}
                />
                {page.nextOffset !== undefined && (
                  <button className="aw-button sf-diff-more" disabled={offset === page.nextOffset} onClick={() => setOffset(page.nextOffset!)}>
                    加载更多差异
                  </button>
                )}
              </>
            ) : (
              !pageError && <p className="sf-empty">正在读取文件差异…</p>
            ))
          )}
        </>
      )}
    </section>
  );
}
