import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, useNodesInitialized, useReactFlow, type Node, type NodeProps } from "@xyflow/react";
import { ArrowUpRight, ChevronDown, CircleDot, Clock3, GitMerge, Radio, Send, X } from "lucide-react";
import { agentRuntimeLabel, type WorkspaceBoardItem, type WorkspaceDetails, type WorkspaceEntry, type WorkspaceTask } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { errorText, useDaemonResource } from "../../store/useDaemonResource";
import { useTheme } from "../../store/useTheme";
import { activityText, shortCommits, toolLabel } from "./activity-text";
import { Avatar, duration, Status } from "./OrcaFrame";
import { candidateNodeId, layoutSwarm, type SwarmLinkKind } from "./swarm-layout";
import "@xyflow/react/dist/style.css";
import "./swarm.css";

type Stats = NonNullable<WorkspaceTask["diffStats"]>;
type TaskNode = Node<{ task: WorkspaceTask; stats?: Stats; now: number; open: () => void }, "task">;
type CandidateNode = Node<{ workspace: WorkspaceDetails["workspace"]; review?: WorkspaceTask }, "candidate">;
type GraphNode = TaskNode | CandidateNode;
const kinds = { dispatch: "派发", report: "汇报", lead: "Lead 指令", question: "待答复", validation: "验证", system: "系统" };
const roles = { lead: "Lead", developer: "开发者", architect: "架构师", designer: "设计师", reviewer: "审查员" };
const validation = { pending: "验证中", passed: "验证通过", failed: "验证失败", skipped: "未配置验证" };
const active = (task: WorkspaceTask) => ["running", "validating", "stopping"].includes(task.status);
const time = (stamp: number) => new Date(stamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const elapsed = (task: WorkspaceTask, now: number) => task.activeMs + (task.activeSince ? Math.max(0, now - task.activeSince) : 0);

function TaskCard({ data, selected }: NodeProps<TaskNode>) {
  const { task, stats, now } = data;
  const activity = shortCommits(toolLabel(task.reason || (active(task) ? task.activitySummary || "正在工作" : task.report?.summary || task.activitySummary) || ""));
  return <article className="sg-task" data-role={task.member.role} data-status={task.status} data-selected={selected} data-task-id={task.id}>
    <Handle type="target" position={Position.Left} />
    <div className="sg-card-head"><Avatar member={task.member} /><strong>{task.member.name}</strong>
      <button type="button" className="nodrag nopan sg-open" aria-label={`打开${task.member.name}对话`}
        onClick={event => { event.stopPropagation(); data.open(); }}><ArrowUpRight size={15} /></button></div>
    <div className="sg-model" title={task.effectiveModel || task.member.model}>{agentRuntimeLabel(task.member.runtime)}{(task.effectiveModel || task.member.model) && " · " + (task.effectiveModel || task.member.model)}</div>
    <div className="sg-title" title={task.brief.deliverable}>{task.parentId ? task.brief.title : task.brief.deliverable.split("\n")[0]}</div>
    <div className="sg-activity" title={activity || undefined}>{activity || (task.status === "queued" ? "等待执行" : "等待会话")}</div>
    <div className="sg-card-foot"><Status task={task} />
      {stats && <span className="sg-stats" title={`${stats.files} 个变更文件`}><i>+{stats.additions}</i> <b>−{stats.deletions}</b></span>}
      <small title="活动耗时"><Clock3 size={10} />{duration(elapsed(task, now))}</small></div>
    <Handle type="source" position={Position.Right} />
  </article>;
}

function CandidateCard({ data, selected }: NodeProps<CandidateNode>) {
  const { workspace, review } = data;
  const c = workspace.candidate;
  const stateLabel = !c ? "等待集成提交" : workspace.status === "merged" ? "已合入目标分支" : workspace.status === "ready" ? "验证就绪 · 可合入" : "候选已生成";
  return <article className="sg-candidate" data-selected={selected} data-ready={Boolean(c)}>
    <Handle type="target" position={Position.Left} />
    <div className="sg-card-head">
      <span className="sg-candidate-icon"><GitMerge size={15} /></span>
      <strong>候选集成与交付</strong>
    </div>
    <div className="sg-commit">{c ? c.sha.slice(0, 8) : "尚无候选提交"}</div>
    <div className="sg-candidate-state">{stateLabel}</div>
    <div className="sg-card-foot">
      <span className="sf-pill" data-tone={c?.validation === "passed" ? "ok" : c?.validation === "failed" ? "err" : undefined}>
        {c ? validation[c.validation] : "待集成"}
      </span>
      {c?.reviewRequired && (
        <span className="sg-review-note">
          {review?.report?.verdict === "approve" ? "审查通过" : review?.report?.verdict === "reject" ? "需修改" : "待审查"}
        </span>
      )}
    </div>
  </article>;
}
const nodeTypes = { task: TaskCard, candidate: CandidateCard };

function useDiffStats(workspaceId: string, tasks: WorkspaceTask[]) {
  const [stats, setStats] = useState<Record<string, Stats>>({});
  const signature = JSON.stringify(tasks.filter(t => t.member.capability === "write" && t.inputSha && (t.worktreePath || t.commitSha))
    .map(t => [t.id, t.status, t.commitSha, t.worktreePath]));
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const rows: [string, string, string | null, string | null][] = JSON.parse(signature);
    let reading = false;
    async function refresh(first: boolean) {
      if (reading || document.hidden || !alive) return;
      reading = true;
      const queue = rows.filter(([, status]) => first || ["running", "validating", "waiting_user"].includes(status));
      let index = 0;
      async function worker() {
        while (alive && index < queue.length) {
          const [taskId] = queue[index++]!;
          try {
            const result = await getBridge().rpc("workspace/taskLiveDiff", { workspaceId, taskId, summaryOnly: true });
            if (alive) setStats(current => {
              const next = { files: result.files.length, additions: result.totalAdditions, deletions: result.totalDeletions };
              const old = current[taskId];
              return old && old.files === next.files && old.additions === next.additions && old.deletions === next.deletions ? current : { ...current, [taskId]: next };
            });
          } catch { /* Preparation or cleanup can remove a worktree between state updates. */ }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
      reading = false;
      clearTimeout(timer);
      if (alive && !document.hidden && queue.length) timer = setTimeout(() => void refresh(false), 5000);
    }
    const visible = () => { clearTimeout(timer); if (!document.hidden) void refresh(true); };
    document.addEventListener("visibilitychange", visible);
    visible();
    return () => { alive = false; clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [workspaceId, signature]);
  return stats;
}

const edgePalettes: Record<"dark" | "light", Record<SwarmLinkKind, string>> = {
  dark: { dispatch: "#939cb0", dependency: "#7ca8e8", review: "#ba94e8", integration: "#58c494" },
  light: { dispatch: "#6c7484", dependency: "#3a6cd4", review: "#834ec4", integration: "#1b8e5e" },
};

function FitGraph({ signature }: { signature: string }) {
  const measured = useNodesInitialized();
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!measured) return;
    const frame = requestAnimationFrame(() => { void fitView({ padding: 0.1, maxZoom: 1, duration: 0 }); });
    return () => cancelAnimationFrame(frame);
  }, [measured, signature, fitView]);
  return null;
}

