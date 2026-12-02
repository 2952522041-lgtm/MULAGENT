import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import { AtSign, Hash, Send, Settings2, Square, UsersRound } from "lucide-react";
import { routedMeetingMentions, MeetingLiveSpeakerSchema, type RpcResult, type Workspace, type WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { Avatar } from "./OrcaFrame";
import { DiscussionLog, HandoffActions, HandoffEditor, latestConclusion, useDiscussionAction, useDiscussionState } from "./MeetingConversation";

interface Props {
  projectId: string; channelId: string; team: WorkspaceTeam; onDm: (id: string) => void;
  onSettings: () => void; onOpen: (workspace: Workspace) => void;
}
export function ProjectMeeting(props: Props) { return <ChannelView key={props.channelId} {...props}/>; }
function ChannelView({ channelId, projectId, team, onDm, onSettings, onOpen }: Props) {
  type State = RpcResult<"meeting/state">;
  const load = useCallback(() => getBridge().rpc("meeting/state", { channelId }), [channelId]);
  const updates = useCallback((event: Record<string, unknown>) => {
    if (event.projectId !== projectId || event.channelId !== channelId) return;
    if (event.type === "meeting_changed") return "refresh" as const;
    if (event.type === "meeting_output") {
      const speakers = MeetingLiveSpeakerSchema.array().safeParse(event.activeSpeakers);
      if (speakers.success) return (s: State) => s.running ? { ...s, activeSpeakers: speakers.data } : s;
    }
  }, [projectId, channelId]);
  const { state, error, setError } = useDiscussionState(load, updates);
  const { act, busy } = useDiscussionAction(setError);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<"auto" | "roundtable">("auto");
  const [handoff, setHandoff] = useState<{ mode: "solo" | "swarm"; through: number; initial: string }>();
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const members = team.members.filter(m => state?.channel.memberIds.includes(m.id));
  const token = /(?<![A-Za-z0-9_@])@([^@\s，。！？、)]*)$/.exec(draft.slice(0, caret));
  const choices = token && !dismissed ? [{ id: "all", name: "all" }, ...members].filter(m =>
    [m.name, m.id].some(text => text.toLowerCase().includes(token[1]!.toLowerCase()))) : [];
  function insertMention(member: { id: string; name: string }) {
    if (!token) return;
    const start = caret - (token[1]!.length + 1);
    const duplicate = members.some(m => m.id !== member.id && [m.id, m.name].some(alias => alias.toLowerCase() === member.name.toLowerCase()));
    const value = "@" + (duplicate || member.name.toLowerCase() === "all" ? member.id : member.name) + " ";
    setDraft(draft.slice(0, start) + value + draft.slice(caret));
    const end = start + value.length;
    setCaret(end); setDismissed(true);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(end, end); });
  }
  function send() {
    const text = draft.trim();
    if (!text || !state) return;
    void act(JSON.stringify(["send", channelId, text, mode]), async requestId => {
      await getBridge().rpc("meeting/send", { channelId, text, mentions: routedMeetingMentions(text, members), mode, requestId });
      setDraft(current => current === draft ? "" : current);
      setDismissed(true);
    });
  }
  function keys(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (choices.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault(); setHighlight((highlight + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
    } else if (choices.length && (e.key === "Tab" || e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault(); insertMention(choices[highlight % choices.length]!);
    } else if (e.key === "Escape") setDismissed(true);
    else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  }
  const last = state?.messages.at(-1);
  const running = !!state?.running;
  return <section className="mc-view" aria-label={state?.channel.name ?? "群聊频道"}>
    <header className="mc-channel-head">
      <div className="mc-channel-top"><div className="mc-channel-name"><Hash aria-hidden="true" size={18}/><h2>{state?.channel.name ?? "群聊频道"}</h2>
        <button className="sf-icon" aria-label="频道设置" title="频道设置" onClick={onSettings}><Settings2 size={15}/></button></div>
        <HandoffActions disabled={busy || running || !last || last.kind === "handoff"} open={mode =>
          setHandoff({ mode, through: last!.seq, initial: latestConclusion(state!.messages) })}/></div>
      <div className="mc-members"><UsersRound size={14} aria-label="频道成员"/>{members.map(m =>
        <button key={m.id} type="button" data-member-id={m.id} data-role={m.role} aria-label={`与${m.name}私聊`} title={`与${m.name}私聊`} onClick={() => onDm(m.id)}>
          <Avatar member={m}/><span>{m.name}</span></button>)}
        {state && !state.channel.memberIds.length && <span>请在频道设置中添加支持只读讨论的成员。</span>}
        {running && <span role="status" className="mc-live-state">第 {state?.currentRound} 轮讨论中</span>}
      </div>
    </header>
    <DiscussionLog messages={state?.messages ?? []} live={state?.activeSpeakers ?? []} members={members} empty="用 @ 点名成员，或向全频道发起圆桌讨论。"
      onOpen={onOpen} onError={setError}/>
    {error && <p className="aw-error" role="alert">{error}</p>}
    {handoff ? <HandoffEditor key={handoff.mode} {...handoff} team={team} busy={busy} close={() => setHandoff(undefined)} confirm={values => {
      void act(JSON.stringify(["handoff", handoff.through, values]), async requestId => {
        const result = await getBridge().rpc("meeting/handoff", { channelId, through: handoff.through, requestId, ...values });
        setHandoff(undefined); onOpen(result.workspace);
      });
    }}/> : <form className="mc-composer" onSubmit={e => { e.preventDefault(); send(); }}>
      {!!choices.length && <div className="mc-mentions" role="listbox" aria-label="提及成员">{choices.map((m, i) =>
        <button key={m.id} role="option" aria-selected={i === highlight % choices.length} type="button" onMouseDown={e => e.preventDefault()} onClick={() => insertMention(m)}>
          <AtSign size={13}/>{m.id === "all" ? "all · 所有成员" : m.name}{members.some(other => other.id !== m.id && other.name === m.name) && <small>{m.id}</small>}</button>)}</div>}
      <textarea ref={input} aria-label="群聊消息" placeholder="发消息或 @ 成员…" maxLength={8000} rows={2} value={draft}
        onChange={e => { setDraft(e.target.value); setCaret(e.target.selectionStart); setHighlight(0); setDismissed(false); }}
        onClick={e => setCaret(e.currentTarget.selectionStart)} onKeyUp={e => setCaret(e.currentTarget.selectionStart)} onKeyDown={keys}/>
      <div className="mc-composer-bar"><button type="button" aria-label="提及成员" title="提及成员" className="sf-icon" onClick={() => {
        const pos = input.current?.selectionStart ?? draft.length;
        const marker = pos && !/\s/.test(draft[pos - 1]!) ? " @" : "@";
        setDraft(draft.slice(0,pos) + marker + draft.slice(pos)); setCaret(pos + marker.length); setDismissed(false);
        requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(pos + marker.length, pos + marker.length); });
      }}><AtSign size={16}/></button>
        <select aria-label="讨论方式" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
          <option value="auto">智能 / @ 路由</option><option value="roundtable">强制多轮圆桌</option>
        </select>
        <div className="mc-send-buttons">{running && <button className="aw-button" type="button" disabled={busy}
          onClick={() => void act("stop", async () => { await getBridge().rpc("meeting/stop", { channelId }); })}><Square size={12}/>停止本轮讨论</button>}
          <button className="aw-button aw-primary" aria-label={running ? "插话并重新讨论" : "发送讨论"} disabled={!state?.channel.memberIds.length || busy || !draft.trim()}>
            {running ? "插话并重新讨论" : "发送讨论"}<Send size={13}/>
          </button></div>
      </div></form>}
  </section>;
}
