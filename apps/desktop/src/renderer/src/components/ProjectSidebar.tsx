import { useState } from "react";
import { FolderPlus, Plus, FolderMinus, Terminal, Trash2 } from "lucide-react";
import type { ProjectRow, Workspace } from "@simflow/protocol";
import { workspaceStatusLabels, workspaceTitle } from "../store/project-workspaces";
import "./project-sidebar.css";

interface ProjectSidebarProps {
  projects: ProjectRow[];
  hiddenProjects: ProjectRow[];
  onRestore: (id: string) => void;
  current?: ProjectRow;
  workspaces: Workspace[];
  selected?: string;
  error?: string;
  adding: boolean;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onHide: (id: string) => void;
  onOpen: (workspace: Workspace) => void;
  onNew: (id: string) => void;
  onDelete: (workspace: Workspace, confirmedStopped?: boolean) => Promise<void>;
}

export function ProjectSidebar(props: ProjectSidebarProps) {
  const [confirmWorkspace, setConfirmWorkspace] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const uncertainStop = deleteError.includes("执行会话的退出尚未确认");
  return <aside className="project-sidebar" aria-label="项目侧栏">
    <div className="project-sidebar-heading">
      {props.current ? <select className="simflow-select min-w-0 flex-1" aria-label="切换项目" value={props.current.id}
        onChange={event => props.onSelect(event.currentTarget.value)}>
        {props.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select> : <h2>项目</h2>}
      {props.current && <button className="project-sidebar-icon" aria-label="从侧栏移除当前项目" title="从侧栏移除，可重新打开仓库恢复"
        onClick={() => props.current && props.onHide(props.current.id)}><FolderMinus/></button>}
      <button className="project-sidebar-icon" disabled={props.adding} onClick={props.onAdd} aria-label="打开 Git 仓库"><FolderPlus/></button>
    </div>
    {props.hiddenProjects.length > 0 && <details><summary>已隐藏项目（{props.hiddenProjects.length}）</summary>
      {props.hiddenProjects.map(project => <button key={project.id} onClick={() => props.onRestore(project.id)}>恢复 {project.name}</button>)}
    </details>}
    {props.current && <div className="project-sidebar-heading"><h2>开发任务</h2>
      <button className="project-sidebar-icon" aria-label="新建开发任务" onClick={() => props.current && props.onNew(props.current.id)}><Plus/></button>
    </div>}
    <nav className="project-sidebar-list custom-scroll" aria-label="开发任务">
      {props.error && <p role="alert">{props.error}</p>}
      {props.workspaces.map(workspace => (
        <div key={workspace.id} className="project-sidebar-run"><div className="project-sidebar-run-line">
        <button type="button" className="project-sidebar-row"
          aria-current={props.selected === workspace.id ? "page" : undefined}
          title={`${workspaceTitle(workspace)} · ${workspaceStatusLabels[workspace.status]}`}
          onClick={() => props.onOpen(workspace)}>
          <Terminal className="project-sidebar-row-icon" />
          <span className="project-sidebar-title">{workspaceTitle(workspace)}</span>
          <span className="project-sidebar-dot" data-state={workspace.status}>
            <span className="sr-only">{workspaceStatusLabels[workspace.status]}</span>
          </span>
        </button>
        <button type="button" className="project-sidebar-icon project-sidebar-delete" aria-label={`删除开发任务 ${workspaceTitle(workspace)}`}
          onClick={() => { setConfirmWorkspace(workspace.id); setDeleteError(""); }} disabled={deleting}><Trash2 /></button></div>
        {confirmWorkspace === workspace.id && <div className="project-sidebar-confirm">
          <span>删除历史、日志和工作树？未提交改动将丢失。</span>
          <button type="button" disabled={deleting} onClick={async () => {
            setDeleting(true);
            try { await props.onDelete(workspace, uncertainStop); setConfirmWorkspace(""); }
            catch (error) { setDeleteError(String(error)); }
            finally { setDeleting(false); }
          }}>{deleting ? "删除中…" : uncertainStop ? "已核实上述会话退出，删除" : "确认"}</button>
          <button type="button" disabled={deleting} onClick={() => setConfirmWorkspace("")}>取消</button>
          {deleteError && <span role="alert">{deleteError}</span>}
        </div>}</div>
      ))}
    </nav>
  </aside>;
}