export function SwarmGraph({ details, onOpen, candidate }: {
  details: WorkspaceDetails; onOpen: (taskId: string) => void; candidate: ReactNode;
}) {
  const { workspace, tasks } = details;
  const { resolved: theme } = useTheme();
  const edgeColors = edgePalettes[theme];
  const [selected, select] = useState<string>();
  const [now, setNow] = useState(Date.now);
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({});
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function preview(id?: string) {
    clearTimeout(clickTimer.current);
    select(id);
  }
  useEffect(() => () => clearTimeout(clickTimer.current), []);
  const selectedTask = tasks.find(t => t.id === selected);
  const layout = useMemo(() => layoutSwarm(details), [details]);
  const stats = useDiffStats(workspace.id, tasks);
  const nodes: GraphNode[] = [
    ...tasks.map((task): TaskNode => ({ id: task.id, type: "task", position: layout.positions.get(task.id)!,
      width: 226, measured: measured[task.id], ariaLabel: `${task.member.name} · ${task.brief.title}`, selected: selected === task.id,
      data: { task, now, stats: stats[task.id] ?? task.diffStats, open: () => onOpen(task.id) } })),
    { id: candidateNodeId, type: "candidate", position: layout.positions.get(candidateNodeId)!, width: 226, measured: measured[candidateNodeId],
      selected: selected === candidateNodeId, ariaLabel: "候选集成与交付",
      data: { workspace, review: tasks.find(t => t.id === workspace.candidate?.reviewTaskId) } },
  ];
  const edges = layout.edges.map(link => {
    const color = edgeColors[link.kind];
    const target = tasks.find(t => t.id === link.target);
    const animated = target ? active(target) : workspace.candidate?.validation === "pending";
    return { ...link, id: [link.kind, link.source, link.target].join("/"), animated,
      style: { stroke: color, strokeWidth: link.kind === "integration" ? 2 : 1.6, strokeDasharray: link.kind === "dependency" ? "5 5" : link.kind === "review" ? "3 4" : undefined },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 13, height: 13 } };
  });
  const structure = nodes.map(n => n.id + "/" + n.position.x + "/" + n.position.y).join(",");
  const working = tasks.some(active);
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);

  return <section className="sg" aria-label="Swarm 分工总控">
    <div className="sg-map" data-preview={Boolean(selected)}>
      <ReactFlow<GraphNode> nodes={nodes} edges={edges} nodeTypes={nodeTypes} colorMode={theme} fitView fitViewOptions={{ padding: 0.14, maxZoom: 1 }}
        minZoom={0.12} maxZoom={1.8} nodesDraggable={false} nodesConnectable={false}
        elementsSelectable={true} edgesFocusable={false} edgesReconnectable={false} connectOnClick={false} zoomOnDoubleClick={false} deleteKeyCode={null}
        onNodesChange={changes => {
          // Controlled nodes retain the DOM measurements when task data or selection changes.
          if (!changes.some(change => change.type === "dimensions")) return;
          setMeasured(old => {
            let next = old;
            for (const change of changes) {
              if (change.type !== "dimensions" || !change.dimensions) continue;
              const { width, height } = change.dimensions;
              if (old[change.id]?.width === width && old[change.id]?.height === height) continue;
              if (next === old) next = { ...old };
              next[change.id] = { width, height };
            }
            return next;
          });
        }}
        onKeyDown={e => {
          const node = (e.target as HTMLElement).closest<HTMLElement>(".react-flow__node");
          if (e.target !== node || !node) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); preview(node.dataset.id); }
          if (e.key === "Escape") preview();
        }}
        onNodeClick={(_, node) => {
          clearTimeout(clickTimer.current);
          // Let a double click open the conversation before a drawer reflows the canvas.
          clickTimer.current = setTimeout(() => select(node.id), 260);
        }}
        onPaneClick={() => preview()}
        onNodeDoubleClick={(_, node) => { clearTimeout(clickTimer.current); if (node.type === "task") onOpen(node.id); else preview(node.id); }}
        proOptions={{ hideAttribution: true }}>
        <FitGraph signature={structure + Boolean(selected)} />
        <Background color={theme === "light" ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.12)"} gap={22} size={1.2} /><Controls showInteractive={false} />
      </ReactFlow>
      <div className="sg-legend" aria-label="连线图例">{(["dispatch", "dependency", "review", "integration"] as const).map((k, i) =>
        <span key={k}><i style={{ borderColor: edgeColors[k], borderTopStyle: k === "dispatch" || k === "integration" ? "solid" : "dashed" }} />{["派发", "依赖", "审查", "集成"][i]}</span>)}</div>
      {selectedTask && <Preview key={selectedTask.id} workspace={workspace} task={selectedTask} onOpen={() => onOpen(selectedTask.id)} onClose={() => select(undefined)} />}
      {selected === candidateNodeId && <aside className="sg-preview" aria-label="候选预览">
        <div className="sg-peek-head"><strong>候选集成与交付</strong>
          <button type="button" aria-label="关闭预览" onClick={() => select(undefined)}><X size={15} /></button></div>
        <div className="sg-peek-body">
          {workspace.candidate ? candidate : <p className="sf-muted">Lead 集成提交后，可以在此查看验证和审查结果。</p>}
        </div>
      </aside>}
    </div>
    <Board key={workspace.id} workspaceId={workspace.id} onOpen={onOpen} />
  </section>;
}

