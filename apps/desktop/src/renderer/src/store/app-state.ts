import type { DaemonMergeResult, DaemonRunDiffResult, DaemonRunState } from "@simflow/daemon";
import type {
  AgentRuntime,
  AgentNodeStatus, ModelDescriptor,
  RpcParams, RpcResult, NodeRole,
  NodeType,
  PermissionPolicy,
  RoomMessage,
  RoomTarget, RunStatus, WorkflowEdgeSpec, WorkflowNodeSpec
} from "@simflow/protocol";
import type { SimFlowBridge } from "../../../preload/index";

export type CenterTab = "canvas" | "diff" | "mujoco";
export type DockMode = "room" | "split" | "single";
export type PaneTarget = string;

export interface ChatTurnMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
}

export interface SimLogEntry {
  id: number;
  source: "sim" | "check";
  stream: "stdout" | "stderr";
  nodeId?: string;
  text: string;
  ts: number;
}

export interface ToolCallEntry {
  callId: string;
  turnId: string;
  toolName: string;
  argsSummary: string;
  status: "running" | "ok" | "error";
  startedAt: number;
  durationMs?: number;
  outputSummary?: string;
}

export interface SimLiveStatus {
  running: boolean;
  nodeId: string | null;
  executionId: string | null;
  iteration?: number;
  heartbeat: Record<string, unknown> | null;
  livePreviewPath: string | null;
  updatedAt: number | null;
}

export interface ComponentPreset {
  id: string;
  name: string;
  role?: NodeRole;
  type?: NodeType;
  label?: string;
  instructions?: string;
}

export interface CandidateCheckoutResult {
  ok: boolean;
  simIterationId?: string;
  generation?: number;
  iteration?: number;
  attempt?: number;
  commitSha?: string;
  branchName?: string;
  worktreePath?: string;
}

export interface EditGraphOutcome {
  ok: boolean;
  nodeId?: string;
  edgeId?: string;
}

type Projects = DaemonRunState["project"][];
type Runs = DaemonRunState["run"][];
type SteeringMode = "replan_now" | "defer_next_iteration";


export interface AppState {
  projects: Projects;
  runs: Runs;
  activeRunId: string;
  activeProjectName: string;
  activeRunTitle: string;
  branchName: string;
  runStatus: RunStatus | null;
  hasFollowUp: boolean;
  generation: number;
  iteration: number;
  maxIterations: number;
  permissionPolicy: PermissionPolicy | null;
  centerTab: CenterTab;
  dockMode: DockMode;
  splitTopTarget: PaneTarget;
  splitBottomTarget: PaneTarget;
  selectedNodeId: string;
  selectedEdgeId: string;
  entryNodeId: string;
  graphEditable: boolean;
  paramsEditable: boolean;
  presets: ComponentPreset[];
  savePreset: (nodeId: string, name: string) => Promise<boolean>;
  deletePreset: (id: string) => Promise<boolean>;
  singleTarget: string;
  setSingleTarget: (target: string) => void;
  openPrivate: (nodeId: string) => void;
  editGraph: (params: Omit<RpcParams<"workflow/editGraph">, "runId">) => Promise<EditGraphOutcome>;
  copyCanvas: (blank: boolean) => Promise<boolean>;
  sidebarCollapsed: boolean;
  codexModels: ModelDescriptor[];
  agyModels: ModelDescriptor[];
  agentCliScan: RpcResult<"system/agentClis"> | null;
  condaEnvs: string[];
  selectedCondaEnv: string;
  nodes: WorkflowNodeSpec[];
  edges: WorkflowEdgeSpec[];
  nodeRuntime: Record<string, { status: AgentNodeStatus; shortSummary: string }>;
  roomMessages: RoomMessage[];
  clarifyingNodes: Record<string, { turnId: string; text: string; thinking: string }>;
  privateStreams: Record<string, ChatTurnMessage[]>;
  toolCalls: Record<string, ToolCallEntry[]>;
  simLogs: SimLogEntry[];
  simLiveStatus: SimLiveStatus | null;
  pendingDecisions: DaemonRunState["pendingDecisions"];
  simHistory: DaemonRunState["simIterations"];
  bestSimIterationId: string | null;
  lastCandidateCheckout: CandidateCheckoutResult | null;
  diffRevision: number;
  retryableExecutions: Record<string, string>;
  lastEvent: DaemonRunState["lastEvent"];
  lastEventSeq: number;
  daemonConnected: boolean;
  error: string;
  creatingRun: boolean;
  capabilitiesLoading: boolean;
  catalogErrors: Partial<Record<AgentRuntime, string>>;

