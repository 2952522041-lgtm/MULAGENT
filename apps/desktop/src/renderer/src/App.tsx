import React, { useEffect, useState } from "react";
import { FolderPlus, GitBranch, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import type { Workspace } from "@simflow/protocol";
import { EnvironmentDoctor } from "./components/EnvironmentDoctor";
import { ProjectSidebar } from "./components/ProjectSidebar";
import { ResizableSplit, type SplitPaneSpec } from "./components/ResizableSplit";
import { WorkspaceView } from "./components/workspace/WorkspaceView";
import { getBridge } from "./store/app-state";
import { useAppStore } from "./store/useAppStore";
import { useProjectWorkspaces } from "./store/project-workspaces";

const hiddenPreference = "simflow:hidden-projects";
const projectPreference = "simflow:current-project";
const WorkflowStudio = React.lazy(() => import("./WorkflowStudio").then(module => ({ default: module.WorkflowStudio })));

export const App: React.FC = () => {
  const [workflow, setWorkflow] = useState(false);
  const showDevelopment = React.useCallback(() => setWorkflow(false), []);
  return <><div hidden={workflow}><DevelopmentStudio onWorkflow={() => setWorkflow(true)} onFocus={showDevelopment} /></div>
    {workflow && <React.Suspense fallback={<p>正在打开工作流画布…</p>}><WorkflowStudio onBack={() => setWorkflow(false)} /></React.Suspense>}</>;
};

const DevelopmentStudio: React.FC<{ onWorkflow: () => void; onFocus: () => void }> = ({ onWorkflow, onFocus }) => {
  const projects = useAppStore(s => s.projects);
  const sidebarCollapsed = useAppStore(s => s.sidebarCollapsed);
  const toggleSidebar = useAppStore(s => s.toggleSidebar);
  const daemonConnected = useAppStore(s => s.daemonConnected);
  const error = useAppStore(s => s.error);
  const clearError = useAppStore(s => s.clearError);
  const refreshCapabilities = useAppStore(s => s.refreshCapabilities);
  const [development, setDevelopment] = useState<{ projectId: string; workspace?: Workspace; focusLead?: number; focusTab?: "tasks" | `task:${string}` } | null>(null);
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const [selectedId, setSelectedId] = useState(() => localStorage.getItem(projectPreference));
  const [hiddenIds, setHiddenIds] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(hiddenPreference) ?? "[]");
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
  useEffect(() => { localStorage.setItem(hiddenPreference, JSON.stringify(hiddenIds)); }, [hiddenIds]);
  const listedProjects = projects.filter(project => !hiddenIds.includes(project.id));
  const activeProject = listedProjects.find(p => p.id === (development?.projectId ?? selectedId)) ?? listedProjects[0];
  const projectId = activeProject?.id;
  const projectWorkspaces = useProjectWorkspaces(projectId ? [projectId] : []);
  const workspaces = projectId ? projectWorkspaces.items[projectId] : undefined;
  const listError = projectId ? projectWorkspaces.errors[projectId] : undefined;

  useEffect(() => {
    let active = true;
    const bridge = getBridge();
    const refresh = () => bridge.rpc("projects/list").then(projects => {
      if (active) useAppStore.setState({ projects });
    }).catch(reason => { if (active) useAppStore.setState({ error: String(reason) }); });
    void refresh();
    void refreshCapabilities();
    const unsubscribe = bridge.onEvent(event => {
      if (event.type === "daemon_disconnected") useAppStore.setState({ daemonConnected: false });
      if (event.type === "daemon_reconnected") {
        useAppStore.setState({ daemonConnected: true, error: "" });
        void refresh();
      }
    });
    return () => { active = false; unsubscribe(); };
  }, [refreshCapabilities]);

  useEffect(() => {
    if (!projectId) return;
    localStorage.setItem(projectPreference, projectId);
    if (development || (!workspaces && !listError)) return;
    const newest = workspaces?.[0];
    setDevelopment({ projectId, workspace: newest, focusTab: "tasks" });
  }, [projectId, development, workspaces, listError]);

  function newGoal(projectId: string) {
    setDevelopment({ projectId });
  }

  function openDevelopment(workspace: Workspace) {
    setDevelopment(current => ({
      projectId: workspace.projectId, workspace, focusLead: (current?.focusLead ?? 0) + 1,
    }));
  }

  useEffect(() => {
    const bridge = getBridge();
    let current = true;
    let version = 0;
    const unsubscribe = bridge.onEvent(event => {
      if (event.type !== "workspace_focus" || typeof event.workspaceId !== "string") return;
      onFocus();
      const revision = ++version;
      void bridge.rpc("workspace/state", { workspaceId: event.workspaceId }).then(({ workspace, tasks }) => {
        if (!current || revision !== version) return;
        setHiddenIds(ids => ids.filter(id => id !== workspace.projectId));
        const task = tasks.find(task => task.id === event.taskId);
        setDevelopment(previous => ({ projectId: workspace.projectId, workspace,
          focusLead: (previous?.focusLead ?? 0) + 1, focusTab: task ? `task:${task.id}` : "tasks" }));
      }).catch(error => { if (current) useAppStore.setState({ error: String(error) }); });
    });
    return () => { current = false; unsubscribe(); };
  }, [onFocus]);

  function openProjectDevelopment(projectId: string) {
    setDevelopment(null);
    setSelectedId(projectId);
    const newest = projectWorkspaces.items[projectId]?.[0];
    if (newest) openDevelopment(newest);
  }

  async function openWorkspace() {
    if (pickingWorkspace) return;
    setPickingWorkspace(true);
    try {
      const bridge = getBridge();
      const repoPath = await bridge.pickRepoDir();
      if (!repoPath) return;
      const name = repoPath.split(/[/\\]/).filter(Boolean).at(-1) || repoPath;
      const project = projects.find(item => item.repo_path === repoPath) ?? await bridge.rpc("projects/upsert", { name, repoPath });
      useAppStore.setState({ projects: await bridge.rpc("projects/list"), error: "" });
      setHiddenIds(ids => ids.filter(id => id !== project.id));
      openProjectDevelopment(project.id);
    } catch (error) {
      useAppStore.setState({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      setPickingWorkspace(false);
    }
  }

  function workspaceStarted(workspace: Workspace) {
    projectWorkspaces.remember(workspace);
    setDevelopment(current => current?.projectId === workspace.projectId && !current.workspace
      ? { projectId: workspace.projectId, workspace } : current);
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0a0c10] text-[#edf1f7] overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 border-b border-[#1e2534] bg-[#0e1117] px-3 h-10">
        <button type="button" onClick={toggleSidebar} aria-label={sidebarCollapsed ? "展开项目栏" : "收起项目栏"}>
          {sidebarCollapsed ? <PanelLeftOpen size={16}/> : <PanelLeftClose size={16}/>}
        </button>
        <img src="./simflow-icon.png" alt="" width="18" height="18"/>
        <span className="text-sm font-semibold mr-auto">SimFlow Studio</span>
        <button className="aw-button" onClick={onWorkflow}>工作流画布</button>
        <EnvironmentDoctor />
      </header>
      {error && <div className="aw-error" role="alert">{error}<button aria-label="关闭提示" onClick={clearError}><X size={14}/></button></div>}
      <div className="flex-1 min-h-0">
        <ResizableSplit orientation="horizontal" storageKey="simflow:development-layout:v1" panes={[
          ...(!sidebarCollapsed ? [{
            id: "sidebar", defaultSize: 16, minSize: 10, maxSize: 38,
            content: <ProjectSidebar projects={listedProjects} hiddenProjects={projects.filter(project => hiddenIds.includes(project.id))}
              onRestore={id => { setHiddenIds(ids => ids.filter(hidden => hidden !== id)); openProjectDevelopment(id); }} current={activeProject} workspaces={workspaces ?? []}
              selected={development?.workspace?.id} error={listError} adding={pickingWorkspace}
              onHide={id => {
                setHiddenIds(ids => [...ids, id]);
                setDevelopment(null);
              }} onSelect={openProjectDevelopment} onAdd={() => void openWorkspace()} onOpen={openDevelopment}
              onNew={newGoal} onDelete={async (workspace, confirmedStopped) => {
                const interrupted = confirmedStopped ? (await getBridge().rpc("workspace/state", { workspaceId: workspace.id })).tasks
                  .filter(task => task.status === "interrupted").map(task => task.id) : undefined;
                await getBridge().rpc("workspace/delete", { workspaceId: workspace.id, confirmedStoppedTasks: interrupted });
                setDevelopment(current => current?.workspace?.id === workspace.id ? { projectId: workspace.projectId } : current);
              }} />,
          } satisfies SplitPaneSpec] : []),
          {
            id: "workspace", defaultSize: sidebarCollapsed ? 100 : 84, minSize: 18, maxSize: 100,
            content: development ? <WorkspaceView key={development.workspace?.id ?? development.projectId}
              projectId={development.projectId} projectName={activeProject?.name ?? ""} selection={development.workspace}
              focusTab={development.focusTab} focusLead={development.focusLead} workspaces={workspaces ?? []}
              sidebarCollapsed={sidebarCollapsed} onOpenWorkspace={openDevelopment} onNewGoal={() => newGoal(development.projectId)}
              onStarted={workspaceStarted} /> : <div className="aw-project-picker">
                {projectId ? "正在读取项目任务…" : <button className="aw-button" disabled={pickingWorkspace} onClick={() => void openWorkspace()}><FolderPlus/>打开 Git 仓库</button>}
              </div>,
          },
        ]}/>
      </div>
      <footer className="aw-statusbar"><span>{activeProject?.name}</span>
        {development?.workspace?.targetBranch && <span><GitBranch/>{development.workspace.targetBranch}</span>}
        <span className="aw-connection" data-online={daemonConnected}>{daemonConnected ? "已连接" : "正在连接"}</span>
      </footer>
    </div>
  );
};
