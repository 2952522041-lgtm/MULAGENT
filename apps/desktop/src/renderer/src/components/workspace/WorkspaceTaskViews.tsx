import { useWorkspaceOutput } from "./useWorkspaceOutput";
import { WorktreeActions } from "./WorktreeActions";
import { WorkspaceReferenceMarkdown } from "./WorkspaceReference";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, Circle, ExternalLink, Play, CornerDownLeft, Square } from "lucide-react";
import { WorkspaceActionSchema, agentRuntimeLabel, type Workspace, type WorkspaceEntry, type WorkspaceTask } from "@simflow/protocol";

const labels: Record<WorkspaceTask["status"], string> = {
  queued: "已排队", running: "执行中", waiting_tasks: "等待子任务", waiting_user: "等用户答复",
  validating: "验证中", succeeded: "已交付", failed: "执行失败", interrupted: "执行中断",
  stopping: "正在停止", cancelled: "已停止", blocked: "依赖受阻",
};
const deliveryLabels = { queued: "已排队", sending: "投递中", delivered: "已送达", failed: "投递失败" };
const stopStates = new Set<WorkspaceTask["status"]>(["queued", "running", "waiting_tasks", "waiting_user", "validating", "interrupted"]);
const resumeStates = new Set<WorkspaceTask["status"]>(["failed", "interrupted", "blocked", "cancelled"]);
const dateFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function duration(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function Status({ task }: { task: WorkspaceTask }) {
  return <span className="aw-status" data-status={task.status}><Circle aria-hidden="true" />{labels[task.status]}</span>;
}

export function WorkspaceTaskList({ tasks, onOpen }: { tasks: WorkspaceTask[]; onOpen: (id: string) => void }) {
  const [now, setNow] = useState(Date.now);
  const running = tasks.some(task => task.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return (
    <div className="aw-table-wrap">
      <table className="aw-table">
        <thead><tr><th>任务</th><th>执行者</th><th>模型</th><th>状态</th><th>活动耗时</th><th className="sr-only">打开会话</th></tr></thead>
        <tbody>{tasks.map(task => (
          <tr key={task.id} onClick={() => onOpen(task.id)}>
            <td><button type="button" onClick={event => { event.stopPropagation(); onOpen(task.id); }}>{task.brief.title}</button>
              {task.brief.dependencies.map(id => {
                const dependency = tasks.find(item => item.id === id);
                return <button key={id} className="aw-link" onClick={event => { event.stopPropagation(); onOpen(id); }}>
                  {dependency?.status === "succeeded" ? "依赖" : "等待"} · {dependency?.brief.title ?? id}</button>;
              })}
              {task.reason && <small title={task.reason}>{task.reason}</small>}</td>
            <td>{task.member.name} <small>{agentRuntimeLabel(task.member.runtime)}</small></td>
            <td>{task.effectiveModel || task.member.model || "CLI 默认"}</td>
            <td><Status task={task} /></td>
            <td className="tabular-nums">{task.startedAt === null ? "—" : duration(task.activeMs +
              (task.status === "running" && task.activeSince ? Math.max(0, now - task.activeSince) : 0))}</td>
            <td><ArrowUpRight className="aw-diagonal" aria-hidden="true" /></td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

type TranscriptEntry = WorkspaceEntry & { result?: WorkspaceEntry };

type ReferenceTarget = (value: string, sourceTask: string, open: boolean) => boolean;
function TranscriptItem({ entry, onOpen, onReference }: { entry: TranscriptEntry; onOpen: (id: string) => void; onReference: ReferenceTarget }) {
  if (entry.kind === "thinking") return <details className="aw-tool"><summary>思考记录</summary>
    <div className="aw-line-text">{entry.text}</div></details>;
  if (entry.tool) {
    const result = entry.result ?? (entry.tool.phase === "end" ? entry : undefined);
    return <details className="aw-tool" open={result?.tool?.ok === false || undefined} data-failed={result?.tool?.ok === false}>
      <summary>{!result ? "执行中" : result.tool?.ok ? "✓" : "失败"} · {entry.tool.phase === "start" ? entry.text.split(" ", 2)[1] : "工具执行"}</summary>
      {entry.tool.phase === "start" && <pre>{entry.text}</pre>}
      {result && <pre>{result.text}</pre>}
    </details>;
  }
  const tail = entry.kind === "agent" && /(?:^|\n)(?:```(?:json)?\s*\n)?(\{[\s\S]*?\})\s*(?:\n```)?\s*$/i.exec(entry.text);
  let body = entry.text;
  let action: string | undefined;
  if (tail) {
    try {
      const parsed = WorkspaceActionSchema.safeParse(JSON.parse(tail[1]!));
      if (parsed.success) { action = parsed.data.action; body = body.slice(0, tail.index); }
    } catch { /* Incomplete JSON stays visible. */ }
  }
  const label = {
    system: "·", agent: "●", user: "❯", lead: "Lead ›", dispatch: "↳", report: "↗", question: "?", output: "$", validation: "验证",
  }[entry.kind];
  return (
    <article className="aw-line" data-kind={entry.kind}>
      <span className="aw-line-prefix" title={dateFormat.format(entry.time)}>{label}</span>
      <div className="aw-line-body">
      {entry.relatedTaskId && entry.kind === "dispatch"
        ? <button type="button" className="aw-link" onClick={() => onOpen(entry.relatedTaskId!)}>{entry.text}<ExternalLink /></button>
        : ["agent", "report", "lead", "question"].includes(entry.kind) ? <WorkspaceReferenceMarkdown content={body}
            enabled={value => onReference(value, entry.relatedTaskId ?? entry.taskId, false)}
            onSelect={value => onReference(value, entry.relatedTaskId ?? entry.taskId, true)} /> : <div className="aw-line-text">{entry.text}</div>}
      {action && <details className="aw-tool"><summary>动作 · {action}</summary><pre>{entry.text.slice(body.length).trim()}</pre></details>}
      {entry.delivery && <small className="aw-delivery" data-delivery={entry.delivery}>{deliveryLabels[entry.delivery]}</small>}
      {entry.error && <div className="aw-delivery" data-delivery="failed">{entry.error}</div>}
      </div>
    </article>
  );
}

export function WorkspaceConsole({ task, status, entries, draft, onDraft, onOpen, onReference, onSend, onStop, onResume }: {
  task: WorkspaceTask; status: Workspace["status"]; entries: WorkspaceEntry[]; draft: string; onDraft: (draft: string) => void;
  onReference: ReferenceTarget; onOpen: (id: string) => void; onSend: (content: string) => Promise<boolean>; onStop: () => Promise<void>; onResume: () => Promise<void>;
}) {
  const output = useWorkspaceOutput(task.workspaceId, task.id);
  const view = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [following, setFollowing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const closed = ["merged", "finished", "cancelled"].includes(status);
  const lastIndex = entries.at(-1)?.seq ?? 0;
  const transcript = useMemo(() => {
    const lines: TranscriptEntry[] = [];
    const toolCalls = new Map<string, TranscriptEntry>();
    for (const entry of entries) {
      if (entry.tool?.phase === "start") {
        const line = { ...entry };
        toolCalls.set(entry.tool.id, line);
        lines.push(line);
        continue;
      }
      if (entry.tool?.phase === "end") {
        const start = toolCalls.get(entry.tool.id);
        if (start) { start.result = entry; toolCalls.delete(entry.tool.id); continue; }
      }
      const before = lines.at(-1);
      if (entry.kind === "agent" && before?.kind === "agent") before.text += entry.text;
      else lines.push({ ...entry });
    }
    return lines;
  }, [entries]);
  const toBottom = () => {
    if (view.current) view.current.scrollTop = view.current.scrollHeight;
  };
  useEffect(() => { if (follow.current) toBottom(); }, [lastIndex, output]);

  async function send() {
    if (!draft.trim() || busy || closed || task.status === "cancelled") return;
    setBusy(true);
    try { if (await onSend(draft.trim())) onDraft(""); }
    finally { setBusy(false); }
  }

  return (
    <div className="aw-console">
      <div className="aw-console-head">
        <span title={task.worktreePath ?? undefined} className="aw-terminal-id">{task.worktreePath?.split(/[/\\]/).filter(Boolean).at(-1) ?? task.member.name}</span>
        <span>{agentRuntimeLabel(task.member.runtime)} · {task.member.name} · {task.effectiveModel || task.member.model || "默认模型"}</span>
        <Status task={task} />
        <div className="aw-console-controls">
          {task.worktreePath && <WorktreeActions workspaceId={task.workspaceId} taskId={task.id} path={task.worktreePath} />}
          {!closed && resumeStates.has(task.status) && <button type="button" className="aw-button" onClick={() => void onResume()}><Play />继续任务</button>}
          {!closed && stopStates.has(task.status) && (confirmStop ? <>
            <button type="button" className="aw-button aw-danger" onClick={async () => { setConfirmStop(false); await onStop(); }}>确认停止</button>
            <button type="button" className="aw-button" onClick={() => setConfirmStop(false)}>取消</button>
          </> : <button type="button" className="aw-button" onClick={() => setConfirmStop(true)}><Square />停止任务</button>)}
        </div>
      </div>
      {task.reason && <p className="aw-console-note" data-status={task.status}>{task.reason}</p>}
      <div className="aw-transcript custom-scroll" ref={view} aria-label="执行记录" onScroll={() => {
        const panel = view.current;
        const next = !panel || panel.scrollHeight - panel.scrollTop - panel.clientHeight < 36;
        follow.current = next;
        setFollowing(next);
      }}>
        {task.parentId && <details className="aw-assignment"><summary>来自 Lead › {task.brief.title}</summary>
          <p>{task.brief.deliverable}</p><p>验收　{task.brief.acceptance}</p></details>}
        {transcript.map(entry => <TranscriptItem key={entry.seq} entry={entry} onOpen={onOpen} onReference={onReference} />)}
        {output.thinking && <details className="aw-tool"><summary>思考中…</summary><div className="aw-line-text">{output.thinking}</div></details>}
        {output.text && <WorkspaceReferenceMarkdown content={output.text} enabled={value => onReference(value, task.id, false)}
          onSelect={value => onReference(value, task.id, true)} />}
        {!closed && !["cancelled", "stopping"].includes(task.status) && <form className="aw-console-input" onSubmit={event => { event.preventDefault(); void send(); }}>
          <span aria-hidden="true">❯</span>
          <textarea aria-label="发给当前会话" title="Enter 发送，Shift+Enter 换行" rows={Math.min(6, draft.split("\n").length)} maxLength={16000} value={draft} onChange={event => onDraft(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault(); void send();
              }
            }} placeholder={task.status === "waiting_user" ? "回答本会话的问题…" : `发给 ${task.member.name}…`} />
          <button type="submit" className="aw-submit" aria-label="发送" disabled={busy || !draft.trim()}><CornerDownLeft /></button>
        </form>}
      </div>
      {!following && <button type="button" className="aw-button aw-scroll-bottom" onClick={() => { follow.current = true; setFollowing(true); toBottom(); }}><ArrowDownToLine />最新输出</button>}
    </div>
  );
}
