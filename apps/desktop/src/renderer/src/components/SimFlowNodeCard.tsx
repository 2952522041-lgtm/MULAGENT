import { NodeCardDetails } from "./NodeCardDetails";
import React, { createContext, memo, useContext, useEffect } from "react";
import { Handle, Position, useConnection, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import {
  Bot,
  Code2,
  Compass,
  Copy,
  Flag,
  FlaskConical,
  GitBranchPlus,
  GitCompareArrows,
  GitMerge,
  LineChart,
  Link2,
  MessageCircleQuestion,
  MessageSquare,
  Radar,
  ShieldCheck,
  SlidersHorizontal,
  Split,
  TerminalSquare,
  Trash2,
  UserCheck,
} from "lucide-react";
import { agentName, agentRuntimeForNode, agentRuntimeLabel, isCompanionRole, type NodeRole, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../store/useAppStore";
import { getNodeTemplate, PORT_META } from "./nodeCatalog";
import { findBoundSimNodesForWatchdog } from "./graph/edgeHelpers";

export interface SimNodeData extends Record<string, unknown> {
  spec: WorkflowNodeSpec;
}

export interface CanvasCardActions {
  openNodeInspector: (nodeId: string) => void;
  startConnectFromNode: (nodeId: string) => void;
  duplicateNode: (nodeId: string) => void;
  deleteNode: (nodeId: string) => void;
  setEntryNode: (nodeId: string) => void;
}

export const CanvasActionsContext = createContext<CanvasCardActions | null>(null);

const STATUS_META: Record<
  string,
  { text: string; color: string; pillBg: string; pillBorder: string; pulse?: boolean; ring?: string }
> = {
  idle: {
    text: "待命",
    color: "#8894aa",
    pillBg: "rgba(136, 148, 170, 0.08)",
    pillBorder: "rgba(136, 148, 170, 0.16)",
  },
  aligning: {
    text: "群聊中",
    color: "#7ea6ff",
    pillBg: "rgba(94, 139, 255, 0.14)",
    pillBorder: "rgba(94, 139, 255, 0.34)",
    pulse: true,
    ring: "rgba(94, 139, 255, 0.34)",
  },
  thinking: {
    text: "思考中",
    color: "#7ea6ff",
    pillBg: "rgba(94, 139, 255, 0.15)",
    pillBorder: "rgba(94, 139, 255, 0.38)",
    pulse: true,
    ring: "rgba(94, 139, 255, 0.38)",
  },
  tooling: {
    text: "执行中",
    color: "#fbbf24",
    pillBg: "rgba(251, 191, 36, 0.14)",
    pillBorder: "rgba(251, 191, 36, 0.36)",
    pulse: true,
    ring: "rgba(251, 191, 36, 0.34)",
  },
  waiting_approval: {
    text: "待审批",
    color: "#f472b6",
    pillBg: "rgba(244, 114, 182, 0.14)",
    pillBorder: "rgba(244, 114, 182, 0.36)",
    pulse: true,
    ring: "rgba(244, 114, 182, 0.36)",
  },
  waiting_breakpoint: {
    text: "断点暂停",
    color: "#fbbf24",
    pillBg: "rgba(251, 191, 36, 0.14)",
    pillBorder: "rgba(251, 191, 36, 0.38)",
    ring: "rgba(251, 191, 36, 0.36)",
  },
  done: {
    text: "已完成",
    color: "#34d399",
    pillBg: "rgba(52, 211, 153, 0.12)",
    pillBorder: "rgba(52, 211, 153, 0.28)",
  },
  error: {
    text: "异常",
    color: "#fb7185",
    pillBg: "rgba(251, 113, 133, 0.14)",
    pillBorder: "rgba(251, 113, 133, 0.38)",
    ring: "rgba(251, 113, 133, 0.4)",
  },
};

export function NodeRoleIcon({ role, className = "w-3.5 h-3.5" }: { role?: NodeRole | string; className?: string }) {
  switch (role) {
    case "architect":
      return <Compass className={className} />;
    case "lead_dev":
      return <Code2 className={className} />;
    case "reviewer":
      return <ShieldCheck className={className} />;
    case "advisor":
      return <MessageCircleQuestion className={className} />;
    case "watchdog":
      return <Radar className={className} />;
    case "check":
      return <TerminalSquare className={className} />;
    case "sim":
      return <FlaskConical className={className} />;
    case "human_gate":
      return <UserCheck className={className} />;
    case "router":
      return <Split className={className} />;
    case "join":
      return <GitMerge className={className} />;
    case "gate":
      return <GitCompareArrows className={className} />;
    default:
      return <Bot className={className} />;
  }
}

export const SimFlowNodeCard = memo(({ data, selected }: NodeProps<Node<SimNodeData>>) => {
  const spec = data.spec;
  const actions = useContext(CanvasActionsContext);
  const connection = useConnection();
  const updateNodeInternals = useUpdateNodeInternals();
  const runtime = useAppStore((s) => s.nodeRuntime[spec.id]);
  const allNodes = useAppStore((s) => s.nodes);
  const openPrivate = useAppStore((s) => s.openPrivate);
  const setCenterTab = useAppStore((s) => s.setCenterTab);
  const entry = useAppStore((s) => s.entryNodeId === spec.id);
  const editable = useAppStore((s) => s.graphEditable);
  const meta = getNodeTemplate(spec);
  const portMeta = PORT_META[meta.primaryPort];
  const provider = agentRuntimeForNode(spec);
  const isAgent = Boolean(provider);
  const providerLabel = useAppStore((s) => s.agentCliScan?.agents.find((entry) => entry.runtime === provider)?.label);
  const isCompanion = isCompanionRole(spec.role);

  useEffect(() => {
    updateNodeInternals(spec.id);
  }, [spec.id, isCompanion, updateNodeInternals]);
  const canConnect = editable && !isCompanion;
  const statusKey = runtime?.status ?? "idle";
  const statusMeta = STATUS_META[statusKey] ?? STATUS_META.idle!;
  const statusText =
    spec.role === "advisor" && statusKey === "idle"
      ? "随时答疑"
      : spec.role === "watchdog" && statusKey === "idle"
        ? "待命监看"
        : statusMeta.text;
  const displayTitle = isAgent ? agentName(spec) : spec.label;

  const isDraggingWire = connection.inProgress;
  const isValidDropTarget = Boolean(
    isDraggingWire && canConnect && connection.fromNode?.id && connection.fromNode.id !== spec.id,
  );
  const isDimmedDuringWire = Boolean(isDraggingWire && isCompanion);

  const boundSimNodes = spec.role === "watchdog" ? findBoundSimNodesForWatchdog(allNodes, spec.id) : [];

  const borderColor = isValidDropTarget
    ? "#5e8bff"
    : selected
      ? "#5e8bff"
      : statusKey === "error"
        ? "#b94a58"
        : statusKey === "waiting_breakpoint" || statusKey === "waiting_approval"
          ? "#926e22"
          : statusMeta.pulse
            ? statusMeta.color
            : isCompanion
              ? "#2b3246"
              : "#252e40";

  const boxShadow = isValidDropTarget
    ? "0 0 0 1px #5e8bff, 0 0 24px rgba(94, 139, 255, 0.25), 0 12px 28px rgba(0, 0, 0, 0.5)"
    : selected
      ? "0 0 0 1px #5e8bff, 0 0 0 4px rgba(94, 139, 255, 0.14), 0 14px 32px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.06)"
      : statusMeta.ring
        ? `0 0 0 1px ${statusMeta.ring}, 0 0 22px ${statusMeta.ring}, 0 10px 26px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.05)`
        : "0 8px 22px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.04)";

  const inHandleStyle: React.CSSProperties = {
    borderColor: canConnect ? meta.accent : "#475569",
  };
  const outHandleStyle: React.CSSProperties = {
    background: canConnect ? meta.accent : "#475569",
    borderColor: "#0a0c10",
  };

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <div
      onDoubleClick={(e) => {
        e.stopPropagation();
        actions?.openNodeInspector(spec.id);
      }}
      className={`group relative rounded-2xl border w-[286px] select-none transition-all duration-150 ${
        isCompanion ? "border-dashed" : ""
      } ${isDimmedDuringWire ? "opacity-45" : ""}`}
      style={{
        background: "linear-gradient(180deg, #171d2a 0%, #11151f 100%)",
        borderColor,
        boxShadow,
      }}
    >
      {/* Semantic Accent Top Hairline */}
      <div
        className="h-[2.5px] w-full rounded-t-2xl transition-opacity"
        style={{
          background: `linear-gradient(90deg, ${meta.accent} 0%, ${meta.accent}66 100%)`,
          opacity: selected || statusMeta.pulse || isValidDropTarget ? 1 : 0.65,
        }}
      />

      {/* Live Drop Target Callout while dragging a wire */}
      {isValidDropTarget && (
        <div className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 z-20 whitespace-nowrap rounded-full border border-[#4c79e0] bg-[#142342]/95 px-2 py-0.5 text-[10px] font-medium text-[#dbeafe] shadow-md">
          拖到顶 / 左输入口松手
        </div>
      )}

      {/* Floating quick action pill (visible on hover or selection) */}
      <div
        onPointerDown={stop}
        onClick={stop}
        className={`nodrag nopan absolute -top-3.5 right-3 z-10 flex items-center gap-0.5 rounded-xl border border-[#2f3b52] bg-[#10151f]/95 px-1.5 py-0.5 shadow-[0_8px_20px_rgba(0,0,0,0.55)] backdrop-blur-md transition-all duration-150 ${
          selected && !isDraggingWire
            ? "opacity-100 translate-y-0"
            : "opacity-0 translate-y-0.5 group-hover:opacity-100 group-hover:translate-y-0"
        }`}
      >
        <button
          type="button"
          title={editable ? "编辑节点属性" : "查看节点详情"}
          onClick={() => actions?.openNodeInspector(spec.id)}
          className="p-1 rounded-md text-[#9aa7bd] hover:text-[#f4f7fc] hover:bg-[#1f283a] transition-colors cursor-pointer"
        >
          <SlidersHorizontal className="w-3 h-3" />
        </button>

        {canConnect && (
          <button
            type="button"
            title="从该节点创建连线"
            onClick={() => actions?.startConnectFromNode(spec.id)}
            className="p-1 rounded-md text-[#9aa7bd] hover:text-[#7ea6ff] hover:bg-[#1f283a] transition-colors cursor-pointer"
          >
            <GitBranchPlus className="w-3 h-3" />
          </button>
        )}

        {isAgent && (
          <button
            type="button"
            title="打开私聊窗口"
            onClick={() => openPrivate(spec.id)}
            className="p-1 rounded-md text-[#9aa7bd] hover:text-[#83b3ff] hover:bg-[#1f283a] transition-colors cursor-pointer"
          >
            <MessageSquare className="w-3 h-3" />
          </button>
        )}

        {spec.type === "sim.mujoco" && (
          <button
            type="button"
            title="查看 MuJoCo 仿真报告"
            onClick={() => setCenterTab("mujoco")}
            className="p-1 rounded-md text-[#9aa7bd] hover:text-[#fbbf24] hover:bg-[#1f283a] transition-colors cursor-pointer"
          >
            <LineChart className="w-3 h-3" />
          </button>
        )}

        {editable && (
          <>
            <span className="mx-0.5 h-3 w-px bg-[#2b3549]" />
            <button
              type="button"
              title="复制节点"
              onClick={() => actions?.duplicateNode(spec.id)}
              className="p-1 rounded-md text-[#9aa7bd] hover:text-[#f4f7fc] hover:bg-[#1f283a] transition-colors cursor-pointer"
            >
              <Copy className="w-3 h-3" />
            </button>
            {!entry && !isCompanion && (
              <button
                type="button"
                title="设为工作流入口节点"
                onClick={() => actions?.setEntryNode(spec.id)}
                className="p-1 rounded-md text-[#9aa7bd] hover:text-[#7ea6ff] hover:bg-[#1f283a] transition-colors cursor-pointer"
              >
                <Flag className="w-3 h-3" />
              </button>
            )}
            <button
              type="button"
              disabled={entry}
              title={entry ? "入口节点不可直接删除，请先切换入口" : "删除节点"}
              onClick={() => actions?.deleteNode(spec.id)}
              className="p-1 rounded-md text-[#9aa7bd] hover:text-[#fda4af] hover:bg-[#381b22] disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[#9aa7bd] transition-colors cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </>
        )}
      </div>

      {/* Input Ports (only rendered for execution nodes — companion nodes never take wires) */}
      {!isCompanion && (
        <>
          <Handle
            type="target"
            position={Position.Top}
            isConnectable={canConnect}
            style={inHandleStyle}
            title="输入端口：将上游节点的底部或右侧输出端口拖到此连接"
            className={`sim-handle sim-handle-in ${canConnect ? "sim-handle-editable" : ""} ${
              isValidDropTarget ? "sim-handle-target-active" : ""
            }`}
          />
          <Handle
            type="target"
            id="top-left"
            position={Position.Top}
            isConnectable={false}
            style={{ left: "33%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="top-right"
            position={Position.Top}
            isConnectable={false}
            style={{ left: "67%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="left"
            position={Position.Left}
            isConnectable={canConnect}
            style={inHandleStyle}
            title="输入端口（左侧）：用于接收上游或回流连线"
            className={`sim-handle sim-handle-in ${canConnect ? "sim-handle-editable" : ""} ${
              isValidDropTarget ? "sim-handle-target-active" : ""
            }`}
          />
          <Handle
            type="target"
            id="left-upper"
            position={Position.Left}
            isConnectable={false}
            style={{ top: "36%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="left-lower"
            position={Position.Left}
            isConnectable={false}
            style={{ top: "66%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="right-in"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "50%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="right-upper-in"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "36%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="right-lower-in"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "66%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="target"
            id="bottom-in"
            position={Position.Bottom}
            isConnectable={false}
            style={{ left: "50%" }}
            className="sim-handle-aux"
          />
        </>
      )}

      <div className="px-3.5 pt-3 pb-3">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2.5 min-w-0">
            <div
              className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border border-white/10 shadow-inner"
              style={{ background: meta.accentBg, color: meta.accent }}
            >
              <NodeRoleIcon role={meta.role} className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[13px] font-semibold tracking-tight truncate text-[#f4f7fc]" title={displayTitle}>
                  {displayTitle}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-1 flex-wrap">
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{ background: meta.accentBg, color: meta.accent }}
                >
                  {meta.shortTag}
                </span>
                {isCompanion && (
                  <span className="px-1.5 py-[1px] rounded-md text-[10px] bg-white/5 text-[#9aa7bd] border border-white/10">
                    旁置 · 免连线
                  </span>
                )}
                {entry && (
                  <span className="px-1.5 py-[1px] rounded-md text-[10px] font-medium bg-[#1a2b4d] text-[#93c5fd] border border-[#2f4c85]">
                    入口
                  </span>
                )}
                {provider && (
                  <span className="px-1.5 py-[1px] rounded-md text-[10px] font-mono bg-white/5 text-[#9aa7bd] border border-white/8">
                    {providerLabel ?? agentRuntimeLabel(provider)}
                  </span>
                )}
                {spec.type === "sim.mujoco" && spec.config.seedMode === "multi" && (
                  <span className="px-1.5 py-[1px] rounded-md text-[10px] font-mono tabular-nums bg-[#2e230f] text-[#fcd34d] border border-[#61491b]">
                    ×{spec.config.seedList?.length || spec.config.seedCount || 10} 种子
                  </span>
                )}
              </div>
            </div>
          </div>

          <div
            className="inline-flex items-center gap-1.5 shrink-0 px-2 py-0.5 rounded-full border text-[10.5px] font-medium"
            style={{
              background: statusMeta.pillBg,
              borderColor: statusMeta.pillBorder,
              color: statusMeta.color,
            }}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${statusMeta.pulse ? "animate-pulse" : ""}`}
              style={{ background: statusMeta.color }}
            />
            <span>{statusText}</span>
          </div>
        </div>

        <NodeCardDetails spec={spec} statusKey={statusKey} />

        {/* Companion Watchdog Binding Status Pill */}
        {spec.role === "watchdog" && (
          <div
            onPointerDown={stop}
            onClick={stop}
            className="nodrag nopan mt-2.5 rounded-xl border border-[#452432] bg-[#1c1218] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[10.5px]"
          >
            <span className="inline-flex items-center gap-1.5 text-[#fda4af] min-w-0">
              <Link2 className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {boundSimNodes.length > 0
                  ? `监控 · ${boundSimNodes.map((n) => n.label).join("、")}`
                  : "未绑定仿真（在仿真属性中启用）"}
              </span>
            </span>
            {boundSimNodes[0] && (
              <button
                type="button"
                onClick={() => actions?.openNodeInspector(boundSimNodes[0]!.id)}
                className="text-[10px] text-[#f9a8d4] hover:text-white underline shrink-0 cursor-pointer"
              >
                配置
              </button>
            )}
          </div>
        )}

        {/* Card Footer */}
        <div className="mt-3 pt-2.5 border-t border-white/7 flex items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-1.5 min-w-0 text-[#8894aa]">
            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: portMeta.color }} />
            <span className="truncate" title={runtime?.shortSummary || (isCompanion ? "独立旁置节点" : `主输出: ${portMeta.label}`)}>
              {runtime?.shortSummary || (isCompanion ? "独立旁置 · 无需连线" : `输出 · ${portMeta.label}`)}
            </span>
          </div>

          <div className="shrink-0 flex items-center gap-1.5 nodrag nopan" onPointerDown={stop} onClick={stop}>
            {canConnect && (
              <button
                type="button"
                title="从该节点连接到其他节点"
                className="px-1.5 py-0.5 rounded-md bg-white/5 hover:bg-[#1f2c47] text-[10.5px] text-[#9ec0ff] hover:text-white transition-colors cursor-pointer"
                onClick={() => actions?.startConnectFromNode(spec.id)}
              >
                连出
              </button>
            )}
            {spec.role === "advisor" && (
              <button
                type="button"
                className="px-2 py-0.5 rounded-md bg-[#162742] border border-[#2a4572] text-[#93c5fd] hover:bg-[#1e3457] transition-colors text-[10.5px] font-medium cursor-pointer"
                onClick={() => openPrivate(spec.id)}
              >
                提问
              </button>
            )}
            {spec.role === "watchdog" && (
              <button
                type="button"
                className="px-2 py-0.5 rounded-md bg-[#331822] border border-[#61293c] text-[#fda4af] hover:bg-[#421e2b] transition-colors text-[10.5px] font-medium cursor-pointer"
                onClick={() => openPrivate(spec.id)}
              >
                巡检记录
              </button>
            )}
            {spec.type === "sim.mujoco" && (
              <button
                type="button"
                className="px-2 py-0.5 rounded-md bg-[#2d2210] border border-[#5f471c] text-[#fcd34d] hover:bg-[#3b2d15] transition-colors text-[10.5px] font-medium cursor-pointer"
                onClick={() => setCenterTab("mujoco")}
              >
                报告
              </button>
            )}
            <button
              type="button"
              className="px-1.5 py-0.5 rounded-md text-[10.5px] text-[#8894aa] hover:text-[#f4f7fc] hover:bg-white/6 transition-colors cursor-pointer"
              onClick={() => actions?.openNodeInspector(spec.id)}
            >
              {editable ? "编辑" : "详情"}
            </button>
          </div>
        </div>
      </div>

      {/* Output Ports (solid luminous dots — drag from here to connect!) */}
      {!isCompanion && (
        <>
          <Handle
            type="source"
            position={Position.Bottom}
            isConnectable={canConnect}
            style={outHandleStyle}
            title="输出端口（底部）：按住拖向目标节点的顶部或左侧输入口"
            className={`sim-handle sim-handle-out ${canConnect ? "sim-handle-editable" : ""}`}
          />
          <Handle
            type="source"
            id="bottom-left"
            position={Position.Bottom}
            isConnectable={false}
            style={{ left: "33%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="bottom-right"
            position={Position.Bottom}
            isConnectable={false}
            style={{ left: "67%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="right"
            position={Position.Right}
            isConnectable={canConnect}
            style={outHandleStyle}
            title="输出端口（右侧）：按住拖向目标节点的顶部或左侧输入口"
            className={`sim-handle sim-handle-out ${canConnect ? "sim-handle-editable" : ""}`}
          />
          <Handle
            type="source"
            id="right-upper"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "36%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="right-lower"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "66%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="left-out"
            position={Position.Left}
            isConnectable={false}
            style={{ top: "50%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="left-upper-out"
            position={Position.Left}
            isConnectable={false}
            style={{ top: "36%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="left-lower-out"
            position={Position.Left}
            isConnectable={false}
            style={{ top: "66%" }}
            className="sim-handle-aux"
          />
          <Handle
            type="source"
            id="top-out"
            position={Position.Top}
            isConnectable={false}
            style={{ left: "50%" }}
            className="sim-handle-aux"
          />
        </>
      )}
    </div>
  );
});
