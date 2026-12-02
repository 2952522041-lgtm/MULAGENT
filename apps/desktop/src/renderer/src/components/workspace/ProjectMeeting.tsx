import { useEffect, useRef, useState } from "react";
import type { RpcResult, Workspace, WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";

import { SafeMathMarkdown } from "../ChatContent";

export function ProjectMeeting({ projectId, team, onOpen }: {
  projectId: string; team: WorkspaceTeam; onOpen: (workspace: Workspace) => void;
}) {
  const [state, setState] = useState<RpcResult<"meeting/state">>();
  const [picks, setPicks] = useState<string[]>();
  const [draft, setDraft] = useState("");
  const reviewedThrough = useRef(0);
  const [conclusion, setConclusion] = useState<string | null>(null);
  const [requireReview, setRequireReview] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef({ key: "", id: "" });
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const members = team.members.filter(member => ["codex", "agy", "cli:claude", "cli:gemini"].includes(member.runtime));
  const selected = (picks ?? members.filter(m => m.role === "lead" || m.role === "architect").map(m => m.id))
    .filter(id => members.some(m => m.id === id));
  const last = state?.messages.at(-1);
  const blocked = busy || !state || !!state.speaker;
  useEffect(() => {
    const bridge = getBridge();
    let revision = 0;
    function refresh() {
      const version = ++revision;
      void bridge.rpc("meeting/state", { projectId }).then(result => {
        if (version === revision) setState(result);
      }).catch(reason => { if (version === revision) setError(String(reason)); });
    }
    const off = bridge.onEvent(event => {
      if (event.type === "meeting_output" && event.projectId === projectId && Array.isArray(event.live)) {
        const live = event.live.filter((item): item is { speaker: string; text: string; status?: string } =>
          item && typeof item.speaker === "string" && typeof item.text === "string" && (item.status === undefined || typeof item.status === "string"));
        setState(current => current?.speaker ? { ...current, live } : current);
      }
      if (event.type === "daemon_reconnected" || event.type === "meeting_changed" && event.projectId === projectId) refresh();
    });
    refresh();
    return () => { revision++; off(); };
  }, [projectId]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last?.seq, state?.speaker, state?.live]);

  function requestId(key: string) {
    if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
    return request.current.id;
  }
  async function send() {
    if (blocked || !draft.trim() || !selected.length) return;
    setBusy(true); setError("");
    try {
      await getBridge().rpc("meeting/send", { projectId, text: draft.trim(), memberIds: selected,
        requestId: requestId(JSON.stringify(["send", draft.trim(), selected])) });
      setDraft(""); request.current.key = ""; follow.current = true;
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }
  async function handoff() {
    if (blocked || !last || !conclusion?.trim()) return;
    setBusy(true); setError("");
    try {
      const { workspace } = await getBridge().rpc("meeting/handoff", { projectId, through: reviewedThrough.current, goal: conclusion.trim(), requireReview,
        requestId: requestId(JSON.stringify(["handoff", reviewedThrough.current, conclusion, requireReview])) });
      setConclusion(null); onOpen(workspace);
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }
  return <section className="aw-meeting">
    <div className="aw-meeting-head"><h2>项目群聊</h2>
      <button className="aw-button" disabled={blocked || !last || last.kind === "handoff"} onClick={() => {
        reviewedThrough.current = last!.seq;
        const recent = state!.messages.slice(state!.messages.map(m => m.kind).lastIndexOf("handoff") + 1);
        setConclusion((recent.filter(m => m.kind === "agent").at(-1)?.text ?? recent.find(m => m.kind === "user")?.text ?? "").slice(0, 4000));
      }}>交给 Lead 执行</button></div>
    <div className="aw-meeting-log custom-scroll" ref={log} aria-label="讨论记录" onScroll={event => {
      const el = event.currentTarget; follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
    }}>
      {state?.messages.map(m => <article key={m.seq} data-kind={m.kind}><header><strong>{m.author}</strong>
        <time>{new Date(m.time).toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit"})}</time></header>
        {m.kind === "agent" ? <SafeMathMarkdown content={m.text} /> : <p>{m.kind === "handoff" && "已交给 Lead 执行 · "}{m.text}</p>}
        {m.workspaceId && <button className="aw-link" onClick={() => {
          void getBridge().rpc("workspace/state", {workspaceId:m.workspaceId!}).then(result => onOpen(result.workspace)).catch(err => setError(String(err)));
        }}>打开执行任务 ↗</button>}</article>)}
      {state?.speaker && <article><p role="status">{state.speaker} 正在发言…
        <button className="aw-button" onClick={() => void getBridge().rpc("meeting/stop", { projectId }).catch(err => setError(String(err)))}>停止本轮讨论</button></p>
        {state.live?.map((line, i) => <div key={i}><strong>{line.speaker}</strong><SafeMathMarkdown content={line.text} />{line.status && <small role="status">{line.status}</small>}</div>)}</article>}
    </div>
    {error && <p role="alert" className="aw-error">{error}</p>}
    {conclusion !== null ? <div className="aw-meeting-compose">
      <label><input type="checkbox" checked={requireReview} onChange={e => setRequireReview(e.target.checked)} /> 合入前独立审查</label>
      <label>执行目标<textarea value={conclusion} onChange={e => setConclusion(e.target.value)} maxLength={4000} rows={4}/></label>
      <div className="aw-inline"><button className="aw-button aw-primary" disabled={blocked || !conclusion.trim()} onClick={() => void handoff()}>确认执行</button>
        <button className="aw-button" onClick={() => setConclusion(null)}>继续讨论</button></div>
    </div> : <form className="aw-meeting-compose" onSubmit={e => {e.preventDefault(); void send();}}>
      <fieldset className="aw-inline"><legend>本轮发言成员</legend>{members.map(m => <label key={m.id}>
        <input type="checkbox" checked={selected.includes(m.id)} onChange={e => setPicks(e.target.checked ? [...selected,m.id] : selected.filter(id => id !== m.id))}/> {m.name}</label>)}</fieldset>
      <textarea aria-label="群聊消息" placeholder="提出方案、追问或补充约束…" maxLength={8000} rows={2} value={draft} onChange={e => setDraft(e.target.value)} />
      <button className="aw-button aw-primary" disabled={blocked || !selected.length || !draft.trim()}>发送讨论</button>
    </form>}
  </section>;
}
