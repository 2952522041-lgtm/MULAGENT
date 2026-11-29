import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  applyNodeChanges,
  type ReactFlowInstance,
  Background,
  BackgroundVariant,
  ConnectionLineType,
  Controls,
  MiniMap,
  BaseEdge,
  EdgeLabelRenderer,
  MarkerType,
  useConnection,
  type EdgeProps,
  type Node,
  type Edge,
} from "@xyflow/react";
import { ArrowRight, GitBranch, LayoutGrid, Map as MapIcon, Maximize2, Sparkles, X } from "lucide-react";
import { NodeRoleSchema, type EdgeKind } from "@simflow/protocol";
import { GraphEditor, NODE_DRAG_MIME, type InspectorTab } from "./GraphEditor";
import {
  CanvasActionsContext,
  SimFlowNodeCard,
  type CanvasCardActions,
  type SimNodeData,
} from "./SimFlowNodeCard";
import { EDGE_KIND_META, getNodeTemplate } from "./nodeCatalog";
import {
  buildNodeBoxes,
  computeCleanGraphLayout,
  computeSmartEdgePath,
  hasOverlappingCards,
  inferSmartEdgeDefaults,
  planGraphEdges,
  type NodeBox,
  type NodeDimensions,
  type PlannedEdgeRoute,
} from "./graph/edgeHelpers";
import { useAppStore } from "../store/useAppStore";

interface SimEdgeData extends Record<string, unknown> {
  label?: string;
  kind?: EdgeKind;
  condition?: string;
  breakpoint?: boolean;
  isFeedback?: boolean;
  active?: boolean;
  flowing?: boolean;
  route?: PlannedEdgeRoute;
  nodeBoxes?: ReadonlyMap<string, NodeBox>;
  onSelectEdge?: (edgeId: string) => void;
  onDeleteEdge?: (edgeId: string) => void;
}

