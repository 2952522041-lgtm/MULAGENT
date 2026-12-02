import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  FileDiff,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Hash,
  ListChecks,
  MessageCircle,
  Monitor,
  Moon,
  Network,
  PanelLeftOpen,
  Plus,
  Settings2,
  SquareTerminal,
  Sun,
  X,
} from "lucide-react";
import type { MeetingChannel, ProjectRow, Workspace, WorkspaceMode, WorkspaceTask } from "@simflow/protocol";
import { EnvironmentDoctor } from "./components/EnvironmentDoctor";
import { ProjectSidebar, type ChannelRow } from "./components/ProjectSidebar";
import { ChannelForm, Launcher, Modal, TaskForm } from "./components/StudioDialogs";
import { ResizableSplit, type SplitPaneSpec } from "./components/ResizableSplit";
import { WorkspaceView } from "./components/workspace/WorkspaceView";
import { WorkspaceTeamForm } from "./components/workspace/WorkspaceTeamForm";
import { ProjectMeeting } from "./components/workspace/ProjectMeeting";
import { MemberPrivateChat } from "./components/workspace/MemberPrivateChat";
import { getBridge } from "./store/app-state";
import { useAppStore } from "./store/useAppStore";
import { useProjectWorkspaces } from "./store/project-workspaces";
import { channelTab, dmTab, tabId, workspaceTab, type StudioTab } from "./store/studio-tabs";
import { errorText, useDaemonResource } from "./store/useDaemonResource";
import { useTheme } from "./store/useTheme";
import "./components/workspace/workspace.css";
import "./studio.css";

const projectKey = "simflow:current-project";
const hiddenKey = "simflow:hidden-projects";
const icons = {
  graph: Network,
  agent: SquareTerminal,
  diff: FileDiff,
  tasks: ListChecks,
  channel: Hash,
  dm: MessageCircle,
  team: Settings2,
};
type Dialog =
  | { kind: "launcher"; group: "tasks" | "all" }
  | { kind: "channel"; channel?: MeetingChannel }
  | { kind: "new"; mode: WorkspaceMode }
  | { kind: "deleteChannel"; channel: ChannelRow }
  | { kind: "deleteTask"; workspace: Workspace };
type Tabs = { items: StudioTab[]; selected: string };
function loadTabs(key: string): Tabs {
  try {
    const saved: Tabs = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      saved &&
      Array.isArray(saved.items) &&
      saved.items.every((t) => t && Object.hasOwn(icons, t.kind) && typeof t.title === "string") &&
      typeof saved.selected === "string"
    )
      return saved;
  } catch {
    /* Older or malformed preferences. */
  }
  return { items: [], selected: "" };
}
function initialHidden(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(hiddenKey) ?? "[]");
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}
type Focus = { workspace: Workspace; task?: WorkspaceTask };
export function App() {
  const projects = useAppStore((s) => s.projects);
  const [selected, setSelected] = useState(() => localStorage.getItem(projectKey));
  const [hidden, setHidden] = useState(initialHidden);
  const [picking, setPicking] = useState(false);
  const [focus, setFocus] = useState<Focus>();
  const project =
    projects.find((p) => p.id === selected && !hidden.includes(p.id)) ?? projects.find((p) => !hidden.includes(p.id));
  function select(id: string) {
    setSelected(id);
    localStorage.setItem(projectKey, id);
  }
  useEffect(() => {
    localStorage.setItem(hiddenKey, JSON.stringify(hidden));
  }, [hidden]);
  useEffect(() => {
    const bridge = getBridge();
    let active = true;
    let revision = 0;
    async function refresh() {
      const version = ++revision;
      try {
        const result = await bridge.rpc("projects/list");
        if (active && version === revision) useAppStore.setState({ projects: result });
      } catch (err) {
        if (active) useAppStore.setState({ error: errorText(err) });
      }
    }
    void refresh();
    void useAppStore.getState().refreshCapabilities();
    const off = bridge.onEvent((e) => {
      if (e.type === "projects_changed") void refresh();
      if (e.type === "daemon_disconnected") useAppStore.setState({ daemonConnected: false });
      if (e.type === "daemon_reconnected") {
        useAppStore.setState({ daemonConnected: true, error: "" });
        void refresh();
      }
      if (e.type === "workspace_focus" && typeof e.workspaceId === "string")
        void bridge
          .rpc("workspace/state", { workspaceId: e.workspaceId })
          .then(({ workspace, tasks }) => {
            if (!active) return;
            select(workspace.projectId);
            setHidden((ids) => ids.filter((id) => id !== workspace.projectId));
            setFocus({ workspace, task: tasks.find((t) => t.id === e.taskId) });
          })
          .catch((err) => useAppStore.setState({ error: errorText(err) }));
    });
    return () => {
      active = false;
      off();
    };
  }, []);
  async function pick() {
    if (picking) return;
    setPicking(true);
    try {
      const bridge = getBridge(),
        repoPath = await bridge.pickRepoDir();
      if (!repoPath) return;
      const repo =
        projects.find((p) => p.repo_path === repoPath) ??
        (await bridge.rpc("projects/upsert", { name: repoPath.split(/[/\\]/).filter(Boolean).at(-1) ?? repoPath, repoPath }));
      useAppStore.setState({ projects: await bridge.rpc("projects/list"), error: "" });
      setHidden((ids) => ids.filter((id) => id !== repo.id));
      select(repo.id);
    } catch (err) {
      useAppStore.setState({ error: errorText(err) });
    } finally {
      setPicking(false);
    }
  }
  return (
    <Studio
      key={project?.id ?? "empty"}
      project={project}
      projects={projects.filter((p) => !hidden.includes(p.id))}
      hidden={projects.filter((p) => hidden.includes(p.id))}
      onSelect={select}
      onRestore={(id) => {
        setHidden((ids) => ids.filter((v) => v !== id));
        select(id);
      }}
      onHide={() => project && setHidden((ids) => [...ids, project.id])}
      adding={picking}
      onAdd={() => void pick()}
      focus={focus}
      onFocused={() => setFocus(undefined)}
    />
  );
}