  initialize: () => () => void;
  refreshCapabilities: () => Promise<void>;
  clearError: () => void;
  createRun: (projectId?: string) => Promise<boolean>;
  deleteRun: (runId: string) => Promise<boolean>;
  selectRun: (runId: string) => Promise<void>;
  setCenterTab: (tab: CenterTab) => void;
  setDockMode: (mode: DockMode) => void;
  setSplitTopTarget: (target: PaneTarget) => void;
  setSplitBottomTarget: (target: PaneTarget) => void;
  selectNode: (nodeId: string) => void;
  selectEdge: (edgeId: string) => void;
  toggleSidebar: () => void;
  updateNodeModelAndEffort: (nodeId: string, modelId?: string, effort?: string, runtime?: AgentRuntime) => Promise<boolean>;
  updateNodePositions: (positions: RpcParams<"workflow/updateNodePositions">["positions"]) => Promise<boolean>;
  updateNodePosition: (nodeId: string, pos: { x: number; y: number }) => Promise<boolean>;
  setCondaEnv: (nodeId: string, env: string) => Promise<boolean>;
  toggleEdgeBreakpoint: (edgeId: string) => Promise<boolean>;
  postRoomMessage: (content: string, target?: RoomTarget, steering?: SteeringMode) => Promise<boolean>;
  cancelRoomReplies: () => Promise<boolean>;
  crystallizeConsensus: () => Promise<boolean>;
  postPrivateMessage: (nodeId: string, content: string) => Promise<boolean>;
  toggleRunWorkflow: () => Promise<void>;
  cancelRun: () => Promise<boolean>;
  retryExecution: (executionId: string) => Promise<boolean>;
  setPermissionPolicy: (policy: PermissionPolicy | null) => Promise<boolean>;
  releaseBreakpoint: (decisionId: string) => Promise<boolean>;
  resolveHumanGate: (decisionId: string, action: "approve" | "reject" | "abort", comment?: string) => Promise<boolean>;
  respondApproval: (decisionId: string, action: "allow_once" | "allow_session" | "deny") => Promise<boolean>;
  checkoutCandidate: (simIterationId?: string) => Promise<CandidateCheckoutResult>;
  fetchRunDiff: (opts: { mode: "cumulative" | "latest" | "iteration"; simIterationId?: string; filePath?: string }) => Promise<DaemonRunDiffResult | null>;
  mergeToTarget: (opts: { targetSha?: string; simIterationId?: string; dryRun?: boolean; confirm?: boolean; expectedTargetBranch?: string; expectedTargetHeadSha?: string }) => Promise<DaemonMergeResult | null>;
  fetchSimLiveStatus: () => Promise<SimLiveStatus | null>;
  openMujocoViewer: (simIterationId?: string) => Promise<boolean>;
  clearSimLogs: () => void;
}

export const emptyRun = {
  activeRunId: "", activeProjectName: "", activeRunTitle: "", branchName: "",
  runStatus: null, hasFollowUp: false, generation: 0, iteration: 0, maxIterations: 0, permissionPolicy: null as PermissionPolicy | null,
  selectedNodeId: "", selectedEdgeId: "", entryNodeId: "", graphEditable: false, paramsEditable: false,
  singleTarget: "room", splitTopTarget: "room", splitBottomTarget: "room",
  selectedCondaEnv: "", nodes: [], edges: [], nodeRuntime: {}, roomMessages: [],
  clarifyingNodes: {} as Record<string, { turnId: string; text: string; thinking: string }>,
  privateStreams: {}, toolCalls: {} as Record<string, ToolCallEntry[]>, simLogs: [] as SimLogEntry[],
  simLiveStatus: null as SimLiveStatus | null,
  pendingDecisions: [], simHistory: [], bestSimIterationId: null, lastCandidateCheckout: null,
  diffRevision: 0, retryableExecutions: {}, lastEvent: null, lastEventSeq: 0,
};

export const getBridge = (): SimFlowBridge => {
  if (!window.simflow) throw new Error("未连接 SimFlow 桌面后台");
  return window.simflow;
};

export type SetAppState = import("zustand").StoreApi<AppState>["setState"];
