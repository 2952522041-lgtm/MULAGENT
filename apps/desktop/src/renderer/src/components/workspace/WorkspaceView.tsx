import { useEffect, useRef, useState } from "react";
import { GitMerge, ListChecks, Plus, Settings2, Terminal, X } from "lucide-react";
import { agentRuntimeLabel, type Workspace, type WorkspaceDetails, type WorkspaceEntry, type WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { workspaceStatusLabels, workspaceTitle } from "../../store/project-workspaces";
import { WorkspaceConsole, WorkspaceTaskList } from "./WorkspaceTaskViews";
import { ProjectMeeting } from "./ProjectMeeting";
import { MemberSelectors, type MemberSelection } from "./MemberSelectors";
import { WorkspaceTeamForm } from "./WorkspaceTeamForm";
import { DiffPatch } from "../DiffReviewView";
import type { RpcResult } from "@simflow/protocol";
import { WorkspaceEvaluations } from "./WorkspaceEvaluations";
import { WorkspaceTimeline } from "./WorkspaceTimeline";
import { WorktreeActions } from "./WorktreeActions";
import "./workspace.css";

type WorkspaceViewTab = "tasks" | "meeting" | "timeline" | "experiments" | "diff" | "team" | `task:${string}`;
const validationStates = { pending: "进行中", passed: "已通过", failed: "未通过", skipped: "已跳过" };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");

function ExportBranch({ workspaceId, sha }: { workspaceId: string; sha: string }) {
  const [branch, setBranch] = useState(`simflow/export/${workspaceId}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit() {
    setBusy(true);
    try {
      const result = await getBridge().rpc("workspace/exportBranch", { workspaceId, branch, expectedCandidateSha: sha });
      setMessage(`已导出 ${result.branch} · ${result.sha.slice(0, 12)}`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return <details><summary>导出为独立分支</summary>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>本地分支名 <input required value={branch} disabled={busy} onChange={event => { setBranch(event.target.value); setMessage(""); }} /></label>
      <button className="aw-button" disabled={busy || !branch.trim()}>{busy ? "正在导出…" : "导出分支"}</button>
    </form>
    {message && <p role="status">{message}</p>}
  </details>;
}

function WorkspaceDiff({ workspaceId, expectedSha, taskId, filePath, expanded = false }: {
  workspaceId: string; expectedSha: string; taskId?: string; filePath?: string; expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const [diff, setDiff] = useState<RpcResult<"workspace/diff">>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFailure("");
    void getBridge().rpc("workspace/diff", { workspaceId, expectedSha, taskId, filePath }).then(
      result => { if (active) setDiff(result); },
      reason => { if (active) setFailure(errorText(reason)); },
    );
    return () => { active = false; };
  }, [workspaceId, expectedSha, taskId, filePath, open]);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{filePath ?? "查看改动"}</summary>
    {failure ? <p role="alert">{failure}</p> : !diff ? <p>正在读取差异…</p> : <>
      <code>{diff.fromSha.slice(0, 12)} → {diff.toSha.slice(0, 12)}</code>
      <p>{diff.files.length} 个变更文件 · +{diff.totalAdditions} / −{diff.totalDeletions}</p>
      {filePath && !diff.files.length && <p>此提交范围内没有该文件的改动。</p>}
      {diff.truncated && <p>补丁已截断，以下清单包含所有变更文件。</p>}
      {diff.files.map(file => <div key={file.path}><code>{file.status} {file.path}</code>{file.binary && " · 二进制"}</div>)}
      {diff.patch && <DiffPatch patch={diff.patch} />}
    </>}
  </details>;
}

interface WorkspaceViewProps {
  projectId: string;
  projectName: string;
  selection?: Workspace;
  focusLead?: number;
  focusTab?: "tasks" | `task:${string}`;
  workspaces: Workspace[];
  sidebarCollapsed: boolean;
  onOpenWorkspace: (workspace: Workspace) => void;
  onNewGoal: () => void;
  onStarted: (workspace: Workspace) => void;
}

export function WorkspaceView({
  projectId, projectName, selection, focusLead, focusTab, workspaces, sidebarCollapsed, onOpenWorkspace, onNewGoal, onStarted,
}: WorkspaceViewProps) {
  const workspaceId = selection?.id;
  const leadId = selection?.leadTaskId;
  const [team, setTeam] = useState<WorkspaceTeam>();
  const [details, setDetails] = useState<WorkspaceDetails>();
  const [openTabs, setOpenTabs] = useState<string[]>(() => selection ? [selection.leadTaskId] : []);
  const [tab, setTab] = useState<WorkspaceViewTab>(() => selection ? `task:${selection.leadTaskId}` : "tasks");
  const [histories, setHistories] = useState<Record<string, WorkspaceEntry[]>>({});
  const [linkedDiff, setLinkedDiff] = useState<{ expectedSha: string; taskId?: string; filePath?: string; from: string }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [leadPick, setLeadPick] = useState<MemberSelection>();
  const [goal, setGoal] = useState("");
  const [requireReview, setRequireReview] = useState(false);
  const [starting, setStarting] = useState(false);
  const [savingMerge, setSavingMerge] = useState(false);
  const [confirmMerge, setConfirmMerge] = useState<RpcResult<"workspace/previewMerge">>();
  const [error, setError] = useState("");
  const startRequest = useRef<{ key: string; id: string }>(undefined);
  const sendRequests = useRef<Record<string, { content: string; id: string }>>({});
  const taskId = tab.startsWith("task:") ? tab.slice(5) : undefined;
  const workspace = details?.workspace;
  const tasks = details?.tasks ?? [];
  const task = tasks.find(item => item.id === taskId);

  useEffect(() => {
    if (!leadId) return;
    const next = focusTab ?? `task:${leadId}`;
    const id = next === "tasks" ? leadId : next.slice(5);
    setOpenTabs(items => items.includes(id) ? items : [...items, id]);
    setTab(next);
  }, [leadId, focusLead, focusTab]);

  useEffect(() => {
    let alive = true;
    const bridge = getBridge();
    async function loadTeam() {
      try {
        const config = await bridge.rpc("workspace/team", { projectId });
        if (alive) setTeam(config);
      } catch (failure) { if (alive) setError(errorText(failure)); }
    }
    void loadTeam();
    const unsubscribe = bridge.onEvent(event => {
      if (event.type === "daemon_reconnected" || event.type === "workspace_team_changed" && event.projectId === projectId) {
        void loadTeam();
      }
    });
    return () => { alive = false; unsubscribe(); };
  }, [projectId]);

  useEffect(() => {
    if (!workspaceId) return;
    const bridge = getBridge();
    let alive = true;
    let revision = 0;
    let afterSeq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const currentRevision = ++revision;
      const cursor = afterSeq;
      try {
        const [current, history] = await Promise.all([
          bridge.rpc("workspace/state", { workspaceId }),
          taskId ? bridge.rpc("workspace/history", { workspaceId, taskId, afterSeq: cursor }) : Promise.resolve(undefined),
        ]);
        if (!alive || revision !== currentRevision) return;
        setDetails(current);
        if (taskId && history) {
          // Delivery acknowledgements update existing rows. Re-read from the first outstanding receipt.
          const unsettled = history.find(entry => entry.delivery === "sending" || entry.delivery === "queued");
          afterSeq = unsettled ? unsettled.seq - 1 : history.at(-1)?.seq ?? cursor;
          setHistories(previous => ({ ...previous, [taskId]: [...(previous[taskId] ?? []).filter(entry => entry.seq <= cursor), ...history] }));
        }
      } catch (failure) { if (alive && revision === currentRevision) setError(errorText(failure)); }
    };
    void refresh();
    const unsubscribe = bridge.onEvent(event => {
      if (event.type !== "daemon_reconnected" && !(event.type === "workspace_changed" && event.workspaceId === workspaceId)) return;
      if (!timer) timer = setTimeout(() => { timer = undefined; void refresh(); }, 180);
    });
    return () => { alive = false; clearTimeout(timer); unsubscribe(); };
  }, [workspaceId, taskId]);

  function openTask(id: string) {
    setOpenTabs(items => items.includes(id) ? items : [...items, id]);
    setTab(`task:${id}`);
  }

  function transcriptReference(value: string, sourceTask: string, open: boolean) {
    const source = tasks.find(item => item.id === sourceTask);
    const commits = tasks.filter(item => item.parentId && item.member.capability === "write" && item.commitSha);
    const candidate = workspace?.candidate?.sha;
    let match = commits.find(item => item.id === source?.id);
    let sha = match?.commitSha ?? candidate;
    let filePath: string | undefined;
    if (/^[0-9a-f]{7,64}$/i.test(value)) {
      const matches = new Set([...commits.map(item => item.commitSha!), ...(candidate ? [candidate] : [])].filter(id => id.startsWith(value)));
      if (matches.size !== 1) return false;
      sha = [...matches][0];
      if (match?.commitSha !== sha) match = candidate === sha ? undefined : commits.find(item => item.commitSha === sha);
    } else {
      if (!value || value.startsWith("/") || value.split("/").includes("..")) return false;
      filePath = value;
    }
    if (!sha || !taskId) return false;
    if (open) { setLinkedDiff({ expectedSha: sha, taskId: match?.id, filePath, from: taskId }); selectPage("diff"); }
    return true;
  }

  function closeTab(id: string) {
    setOpenTabs(current => current.filter(entry => entry !== id));
    if (taskId === id) setTab("tasks");
  }

  async function persistLeadPick() {
    if (!leadPick) return;
    const latest = await getBridge().rpc("workspace/team", { projectId });
    const members = latest.members.map(member => member.role === "lead" ? { ...member, ...leadPick } : member);
    setTeam(await getBridge().rpc("workspace/saveTeam", { projectId, team: { ...latest, members } }));
    setLeadPick(undefined);
  }

  async function start() {
    if (!goal.trim() || starting || !team) return;
    setStarting(true);
    setError("");
    try {
      await persistLeadPick();
      const key = JSON.stringify([projectId, goal.trim(), requireReview, leadPick?.runtime ?? lead?.runtime, leadPick?.model ?? lead?.model]);
      if (startRequest.current?.key !== key) startRequest.current = { key, id: crypto.randomUUID() };
      const result = await getBridge().rpc("workspace/start", { projectId, goal: goal.trim(), requireReview, requestId: startRequest.current.id });
      startRequest.current = undefined;
      onStarted(result.workspace);
    } catch (failure) { setError(errorText(failure)); }
    finally { setStarting(false); }
  }

  async function taskCommand(method: "workspace/stop" | "workspace/resume") {
    if (!workspaceId || !taskId) return;
    setError("");
    try {
      const result = await getBridge().rpc(method, { workspaceId, taskId });
      if (!result.ok) throw new Error("当前任务状态已变化，请查看最新状态。");
    } catch (failure) { setError(errorText(failure)); }
  }

  async function send(content: string): Promise<boolean> {
    if (!workspaceId || !taskId) return false;
    setError("");
    try {
      if (sendRequests.current[taskId]?.content !== content) sendRequests.current[taskId] = { content, id: crypto.randomUUID() };
      const entry = await getBridge().rpc("workspace/send", { workspaceId, taskId, content, requestId: sendRequests.current[taskId]!.id });
      delete sendRequests.current[taskId];
      setHistories(previous => {
        const current = previous[taskId] ?? [];
        if (current.some(item => item.seq === entry.seq)) return previous;
        return { ...previous, [taskId]: [...current, entry] };
      });
      return true;
    } catch (failure) { setError(errorText(failure)); return false; }
  }

  async function saveTeam(config: WorkspaceTeam) {
    setError("");
    try { setTeam(await getBridge().rpc("workspace/saveTeam", { projectId, team: config })); setLeadPick(undefined); }
    catch (failure) { setError(errorText(failure)); }
  }

  async function preview() {
    if (!workspace?.candidate) return;
    setSavingMerge(true);
    setError("");
    try {
      setConfirmMerge(await getBridge().rpc("workspace/previewMerge", { workspaceId: workspace.id, expectedCandidateSha: workspace.candidate.sha }));
    } catch (failure) { setError(errorText(failure)); }
    finally { setSavingMerge(false); }
  }

  async function merge(mode: "ff" | "three-way") {
    if (!workspace || !confirmMerge || savingMerge) return;
    setError("");
    setSavingMerge(true);
    try {
      const merged = await getBridge().rpc("workspace/merge", { workspaceId: workspace.id, expectedCandidateSha: confirmMerge.sourceSha, confirmation: { targetHeadSha: confirmMerge.targetHeadSha, mode } });
      setDetails(current => current?.workspace.id === merged.id ? { ...current, workspace: merged } : current);
      setConfirmMerge(undefined);
    } catch (failure) { setError(errorText(failure)); setConfirmMerge(undefined); }
    finally { setSavingMerge(false); }
  }

  const candidate = workspace?.candidate;
  const review = tasks.find(item => item.id === candidate?.reviewTaskId);
  const showComposer = !workspaceId && tab === "tasks";
  const [extraTabs, setExtraTabs] = useState<WorkspaceViewTab[]>([]);
  const pageLabels: Partial<Record<WorkspaceViewTab,string>> = {
    meeting: "项目群聊", timeline: "时间线", experiments: "实验指标", diff: "代码差异",
  };
  async function selectPage(next: WorkspaceViewTab) {
    if (next === "meeting" && leadPick) {
      setStarting(true);
      try { await persistLeadPick(); }
      catch (err) { setError(errorText(err)); return; }
      finally { setStarting(false); }
    }
    if (next.startsWith("task:")) { openTask(next.slice(5)); return; }
    if (pageLabels[next]) setExtraTabs(items => items.includes(next) ? items : [...items, next]);
    setTab(next);
  }

  const lead = team?.members.find(member => member.role === "lead");
  const developers = team?.members.filter(member => member.role === "developer") ?? [];
  const experts = team?.members.filter(member => member.role !== "developer" && member.role !== "lead") ?? [];
  const [returnTab, setReturnTab] = useState<WorkspaceViewTab>("tasks");
  function toggleTeam() {
    if (tab === "team") setTab(returnTab);
    else { setReturnTab(tab); setTab("team"); }
  }
  return (
    <div className="aw">
      <div className="aw-toolbar">
        <span className="aw-project-crumb">项目　/　{projectName}　/</span>
        {sidebarCollapsed ? <>
          {workspaces.length > 0 && <>
            <label className="sr-only" htmlFor="aw-workspace-select">开发任务</label>
            <select id="aw-workspace-select" value={workspaceId ?? ""} onChange={event => {
              const selected = workspaces.find(item => item.id === event.currentTarget.value);
              if (selected) onOpenWorkspace(selected);
            }}>
              {!workspaceId && <option value="">选择开发任务</option>}
              {workspaces.map(item => <option key={item.id} value={item.id}>
                {workspaceTitle(item).slice(0, 100)} · {workspaceStatusLabels[item.status]}
              </option>)}
            </select>
          </>}
          {workspaceId && <button type="button" className="aw-button" onClick={onNewGoal}><Plus />新目标</button>}
        </> : <p className="aw-toolbar-title" title={selection && workspaceTitle(selection)}>{selection ? workspaceTitle(selection) : "新任务"}</p>}
        <button type="button" className="aw-button aw-settings-button" aria-pressed={tab === "team"} onClick={toggleTeam}><Settings2 />团队设置</button>
      </div>
      <nav className="aw-tabs custom-scroll" aria-label="开发工作台标签页">
        <button type="button" aria-current={tab === "tasks"} onClick={() => setTab("tasks")}>{workspaceId ? <><ListChecks />任务列表</> : <><Terminal />Lead · 新任务</>}</button>
        {openTabs.map(id => {
          const item = tasks.find(candidateTask => candidateTask.id === id);
          const label = item?.member.role === "lead" ? "Lead · 协调" : item && `${item.member.name} · ${item.brief.title}`;
          return item && <div className="aw-tab" data-active={taskId === id} key={id}>
            <button type="button" aria-current={taskId === id} title={item.brief.title} onClick={() => setTab(`task:${id}`)}><Terminal /><span>{label}</span></button>
            <button type="button" className="aw-tab-close" aria-label={`关闭 ${item.brief.title} 标签`} onClick={() => closeTab(id)}><X /></button>
          </div>;
        })}
        {extraTabs.map(page => <div className="aw-tab" data-active={tab === page} key={page}>
          <button type="button" aria-current={tab === page} onClick={() => void selectPage(page)}>{pageLabels[page]}</button>
          <button type="button" className="aw-tab-close" aria-label={`关闭 ${pageLabels[page]} 标签`} onClick={() => {
            setExtraTabs(items => items.filter(item => item !== page));
            if (tab === page) setTab("tasks");
          }}><X /></button></div>)}
        <label className="aw-tab-add" title="添加标签页"><Plus aria-hidden="true"/>
          <select aria-label="添加标签页" disabled={starting} value="" onChange={e => selectPage(e.target.value as WorkspaceViewTab)}>
            <option value="" disabled>打开标签页</option>
            <option value="meeting">项目群聊</option>
            <option value="tasks">{workspaceId ? "任务列表" : "Lead · 新任务"}</option>
            {tasks.map(item => <option key={item.id} value={`task:${item.id}`}>{item.member.name} · {item.brief.title}</option>)}
            {workspaceId && <option value="timeline">时间线</option>}
            {workspaceId && (team?.evaluation || details?.hasEvaluations) && <option value="experiments">实验指标</option>}
            {linkedDiff && <option value="diff">代码差异</option>}
          </select></label>
      </nav>
      {team && extraTabs.includes("meeting") && <div className="aw-meeting-page" hidden={tab !== "meeting"}>
        <ProjectMeeting projectId={projectId} team={team} onOpen={onOpenWorkspace} />
      </div>}
      {error && <div role="alert" className="aw-error"><span>{error}</span><button type="button" className="aw-button aw-icon" onClick={() => setError("")} aria-label="关闭错误"><X /></button></div>}
      {tab === "team" && team && <WorkspaceTeamForm key={projectId} projectId={projectId} original={team} onSave={saveTeam} />}
      {showComposer && <form className="aw-new-session" onSubmit={event => { event.preventDefault(); void start(); }}>
        <fieldset className="aw-lead-selection" disabled={starting}><legend>项目 Lead</legend>
          {lead ? <MemberSelectors member={{ ...lead, ...leadPick }} strict={team?.securityMode === "strict"} onChange={setLeadPick} /> : "正在读取团队…"}
        </fieldset>
        {leadPick && <p className="aw-pick-note">开始讨论或执行时保存为项目默认设置</p>}
        <label className="aw-new-prompt"><span>❯</span>
        <textarea aria-label="开发目标" placeholder="给 Lead 一个任务…" rows={2} maxLength={16000}
          value={goal} onChange={event => setGoal(event.currentTarget.value)} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault(); void start();
            }
          }} /></label>
        <div className="aw-start-actions">
          <label><input type="checkbox" checked={requireReview} onChange={event => setRequireReview(event.currentTarget.checked)} />合入前独立审查</label>
          <button type="submit" className="aw-button aw-primary" disabled={starting || !team || !goal.trim()}>{starting ? "正在开工…" : "交给 Lead"}</button>
        </div>
      </form>}
      {workspace && !showComposer && tab !== "meeting" && tab !== "team" && <>
        {details?.approvals?.map(approval => <section key={approval.id} className="aw-candidate-content" role="alert">
          <strong>{tasks.find(item => item.id === approval.taskId)?.brief.title} · 工具请求审批</strong>
          <pre>{approval.detail}</pre>
          <div className="aw-inline">{[true, false].map(allow => <button key={String(allow)} type="button" className="aw-button"
            onClick={() => void getBridge().rpc("workspace/approve", { workspaceId: workspace.id, taskId: approval.taskId, approvalId: approval.id, allow })
              .catch(failure => setError(errorText(failure)))}>{allow ? "允许一次" : "拒绝"}</button>)}</div>
        </section>)}
        {tab === "tasks" && <div className="aw-overview">
          <div className="aw-goal"><h2 title={workspace.goal}>{workspaceTitle(workspace)}</h2><span>{workspaceStatusLabels[workspace.status]}</span></div>
          {team && <div className="aw-roster">
            {lead && <button onClick={toggleTeam}>Lead　{agentRuntimeLabel(lead.runtime)} · {lead.model || "默认模型"}</button>}
            <button onClick={toggleTeam}>开发子代理　{developers.length}</button>
            {experts.length > 0 && <button onClick={toggleTeam}>{experts.map(member => member.name).join(" · ")}</button>}
          </div>}
          {candidate && <details className="aw-candidate" open={candidate.validation === "failed" || review?.report?.verdict === "reject" || undefined}>
            <summary><GitMerge />交付与合入　<code>{candidate.sha.slice(0, 12)}</code> <span>验证{validationStates[candidate.validation]}{review?.report?.verdict ? ` / 审查${review.report.verdict === "approve" ? "通过" : "打回"}` : ""}</span></summary>
            <div className="aw-candidate-content">
              {["ready", "merged"].includes(workspace.status) && <ExportBranch key={workspace.id + candidate.sha} workspaceId={workspace.id} sha={candidate.sha} />}
              <WorkspaceDiff key={candidate.sha} workspaceId={workspace.id} expectedSha={candidate.sha} />
              {candidate.validationCommand && <code>$ {candidate.validationCommand}</code>}
              {candidate.validationSummary && <p>{candidate.validationSummary}</p>}
              {candidate.error && <pre className="aw-candidate-error">{candidate.error}</pre>}
              {candidate.validationLog && <p>验证日志 <code>{candidate.validationLog}</code></p>}
              {candidate.worktreePath && <WorktreeActions workspaceId={workspace.id} path={candidate.worktreePath} />}
              {review && <button type="button" className="aw-link" onClick={() => openTask(review.id)}>打开审查会话</button>}
              {workspace.status === "ready" && workspace.targetBranch && (confirmMerge?.sourceSha !== candidate.sha ? <button type="button" className="aw-button aw-primary"
                disabled={savingMerge} onClick={() => void preview()}>预检合入 {workspace.targetBranch}</button>
                : <div className="aw-inline">
                  <p>当前分支 {confirmMerge.targetBranch} · {confirmMerge.targetHeadSha.slice(0, 12)}。候选验证对应 {candidate.sha.slice(0, 12)}。</p>
                  {confirmMerge.targetBranch !== workspace.targetBranch ? <p>请先切换至 {workspace.targetBranch}。</p>
                    : !confirmMerge.cleanWorktree ? <p>工作区有改动：{confirmMerge.dirtyFiles.join("、")}</p>
                    : confirmMerge.hasConflicts ? <p>合并冲突：{confirmMerge.conflictFiles.join("、") || confirmMerge.conflictDetail}</p>
                    : <>
                      {(confirmMerge.canFastForward || confirmMerge.alreadyMerged) && <button type="button" className="aw-button" disabled={savingMerge} onClick={() => void merge("ff")}>确认快进合入</button>}
                      {!confirmMerge.alreadyMerged && <button type="button" className="aw-button" disabled={savingMerge} onClick={() => void merge("three-way")}>确认创建合并提交</button>}
                    </>}
                  <button type="button" className="aw-button" onClick={() => setConfirmMerge(undefined)}>取消</button>
                </div>)}
            </div>
          </details>}
          {workspace.summary && <details className="aw-result-summary"><summary>交付摘要</summary><p className="aw-summary">{workspace.summary}</p></details>}
        </div>}
        {tab === "tasks" && <WorkspaceTaskList tasks={tasks} onOpen={openTask} />}
        {tab === "diff" && linkedDiff && <div className="aw-table-wrap">
          <button type="button" className="aw-button" onClick={() => openTask(linkedDiff.from)}>返回会话</button>
          <WorkspaceDiff key={JSON.stringify(linkedDiff)} workspaceId={workspace.id} {...linkedDiff} expanded />
        </div>}
        {tab === "experiments" && <WorkspaceEvaluations key={workspace.id} workspaceId={workspace.id} />}
        {tab === "timeline" && <WorkspaceTimeline workspaceId={workspace.id} tasks={tasks} onOpen={openTask} />}
        {task?.parentId && task.member.capability === "write" && task.commitSha && <WorkspaceDiff key={task.id + task.commitSha} workspaceId={workspace.id} taskId={task.id} expectedSha={task.commitSha} />}
        {task && <WorkspaceConsole key={task.id} task={task} status={workspace.status} entries={histories[task.id] ?? []}
          draft={drafts[task.id] ?? ""} onDraft={text => setDrafts(draft => ({ ...draft, [task.id]: text }))}
          onOpen={openTask} onReference={transcriptReference} onSend={send} onStop={() => taskCommand("workspace/stop")} onResume={() => taskCommand("workspace/resume")} />}
      </>}
    </div>
  );
}
