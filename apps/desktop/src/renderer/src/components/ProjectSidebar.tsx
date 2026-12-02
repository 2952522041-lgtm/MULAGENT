import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderMinus,
  FolderPlus,
  Hash,
  Monitor,
  Moon,
  Network,
  PanelLeftClose,
  Pencil,
  Plus,
  Settings2,
  SquareTerminal,
  Sun,
  Trash2,
} from "lucide-react";
import type { ProjectRow, RpcResult, Workspace, WorkspaceMember, WorkspaceTask } from "@simflow/protocol";
import { getBridge } from "../store/app-state";
import { useDaemonResource } from "../store/useDaemonResource";
import { workspaceStatusLabels, workspaceTitle } from "../store/project-workspaces";
import type { StudioTab } from "../store/studio-tabs";
import { useTheme, type ThemePreference } from "../store/useTheme";
import { EnvironmentDoctor } from "./EnvironmentDoctor";
import { taskLabels } from "./workspace/OrcaFrame";

export type ChannelRow = RpcResult<"meeting/channels">[number];

const themeOptions: { value: ThemePreference; label: string; Icon: typeof Moon }[] = [
  { value: "dark", label: "深色", Icon: Moon },
  { value: "light", label: "浅色", Icon: Sun },
  { value: "system", label: "自动", Icon: Monitor },
];

function ExpandedAgents({
  workspace,
  selected,
  onOpen,
}: {
  workspace: Workspace;
  selected?: StudioTab;
  onOpen: (task: WorkspaceTask) => void;
}) {
  const { value, error } = useDaemonResource(
    workspace.id,
    () => getBridge().rpc("workspace/state", { workspaceId: workspace.id }),
    (event) => event.type === "workspace_changed" && event.workspaceId === workspace.id,
  );
  return (
    <div className="sf-agent-tree">
      {error && <small role="alert">{error}</small>}
      {value?.tasks.map((task) => (
        <button
          key={task.id}
          data-task-id={task.id}
          data-role={task.member.role}
          aria-current={(selected?.kind === "agent" && selected.taskId === task.id) || undefined}
          title={task.brief.title + " · " + taskLabels[task.status]}
          onClick={() => onOpen(task)}
        >
          <i className="sf-state-dot" data-status={task.status} />
          <span>{task.member.name}</span>
          <small>{taskLabels[task.status]}</small>
        </button>
      ))}
    </div>
  );
}

