import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUpRight, Check, ChevronRight, CircleUserRound, GitBranch, MessageSquare, Radio, SquareTerminal, X } from "lucide-react";
import type { MeetingDmMessage, MeetingLiveSpeaker, MeetingMessage, Workspace, WorkspaceMember, WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { SafeMathMarkdown, useSmartAutoScroll } from "../ChatContent";
import { toolLabel } from "./activity-text";
import { Avatar } from "./OrcaFrame";
import "./meeting.css";

type Message = MeetingMessage | MeetingDmMessage;
type EventData = Record<string, unknown>;
type Mode = "solo" | "swarm";

export function useDiscussionState<T>(load: () => Promise<T>, updates: (event: EventData) =>
  "refresh" | ((current: T) => T) | undefined) {
  const [state, setState] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    let revision = 0;
    let latest: ((current: T) => T) | undefined;
    function refresh() {
      const id = ++revision;
      latest = undefined;
      void load().then(next => {
        if (!alive || id !== revision) return;
        setState(latest ? latest(next) : next);
      }).catch(reason => { if (alive && id === revision) setError(String(reason)); });
    }
    const off = getBridge().onEvent(event => {
      const update = updates(event);
      if (event.type === "daemon_reconnected" || update === "refresh") refresh();
      else if (update) { latest = update; setState(current => current && update(current)); }
    });
    refresh();
    return () => { alive = false; off(); };
  }, [load, updates]);
  return { state, error, setError };
}