function Preview({ workspace, task, onOpen, onClose }: {
  workspace: WorkspaceDetails["workspace"]; task: WorkspaceTask; onOpen: () => void; onClose: () => void;
}) {
  const recent = useRef<WorkspaceEntry[]>([]);
  const { value: data, error } = useDaemonResource(task.id, async () => {
    const scope = { workspaceId: workspace.id, taskId: task.id };
    const [history, live] = await Promise.all([
      getBridge().rpc("workspace/history", { ...scope, afterSeq: recent.current.at(-1)?.seq ?? 0 }),
      getBridge().rpc("workspace/liveOutput", scope),
    ]);
    recent.current = [...recent.current, ...history].slice(-5);
    return { history: recent.current, live };
  }, e => e.workspaceId === workspace.id && (e.type === "workspace_changed" || e.type === "workspace_output" && e.taskId === task.id));
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const request = useRef<{ text: string; id: string } | null>(null);
  const closed = ["merged", "cancelled"].includes(workspace.status) || ["cancelled", "stopping"].includes(task.status);
  async function send() {
    const content = draft.trim();
    if (sending || !content || closed) return;
    setSending(true);
    if (!request.current || request.current.text !== content) request.current = { text: content, id: crypto.randomUUID() };
    try {
      const entry = await getBridge().rpc("workspace/send", { workspaceId: workspace.id, taskId: task.id, content, requestId: request.current.id });
      setFeedback(entry.delivery === "queued" ? "指令已排队" : "指令已发送");
      request.current = null;
      setDraft("");
    } catch (e) { setFeedback(errorText(e)); }
    finally { setSending(false); }
  }
  return <aside className="sg-preview sg-task-preview" aria-label="任务预览">
    <div className="sg-peek-head" data-role={task.member.role}>
      <Avatar member={task.member} />
      <div className="sg-peek-title">
        <strong>{task.member.name}</strong>
        <Status task={task} />
      </div>
      <button type="button" aria-label="关闭预览" onClick={onClose}><X size={15} /></button>
    </div>
    <div className="sg-peek-content">
      <div className="sg-brief">
        <h3>{task.brief.title}</h3>
        <p>{task.brief.deliverable}</p>
        {task.brief.scope.length > 0 && <div className="sg-paths">{task.brief.scope.map(path => <code key={path}>{path}</code>)}</div>}
        <details><summary>验收标准与共享约定</summary><p>{task.brief.acceptance}</p><p>{task.brief.interfaces}</p></details>
      </div>
      <div className="sg-recent-section">
        <h4>最近动态</h4>
        {error && <p role="alert" className="aw-error">{error}</p>}
        <ul className="sg-recent">{data?.history.map(e => <li key={e.seq}><time>{time(e.time)}</time><span>{activityText(e)}</span></li>)}</ul>
        {(data?.live.text || data?.live.thinking) && <div className="sg-live" aria-label="实时输出">{activityText({ text: data.live.text || "正在思考…" })}</div>}
      </div>
    </div>
    <div className="sg-peek-foot">
      {!closed && <form onSubmit={e => { e.preventDefault(); void send(); }}>
        <input aria-label="给 Agent 的快捷消息" maxLength={16000} placeholder={task.status === "waiting_user" ? "回复这个问题…" : "给 Agent 一条指令…"}
          value={draft} onChange={e => { setDraft(e.target.value); setFeedback(""); }} disabled={sending} />
        <button className="aw-button aw-primary" aria-label="发送指令" title="发送指令" disabled={sending || !draft.trim()}><Send size={14} /></button>
      </form>}
      {feedback && <p role="status" className="sg-feedback">{feedback}</p>}
      <button className="aw-button sg-full" onClick={onOpen}>打开完整对话 <ArrowUpRight size={14} /></button>
    </div>
  </aside>;
}

