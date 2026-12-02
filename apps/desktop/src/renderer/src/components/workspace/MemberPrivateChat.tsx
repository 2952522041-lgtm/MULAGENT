import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, CornerUpLeft, Hash, LockKeyhole, Send, Square, X } from "lucide-react";
import { MeetingLiveSpeakerSchema, type RpcResult, type Workspace, type WorkspaceMember, type WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { Avatar, OrcaFrame, duration } from "./OrcaFrame";
import { DiscussionLog, HandoffActions, HandoffEditor, latestConclusion, useDiscussionAction, useDiscussionState } from "./MeetingConversation";

interface Props {
  projectId: string; channelId?: string; member: WorkspaceMember; team: WorkspaceTeam;
  onChannel: () => void; onOpen: (workspace: Workspace) => void;
}
export function MemberPrivateChat(props: Props) {
  return <PrivateView key={JSON.stringify([props.projectId, props.channelId, props.member.id])} {...props}/>;
}

function PrivateView({ projectId, channelId, member, team, onChannel, onOpen }: Props) {
  type State = RpcResult<"meeting/dmState">;
  const memberId = member.id;
  const scope = { projectId, channelId, memberId };
  const load = useCallback(() => getBridge().rpc("meeting/dmState", { projectId, channelId, memberId }), [projectId, channelId, memberId]);
  const updates = useCallback((event: Record<string, unknown>) => {
    if (event.projectId !== projectId || (event.channelId ?? undefined) !== channelId) return;
    if (channelId && event.type === "meeting_changed") return "refresh" as const;
    if (event.memberId !== memberId) return;
    if (event.type === "meeting_dm_changed") return "refresh" as const;
    if (event.type === "meeting_dm_output") {
      const live = MeetingLiveSpeakerSchema.nullable().safeParse(event.live);
      if (live.success) return (state: State) => state.running ? { ...state, live: live.data } : state;
    }
  }, [projectId, channelId, memberId]);
  const { state, error, setError } = useDiscussionState(load, updates);
  const { act, busy } = useDiscussionAction(setError);
  const [compact, setCompact] = useState(false);
  const [draft, setDraft] = useState("");
  const [handoff, setHandoff] = useState<{ mode: "swarm" | "solo"; initial: string }>();
  const [summary, setSummary] = useState<string>();
  const running = !!state?.running;
  const startedAt = state?.startedAt;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!startedAt) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const last = state?.messages.at(-1);
  const submit = () => {
    if (!draft.trim() || !state) return;
    void act(JSON.stringify(["send", draft.trim()]), async requestId => {
      await getBridge().rpc("meeting/dmSend", { ...scope, text: draft.trim(), requestId });
      setDraft(current => current === draft ? "" : current);
    });
  };
  const inspector = <aside className="mc-inspector" data-role={member.role}>
    <section><header><Avatar member={member}/><strong>{member.name}</strong></header><p>{member.instructions}</p>
      <dl><dt>适用任务</dt><dd>{member.when}</dd><dt>CLI / 模型</dt><dd>{member.runtime} / {member.model || "CLI 默认"}</dd>
        {member.effort && <><dt>思考强度</dt><dd>{member.effort}</dd></>}</dl>
    </section>
    {channelId && <section><h3>来源频道</h3><button className="aw-link" onClick={onChannel}><Hash size={14}/>{state?.channelName ?? "打开频道"}<ArrowUpRight size={13}/></button>
      {state?.context && <details className="mc-tools"><summary>频道背景摘要</summary><pre>{state.context}</pre></details>}
      <button className="aw-button" aria-label="将结论同步回群聊" disabled={!last || busy || running} onClick={() => { setHandoff(undefined); setSummary(latestConclusion(state!.messages)); }}>
        <CornerUpLeft size={14}/>将结论同步回群聊</button></section>}
    <section><h3>转交执行</h3><HandoffActions disabled={!last || last.kind === "handoff" || busy || running} open={mode => {
      setSummary(undefined); setHandoff({ mode, initial: latestConclusion(state!.messages) });
    }}/></section>
  </aside>;
  return <OrcaFrame title={<div className="mc-dm-title" data-role={member.role}><Avatar member={member}/><strong>{member.name}</strong>
    <span><LockKeyhole size={12}/>只读私聊</span><small>{member.runtime} {member.model} {member.effort}</small>
    <span className="mc-dm-status" data-running={running}>{running ? `发言中 ${duration(now - (startedAt ?? now))}` : "就绪"}</span></div>} inspector={inspector}
    actions={<><button className="aw-button" aria-pressed={compact} onClick={() => setCompact(!compact)}>{compact ? "富对话模式" : "紧凑 CLI 模式"}</button>{running && <button className="aw-button" onClick={() => void act("stop", async () => { await getBridge().rpc("meeting/dmStop", scope); })}>
      <Square size={12}/>停止发言</button>}</>}>
    <section className="mc-view mc-dm-view">
      <DiscussionLog compact={compact} messages={state?.messages ?? []} live={state?.live ? [state.live] : []} member={member}
        empty={`与${member.name}在仓库只读快照上讨论方案。`} onOpen={onOpen} onError={setError}/>
      {error && <p role="alert" className="aw-error">{error}</p>}
      {handoff ? <HandoffEditor {...handoff} team={team} busy={busy} close={() => setHandoff(undefined)} confirm={values => {
        void act(JSON.stringify(["handoff", values]), async requestId => {
          const result = await getBridge().rpc("meeting/dmHandoff", { ...scope, goal: values.goal, mode: values.mode,
            targetMemberId: values.memberId, requireReview: values.requireReview, requestId });
          setHandoff(undefined); onOpen(result.workspace);
        });
      }}/> : summary !== undefined ? <form className="mc-editor" onSubmit={e => {
        e.preventDefault(); if (!channelId || !summary.trim()) return;
        void act(JSON.stringify(["sync", summary.trim()]), async requestId => {
          await getBridge().rpc("meeting/dmSyncToChannel", { projectId, channelId, memberId, summary: summary.trim(), requestId }); setSummary(undefined);
        });
      }}><header><strong>同步到 #{state?.channelName}</strong><button className="sf-icon" type="button" aria-label="取消同步" onClick={() => setSummary(undefined)}><X size={15}/></button></header>
        <label>同步摘要<textarea autoFocus aria-label="同步摘要" value={summary} onChange={e => setSummary(e.target.value)} maxLength={8000} rows={4}/></label>
        <div className="mc-editor-footer"><button className="aw-button aw-primary" aria-label="确认同步" disabled={busy || !summary.trim()}>确认同步</button></div></form> :
        <form className="mc-composer" onSubmit={e => { e.preventDefault(); submit(); }}>
          <textarea rows={2} aria-label="私聊消息" placeholder={`向${member.name}提问…`} maxLength={8000} value={draft} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); } }}/>
          <div className="mc-composer-bar"><span className="mc-private-note"><LockKeyhole size={12}/>只读讨论</span>
            <button className="aw-button aw-primary" aria-label="发送私聊" disabled={!state || !draft.trim() || busy}>{running ? "插话" : "发送"}<Send size={13}/></button></div>
        </form>}
    </section>
  </OrcaFrame>;
}
