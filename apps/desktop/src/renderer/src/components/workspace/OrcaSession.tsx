import { useEffect, useRef, useState, type ReactNode } from "react";
import { ClipboardCheck, MessageSquare, Play, Square, Terminal, X } from "lucide-react";
import {
  agentRuntimeLabel,
  type WorkspaceDetails,
  type WorkspaceEntry,
  type WorkspaceInlineComment,
  type WorkspaceTask,
} from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { errorText, useDaemonResource } from "../../store/useDaemonResource";
import { Avatar, Elapsed, GoalText, OrcaFrame, Status } from "./OrcaFrame";
import { WorkspaceConsole } from "./WorkspaceTaskViews";
import { WorkspaceDiff, useWorkspaceDiffSummary } from "./WorkspaceDiff";

export function OrcaSession({
  details,
  task,
  onOpenTask,
  candidate,
}: {
  details: WorkspaceDetails;
  task: WorkspaceTask;
  onOpenTask: (task: WorkspaceTask) => void;
  candidate: ReactNode;
}) {
  const { workspace, tasks } = details;
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [draft, setDraft] = useState(""),
    [compact, setCompact] = useState(false),
    [error, setError] = useState("");
  const [reference, setReference] = useState<{ task?: WorkspaceTask; path?: string; revision: number }>();
  const [confirm, setConfirm] = useState(false);
  const requests = useRef(new Map<string, string>());
  const closed = ["merged", "cancelled"].includes(workspace.status);
  const canSend = !closed && !["cancelled", "stopping"].includes(task.status);
  useEffect(() => {
    const bridge = getBridge();
    let active = true,
      reading = false,
      queued = false,
      cursor = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      timer = undefined;
      if (reading) {
        queued = true;
        return;
      }
      reading = true;
      try {
        const afterSeq = cursor;
        const chunk = await bridge.rpc("workspace/history", { workspaceId: workspace.id, taskId: task.id, afterSeq });
        if (!active) return;
        const pending = chunk.find((item) => item.delivery === "sending" || item.delivery === "queued");
        cursor = pending ? pending.seq - 1 : (chunk.at(-1)?.seq ?? afterSeq);
        setEntries((previous) => [...previous.filter((item) => item.seq <= afterSeq), ...chunk]);
      } catch (err) {
        if (active) setError(errorText(err));
      } finally {
        reading = false;
        if (active && queued) {
          queued = false;
          schedule();
        }
      }
    }
    function schedule() {
      if (!timer) timer = setTimeout(() => void load(), 90);
    }
    const off = bridge.onEvent((e) => {
      if (e.type === "daemon_reconnected" || (e.type === "workspace_changed" && e.workspaceId === workspace.id)) schedule();
    });
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
      off();
    };
  }, [workspace.id, task.id]);
  async function send(content: string, inlineComment?: WorkspaceInlineComment) {
    const key = JSON.stringify([content, inlineComment]);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    try {
      const entry = await getBridge().rpc("workspace/send", {
        workspaceId: workspace.id,
        taskId: task.id,
        content,
        inlineComment,
        requestId,
      });
      setEntries((old) => (old.some((e) => e.seq === entry.seq) ? old : [...old, entry]));
      requests.current.delete(key);
      setError("");
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  }
  async function command(method: "workspace/stop" | "workspace/resume") {
    try {
      const { ok } = await getBridge().rpc(method, { workspaceId: workspace.id, taskId: task.id });
      if (!ok) throw Error("当前任务状态已变化");
      setError("");
    } catch (err) {
      setError(errorText(err));
    }
    setConfirm(false);
  }
  function openId(id: string) {
    const found = tasks.find((t) => t.id === id);
    if (found) onOpenTask(found);
  }
  const viewTask = reference ? tasks.find((item) => item.id === reference.task?.id) : task;
  const writingTask = viewTask?.member.capability === "write" ? viewTask : undefined;
  const summary = useWorkspaceDiffSummary(workspace, writingTask);
  const currentScope = writingTask?.id ?? "@candidate";
  function referenceScope(sourceId: string) {
    return tasks.find(t => t.id === sourceId && t.member.capability === "write")?.id ?? "@candidate";
  }
  const otherScopes = [...new Set(entries.filter(e => ["agent", "report", "lead", "question"].includes(e.kind))
    .map(e => referenceScope(e.relatedTaskId ?? e.taskId)))].filter(id => id !== currentScope &&
      (id === "@candidate" ? workspace.candidate : tasks.some(t => t.id === id && (t.worktreePath || t.commitSha)))).sort();
  const { value: otherFiles } = useDaemonResource(otherScopes.length ? JSON.stringify([workspace.id, otherScopes, workspace.candidate?.sha]) : undefined,
    async () => Object.fromEntries(await Promise.all(otherScopes.map(async id => {
      const result = id === "@candidate"
        ? await getBridge().rpc("workspace/diff", { workspaceId: workspace.id, expectedSha: workspace.candidate!.sha, summaryOnly: true })
        : await getBridge().rpc("workspace/taskLiveDiff", { workspaceId: workspace.id, taskId: id, summaryOnly: true });
      return [id, result.files.map(file => file.path)] as const;
    }))),
    event => event.type === "workspace_changed" && event.workspaceId === workspace.id &&
      (!event.taskId || otherScopes.includes(String(event.taskId))), 0, true);
  function locate(value: string, sourceId: string, open: boolean) {
    let target = tasks.find((t) => t.id === sourceId && t.member.capability === "write");
    let path: string | undefined;
    if (/^[0-9a-f]{7,64}$/i.test(value)) {
      if (workspace.candidate?.sha.startsWith(value)) target = undefined;
      else {
        target = tasks.find((t) => t.commitSha?.startsWith(value));
        if (!target) return false;
      }
    } else {
      if (!value || value.startsWith("/") || value.split("/").includes("..") || (!target && !workspace.candidate)) return false;
      const scope = referenceScope(sourceId);
      if (!(scope === currentScope ? summary.value?.files.some(file => file.path === value) : otherFiles?.[scope]?.includes(value))) return false;
      path = value;
    }
    if (open) setReference((r) => ({ task: target, path, revision: (r?.revision ?? 0) + 1 }));
    return true;
  }
  const brief = task.brief;
  const inspector = (
    <>
      {workspace.mode === "solo" ? (
        <section className="sf-brief">
          <h3>执行目标</h3>
          <GoalText text={workspace.goal} />
          {candidate}
        </section>
      ) : (
        <section className="sf-brief">
          <h3>
            <ClipboardCheck />
            任务单
          </h3>
          <h4>{brief.title}</h4>
          <p>{brief.deliverable}</p>
          {brief.scope.length > 0 && (
            <div className="sf-scope">
              {brief.scope.map((path) => (
                <code key={path}>{path}</code>
              ))}
            </div>
          )}
          <dl>
            <dt>共享接口</dt>
            <dd>{brief.interfaces}</dd>
            <dt>验收标准</dt>
            <dd>{brief.acceptance}</dd>
            {!!brief.dependencies.length && (
              <>
                <dt>前置依赖</dt>
                <dd>
                  {brief.dependencies.map((id) => (
                    <button className="aw-link" key={id} onClick={() => openId(id)}>
                      {tasks.find((t) => t.id === id)?.brief.title ?? id}
                    </button>
                  ))}
                </dd>
              </>
            )}
          </dl>
        </section>
      )}
      {(viewTask?.member.capability === "write" || (!viewTask && workspace.candidate)) && (
        <WorkspaceDiff
          key={viewTask?.id ?? "candidate"}
          workspace={workspace}
          task={viewTask}
          reference={reference}
          sharedSummary={summary}
          onComment={canSend && viewTask?.id === task.id ? send : undefined}
        />
      )}
      {reference && viewTask?.id !== task.id && (
        <button className="aw-link sf-return-diff" onClick={() => setReference(undefined)}>
          返回本任务差异
        </button>
      )}
    </>
  );
  return (
    <OrcaFrame
      reveal={reference?.revision}
      inspector={inspector}
      title={
        <>
          <Avatar member={task.member} />
          <div>
            <h2>{task.member.name}</h2>
            <span className="sf-meta">
              {agentRuntimeLabel(task.member.runtime)} · {task.effectiveModel || task.member.model || "默认模型"} ·{" "}
              {task.effectiveEffort || task.member.effort || "默认强度"}
            </span>
          </div>
          <Status task={task} />
          <Elapsed task={task} />
        </>
      }
      actions={
        <>
          <button
            className="aw-button"
            title={task.worktreePath ?? "只读会话"}
            aria-label={compact ? "切换到富对话" : "切换到紧凑 CLI"}
            onClick={() => setCompact(!compact)}
          >
            {compact ? <MessageSquare /> : <Terminal />}
            {compact ? "富对话" : "紧凑 CLI"}
          </button>
          {!closed && ["failed", "interrupted", "cancelled", "blocked"].includes(task.status) && (
            <button className="aw-button" onClick={() => void command("workspace/resume")}>
              <Play />
              继续
            </button>
          )}
          {!closed && ["running", "waiting_user", "waiting_tasks", "validating", "queued"].includes(task.status) && (
            <button className="aw-button" onClick={() => (confirm ? void command("workspace/stop") : setConfirm(true))}>
              <Square />
              {confirm ? "确认停止" : "停止"}
            </button>
          )}
          {confirm && (
            <button className="aw-link" onClick={() => setConfirm(false)}>
              取消
            </button>
          )}
        </>
      }
    >
      <div className="sf-chat-column">
        {error && (
          <div role="alert" className="aw-error">
            <span>{error}</span>
            <button className="sf-icon" aria-label="关闭错误" onClick={() => setError("")}>
              <X />
            </button>
          </div>
        )}
        <WorkspaceConsole
          task={task}
          status={workspace.status}
          entries={entries}
          draft={draft}
          onDraft={setDraft}
          onOpen={openId}
          onReference={locate}
          onSend={send}
          compact={compact}
          swarm={workspace.mode === "swarm"}
        />
      </div>
    </OrcaFrame>
  );
}