function Board({ workspaceId, onOpen }: { workspaceId: string; onOpen: (taskId: string) => void }) {
  const { value: data, error } = useDaemonResource(workspaceId, () => getBridge().rpc("workspace/board", { workspaceId, limit: 200 }),
    e => e.workspaceId === workspaceId && e.type === "workspace_changed");
  const [expanded, setExpanded] = useState(true);
  const [role, setRole] = useState("");
  const [kind, setKind] = useState("");
  const entries = (data ?? []).filter(e => (!role || e.role === role) && (!kind || e.kind === kind));
  const current = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && current.current) current.current.scrollTop = current.current.scrollHeight;
  }, [entries.at(-1)?.seq, expanded, role, kind]);
  const jump = (entry: WorkspaceBoardItem) => onOpen((entry.kind === "dispatch" || entry.kind === "report") && entry.relatedTaskId || entry.taskId);
  return <section className="sg-board" aria-label="协作动态板">
    <header>
      <button className="sg-heading" type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        <Radio size={14} />
        <span>协作动态</span>
        {data && <span className="sg-board-count">{entries.length}</span>}
        <ChevronDown size={13} style={{ transform: expanded ? undefined : "rotate(-90deg)" }} />
      </button>
      {expanded && <div className="sg-filters">
        <select aria-label="按角色筛选动态" value={role} onChange={e => setRole(e.target.value)}>
          <option value="">全部角色</option>{Object.entries(roles).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label="按类型筛选动态" value={kind} onChange={e => setKind(e.target.value)}>
          <option value="">全部类型</option>{Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>}
    </header>
    {expanded && <div className="sg-board-feed" ref={current} onScroll={e => {
      const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 18;
    }}>
      {error && <p className="aw-error" role="alert">{error}</p>}
      {!error && !entries.length && <p className="sf-muted">{role || kind ? "没有符合筛选的动态。" : "派发、提问、汇报和验证记录会显示在这里。"}</p>}
      {entries.map(row => <button key={row.seq} className="sg-event" data-role={row.role} data-kind={row.kind} onClick={() => jump(row)} title={shortCommits(row.text)}>
        <time>{time(row.time)}</time>
        <span className="sg-person"><CircleDot size={9} />{row.memberName}</span>
        <span className="sg-kind">{kinds[row.kind]}</span>
        <span className="sg-event-text">{shortCommits(row.text)}</span>
        <ArrowUpRight size={13} />
      </button>)}
    </div>}
  </section>;
}