export function useDiscussionAction(setError: (text: string) => void) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const ids = useRef(new Map<string, string>());
  async function act(key: string, action: (requestId: string) => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    let id = ids.current.get(key);
    if (!id) { id = crypto.randomUUID(); ids.current.set(key, id); }
    try { await action(id); ids.current.delete(key); }
    catch (error) { setError(String(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return { act, busy };
}

function ToolCalls({ calls }: { calls?: MeetingMessage["toolCalls"] }) {
  if (!calls?.length) return null;
  return <details className="mc-tools"><summary><ChevronRight size={13} /><SquareTerminal size={14} />工具调用 <span>{calls.length}</span></summary>
    <ul>{calls.map((call, index) => <li key={call.id + index}>
      <span className="mc-tool-state" data-ok={call.ok} aria-label={call.ok === undefined ? "进行中" : call.ok ? "完成" : "失败"}>{call.ok === undefined ? "…" : call.ok ? <Check size={13} /> : <X size={13} />}</span>
      <div><strong>{toolLabel(call.name)}</strong>{call.summary && <pre>{call.summary}</pre>}</div></li>)}</ul>
  </details>;
}

function MessageAvatar({ name, role, kind }: { name: string; role?: WorkspaceMember["role"]; kind: string }) {
  if (role) return <Avatar member={{ name, role }} />;
  return <span className="mc-symbol" data-kind={kind}>{kind === "user" ? <CircleUserRound size={18} /> : kind === "handoff" ? <GitBranch size={17} /> : <MessageSquare size={16} />}</span>;
}

export function DiscussionLog({ messages, live, member, empty, onOpen, onError, members, compact }: {
  messages: Message[]; live: MeetingLiveSpeaker[]; member?: WorkspaceMember; members?: WorkspaceMember[]; empty: string; compact?: boolean;
  onOpen: (workspace: Workspace) => void; onError: (error: string) => void;
}) {
  const scroll = useSmartAutoScroll([messages.at(-1)?.seq, ...live.map(s => [s.memberId, s.text.length, s.thinking?.length, s.toolCalls?.length, s.status].join("-"))].join("|"));
  if (compact) {
    const lines = messages.map(m => {
      const tools = m.toolCalls?.map(call => `  [${call.ok === false ? "失败" : "工具"}] ${call.name} ${call.summary ?? ""}`).join("\n");
      return [`[${new Date(m.time).toLocaleTimeString()}] ${m.author} > ${m.text}`, tools].filter(Boolean).join("\n");
    });
    for (const s of live) lines.push(`[${s.status ?? "执行中"}] ${s.speaker} > ${s.text}`);
    return <div className="mc-log mc-console" aria-label="紧凑对话记录" ref={scroll.containerRef} onScroll={scroll.handleScroll}>
      <pre>{lines.length ? lines.join("\n\n") : empty}</pre></div>;
  }
  return <div className="mc-log-wrap">
    <div className="mc-log custom-scroll" aria-label="讨论记录" ref={scroll.containerRef} onScroll={scroll.handleScroll}><div className="mc-log-inner">
      {!messages.length && !live.length && <p className="mc-empty"><MessageSquare size={22} />{empty}</p>}
      {messages.map(message => {
        const agent = message.kind === "agent" || message.kind === "error";
        const record = "channelId" in message ? message : undefined;
        const original = agent ? member ?? members?.find(m => record?.memberId ? m.id === record.memberId : m.name === message.author) : undefined;
        const role = record?.role ?? original?.role;
        const runtime = record?.runtime ?? original?.runtime;
        return <article className="mc-message" key={message.seq} data-kind={message.kind} data-role={role} data-conclusion={record?.conclusion || undefined}>
          <MessageAvatar role={role} name={message.author} kind={message.kind} />
          <div className="mc-message-body">
            <header><strong>{message.author}</strong>{record?.conclusion && <span className="mc-conclusion-label">讨论结论</span>}{runtime && <small>{runtime}{(record?.model || original?.model) && " / " + (record?.model || original?.model)}</small>}
              {record?.round && <span className="mc-round">第 {record.round} 轮</span>}
              {message.kind === "synced" && <span className="mc-round">已同步回频道</span>}
              <time dateTime={new Date(message.time).toISOString()}>{new Date(message.time).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
            </header>
            <SafeMathMarkdown content={message.text} />
            <ToolCalls calls={message.toolCalls} />
            {message.workspaceId && <button className="aw-button mc-open-task" onClick={() => {
              void getBridge().rpc("workspace/state", { workspaceId: message.workspaceId! }).then(s => onOpen(s.workspace)).catch(err => onError(String(err)));
            }}><GitBranch size={14} />打开 {message.workspaceMode === "solo" ? "Solo" : "Swarm"} 任务 <ArrowUpRight size={13} /></button>}
          </div>
        </article>;
      })}
      {live.map(speaker => <article key={speaker.memberId} className="mc-message mc-live" data-role={speaker.role}>
        <Avatar member={{ name: speaker.speaker, role: speaker.role }} />
        <div className="mc-message-body"><header><strong>{speaker.speaker}</strong><span className="mc-live-state" role="status"><Radio size={12} />{speaker.status || "正在发言…"}</span></header>
          {speaker.thinking && <details className="mc-tools"><summary><ChevronRight size={13}/>思考过程</summary><pre>{speaker.thinking}</pre></details>}
          {speaker.text && <SafeMathMarkdown content={speaker.text}/>}<ToolCalls calls={speaker.toolCalls} />
        </div></article>)}
    </div></div>
    {scroll.showJumpToBottom && <button className="aw-button mc-jump" onClick={scroll.jumpToBottom}><ArrowDown size={13}/>回到最新消息</button>}
  </div>;
}

export function latestConclusion(messages: Message[]) {
  const recent = messages.slice(messages.map(m => m.kind).lastIndexOf("handoff") + 1);
  return (recent.filter(m => m.kind === "agent" || m.kind === "synced" || m.kind === "system").at(-1)?.text ??
    recent.filter(m => m.kind === "user").at(-1)?.text ?? "").replace(/^来自与 .+? 的 1v1 讨论结论\s*\n+/, "").slice(0, 4000);
}

export function HandoffActions({ disabled, open }: { disabled: boolean; open: (mode: Mode) => void }) {
  return <div className="aw-inline mc-handoff-actions">
    <button className="aw-button aw-primary" aria-label="交给 Swarm 执行" disabled={disabled} onClick={() => open("swarm")}><GitBranch size={14}/>交给 Swarm 执行</button>
    <button className="aw-button" aria-label="转给单个 Agent 执行" disabled={disabled} onClick={() => open("solo")}><SquareTerminal size={14}/>转给单个 Agent 执行</button>
  </div>;
}

export interface HandoffValues { mode: Mode; goal: string; memberId?: string; requireReview?: boolean }
export function HandoffEditor({ mode, initial, team, busy, close, confirm }: { mode: Mode; initial: string; team: WorkspaceTeam;
  busy: boolean; close: () => void; confirm: (values: HandoffValues) => void }) {
  const writable = team.members.filter(m => m.capability === "write");
  const [goal, setGoal] = useState(initial);
  const [memberId, pick] = useState(writable.find(m => m.role === "developer")?.id ?? writable[0]?.id ?? "");
  const [review, setReview] = useState(false);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (goal.trim() && !busy) confirm({ mode, goal: goal.trim(), memberId: mode === "solo" ? memberId : undefined, requireReview: mode === "swarm" && review });
  }
  return <form className="mc-editor" onSubmit={submit}><header><strong>转交 {mode === "solo" ? "Solo" : "Swarm"} 执行</strong>
    <button type="button" className="sf-icon" aria-label="取消转交" onClick={close}><X size={16}/></button></header>
    <label>执行目标<textarea autoFocus aria-label="执行目标" rows={3} maxLength={4000} value={goal} onChange={e => setGoal(e.target.value)}/></label>
    <div className="mc-editor-footer">
      {mode === "solo" ? <label>执行成员<select aria-label="执行成员" value={memberId} onChange={e => pick(e.target.value)}>
        {writable.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
        : <label><input type="checkbox" checked={review} disabled={!team.members.some(m => m.role === "reviewer")} onChange={e => setReview(e.target.checked)}/>合入前独立审查</label>}
      <button className="aw-button aw-primary" aria-label="确认转交" disabled={busy || !goal.trim() || (mode === "solo" && !memberId)}>确认转交 <ArrowUpRight size={14}/></button>
    </div></form>;
}