export function ProjectSidebar(p: {
  projects: ProjectRow[];
  hidden: ProjectRow[];
  project?: ProjectRow;
  workspaces: Workspace[];
  channels: ChannelRow[];
  members: WorkspaceMember[];
  selected?: StudioTab;
  adding: boolean;
  online: boolean;
  onCollapse: () => void;
  onOpenTeam: () => void;
  onSelect: (id: string) => void;
  onHide: () => void;
  onRestore: (id: string) => void;
  onAdd: () => void;
  onChannel: (channel: ChannelRow) => void;
  onWorkspace: (workspace: Workspace, task?: WorkspaceTask) => void;
  onEdit: (channel?: ChannelRow) => void;
  onDeleteChannel: (channel: ChannelRow) => void;
  onNewTask: () => void;
  onDeleteTask: (workspace: Workspace) => void;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const theme = useTheme();

  return (
    <aside className="sf-sidebar" aria-label="项目侧栏">
      <div className="sf-brand-bar">
        <div className="sf-brand-identity">
          <img src="./simflow-icon.png" alt="" />
          <b>SimFlow Studio</b>
        </div>
        <button
          className="sf-icon"
          aria-label="收起项目栏"
          title="收起项目栏"
          onClick={p.onCollapse}
        >
          <PanelLeftClose />
        </button>
      </div>

      <div className="sf-project-switch">
        <div className="sf-project-picker">
          <FolderGit2 />
          {p.project ? (
            <select aria-label="切换项目" value={p.project.id} onChange={(e) => p.onSelect(e.target.value)}>
              {p.projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="sf-project-placeholder">未打开仓库</span>
          )}
        </div>
        <div className="sf-project-tools">
          <button className="sf-icon" aria-label="打开 Git 仓库" title="打开 Git 仓库" disabled={p.adding} onClick={p.onAdd}>
            <FolderPlus />
          </button>
          {p.project && (
            <button className="sf-icon" title="隐藏当前项目" aria-label="隐藏当前项目" onClick={p.onHide}>
              <FolderMinus />
            </button>
          )}
        </div>
      </div>

      {p.hidden.length > 0 && (
        <details className="sf-hidden">
          <summary>已隐藏项目 ({p.hidden.length})</summary>
          <div className="sf-hidden-list">
            {p.hidden.map((project) => (
              <button key={project.id} onClick={() => p.onRestore(project.id)}>
                恢复 {project.name}
              </button>
            ))}
          </div>
        </details>
      )}

      <div className="sf-sidebar-scroll">
        {p.project ? (
          <>
            <div className="sf-group-title">
              <h2>群聊频道</h2>
              <button className="sf-icon" aria-label="新建群聊频道" title="新建群聊频道" onClick={() => p.onEdit()}>
                <Plus />
              </button>
            </div>
            <div className="sf-nav-list">
              {p.channels.map((channel) => (
                <div
                  className="sf-nav-row"
                  key={channel.id}
                  data-active={p.selected?.kind === "channel" && p.selected.channelId === channel.id}
                >
                  <button
                    className="sf-nav-main"
                    data-channel-id={channel.id}
                    title={channel.lastMessage ?? channel.name}
                    onClick={() => p.onChannel(channel)}
                  >
                    <Hash />
                    <span>{channel.name}</span>
                    <div className="sf-dots" aria-hidden="true">
                      {channel.memberIds.slice(0, 3).map((id) => (
                        <i key={id} data-role={p.members.find((m) => m.id === id)?.role} />
                      ))}
                    </div>
                    {channel.running && <i className="sf-state-dot" data-status="running" />}
                  </button>
                  <div className="sf-row-actions">
                    <button className="sf-icon" aria-label={"编辑频道 " + channel.name} onClick={() => p.onEdit(channel)}>
                      <Pencil />
                    </button>
                    <button className="sf-icon" aria-label={"删除频道 " + channel.name} onClick={() => p.onDeleteChannel(channel)}>
                      <Trash2 />
                    </button>
                  </div>
                </div>
              ))}
              {!p.channels.length && (
                <button className="sf-sidebar-empty" onClick={() => p.onEdit()}>
                  <Plus size={13} />
                  <span>创建第一个频道</span>
                </button>
              )}
            </div>

            <div className="sf-group-title">
              <h2>任务</h2>
              <button className="sf-icon" aria-label="新建任务" title="新建任务" onClick={p.onNewTask}>
                <Plus />
              </button>
            </div>
            <div className="sf-nav-list">
              {p.workspaces.map((workspace) => (
                <div key={workspace.id}>
                  <div
                    className="sf-nav-row"
                    data-active={p.selected && "workspaceId" in p.selected && p.selected.workspaceId === workspace.id}
                  >
                    {workspace.mode === "swarm" && (
                      <button
                        className="sf-expander"
                        aria-label={"展开或折叠 " + workspaceTitle(workspace)}
                        aria-expanded={expanded.includes(workspace.id)}
                        onClick={() =>
                          setExpanded((ids) =>
                            ids.includes(workspace.id) ? ids.filter((id) => id !== workspace.id) : [...ids, workspace.id],
                          )
                        }
                      >
                        {expanded.includes(workspace.id) ? <ChevronDown /> : <ChevronRight />}
                      </button>
                    )}
                    <button
                      className="sf-nav-main"
                      data-workspace-id={workspace.id}
                      title={workspaceTitle(workspace) + " · " + workspaceStatusLabels[workspace.status]}
                      onClick={() => p.onWorkspace(workspace)}
                    >
                      {workspace.mode === "swarm" ? <Network /> : <SquareTerminal />}
                      <span>{workspaceTitle(workspace)}</span>
                      <i className="sf-state-dot" data-status={workspace.status} />
                    </button>
                    <div className="sf-row-actions">
                      <button
                        className="sf-icon"
                        aria-label={"删除开发任务 " + workspaceTitle(workspace)}
                        onClick={() => p.onDeleteTask(workspace)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  </div>
                  {workspace.mode === "swarm" && expanded.includes(workspace.id) && (
                    <ExpandedAgents workspace={workspace} selected={p.selected} onOpen={(task) => p.onWorkspace(workspace, task)} />
                  )}
                </div>
              ))}
              {!p.workspaces.length && (
                <button className="sf-sidebar-empty" onClick={p.onNewTask}>
                  <Plus size={13} />
                  <span>发起开发任务</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="sf-sidebar-no-project">
            <p>选择一个本地 Git 仓库以开始多 Agent 协作。</p>
            <button className="sf-sidebar-empty" disabled={p.adding} onClick={p.onAdd}>
              <FolderPlus size={14} />
              <span>打开本地仓库</span>
            </button>
          </div>
        )}
      </div>

      <footer className="sf-sidebar-footer">
        <div className="sf-sidebar-utils">
          {p.project && (
            <button
              className="sf-util-btn"
              data-active={p.selected?.kind === "team"}
              onClick={p.onOpenTeam}
            >
              <Settings2 size={14} />
              <span>团队设置</span>
            </button>
          )}
          <EnvironmentDoctor sidebar />
        </div>

        <div className="sf-theme-switch" role="group" aria-label="外观主题">
          {themeOptions.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              aria-pressed={theme.preference === value}
              data-active={theme.preference === value}
              onClick={() => theme.setPreference(value)}
            >
              <Icon size={12} />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="sf-sidebar-meta">
          <span className={"sf-connection " + (p.online ? "online" : "")}>
            {p.online ? "后台已连接" : "正在重连"}
          </span>
          {p.project && (
            <span className="sf-sidebar-path" title={p.project.repo_path}>
              {p.project.repo_path}
            </span>
          )}
        </div>
      </footer>
    </aside>
  );
}
