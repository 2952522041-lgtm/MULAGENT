import React, { useEffect, useState } from "react";
import { ResizableSplit, type SplitPaneSpec } from "./components/ResizableSplit";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Code2,
  Compass,
  Copy,
  FileDiff,
  FlaskConical,
  FolderGit2,
  FolderPlus,
  GitBranch,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  PauseCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Square,
  Trash2,
  UserCheck,
  Workflow,
  X,
} from "lucide-react";
import type { RunStatus } from "@simflow/protocol";
import { useAppStore } from "./store/useAppStore";
import { WorkflowCanvas } from "./components/WorkflowCanvas";
import { RightChatDock } from "./components/RightChatDock";
import { DiffReviewView, MuJoCoLabView } from "./components/CenterViews";

interface HumanGatePayload {
  nodeId?: string;
  nodeLabel?: string;
  approvalPrompt?: string;
  checklist?: string[];
  allowReject?: boolean;
  incomingSummary?: string;
}

const SimFlowLogo: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <img src="./simflow-icon.png" alt="" className={className} />
);

const HumanGateBanner: React.FC<{
  decisionId: string;
  payload: HumanGatePayload;
  onResolve: (decisionId: string, action: "approve" | "reject" | "abort", comment?: string) => Promise<boolean>;
}> = ({ decisionId, payload, onResolve }) => {
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (action: "approve" | "reject" | "abort") => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onResolve(decisionId, action, comment.trim() || undefined);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="simflow-panel-in shrink-0 px-4 py-3 border-b border-[#5b2d4d] bg-gradient-to-r from-[#1c121b] via-[#18121b] to-[#14121b] text-xs space-y-2.5 select-text shadow-lg">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[#f472b6]/15 border border-[#f472b6]/30 flex items-center justify-center shrink-0 mt-0.5">
            <UserCheck className="w-4 h-4 text-[#f472b6]" />
          </div>
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-[#f9a8d4]">人工审批 · {payload.nodeLabel || "审批卡点"}</span>
              {payload.incomingSummary && (
                <span
                  className="px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-[11px] text-[#b7c1d4] truncate max-w-[460px]"
                  title={payload.incomingSummary}
                >
                  上游摘要：{payload.incomingSummary}
                </span>
              )}
            </div>
            {payload.approvalPrompt && <p className="text-[#e3e8f2] leading-relaxed">{payload.approvalPrompt}</p>}
          </div>
        </div>
      </div>

      {payload.checklist && payload.checklist.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pl-9">
          {payload.checklist.map((item, idx) => (
            <span
              key={`${idx}-${item}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#4a2b46] bg-[#241626] px-2.5 py-0.5 text-[11px] text-[#f0d8ea]"
            >
              <CheckCircle2 className="w-3 h-3 text-[#f472b6] shrink-0" />
              <span>{item}</span>
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2 pl-9 flex-wrap">
        <input
          type="text"
          value={comment}
          disabled={submitting}
          onChange={(e) => setComment(e.target.value)}
          placeholder="填写审批批注或修改建议（可选，将同步给下游 Agent）…"
          className="flex-1 min-w-[220px] rounded-lg border border-[#422f47] bg-[#0e0b12] px-3 py-1.5 text-xs text-[#edf1f7] placeholder-[#7c7084] focus:border-[#f472b6] focus:outline-none transition-colors"
        />
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submit("approve")}
          className="px-3 py-1.5 rounded-lg bg-[#19644b] hover:bg-[#1f7a5c] border border-[#2ea077]/50 text-[#ecfdf5] font-medium disabled:opacity-50 cursor-pointer transition-colors"
        >
          通过放行
        </button>
        {payload.allowReject !== false && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit("reject")}
            className="px-3 py-1.5 rounded-lg bg-[#5b4116] hover:bg-[#70501b] border border-[#b4832b]/40 text-[#fef3c7] font-medium disabled:opacity-50 cursor-pointer transition-colors"
          >
            打回修改
          </button>
        )}
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submit("abort")}
          className="px-3 py-1.5 rounded-lg border border-[#612c38] bg-[#2a141a] hover:bg-[#3a1b24] text-[#fda4af] disabled:opacity-50 cursor-pointer transition-colors"
        >
          中止运行
        </button>
      </div>
    </div>
  );
};

const LAYOUT_STORAGE_KEY = "simflow:main-layout:v2";
const LEGACY_LAYOUT_STORAGE_KEY = "simflow:main-layout:v1";

const RUN_STATUS_META: Record<RunStatus, { label: string; dot: string; badge: string; pulse?: boolean }> = {
  aligning: {
    label: "需求对齐",
    dot: "#7ea6ff",
    badge: "bg-[#162038] text-[#9ec0ff] border-[#293d66]",
  },
  running: {
    label: "运行中",
    dot: "#5e8bff",
    badge: "bg-[#162647] text-[#a7c6ff] border-[#33579e]",
    pulse: true,
  },
  paused: {
    label: "已暂停",
    dot: "#fbbf24",
    badge: "bg-[#2c2210] text-[#fcd34d] border-[#664e1e]",
  },
  awaiting_merge: {
    label: "待审阅",
    dot: "#34d399",
    badge: "bg-[#112c22] text-[#6ee7b7] border-[#23634b]",
  },
  exhausted: {
    label: "已交付 · 待复核",
    dot: "#f59e0b",
    badge: "bg-[#2c1f10] text-[#fdba74] border-[#6b461e]",
  },
  completed: {
    label: "已完成",
    dot: "#34d399",
    badge: "bg-[#112c22] text-[#6ee7b7] border-[#23634b]",
  },
  failed: {
    label: "失败",
    dot: "#fb7185",
    badge: "bg-[#31151c] text-[#fda4af] border-[#6b2938]",
  },
  cancelled: {
    label: "已取消",
    dot: "#7f8ba1",
    badge: "bg-[#1a202c] text-[#9aa4b8] border-[#2e3748]",
  },
};

const WelcomeWorkspace: React.FC<{ creatingRun: boolean; onCreateRun: () => void }> = ({
  creatingRun,
  onCreateRun,
}) => (
  <div className="h-full w-full simflow-canvas-bg flex items-center justify-center p-8 overflow-y-auto custom-scroll">
    <div className="max-w-lg w-full space-y-6 text-center">
      <div className="mx-auto w-14 h-14 rounded-2xl bg-[#131926] border border-[#29354d] shadow-2xl flex items-center justify-center">
        <SimFlowLogo className="w-8 h-8" />
      </div>

      <div className="space-y-2">
        <h1 className="text-lg font-semibold tracking-tight text-[#f4f7fc]">欢迎使用 SimFlow Studio</h1>
        <p className="text-xs leading-relaxed text-[#8c98ae] max-w-md mx-auto">
          面向 MuJoCo 物理仿真的本地多 Agent 协作工作台。从本地 Git 仓库隔离创建运行工作树，闭环完成方案设计、编码实现、代码审查与物理仿真验证。
        </p>
      </div>

      <div className="flex items-center justify-center gap-1.5 flex-wrap text-[11px]">
        {[
          { icon: Compass, label: "架构师", color: "#a78bfa", bg: "rgba(167,139,250,0.12)" },
          { icon: Code2, label: "主开发", color: "#60a5fa", bg: "rgba(96,165,250,0.12)" },
          { icon: ShieldCheck, label: "审查员", color: "#34d399", bg: "rgba(52,211,153,0.12)" },
          { icon: FlaskConical, label: "MuJoCo 仿真", color: "#f59e0b", bg: "rgba(245,158,11,0.12)" },
        ].map((step, index) => {
          const Icon = step.icon;
          return (
            <React.Fragment key={step.label}>
              <span
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-white/8 font-medium"
                style={{ background: step.bg, color: step.color }}
              >
                <Icon className="w-3 h-3" />
                {step.label}
              </span>
              {index < 3 && <ArrowRight className="w-3 h-3 text-[#4b566b]" />}
            </React.Fragment>
          );
        })}
      </div>

      <div className="pt-1">
        <button
          type="button"
          onClick={onCreateRun}
          disabled={creatingRun}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-b from-[#6a95ff] to-[#4f7bf0] hover:from-[#79a0ff] hover:to-[#5b86f5] text-white text-xs font-semibold shadow-[0_8px_24px_rgba(94,139,255,0.32),inset_0_1px_0_rgba(255,255,255,0.22)] disabled:opacity-50 cursor-pointer transition-all active:scale-[0.99]"
        >
          <FolderPlus className="w-4 h-4" />
          <span>{creatingRun ? "正在准备项目工作树…" : "选择本地 Git 仓库，新建协作流程"}</span>
        </button>
      </div>
    </div>
  </div>
);

const WelcomeChatGuide: React.FC = () => (
  <div className="h-full bg-[#0c0f15] flex flex-col items-center justify-center p-8 text-center overflow-y-auto custom-scroll">
    <div className="max-w-sm w-full rounded-2xl border border-[#1e2534] bg-[#11151e]/80 p-5 space-y-4 text-left shadow-xl">
      <div className="flex items-center gap-2.5">
        <div className="w-8 h-8 rounded-lg bg-[#5e8bff]/12 border border-[#5e8bff]/25 flex items-center justify-center text-[#7ea6ff]">
          <MessageSquare className="w-4 h-4" />
        </div>
        <div>
          <h2 className="text-xs font-semibold text-[#edf1f7]">多 Agent 共识与私聊面板</h2>
          <p className="text-[11px] text-[#7f8ba1]">创建或选择左侧运行后即可开始讨论</p>
        </div>
      </div>

      <ul className="space-y-2.5 text-[11.5px] text-[#a7b3c7]">
        <li className="flex items-start gap-2">
          <Sparkles className="w-3.5 h-3.5 text-[#a78bfa] shrink-0 mt-0.5" />
          <span>在群聊中使用 <code className="px-1 py-0.5 rounded bg-white/6 font-mono text-[10.5px] text-[#edf1f7]">@成员</code> 或 <code className="px-1 py-0.5 rounded bg-white/6 font-mono text-[10.5px] text-[#edf1f7]">@全员</code> 发起架构对齐并生成共识基线。</span>
        </li>
        <li className="flex items-start gap-2">
          <Workflow className="w-3.5 h-3.5 text-[#60a5fa] shrink-0 mt-0.5" />
          <span>在画布上自由切换各节点 CLI（Codex / AGY）、模型与思考强度，点击连线即可开关人工断点。</span>
        </li>
        <li className="flex items-start gap-2">
          <FlaskConical className="w-3.5 h-3.5 text-[#f59e0b] shrink-0 mt-0.5" />
          <span>在 MuJoCo 实验台查看跨轮收敛曲线、仿真视频回放、多种子分布，并一键恢复最优候选代码。</span>
        </li>
      </ul>
    </div>
  </div>
);

export const WorkflowStudio: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const activeProjectName = useAppStore((s) => s.activeProjectName);
  const activeRunTitle = useAppStore((s) => s.activeRunTitle);
  const activeRunId = useAppStore((s) => s.activeRunId);
  const branchName = useAppStore((s) => s.branchName);
  const hasFollowUp = useAppStore((s) => s.hasFollowUp);
  const runStatus = useAppStore((s) => s.runStatus);
  const permissionPolicy = useAppStore((s) => s.permissionPolicy);
  const iteration = useAppStore((s) => s.iteration);
  const maxIterations = useAppStore((s) => s.maxIterations);
  const centerTab = useAppStore((s) => s.centerTab);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const projects = useAppStore((s) => s.projects);
  const runs = useAppStore((s) => s.runs);
  const nodes = useAppStore((s) => s.nodes);
  const nodeRuntime = useAppStore((s) => s.nodeRuntime);
  const simHistory = useAppStore((s) => s.simHistory);
  const pendingDecisions = useAppStore((s) => s.pendingDecisions);
  const daemonConnected = useAppStore((s) => s.daemonConnected);
  const capabilitiesLoading = useAppStore((s) => s.capabilitiesLoading);
  const error = useAppStore((s) => s.error);
  const lastEvent = useAppStore((s) => s.lastEvent);
  const waitingOnChat = useAppStore((s) =>
    Object.keys(s.clarifyingNodes).some((id) => {
      const role = s.nodes.find((node) => node.id === id)?.role;
      return role !== "advisor" && role !== "watchdog";
    }) && s.runStatus !== "running",
  );
  const creatingRun = useAppStore((s) => s.creatingRun);
  const initialize = useAppStore((s) => s.initialize);
  const refreshCapabilities = useAppStore((s) => s.refreshCapabilities);
  const clearError = useAppStore((s) => s.clearError);
  const createRun = useAppStore((s) => s.createRun);
  const deleteRun = useAppStore((s) => s.deleteRun);
  const selectRun = useAppStore((s) => s.selectRun);
  const setCenterTab = useAppStore((s) => s.setCenterTab);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleRunWorkflow = useAppStore((s) => s.toggleRunWorkflow);
  const cancelRun = useAppStore((s) => s.cancelRun);
  const cancelRoomReplies = useAppStore((s) => s.cancelRoomReplies);
  const setPermissionPolicy = useAppStore((s) => s.setPermissionPolicy);
  const releaseBreakpoint = useAppStore((s) => s.releaseBreakpoint);
  const resolveHumanGate = useAppStore((s) => s.resolveHumanGate);
  const respondApproval = useAppStore((s) => s.respondApproval);

  const [copiedBranch, setCopiedBranch] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null);

  useEffect(initialize, [initialize]);

  const ended = runStatus === "awaiting_merge" || runStatus === "exhausted" || runStatus === "completed";
  const waitingOnDecision = pendingDecisions.some(
    (decision) => decision.kind === "breakpoint" || decision.kind === "human_gate",
  );
  const runError =
    runStatus === "failed" && typeof lastEvent?.payload.reason === "string" ? lastEvent.payload.reason : "";
  const isSimRunning = nodes.some(
    (n) => n.type === "sim.mujoco" && ["thinking", "tooling"].includes(nodeRuntime[n.id]?.status ?? ""),
  );

  const handleCopyBranch = () => {
    if (!branchName) return;
    void navigator.clipboard?.writeText(branchName).then(() => {
      setCopiedBranch(true);
      setTimeout(() => setCopiedBranch(false), 1500);
    });
  };

  const handleConfirmDeleteRun = async (runId: string) => {
    if (deletingRunId) return;
    setDeletingRunId(runId);
    try {
      await deleteRun(runId);
    } finally {
      setDeletingRunId(null);
      setConfirmDeleteId(null);
    }
  };

  const statusMeta = runStatus ? RUN_STATUS_META[runStatus] : null;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0a0c10] text-[#edf1f7] overflow-hidden select-none">
      {/* Top Studio Header */}
      <header className="h-12 shrink-0 border-b border-[#1e2534] bg-[#0e1117]/95 backdrop-blur-md px-3 flex items-center justify-between gap-3 shadow-[0_1px_0_rgba(255,255,255,0.03)]">
        <button className="aw-button" onClick={onBack}>返回开发工作台</button>
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={toggleSidebar}
            title={sidebarCollapsed ? "展开左侧项目栏" : "收起左侧项目栏"}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-[#7f8ba1] hover:text-[#edf1f7] hover:bg-[#1a2130] transition-colors cursor-pointer shrink-0"
          >
            {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>

          <div className="flex items-center gap-2 min-w-0">
            <SimFlowLogo className="w-5 h-5 shrink-0" />
            <div className="flex items-center gap-1.5 text-xs min-w-0">
              <span className="font-semibold tracking-tight text-[#edf1f7] truncate">
                {activeProjectName || "SimFlow Studio"}
              </span>
              {activeRunTitle && (
                <>
                  <span className="text-[#455066] shrink-0">/</span>
                  <span className="text-[#b7c1d4] truncate">{activeRunTitle}</span>
                </>
              )}
              {branchName && (
                <button
                  type="button"
                  onClick={handleCopyBranch}
                  title={`点击复制分支名：${branchName}`}
                  className="ml-1 inline-flex items-center gap-1 max-w-36 px-2 py-0.5 rounded-md bg-[#131823] hover:bg-[#1a2232] border border-[#242d3f] text-[11px] font-mono text-[#8e9bb2] hover:text-[#dce4f2] transition-colors cursor-pointer shrink-0"
                >
                  <GitBranch className="w-3 h-3 text-[#64748b] shrink-0" />
                  <span className="truncate">{branchName}</span>
                  {copiedBranch ? (
                    <Check className="w-2.5 h-2.5 text-[#34d399] shrink-0" />
                  ) : (
                    <Copy className="w-2.5 h-2.5 opacity-45 shrink-0" />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Center: View Mode Switcher */}
        <nav
          aria-label="主工作区切换"
          className="flex items-center bg-[#0a0d13] border border-[#1f2737] rounded-xl p-0.5 text-xs shadow-[inset_0_1px_2px_rgba(0,0,0,0.45)]"
        >
          {(
            [
              ["canvas", "工作流", Workflow],
              ["diff", "Diff", FileDiff],
              ["mujoco", "MuJoCo", FlaskConical],
            ] as const
          ).map(([tab, label, Icon]) => {
            const active = centerTab === tab;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setCenterTab(tab)}
                className={`relative inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all cursor-pointer ${
                  active
                    ? "bg-[#1a2232] text-[#f4f7fc] font-medium shadow-[0_1px_3px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.06)]"
                    : "text-[#7f8ba1] hover:text-[#dce4f2]"
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? "text-[#7ea6ff]" : "opacity-75"}`} />
                <span>{label}</span>
                {tab === "diff" && runStatus === "awaiting_merge" && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[#34d399]" title="有待审阅并合并的代码变更" />
                )}
                {tab === "mujoco" && (isSimRunning || simHistory.length > 0) && (
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-mono tabular-nums ${
                      isSimRunning
                        ? "bg-[#31240e] text-[#fbbf24] border border-[#6b4f1b]"
                        : "bg-white/6 text-[#9aa7bd]"
                    }`}
                  >
                    {isSimRunning && <span className="w-1.5 h-1.5 rounded-full bg-[#fbbf24] animate-pulse" />}
                    {simHistory.length}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Right: System Status, Policy & Run Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden xl:flex items-center gap-1.5 pr-1">
            <span
              title={daemonConnected ? "本地后台 Daemon 已连接" : "本地后台已断开，正在自动重连…"}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[#12161f] border border-[#1f2737] text-[10.5px] text-[#7f8ba1]"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  daemonConnected ? "bg-[#34d399] shadow-[0_0_6px_rgba(52,211,153,0.6)]" : "bg-[#fb7185] animate-pulse"
                }`}
              />
              <span>{daemonConnected ? "在线" : "重连中"}</span>
            </span>
            <button
              type="button"
              disabled={capabilitiesLoading}
              onClick={() => void refreshCapabilities()}
              title="重新扫描本机 Agent CLI、模型与 Conda 环境"
              className="w-7 h-7 rounded-lg border border-[#1f2737] bg-[#12161f] hover:bg-[#1a2232] text-[#7f8ba1] hover:text-[#edf1f7] flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${capabilitiesLoading ? "animate-spin text-[#7ea6ff]" : ""}`} />
            </button>
          </div>

          {activeRunId && (
            <button
              type="button"
              onClick={() =>
                void setPermissionPolicy(permissionPolicy === "role_read_only" ? "full_access" : "role_read_only")
              }
              title={
                permissionPolicy === "role_read_only"
                  ? "角色只读隔离模式：架构师与普通审查员运行于只读快照，点击切换为全权限"
                  : "全权限模式（默认）：点击开启角色只读隔离"
              }
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors ${
                permissionPolicy === "role_read_only"
                  ? "border-[#23634b] bg-[#10261f] text-[#6ee7b7] hover:bg-[#15332a]"
                  : "border-[#242d3f] bg-[#131823] text-[#9aa7bd] hover:text-[#edf1f7] hover:border-[#36445e]"
              }`}
            >
              {permissionPolicy === "role_read_only" ? (
                <ShieldCheck className="w-3.5 h-3.5 text-[#34d399]" />
              ) : (
                <ShieldOff className="w-3.5 h-3.5 text-[#7f8ba1]" />
              )}
              <span>{permissionPolicy === "role_read_only" ? "角色只读" : "全权限"}</span>
            </button>
          )}

          {statusMeta && (
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium tabular-nums ${statusMeta.badge}`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${statusMeta.pulse ? "animate-pulse" : ""}`}
                style={{ background: statusMeta.dot }}
              />
              <span>{statusMeta.label}</span>
              {iteration > 0 && (
                <span className="font-mono opacity-80">
                  · {iteration > maxIterations ? `已执行 ${iteration} 轮` : `${iteration}/${maxIterations}`}
                </span>
              )}
            </span>
          )}

          <button
            type="button"
            onClick={toggleRunWorkflow}
            disabled={!runStatus || (ended && !hasFollowUp) || waitingOnDecision || waitingOnChat}
            title={
              ended
                ? hasFollowUp
                  ? "沿用当前工作树和画布配置，执行群聊中的追加需求"
                  : "在群聊提出新需求后可继续运行"
                : undefined
            }
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              runStatus === "running"
                ? "bg-[#2c2210] hover:bg-[#3a2d15] border border-[#785c1e] text-[#fde68a]"
                : "bg-gradient-to-b from-[#6a95ff] to-[#4f7bf0] hover:from-[#79a0ff] hover:to-[#5b86f5] text-white shadow-[0_4px_14px_rgba(94,139,255,0.28),inset_0_1px_0_rgba(255,255,255,0.2)]"
            }`}
          >
            {runStatus === "running" ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
            <span>
              {waitingOnChat
                ? "等待群聊回复"
                : ended
                  ? hasFollowUp
                    ? "启动新需求"
                    : "本轮已结束"
                  : runStatus === "running"
                    ? "暂停闭环"
                    : runStatus === "paused"
                      ? "继续运行"
                      : "启动工作流"}
            </span>
          </button>

          {waitingOnChat && (
            <button
              type="button"
              onClick={() => void cancelRoomReplies()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#394354] bg-[#171d28] hover:bg-[#222a38] text-xs font-medium text-[#c5d0e0] transition-colors cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>停止群聊等待</span>
            </button>
          )}

          {(runStatus === "running" || runStatus === "paused") && (
            <button
              type="button"
              onClick={cancelRun}
              title="终止当前运行"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#5d2934] bg-[#241318] hover:bg-[#331a21] text-xs font-medium text-[#fda4af] transition-colors cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>取消</span>
            </button>
          )}
        </div>
      </header>

      {/* Error Alert Banner */}
      {(error || runError) && (
        <div
          role="alert"
          className="simflow-panel-in shrink-0 px-4 py-2 text-xs text-[#fecdd3] bg-[#241217] border-b border-[#5b2835] flex items-center justify-between gap-3 select-text"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-[#fb7185] shrink-0" />
            <span className="truncate" title={error || runError}>
              {error || runError}
            </span>
          </div>
          {error && (
            <button
              type="button"
              onClick={clearError}
              title="关闭提示"
              className="p-1 rounded-md text-[#fda4af]/70 hover:text-[#fecdd3] hover:bg-white/5 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Pending Decisions / Breakpoints / Human Gates */}
      {pendingDecisions.map((decision) => {
        if (decision.kind === "human_gate") {
          const payload = JSON.parse(decision.payload_json) as HumanGatePayload;
          return (
            <HumanGateBanner
              key={decision.id}
              decisionId={decision.id}
              payload={payload}
              onResolve={resolveHumanGate}
            />
          );
        }
        const payload = JSON.parse(decision.payload_json) as { edgeId?: string; detail?: string; reason?: string };
        const breakpoint = decision.kind === "breakpoint";
        return (
          <div
            key={decision.id}
            className="simflow-panel-in shrink-0 px-4 py-2.5 flex items-center gap-3 text-xs border-b border-[#59441f] bg-gradient-to-r from-[#211a0f] to-[#171410] text-[#fde68a]"
          >
            <PauseCircle className="w-4 h-4 text-[#fbbf24] shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={payload.reason ?? payload.detail}>
              {breakpoint ? `待放行交接断点 · ${payload.edgeId}` : `待工具权限审批 · ${payload.detail ?? payload.reason}`}
            </span>
            <button
              type="button"
              className="px-3 py-1 rounded-lg bg-[#5b4116] hover:bg-[#70501b] border border-[#b4832b]/50 text-[#fef3c7] font-medium cursor-pointer transition-colors"
              onClick={() => (breakpoint ? releaseBreakpoint(decision.id) : respondApproval(decision.id, "allow_once"))}
            >
              {breakpoint ? "放行断点" : "允许一次"}
            </button>
            {!breakpoint && (
              <button
                type="button"
                className="px-2.5 py-1 rounded-lg border border-[#5d2934] bg-[#2a141a] hover:bg-[#3a1b24] text-[#fda4af] cursor-pointer transition-colors"
                onClick={() => respondApproval(decision.id, "deny")}
              >
                拒绝
              </button>
            )}
          </div>
        );
      })}

      {/* Main 3-Pane Resizable Studio */}
      <div className="flex-1 min-h-0">
        <ResizableSplit
          orientation="horizontal"
          storageKey={LAYOUT_STORAGE_KEY}
          legacyStorageKey={LEGACY_LAYOUT_STORAGE_KEY}
          panes={[
            ...(!sidebarCollapsed
              ? [
                  {
                    id: "sidebar",
                    defaultSize: 16,
                    minSize: 10,
                    maxSize: 38,
                    content: (
                      <aside className="h-full bg-[#0e1117] flex flex-col overflow-hidden">
                        <div className="p-2.5 border-b border-[#1b2230]">
                          <button
                            type="button"
                            onClick={() => void createRun()}
                            disabled={creatingRun}
                            className="w-full px-3 py-2 rounded-xl border border-[#2b3750] bg-gradient-to-b from-[#171e2d] to-[#121723] hover:from-[#1d263a] hover:to-[#161d2c] hover:border-[#445985] text-xs font-medium text-[#edf1f7] flex items-center justify-center gap-1.5 shadow-sm transition-all disabled:opacity-50 cursor-pointer"
                          >
                            <FolderPlus className="w-3.5 h-3.5 text-[#7ea6ff]" />
                            <span>{creatingRun ? "正在创建…" : "新建协作流程"}</span>
                          </button>
                        </div>

                        <div className="flex-1 overflow-y-auto custom-scroll p-2.5 space-y-4">
                          {projects.length === 0 ? (
                            <div className="px-2 py-8 text-center space-y-1.5">
                              <FolderGit2 className="w-6 h-6 text-[#384358] mx-auto" />
                              <p className="text-[11px] text-[#6d798f]">暂无本地仿真项目</p>
                              <p className="text-[10.5px] text-[#505b70]">点击上方按钮关联 Git 仓库</p>
                            </div>
                          ) : (
                            projects.map((project) => {
                              const projectRuns = runs.filter((run) => run.project_id === project.id);
                              return (
                                <div key={project.id} className="space-y-1.5">
                                  <div
                                    title={project.repo_path}
                                    className="px-2 flex items-center justify-between gap-1.5 text-[11px]"
                                  >
                                    <div className="flex items-center gap-1.5 min-w-0 text-[#9aa7bd] font-semibold">
                                      <FolderGit2 className="w-3.5 h-3.5 text-[#64748b] shrink-0" />
                                      <span className="truncate">{project.name}</span>
                                    </div>
                                    <span className="text-[10px] font-mono text-[#556075] shrink-0 tabular-nums">
                                      {projectRuns.length}
                                    </span>
                                  </div>

                                  <div className="space-y-1">
                                    {projectRuns.map((run) => {
                                      const isActive = run.id === activeRunId;
                                      const meta = RUN_STATUS_META[run.status];
                                      const isConfirming = confirmDeleteId === run.id;
                                      return (
                                        <div
                                          key={run.id}
                                          className={`group relative rounded-lg transition-all border ${
                                            isActive
                                              ? "bg-[#171e2d] border-[#2d3c5c] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
                                              : "border-transparent hover:bg-[#141924] hover:border-[#1f2737]"
                                          }`}
                                        >
                                          {isActive && (
                                            <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#5e8bff]" />
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setConfirmDeleteId(null);
                                              void selectRun(run.id);
                                            }}
                                            title={`${run.title} · ${run.branch_name}`}
                                            className="w-full text-left px-2.5 py-2 flex flex-col gap-1 cursor-pointer"
                                          >
                                            <div className="flex items-center justify-between gap-1.5 pr-4">
                                              <div className="flex items-center gap-1.5 min-w-0">
                                                <span
                                                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.pulse ? "animate-pulse" : ""}`}
                                                  style={{ background: meta.dot }}
                                                />
                                                <span
                                                  className={`text-xs truncate ${
                                                    isActive ? "font-medium text-[#f4f7fc]" : "text-[#c1cadb]"
                                                  }`}
                                                >
                                                  {run.title}
                                                </span>
                                              </div>
                                            </div>
                                            <div className="flex items-center justify-between gap-2 pl-3 text-[10.5px]">
                                              <span className="font-mono text-[#5c687e] truncate">{run.branch_name}</span>
                                              <span className="shrink-0 text-[#7f8ba1]">{meta.label}</span>
                                            </div>
                                          </button>

                                          {isConfirming ? (
                                            <div
                                              onClick={(e) => e.stopPropagation()}
                                              className="px-2.5 pb-2 pt-0.5 flex items-center justify-between gap-1.5 text-[10.5px]"
                                            >
                                              <span className="text-[#fda4af]">删除运行及工作树？</span>
                                              <div className="flex items-center gap-1">
                                                <button
                                                  type="button"
                                                  disabled={deletingRunId === run.id}
                                                  onClick={() => void handleConfirmDeleteRun(run.id)}
                                                  className="px-1.5 py-0.5 rounded bg-[#4a1c26] hover:bg-[#5e2431] text-[#fecdd3] cursor-pointer"
                                                >
                                                  {deletingRunId === run.id ? "删除中" : "确认"}
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => setConfirmDeleteId(null)}
                                                  className="px-1.5 py-0.5 rounded bg-[#1f2737] text-[#9aa7bd] hover:text-white cursor-pointer"
                                                >
                                                  取消
                                                </button>
                                              </div>
                                            </div>
                                          ) : (
                                            <button
                                              type="button"
                                              title="删除此运行并回收工作树"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setConfirmDeleteId(run.id);
                                              }}
                                              className="absolute top-1.5 right-1.5 p-1 rounded-md text-[#5c687e] hover:text-[#fda4af] hover:bg-[#331a21] opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                                            >
                                              <Trash2 className="w-3 h-3" />
                                            </button>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </aside>
                    ),
                  } satisfies SplitPaneSpec,
                ]
              : []),
            {
              id: "workspace",
              defaultSize: sidebarCollapsed ? 52 : 42,
              minSize: 18,
              maxSize: 82,
              content: (
                <main className="h-full w-full bg-[#0a0c10]">
                  {!activeRunId && <WelcomeWorkspace creatingRun={creatingRun} onCreateRun={createRun} />}
                  {activeRunId && centerTab === "canvas" && <WorkflowCanvas />}
                  {activeRunId && centerTab === "diff" && <DiffReviewView />}
                  {activeRunId && centerTab === "mujoco" && <MuJoCoLabView />}
                </main>
              ),
            },
            {
              id: "chat",
              defaultSize: sidebarCollapsed ? 48 : 42,
              minSize: 18,
              maxSize: 82,
              content: activeRunId ? <RightChatDock /> : <WelcomeChatGuide />,
            },
          ]}
        />
      </div>
    </div>
  );
};