function Studio(p: {
  project?: ProjectRow;
  projects: ProjectRow[];
  hidden: ProjectRow[];
  onSelect: (id: string) => void;
  onRestore: (id: string) => void;
  onHide: () => void;
  adding: boolean;
  onAdd: () => void;
  focus?: Focus;
  onFocused: () => void;
}) {
  const projectId = p.project?.id;
  const bridge = getBridge();
  const tabsKey = "simflow:tabs:" + projectId;
  const [tabs, setTabs] = useState(() => loadTabs(tabsKey));
  const selected = tabs.items.find((t) => tabId(t) === tabs.selected);
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed),
    online = useAppStore((s) => s.daemonConnected);
  const globalError = useAppStore((s) => s.error);
  const theme = useTheme();
  const team = useDaemonResource(
    projectId,
    () => bridge.rpc("workspace/team", { projectId: projectId! }),
    (e) => e.type === "workspace_team_changed" && e.projectId === projectId,
  );
  const channels = useDaemonResource(
    projectId,
    () => bridge.rpc("meeting/channels", { projectId: projectId! }),
    (e) => e.type === "meeting_channels_changed" && e.projectId === projectId,
  );
  const profile = useDaemonResource(
    projectId,
    () => bridge.rpc("workspace/repoProfile", { projectId: projectId! }),
    () => false,
    30000,
  );
  const lists = useProjectWorkspaces(projectId ? [projectId] : []);
  const workspaces = lists.items[projectId ?? ""] ?? [];
  const current = selected && "workspaceId" in selected ? workspaces.find((w) => w.id === selected.workspaceId) : undefined;
  const branch = current?.targetBranch ?? profile.value?.branch;
  const channel = selected?.kind === "channel" ? channels.value?.find((c) => c.id === selected.channelId) : undefined;
  const member = selected?.kind === "dm" ? team.value?.members.find((m) => m.id === selected.memberId) : undefined;
  const first = useRef(!localStorage.getItem(tabsKey));
  function open(tab: StudioTab) {
    const id = tabId(tab);
    first.current = false;
    setTabs((old) => ({
      selected: id,
      items: old.items.some((t) => tabId(t) === id) ? old.items.map((t) => (tabId(t) === id ? tab : t)) : [...old.items, tab],
    }));
    setDialog(undefined);
    setFailure("");
  }
  function remove(predicate: (t: StudioTab) => boolean) {
    setTabs((old) => {
      const index = old.items.findIndex((t) => tabId(t) === old.selected);
      const items = old.items.filter((t) => !predicate(t));
      const next = items[Math.min(index, items.length - 1)];
      return { items, selected: items.some((t) => tabId(t) === old.selected) ? old.selected : next ? tabId(next) : "" };
    });
  }
  function openWorkspace(workspace: Workspace, task?: WorkspaceTask) {
    if (!workspaces.some((item) => item.id === workspace.id)) lists.remember(workspace);
    open(workspaceTab(workspace, task ? "agent" : undefined, task));
  }
  useEffect(() => {
    if (projectId) localStorage.setItem(tabsKey, JSON.stringify(tabs));
  }, [tabs, tabsKey, projectId]);
  useEffect(() => {
    if (first.current && projectId && channels.value && lists.items[projectId]) {
      first.current = false;
      if (channels.value[0]) open(channelTab(channels.value[0]));
      else if (workspaces[0]) open(workspaceTab(workspaces[0]));
    }
  }, [projectId, channels.value, lists.items]);
  useEffect(() => {
    if (p.focus?.workspace.projectId === projectId && p.focus) {
      openWorkspace(p.focus.workspace, p.focus.task);
      p.onFocused();
    }
  }, [p.focus, projectId]);
  function show(d: Dialog) {
    setFailure("");
    setDialog(d);
  }
  function title(tab: StudioTab) {
    return tab.kind === "channel" ? (channels.value?.find((c) => c.id === tab.channelId)?.name ?? tab.title) : tab.title;
  }
  const alert = globalError || channels.error || team.error || lists.errors[projectId ?? ""] || (!dialog && failure);
  const opener = (mode: WorkspaceMode) => show({ kind: "new", mode });
  const ThemeIcon = theme.preference === "system" ? Monitor : theme.resolved === "light" ? Sun : Moon;
  const welcome = (
    <div className="sf-welcome">
      <div className="sf-welcome-inner">
        <div className="sf-welcome-hero">
          <div className="sf-repo-icon">
            <FolderGit2 size={22} />
          </div>
          <div className="sf-welcome-heading">
            <h1>{p.project?.name ?? "打开 Git 仓库"}</h1>
            {p.project ? (
              <p title={p.project.repo_path}>{p.project.repo_path}</p>
            ) : (
              <p className="sf-welcome-sub">选择本地代码仓库，在独立工作树中组织群聊讨论、Solo 执行与 Swarm 多人协作。</p>
            )}
          </div>
        </div>
        {p.project ? (
          <div className="sf-quick-actions">
            <button onClick={() => show({ kind: "channel" })}>
              <span className="sf-quick-icon"><Hash size={17} /></span>
              <span className="sf-quick-copy">
                <strong>新建群聊频道</strong>
                <small>拉起只读多 Agent 圆桌讨论并沉淀方案结论</small>
              </span>
              <ArrowRight className="sf-quick-arrow" size={15} />
            </button>
            <button onClick={() => opener("swarm")}>
              <span className="sf-quick-icon"><Network size={17} /></span>
              <span className="sf-quick-copy">
                <strong>新建 Swarm 任务</strong>
                <small>由 Lead 拆解依赖、派发子任务并集成候选分支</small>
              </span>
              <ArrowRight className="sf-quick-arrow" size={15} />
            </button>
            <button onClick={() => opener("solo")}>
              <span className="sf-quick-icon"><SquareTerminal size={17} /></span>
              <span className="sf-quick-copy">
                <strong>新建 Solo 任务</strong>
                <small>单 Agent 独立工作树直做，实时审阅与行内评论</small>
              </span>
              <ArrowRight className="sf-quick-arrow" size={15} />
            </button>
          </div>
        ) : (
          <div className="sf-welcome-cta">
            <button className="aw-button aw-primary" onClick={p.onAdd} disabled={p.adding}>
              <FolderPlus />
              选择本地仓库
            </button>
          </div>
        )}
      </div>
    </div>
  );
  const sidebar = (
    <ProjectSidebar
      {...p}
      workspaces={workspaces}
      channels={channels.value ?? []}
      members={team.value?.members ?? []}
      selected={selected}
      online={online}
      onCollapse={useAppStore.getState().toggleSidebar}
      onOpenTeam={() => open({ kind: "team", title: "团队设置" })}
      onEdit={(c) => show({ kind: "channel", channel: c })}
      onDeleteChannel={(c) => show({ kind: "deleteChannel", channel: c })}
      onNewTask={() => show({ kind: "launcher", group: "tasks" })}
      onDeleteTask={(workspace) => show({ kind: "deleteTask", workspace })}
      onChannel={(c) => open(channelTab(c))}
      onWorkspace={openWorkspace}
    />
  );
  return (
    <div className="aw sf-studio">
      <main className="sf-content">
        <ResizableSplit
          orientation="horizontal"
          storageKey="simflow:project-shell-v2"
          panes={[
            ...(!sidebarCollapsed
              ? [{ id: "projects", defaultSize: 19, minSize: 14, maxSize: 34, content: sidebar } satisfies SplitPaneSpec]
              : []),
            {
              id: "studio",
              defaultSize: 81,
              minSize: 50,
              maxSize: 100,
              content: (
                <div className="sf-main">
                  <header className="sf-tabs-wrap">
                    {sidebarCollapsed && (
                      <div className="sf-topbar-lead">
                        <button
                          className="sf-icon"
                          aria-label="展开项目栏"
                          title="展开项目栏"
                          onClick={useAppStore.getState().toggleSidebar}
                        >
                          <PanelLeftOpen />
                        </button>
                        <img className="sf-mini-logo" src="./simflow-icon.png" alt="" />
                        {p.project && <span className="sf-header-project">{p.project.name}</span>}
                      </div>
                    )}
                    <div role="tablist" aria-label="工作台标签" className="sf-tabs">
                      {tabs.items.map((t) => {
                        const id = tabId(t),
                          Icon = icons[t.kind];
                        return (
                          <div className="sf-tab" data-selected={id === tabs.selected} key={id}>
                            <button role="tab" aria-selected={id === tabs.selected} title={title(t)} onClick={() => open(t)}>
                              <Icon />
                              <span>{title(t)}</span>
                            </button>
                            <button
                              className="sf-tab-close"
                              aria-label={"关闭 " + title(t) + " 标签"}
                              onClick={() => remove((item) => tabId(item) === id)}
                            >
                              <X />
                            </button>
                          </div>
                        );
                      })}
                      <button
                        className="sf-tab-add"
                        aria-label="添加标签页"
                        title="添加标签页"
                        disabled={!p.project}
                        onClick={() => show({ kind: "launcher", group: "all" })}
                      >
                        <Plus />
                      </button>
                    </div>
                    <div className="sf-topbar-meta">
                      {branch && (
                        <span className="sf-branch" title={"当前分支 · " + branch}>
                          <GitBranch />
                          <span>{branch}</span>
                        </span>
                      )}
                      {sidebarCollapsed && (
                        <>
                          {p.project && (
                            <button
                              className="sf-icon"
                              aria-label="团队设置"
                              title="团队设置"
                              onClick={() => open({ kind: "team", title: "团队设置" })}
                            >
                              <Settings2 />
                            </button>
                          )}
                          <EnvironmentDoctor compact />
                          <button
                            className="sf-icon"
                            aria-label="切换外观主题"
                            title={`外观主题：${theme.preference === "system" ? "跟随系统" : theme.preference === "light" ? "浅色" : "深色"}（点击切换）`}
                            onClick={theme.cycle}
                          >
                            <ThemeIcon />
                          </button>
                        </>
                      )}
                    </div>
                  </header>
                  {alert && (
                    <div className="aw-error" role="alert">
                      <span>{alert}</span>
                      <button
                        className="sf-icon"
                        aria-label="关闭错误"
                        onClick={() => {
                          setFailure("");
                          if (projectId) lists.clearError(projectId);
                          useAppStore.getState().clearError();
                          channels.refresh();
                          team.refresh();
                        }}
                      >
                        <X />
                      </button>
                    </div>
                  )}
                  <div role="tabpanel" className="sf-tab-content">
                    {!selected || !projectId ? (
                      welcome
                    ) : selected.kind === "team" && team.value ? (
                      <WorkspaceTeamForm
                        projectId={projectId}
                        original={team.value}
                        onSave={async (config) => {
                          try {
                            await bridge.rpc("workspace/saveTeam", { projectId, team: config });
                            team.refresh();
                          } catch (err) {
                            setFailure(errorText(err));
                          }
                        }}
                      />
                    ) : selected.kind === "channel" && team.value && channel ? (
                      <ProjectMeeting
                        key={channel.id}
                        projectId={projectId}
                        channelId={channel.id}
                        team={team.value}
                        onDm={(id) => {
                          const m = team.value?.members.find((m) => m.id === id);
                          if (m) open(dmTab(m, channel.id));
                        }}
                        onSettings={() => show({ kind: "channel", channel })}
                        onOpen={openWorkspace}
                      />
                    ) : selected.kind === "dm" && member && team.value ? (
                      <MemberPrivateChat
                        key={tabId(selected)}
                        projectId={projectId}
                        channelId={selected.channelId}
                        team={team.value}
                        member={member}
                        onOpen={openWorkspace}
                        onChannel={() => {
                          const c = channels.value?.find((c) => c.id === selected.channelId);
                          if (c) open(channelTab(c));
                        }}
                      />
                    ) : "workspaceId" in selected && current ? (
                      <WorkspaceView
                        key={tabId(selected)}
                        workspace={current}
                        page={selected.kind}
                        taskId={selected.taskId}
                        onOpenTask={(task) => open(workspaceTab(current, "agent", task))}
                        onView={(kind) => open(workspaceTab(current, kind))}
                      />
                    ) : (
                      <p className="sf-empty">
                        {team.value && channels.value && lists.items[projectId] ? "此标签对应的项目内容已移除。" : "正在读取…"}
                      </p>
                    )}
                  </div>
                </div>
              ),
            },
          ]}
        />
      </main>
      {dialog?.kind === "launcher" && (
        <Launcher
          channels={channels.value ?? []}
          team={team.value}
          workspace={current ?? workspaces[0]}
          group={dialog.group}
          onTab={open}
          onClose={() => setDialog(undefined)}
          onChannel={() => show({ kind: "channel" })}
          onTask={opener}
        />
      )}
      {projectId && (dialog?.kind === "channel" || dialog?.kind === "new") && !team.value && (
        <Modal title={dialog.kind === "channel" ? "频道设置" : "新建任务"} onClose={() => setDialog(undefined)}>
          <div className="sf-form">
            {team.error ? (
              <>
                <p className="aw-error" role="alert">{team.error}</p>
                <div className="sf-form-actions">
                  <button className="aw-button" onClick={team.refresh}>重试</button>
                </div>
              </>
            ) : (
              <p role="status" className="sf-muted">正在读取项目团队…</p>
            )}
          </div>
        </Modal>
      )}
      {dialog?.kind === "channel" && projectId && team.value && (
        <ChannelForm
          channel={dialog.channel}
          projectId={projectId}
          team={team.value}
          onClose={() => setDialog(undefined)}
          onSaved={(c) => {
            channels.refresh();
            open(channelTab(c));
          }}
        />
      )}
      {dialog?.kind === "new" && projectId && team.value && (
        <TaskForm
          projectId={projectId}
          team={team.value}
          mode={dialog.mode}
          onClose={() => setDialog(undefined)}
          onOpen={openWorkspace}
        />
      )}
      {(dialog?.kind === "deleteChannel" || dialog?.kind === "deleteTask") && (
        <Modal title={dialog.kind === "deleteChannel" ? "删除频道" : "删除任务"} onClose={() => setDialog(undefined)}>
          <div className="sf-form">
            <p className="sf-dialog-copy">
              {dialog.kind === "deleteChannel"
                ? "删除「" + dialog.channel.name + "」及其中的讨论记录？"
                : "删除任务历史、日志和工作树？未提交的改动将丢失。"}
            </p>
            {failure && (
              <p role="alert" className="aw-error">
                {failure}
              </p>
            )}
            <div className="sf-form-actions">
              <button className="aw-button" onClick={() => setDialog(undefined)}>
                取消
              </button>
              <button
                className="aw-button aw-danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    if (dialog.kind === "deleteChannel") {
                      const id = dialog.channel.id;
                      await bridge.rpc("meeting/deleteChannel", { channelId: id });
                      remove((t) => "channelId" in t && t.channelId === id);
                      channels.refresh();
                    } else {
                      const workspaceId = dialog.workspace.id;
                      const confirmedStoppedTasks = failure.includes("执行会话的退出尚未确认")
                        ? (await bridge.rpc("workspace/state", { workspaceId })).tasks
                            .filter((task) => task.status === "interrupted")
                            .map((task) => task.id)
                        : undefined;
                      await bridge.rpc("workspace/delete", { workspaceId, confirmedStoppedTasks });
                      remove((t) => "workspaceId" in t && t.workspaceId === workspaceId);
                    }
                    setFailure("");
                    setDialog(undefined);
                  } catch (err) {
                    setFailure(errorText(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {failure.includes("执行会话的退出尚未确认") ? "已核实会话退出，删除" : "确认删除"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
