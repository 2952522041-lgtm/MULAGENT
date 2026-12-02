import { useState } from "react";
import { FileDiff, ListChecks, Network } from "lucide-react";
import type { Workspace, WorkspaceDetails, WorkspaceTask } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import type { WorkspacePage } from "../../store/studio-tabs";
import { useDaemonResource } from "../../store/useDaemonResource";
import { workspaceStatusLabels, workspaceTitle } from "../../store/project-workspaces";
import { CandidateActions } from "./CandidateActions";
import { OrcaSession } from "./OrcaSession";
import { Avatar } from "./OrcaFrame";
import { SwarmGraph } from "./SwarmGraph";
import { WorkspaceDiff } from "./WorkspaceDiff";
import { WorkspaceTaskList } from "./WorkspaceTaskViews";
import "./workspace.css";
import "./overview.css";

export function WorkspaceView({ workspace, page, taskId, onOpenTask, onView }: {
  workspace: Workspace; page: WorkspacePage; taskId?: string; onOpenTask: (task: WorkspaceTask) => void; onView: (page: WorkspacePage) => void;
}) {
  const { id: workspaceId, projectId } = workspace;
  const { value: details, error } = useDaemonResource(workspaceId, () => getBridge().rpc("workspace/state", { workspaceId }),
    event => event.type === "workspace_changed" && event.workspaceId === workspaceId);
  const { value: team } = useDaemonResource(page !== "agent" ? projectId : undefined, () => getBridge().rpc("workspace/team", { projectId }),
    event => event.type === "workspace_team_changed" && event.projectId === projectId);
  if (!details) return <p className={error ? "aw-error" : "sf-empty"}>{error || "正在读取任务…"}</p>;
  const latest = details.workspace;
  function open(id: string) {
    const task = details?.tasks.find(t => t.id === id);
    if (task) onOpenTask(task);
  }
  const candidate = <CandidateActions details={details} onOpen={open} />;
  if (page === "agent") {
    const task = details.tasks.find(t => t.id === (taskId || latest.leadTaskId));
    return task ? <OrcaSession key={task.id} details={details} task={task} onOpenTask={onOpenTask} candidate={candidate} /> : <p className="sf-empty">此任务会话已移除。</p>;
  }
  return <section className="ws-overview">
    <header className="ws-overview-header">
      <div className="ws-overview-title">
        <Network size={16} />
        <h2 title={latest.goal}>{workspaceTitle(latest)}</h2>
        <span className="ws-status-pill" data-status={latest.status}>{workspaceStatusLabels[latest.status]}</span>
      </div>
      <div className="ws-overview-controls">
        <nav className="ws-view-nav" aria-label="任务视图">
          {latest.mode === "swarm" && <button aria-current={page === "graph" ? "page" : undefined} onClick={() => onView("graph")}><Network />分工图</button>}
          <button aria-current={page === "tasks" ? "page" : undefined} onClick={() => onView("tasks")}><ListChecks />任务列表</button>
          <button aria-current={page === "diff" ? "page" : undefined} onClick={() => onView("diff")}><FileDiff />代码差异</button>
        </nav>
        {team && <div className="ws-roster" aria-label="项目团队">{team.members.map(member =>
          <span key={member.id} title={member.name + " · " + member.runtime}><Avatar member={member} /></span>)}</div>}
      </div>
    </header>
    {error && <p className="aw-error" role="alert">{error}</p>}
    {latest.candidate && candidate}
    {page === "graph" ? <SwarmGraph details={details} onOpen={open} candidate={candidate} /> :
      page === "tasks" ? <WorkspaceTaskList tasks={details.tasks} onOpen={open} /> :
      <GlobalDiff key={workspaceId} details={details} onOpen={onOpenTask} />}
  </section>;
}

function GlobalDiff({ details, onOpen }: { details: WorkspaceDetails; onOpen: (task: WorkspaceTask) => void }) {
  const { workspace, tasks } = details;
  const writers = tasks.filter(task => task.member.capability === "write");
  const [selection, select] = useState<string>();
  const key = selection ?? (workspace.candidate ? "@candidate" : writers[0]?.id);
  const task = writers.find(t => t.id === key);
  return <div className="ws-global-diff">
    <div className="ws-diff-picker"><label>比较范围 <select value={key ?? ""} onChange={e => select(e.target.value)}>
      {workspace.candidate && <option value="@candidate">集成候选 · {workspace.candidate.sha.slice(0, 8)}</option>}
      {writers.map(t => <option key={t.id} value={t.id}>{t.member.name} · {t.brief.title}</option>)}
    </select></label>{task && <button className="aw-button" onClick={() => onOpen(task)}>打开对话</button>}</div>
    {task || workspace.candidate ? <WorkspaceDiff key={key} workspace={workspace} task={task} /> : <p className="sf-empty">写任务或候选就绪后，可在此查看代码差异。</p>}
  </div>;
}