const SimFlowEdge = memo(
  ({ id, source, target, sourceX, sourceY, targetX, targetY, selected, data }: EdgeProps) => {
    const toggleBreakpoint = useAppStore((s) => s.toggleEdgeBreakpoint);
    const editable = useAppStore((s) => s.graphEditable);
    const edgeData = (data ?? {}) as SimEdgeData;
    const kind = edgeData.kind ?? "forward";

    const fallbackRoute: PlannedEdgeRoute = {
      edgeId: id,
      mode: edgeData.isFeedback ? "corridor" : "vertical",
      corridorSide: "left",
      laneIndex: 0,
      laneCount: 1,
      labelOffsetY: 0,
    };

    const { edgePath, labelX, labelY } = computeSmartEdgePath({
      sourceId: source,
      targetId: target,
      sourceX,
      sourceY,
      targetX,
      targetY,
      route: edgeData.route ?? fallbackRoute,
      boxes: edgeData.nodeBoxes ?? new Map(),
    });

    const highlighted = Boolean(selected || edgeData.active || edgeData.flowing);
    const baseStroke =
      selected || edgeData.active
        ? "#5e8bff"
        : edgeData.flowing
          ? "#7ea6ff"
          : kind === "review_retry"
            ? "#34d399"
            : kind === "iteration_feedback"
              ? "#d99b26"
              : "#475569";

    const strokeDasharray =
      edgeData.flowing || edgeData.active
        ? "6 4"
        : kind === "iteration_feedback" || edgeData.isFeedback
          ? "6 4"
          : kind === "review_retry"
            ? "4 3"
            : undefined;

    const kindColor = EDGE_KIND_META[kind].color;

    return (
      <>
        {highlighted && (
          <path
            d={edgePath}
            fill="none"
            stroke={baseStroke}
            strokeWidth={6}
            strokeOpacity={0.16}
            className="pointer-events-none"
          />
        )}
        <BaseEdge
          id={id}
          path={edgePath}
          className={edgeData.flowing || edgeData.active ? "simflow-edge-animated" : undefined}
          style={{
            stroke: baseStroke,
            strokeWidth: highlighted ? 2.2 : 1.6,
            strokeDasharray,
          }}
        />
        <EdgeLabelRenderer>
          <div
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              pointerEvents: "all",
            }}
            className={`nodrag nopan inline-flex items-center gap-1.5 rounded-full bg-[#0f131c]/92 backdrop-blur-md border px-2.5 py-0.5 text-[10.5px] font-mono shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition-all ${
              selected
                ? "border-[#5e8bff] text-[#f4f7fc] shadow-[0_0_0_2px_rgba(94,139,255,0.2)]"
                : edgeData.breakpoint
                  ? "border-[#785c1e] text-[#fde68a]"
                  : "border-[#273145] text-[#a5b2c7] hover:border-[#475776] hover:text-[#edf1f7]"
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: kindColor }} />
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                edgeData.onSelectEdge?.(id);
              }}
              title={edgeData.condition ? `条件: ${edgeData.condition}（点击编辑连线）` : "点击编辑连线"}
              className="cursor-pointer hover:text-white"
            >
              {edgeData.label || EDGE_KIND_META[kind].shortLabel}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void toggleBreakpoint(id);
              }}
              title={edgeData.breakpoint ? "断点已开启：流转前暂停确认（点击关闭）" : "点击开启该连线的人工断点"}
              className={`p-0.5 rounded-full transition-colors cursor-pointer ${
                edgeData.breakpoint ? "bg-[#fbbf24]/20" : "hover:bg-white/10"
              }`}
            >
              <span
                className={`block w-2 h-2 rounded-full transition-all ${
                  edgeData.breakpoint
                    ? "bg-[#fbbf24] shadow-[0_0_6px_rgba(251,191,36,0.85)]"
                    : "border border-[#58657d] hover:border-[#fbbf24]"
                }`}
              />
            </button>

            {selected && editable && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  edgeData.onDeleteEdge?.(id);
                }}
                title="删除此连线"
                className="p-0.5 -mr-1 rounded-full text-[#8b94a3] hover:text-[#fda4af] hover:bg-[#381b22] cursor-pointer transition-colors"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      </>
    );
  },
);

const ConnectionGuidePill: React.FC<{ editable: boolean; notice: string }> = ({ editable, notice }) => {
  const connection = useConnection();
  const nodes = useAppStore((s) => s.nodes);

  if (notice) {
    return (
      <div className="simflow-panel-in pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1.5 rounded-full border border-[#32528f] bg-[#131f38]/95 px-3.5 py-1.5 text-[11px] font-medium text-[#dbeafe] shadow-xl backdrop-blur-md">
        <Sparkles className="w-3.5 h-3.5 text-[#7ea6ff] shrink-0" />
        <span>{notice}</span>
      </div>
    );
  }

  if (!editable) return null;

  if (connection.inProgress) {
    const fromLabel = nodes.find((n) => n.id === connection.fromNode?.id)?.label ?? "节点";
    return (
      <div className="simflow-panel-in pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-2 rounded-full border border-[#4672d6] bg-[#142240]/95 px-3.5 py-1.5 text-[11px] font-medium text-[#e0edff] shadow-[0_8px_24px_rgba(94,139,255,0.3)] backdrop-blur-md">
        <GitBranch className="w-3.5 h-3.5 text-[#7ea6ff] shrink-0" />
        <span>
          从 <strong>{fromLabel}</strong> 连出：拖到目标节点闪烁的 <strong>顶部 / 左侧输入口</strong> 松手（回连上游自动转为打回/回流边）
        </span>
      </div>
    );
  }

  return (
    <div className="pointer-events-none hidden lg:inline-flex items-center gap-2 absolute bottom-3 left-14 z-10 rounded-xl border border-[#222b3d] bg-[#11151f]/85 px-2.5 py-1.5 text-[10.5px] text-[#7f8ba1] backdrop-blur-md">
      <span className="inline-flex items-center gap-1">
        <span className="w-2 h-2 rounded-full bg-[#5e8bff]" />
        <span>底/右输出</span>
      </span>
      <ArrowRight className="w-3 h-3 text-[#4d5970]" />
      <span className="inline-flex items-center gap-1">
        <span className="w-2 h-2 rounded-full bg-[#0b0f17] border-2 border-[#7f8ba1]" />
        <span>顶/左输入</span>
      </span>
      <span className="text-[#4d5970]">·</span>
      <span>拖拽或点节点连出按钮</span>
    </div>
  );
};

const nodeTypes = { simNode: SimFlowNodeCard };
const edgeTypes = { simEdge: SimFlowEdge };

export const WorkflowCanvas: React.FC = () => {
  const nodesSpec = useAppStore((s) => s.nodes);
  const edgesSpec = useAppStore((s) => s.edges);
  const selectedNodeId = useAppStore((s) => s.selectedNodeId);
  const selectedEdgeId = useAppStore((s) => s.selectedEdgeId);
  const entryNodeId = useAppStore((s) => s.entryNodeId);
  const runtime = useAppStore((s) => s.nodeRuntime);
  const selectNode = useAppStore((s) => s.selectNode);
  const selectEdge = useAppStore((s) => s.selectEdge);
  const updateNodePosition = useAppStore((s) => s.updateNodePosition);
  const edit = useAppStore((s) => s.editGraph);
  const editable = useAppStore((s) => s.graphEditable);
  const runId = useAppStore((s) => s.activeRunId);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("node");
  const [addingEdge, setAddingEdge] = useState(false);
  const [connectSource, setConnectSource] = useState("");
  const [connectNotice, setConnectNotice] = useState("");
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [flow, setFlow] = useState<ReactFlowInstance<Node<SimNodeData>, Edge> | null>(null);

  const showConnectNotice = useCallback((msg: string) => {
    setConnectNotice(msg);
  }, []);

  useEffect(() => {
    if (!connectNotice) return;
    const timer = setTimeout(() => setConnectNotice(""), 3600);
    return () => clearTimeout(timer);
  }, [connectNotice]);

  const updatePositions = useAppStore((s) => s.updateNodePositions);

  useEffect(() => {
    setInspectorOpen(false);
    setAddingEdge(false);
    setConnectNotice("");
  }, [runId]);

  const rfNodes = useMemo<Node<SimNodeData>[]>(
    () =>
      nodesSpec.map((spec) => ({
        id: spec.id,
        type: "simNode",
        position: spec.position,
        selected: spec.id === selectedNodeId && !selectedEdgeId,
        data: { spec },
      })),
    [nodesSpec, selectedNodeId, selectedEdgeId],
  );

  const [liveNodes, setLiveNodes] = useState(rfNodes);
  useEffect(() => {
    setLiveNodes((prev) => {
      const measuredById = new Map(prev.map((n) => [n.id, n.measured]));
      return rfNodes.map((n) => {
        const measured = measuredById.get(n.id);
        return measured ? { ...n, measured } : n;
      });
    });
  }, [rfNodes]);

  const measuredMap = useMemo<ReadonlyMap<string, NodeDimensions>>(() => {
    const map = new Map<string, NodeDimensions>();
    for (const node of liveNodes) {
      if (node.measured?.width && node.measured?.height) {
        map.set(node.id, { width: node.measured.width, height: node.measured.height });
      }
    }
    return map;
  }, [liveNodes]);

  const livePositions = useMemo<ReadonlyMap<string, { x: number; y: number }>>(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const node of liveNodes) {
      map.set(node.id, node.position);
    }
    return map;
  }, [liveNodes]);

  const arrangeNodes = async () => {
    if (!nodesSpec.length) return;
    const positions = computeCleanGraphLayout(nodesSpec, edgesSpec, measuredMap);
    if (await updatePositions(positions)) {
      requestAnimationFrame(() => void flow?.fitView({ padding: 0.16, duration: 260 }));
    }
  };

  // Automatically repair legacy overlapping card coordinates on run load so wires never fold under cards
  const autoRepairedRunRef = useRef<string>("");
  useEffect(() => {
    if (!runId || !nodesSpec.length || autoRepairedRunRef.current === runId) return;
    autoRepairedRunRef.current = runId;
    if (hasOverlappingCards(nodesSpec, edgesSpec, measuredMap)) {
      const cleanPositions = computeCleanGraphLayout(nodesSpec, edgesSpec, measuredMap);
      void updatePositions(cleanPositions).then((ok) => {
        if (ok && flow) {
          requestAnimationFrame(() => void flow.fitView({ padding: 0.16, duration: 220 }));
        }
      });
    }
  }, [runId, nodesSpec, edgesSpec, measuredMap, updatePositions, flow]);

  useEffect(() => {
    if (!flow) return;
    const timer = setTimeout(() => {
      void flow.fitView({ padding: 0.16 });
    }, 80);
    return () => clearTimeout(timer);
  }, [flow, runId]);

  const openNodeInspector = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      setInspectorTab("node");
      setInspectorOpen(true);
    },
    [selectNode],
  );

  const openEdgeInspector = useCallback(
    (edgeId: string) => {
      selectEdge(edgeId);
      setInspectorTab("edge");
      setInspectorOpen(true);
    },
    [selectEdge],
  );

  const startConnectFromNode = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      setConnectSource(nodeId);
      setAddingEdge(true);
      setInspectorTab("edge");
      setInspectorOpen(true);
    },
    [selectNode],
  );

  const deleteEdge = useCallback(
    (edgeId: string) => {
      void edit({ action: "removeEdge", edgeId }).then((res) => {
        if (res.ok && selectedEdgeId === edgeId) selectEdge("");
      });
    },
    [edit, selectEdge, selectedEdgeId],
  );

  const cardActions = useMemo<CanvasCardActions>(
    () => ({
      openNodeInspector,
      startConnectFromNode,
      duplicateNode: (nodeId) => {
        void edit({ action: "duplicateNode", nodeId }).then((res) => {
          if (res.ok && res.nodeId) openNodeInspector(res.nodeId);
        });
      },
      deleteNode: (nodeId) => {
        void edit({ action: "removeNode", nodeId });
      },
      setEntryNode: (nodeId) => {
        void edit({ action: "setEntry", nodeId });
      },
    }),
    [edit, openNodeInspector, startConnectFromNode],
  );

  const handleAddNode = useCallback(
    async (opts: { role?: string; presetId?: string; label?: string; instructions?: string; position?: { x: number; y: number } }) => {
      const role = NodeRoleSchema.optional().safeParse(opts.role);
      if (!role.success) return;
      const res = await edit({
        action: "addNode",
        role: role.data,
        presetId: opts.presetId,
        label: opts.label,
        instructions: opts.instructions,
        position: opts.position,
      });
      if (res.ok && res.nodeId) {
        openNodeInspector(res.nodeId);
      }
    },
    [edit, openNodeInspector],
  );

  const nodeBoxes = useMemo(
    () => buildNodeBoxes(nodesSpec, measuredMap, livePositions),
    [nodesSpec, measuredMap, livePositions],
  );

  const edgeRoutes = useMemo(
    () => planGraphEdges(nodesSpec, edgesSpec, measuredMap, livePositions),
    [nodesSpec, edgesSpec, measuredMap, livePositions],
  );

  const rfEdges = useMemo<Edge[]>(
    () =>
      edgesSpec.map((e) => {
        const isFeedback = e.isFeedbackEdge || e.kind === "iteration_feedback";
        const isSelected = e.id === selectedEdgeId;
        const targetStatus = runtime[e.target]?.status;
        const sourceStatus = runtime[e.source]?.status;
        const isActive = targetStatus === "waiting_breakpoint";
        const isFlowing =
          (sourceStatus === "done" && (targetStatus === "thinking" || targetStatus === "tooling")) ||
          sourceStatus === "thinking" ||
          sourceStatus === "tooling";
        const markerColor =
          isSelected || isActive
            ? "#5e8bff"
            : isFlowing
              ? "#7ea6ff"
              : e.kind === "review_retry"
                ? "#34d399"
                : e.kind === "iteration_feedback"
                  ? "#d99b26"
                  : "#475569";
        const route = edgeRoutes.get(e.id);
        return {
          id: e.id,
          type: "simEdge",
          source: e.source,
          target: e.target,
          sourceHandle: route?.sourceHandle,
          targetHandle: route?.targetHandle ?? (isFeedback ? "left" : undefined),
          selected: isSelected,
          zIndex: isSelected || isActive || isFlowing ? 20 : 5,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 15,
            height: 15,
            color: markerColor,
          },
          data: {
            label: e.label,
            kind: e.kind,
            condition: e.condition,
            breakpoint: e.breakpoint,
            isFeedback,
            active: isActive,
            flowing: isFlowing,
            route,
            nodeBoxes,
            onSelectEdge: openEdgeInspector,
            onDeleteEdge: deleteEdge,
          },
        };
      }),
    [edgesSpec, runtime, selectedEdgeId, edgeRoutes, nodeBoxes, openEdgeInspector, deleteEdge],
  );

  const handleDragOver = (event: React.DragEvent) => {
    if (!editable || !event.dataTransfer.types.includes(NODE_DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDrop = (event: React.DragEvent) => {
    if (!editable) return;
    const raw = event.dataTransfer.getData(NODE_DRAG_MIME);
    if (!raw) return;
    event.preventDefault();
    try {
      const payload = JSON.parse(raw) as { role?: string; presetId?: string };
      const flowPos = flow
        ? flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
        : undefined;
      const position = flowPos ? { x: Math.round(flowPos.x - 142), y: Math.round(flowPos.y - 36) } : undefined;
      void handleAddNode({ ...payload, position });
    } catch {
      // Ignore malformed drop payload
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (event.key === "Escape") {
      if (selectedEdgeId) selectEdge("");
      else if (inspectorOpen) setInspectorOpen(false);
      else if (paletteOpen) setPaletteOpen(false);
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && editable) {
      if (selectedEdgeId) {
        event.preventDefault();
        deleteEdge(selectedEdgeId);
      } else if (selectedNodeId && selectedNodeId !== entryNodeId) {
        event.preventDefault();
        void edit({ action: "removeNode", nodeId: selectedNodeId });
      }
    }
  };

  return (
    <CanvasActionsContext.Provider value={cardActions}>
      <div
        className="w-full h-full relative outline-none simflow-canvas-bg"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        <GraphEditor
          key={runId}
          paletteOpen={paletteOpen}
          setPaletteOpen={setPaletteOpen}
          inspectorOpen={inspectorOpen}
          setInspectorOpen={setInspectorOpen}
          inspectorTab={inspectorTab}
          setInspectorTab={setInspectorTab}
          addingEdge={addingEdge}
          setAddingEdge={setAddingEdge}
          connectSource={connectSource}
          setConnectSource={setConnectSource}
          onAddNode={handleAddNode}
        />
        <ReactFlow
          nodes={liveNodes}
          nodesConnectable={editable}
          connectionLineType={ConnectionLineType.Bezier}
          connectionLineStyle={{
            stroke: "#5e8bff",
            strokeWidth: 2.2,
            strokeDasharray: "6 4",
          }}
          onInit={setFlow}
          onNodesChange={(changes) => setLiveNodes((prev) => applyNodeChanges(changes, prev))}
          onConnect={({ source, target }) => {
            if (source && target && source !== target) {
              const smart = inferSmartEdgeDefaults(nodesSpec, edgesSpec, source, target);
              void edit({
                action: "connect",
                source,
                target,
                kind: smart.kind,
                label: smart.label,
                condition: smart.condition,
              }).then((res) => {
                if (res.ok && res.edgeId) {
                  openEdgeInspector(res.edgeId);
                  if (smart.notice) showConnectNotice(smart.notice);
                  else if (smart.condition) {
                    showConnectNotice(`已自动预填条件：${smart.condition}（可在右侧修改）`);
                  }
                }
              });
            }
          }}
          deleteKeyCode={null}
          edges={rfEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.18 }}
          onNodeClick={(_ev, node) => {
            selectNode(node.id);
            if (inspectorOpen) setInspectorTab("node");
          }}
          onEdgeClick={(_ev, edge) => openEdgeInspector(edge.id)}
          onPaneClick={() => {
            if (selectedEdgeId) selectEdge("");
          }}
          onNodeDragStop={(_ev, node) => updateNodePosition(node.id, node.position)}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} color="#263042" />
          <Controls showInteractive={false} />
          <ConnectionGuidePill editable={editable} notice={connectNotice} />
          {showMiniMap && (
            <MiniMap
              pannable
              zoomable
              position="bottom-right"
              style={{ marginBottom: 46, marginRight: 12, width: 168, height: 112 }}
              maskColor="rgba(10, 12, 16, 0.72)"
              nodeColor={(n) => {
                const spec = (n.data as SimNodeData | undefined)?.spec;
                return spec ? getNodeTemplate(spec).accent : "#5e8bff";
              }}
            />
          )}

          {/* Bottom-Right Canvas Utility Pill */}
          <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-xl border border-[#283144] bg-[#12161f]/92 p-1 shadow-[0_10px_28px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)] backdrop-blur-md">
            <button
              type="button"
              onClick={() => void flow?.fitView({ padding: 0.16, duration: 240 })}
              disabled={!nodesSpec.length}
              title="缩放并居中全部节点"
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[#a5b2c7] hover:text-[#f4f7fc] hover:bg-[#1e2638] disabled:opacity-40 cursor-pointer transition-colors"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span>适应画布</span>
            </button>
            <span className="h-4 w-px bg-[#242d3f]" />
            <button
              type="button"
              onClick={() => void arrangeNodes()}
              disabled={!nodesSpec.length}
              title="使用 Dagre 自动层次整理节点布局"
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[#dce4f2] hover:text-white hover:bg-[#1e2638] disabled:opacity-40 cursor-pointer transition-colors"
            >
              <LayoutGrid className="w-3.5 h-3.5 text-[#7ea6ff]" />
              <span>自动整理布局</span>
            </button>
            <span className="h-4 w-px bg-[#242d3f]" />
            <button
              type="button"
              onClick={() => setShowMiniMap((v) => !v)}
              title={showMiniMap ? "隐藏小地图" : "显示画布小地图"}
              className={`inline-flex items-center justify-center rounded-lg p-1.5 transition-colors cursor-pointer ${
                showMiniMap
                  ? "bg-[#223152] text-[#9ec0ff]"
                  : "text-[#8e9bb2] hover:text-[#f4f7fc] hover:bg-[#1e2638]"
              }`}
            >
              <MapIcon className="w-3.5 h-3.5" />
            </button>
          </div>
        </ReactFlow>
      </div>
    </CanvasActionsContext.Provider>
  );
};
