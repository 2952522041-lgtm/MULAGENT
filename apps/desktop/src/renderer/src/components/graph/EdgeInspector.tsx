import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Plus, Sparkles, Trash2 } from "lucide-react";
import { isCompanionRole, type EdgeKind, type WorkflowEdgeSpec, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../../store/useAppStore";
import { EDGE_KIND_META } from "../nodeCatalog";
import {
  findReviewerEdgeWarnings,
  inferSmartEdgeDefaults,
  wouldCreateForwardCycle,
} from "./edgeHelpers";
import { btnClass, dangerBtnClass, EDGE_CONDITION_EXAMPLES, inputClass, primaryBtnClass, selectClass } from "./styles";

function EdgeEditForm({
  edge,
  nodes,
  edges,
  editable,
  onDeleted,
}: {
  edge: WorkflowEdgeSpec;
  nodes: WorkflowNodeSpec[];
  edges: WorkflowEdgeSpec[];
  editable: boolean;
  onDeleted: () => void;
}) {
  const edit = useAppStore((s) => s.editGraph);
  const toggleBreakpoint = useAppStore((s) => s.toggleEdgeBreakpoint);
  const [label, setLabel] = useState(edge.label ?? "");
  const [kind, setKind] = useState<EdgeKind>(edge.kind);
  const [condition, setCondition] = useState(edge.condition ?? "");
  const [savedNotice, setSavedNotice] = useState(false);

  const sourceLabel = nodes.find((n) => n.id === edge.source)?.label ?? edge.source;
  const targetLabel = nodes.find((n) => n.id === edge.target)?.label ?? edge.target;
  const otherEdges = useMemo(() => edges.filter((e) => e.id !== edge.id), [edges, edge.id]);
  const forwardCreatesCycle = wouldCreateForwardCycle(otherEdges, edge.source, edge.target);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editable) return;
    const res = await edit({ action: "editEdge", edgeId: edge.id, label, kind, condition });
    if (res.ok) {
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1600);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="rounded-xl border border-[#2b3a55] bg-[#0e131e] p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-1 text-[11px]">
        <span className="font-medium text-[#edf1f7] truncate" title={`${sourceLabel} → ${targetLabel}`}>
          {sourceLabel} → {targetLabel}
        </span>
        <span
          className="px-1.5 py-0.5 rounded-md text-[10px] shrink-0"
          style={{ color: EDGE_KIND_META[edge.kind].color, background: "rgba(255,255,255,0.06)" }}
        >
          {EDGE_KIND_META[edge.kind].shortLabel}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>连线标签</span>
          <input className={inputClass} value={label} disabled={!editable} placeholder="交接" onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>连线语义</span>
          <select className={selectClass} value={kind} disabled={!editable} onChange={(e) => setKind(e.target.value as EdgeKind)}>
            <option value="forward">向下游交接</option>
            <option value="review_retry">审查打回</option>
            <option value="iteration_feedback">下一轮迭代</option>
          </select>
        </label>
      </div>

      {kind === "forward" && forwardCreatesCycle && (
        <div className="rounded-lg border border-[#5a451f] bg-[#1f180e] px-2.5 py-1.5 flex items-start gap-1.5 text-[10.5px] text-[#fcd34d]">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#fbbf24]" />
          <span>此方向回指上游节点，选「向下游交接」会产生环路；请改选「审查打回」或「下一轮迭代」。</span>
        </div>
      )}

      <div className="space-y-1.5">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>触发条件 (AST，留空为默认/每次触发)</span>
          <input
            className={`${inputClass} font-mono text-[11px]`}
            value={condition}
            disabled={!editable}
            placeholder="如 review.approved == true / gate.passed == false"
            onChange={(e) => setCondition(e.target.value)}
          />
        </label>
        {editable && (
          <div className="flex flex-wrap gap-1">
            {EDGE_CONDITION_EXAMPLES.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => setCondition(item.expr)}
                className="px-1.5 py-0.5 rounded-md bg-[#161c28] border border-[#263146] text-[10px] text-[#9aa7bd] hover:text-[#f4f7fc] hover:border-[#47597c] cursor-pointer transition-colors"
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between pt-0.5">
        <button
          type="button"
          onClick={() => void toggleBreakpoint(edge.id)}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] cursor-pointer transition-colors ${
            edge.breakpoint
              ? "border-[#785c1e] bg-[#2a2110] text-[#fcd34d]"
              : "border-[#2a3448] bg-[#141a25] text-[#9aa7bd] hover:text-[#edf1f7]"
          }`}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${edge.breakpoint ? "bg-[#fbbf24]" : "bg-[#556075]"}`} />
          <span>{edge.breakpoint ? "断点已开启" : "开启人工断点"}</span>
        </button>

        {editable && (
          <div className="flex items-center gap-1.5">
            <button type="submit" className={primaryBtnClass}>
              {savedNotice ? <Check className="w-3 h-3" /> : null}
              <span>{savedNotice ? "已保存" : "保存"}</span>
            </button>
            <button
              type="button"
              className={dangerBtnClass}
              title="删除连线"
              onClick={async () => {
                const res = await edit({ action: "removeEdge", edgeId: edge.id });
                if (res.ok) onDeleted();
              }}
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>
    </form>
  );
}

interface EdgeInspectorProps {
  selectedNodeId?: string;
  addingEdge: boolean;
  setAddingEdge: React.Dispatch<React.SetStateAction<boolean>>;
  source: string;
  setSource: React.Dispatch<React.SetStateAction<string>>;
}

export const EdgeInspector: React.FC<EdgeInspectorProps> = ({
  selectedNodeId,
  addingEdge,
  setAddingEdge,
  source,
  setSource,
}) => {
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const selectedEdgeId = useAppStore((s) => s.selectedEdgeId);
  const editable = useAppStore((s) => s.graphEditable);
  const selectEdge = useAppStore((s) => s.selectEdge);
  const edit = useAppStore((s) => s.editGraph);
  const toggleBreakpoint = useAppStore((s) => s.toggleEdgeBreakpoint);

  const [target, setTarget] = useState("");
  const [edgeKind, setEdgeKind] = useState<EdgeKind>("forward");
  const [edgeLabel, setEdgeLabel] = useState("");
  const [edgeCondition, setEdgeCondition] = useState("");
  const [autoHint, setAutoHint] = useState("");

  const selectedEdge = edges.find((e) => e.id === selectedEdgeId);
  const executionNodes = nodes.filter((n) => !isCompanionRole(n.role));
  const from =
    executionNodes.find((n) => n.id === source) ??
    executionNodes.find((n) => n.id === selectedNodeId) ??
    executionNodes[0];
  const to =
    executionNodes.find((n) => n.id === target && n.id !== from?.id) ??
    executionNodes.find((n) => n.id !== from?.id);

  const reviewerWarnings = useMemo(() => findReviewerEdgeWarnings(nodes, edges), [nodes, edges]);
  const wouldCycle = Boolean(from && to && wouldCreateForwardCycle(edges, from.id, to.id));

  const applySmartSuggestion = (nextSourceId: string, nextTargetId: string) => {
    if (!nextSourceId || !nextTargetId || nextSourceId === nextTargetId) return;
    const smart = inferSmartEdgeDefaults(nodes, edges, nextSourceId, nextTargetId);
    setEdgeKind(smart.kind);
    setEdgeLabel(smart.label ?? "");
    setEdgeCondition(smart.condition ?? "");
    setAutoHint(smart.notice ?? (smart.condition ? `已按节点角色预填条件：${smart.condition}` : ""));
  };

  const openAddEdgeFrom = (nodeId: string) => {
    const nextTo = executionNodes.find((n) => n.id !== nodeId)?.id ?? "";
    setSource(nodeId);
    setTarget(nextTo);
    setAddingEdge(true);
    applySmartSuggestion(nodeId, nextTo);
  };

  const fromId = from?.id ?? "";
  const toId = to?.id ?? "";
  useEffect(() => {
    if (!addingEdge || !fromId || !toId) return;
    const smart = inferSmartEdgeDefaults(nodes, edges, fromId, toId);
    setEdgeKind(smart.kind);
    setEdgeLabel(smart.label ?? "");
    setEdgeCondition(smart.condition ?? "");
    setAutoHint(smart.notice ?? (smart.condition ? `已按节点角色预填条件：${smart.condition}` : ""));
  }, [addingEdge, fromId, toId, nodes, edges]);

  return (
    <div className="space-y-3">
      {reviewerWarnings.length > 0 && (
        <div className="space-y-1.5">
          {reviewerWarnings.map((w) => (
            <div
              key={w.nodeId}
              className="rounded-xl border border-[#5a451f] bg-[#1d170e] p-2.5 text-[11px] text-[#fcd34d] space-y-1.5"
            >
              <div className="flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-[#fbbf24] shrink-0 mt-0.5" />
                <div className="leading-snug">
                  <strong className="text-[#fef3c7]">{w.nodeLabel}</strong>：{w.message}
                </div>
              </div>
              {editable && (
                <button
                  type="button"
                  onClick={() => openAddEdgeFrom(w.nodeId)}
                  className="text-[10.5px] font-medium text-[#93c5fd] hover:text-white underline pl-5 cursor-pointer"
                >
                  + 立即为「{w.nodeLabel}」补充出边
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {selectedEdge && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[#8b94a3]">
            <span>编辑选中连线</span>
            <button
              type="button"
              onClick={() => selectEdge("")}
              className="text-[10.5px] text-[#6d798c] hover:text-[#dce2ec] cursor-pointer"
            >
              取消选中
            </button>
          </div>
          <EdgeEditForm
            key={`${selectedEdge.id}:${selectedEdge.kind}:${selectedEdge.label ?? ""}:${selectedEdge.condition ?? ""}:${selectedEdge.breakpoint}`}
            edge={selectedEdge}
            nodes={nodes}
            edges={edges}
            editable={editable}
            onDeleted={() => selectEdge("")}
          />
        </div>
      )}

      {editable && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => {
              const nextOpen = !addingEdge;
              setAddingEdge(nextOpen);
              if (nextOpen && from && to) applySmartSuggestion(from.id, to.id);
            }}
            className={`${btnClass} w-full`}
          >
            <Plus className="w-3.5 h-3.5 text-[#83b3ff]" />
            <span>{addingEdge ? "收起新建连线" : "新建连线"}</span>
          </button>

          {addingEdge && (
            <form
              className="rounded-xl border border-[#263147] bg-[#0e121a] p-3 space-y-2.5"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!from || !to) return;
                const res = await edit({
                  action: "connect",
                  source: from.id,
                  target: to.id,
                  kind: edgeKind,
                  label: edgeLabel || undefined,
                  condition: edgeCondition || undefined,
                });
                if (res.ok) {
                  setEdgeLabel("");
                  setEdgeCondition("");
                  setAutoHint("");
                  setAddingEdge(false);
                  if (res.edgeId) selectEdge(res.edgeId);
                }
              }}
            >
              <div className="grid grid-cols-2 gap-1.5">
                <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                  <span>起点（输出）</span>
                  <select
                    className={selectClass}
                    value={from?.id ?? ""}
                    onChange={(e) => {
                      const nextFrom = e.target.value;
                      setSource(nextFrom);
                      const nextTo = to && to.id !== nextFrom ? to.id : executionNodes.find((n) => n.id !== nextFrom)?.id ?? "";
                      setTarget(nextTo);
                      applySmartSuggestion(nextFrom, nextTo);
                    }}
                  >
                    {executionNodes.map((n) => (
                      <option key={n.id} value={n.id}>{n.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                  <span>终点（输入）</span>
                  <select
                    className={selectClass}
                    value={to?.id ?? ""}
                    onChange={(e) => {
                      const nextTo = e.target.value;
                      setTarget(nextTo);
                      if (from) applySmartSuggestion(from.id, nextTo);
                    }}
                  >
                    {executionNodes
                      .filter((n) => n.id !== from?.id)
                      .map((n) => (
                        <option key={n.id} value={n.id}>{n.label}</option>
                      ))}
                  </select>
                </label>
              </div>

              {autoHint && (
                <div className="rounded-lg border border-[#273a5e] bg-[#111b2e] px-2.5 py-1.5 flex items-start gap-1.5 text-[10.5px] text-[#9ec0ff]">
                  <Sparkles className="w-3 h-3 shrink-0 mt-0.5 text-[#7ea6ff]" />
                  <span>{autoHint}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-1.5">
                <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                  <span>连线类型</span>
                  <select className={selectClass} value={edgeKind} onChange={(e) => setEdgeKind(e.target.value as EdgeKind)}>
                    <option value="forward">向下游交接</option>
                    <option value="review_retry">审查打回</option>
                    <option value="iteration_feedback">下一轮迭代</option>
                  </select>
                </label>
                <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                  <span>连线标签</span>
                  <input className={inputClass} value={edgeLabel} placeholder="默认按类型" onChange={(e) => setEdgeLabel(e.target.value)} />
                </label>
              </div>

              {edgeKind === "forward" && wouldCycle && (
                <div className="rounded-lg border border-[#5a451f] bg-[#1f180e] px-2.5 py-1.5 flex items-start gap-1.5 text-[10.5px] text-[#fcd34d]">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#fbbf24]" />
                  <span>该方向会形成前向环路，请将连线类型选为「审查打回」或「下一轮迭代」。</span>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
                  <span>触发条件</span>
                  <input
                    className={`${inputClass} font-mono text-[11px]`}
                    value={edgeCondition}
                    placeholder="留空表示每次触发"
                    onChange={(e) => setEdgeCondition(e.target.value)}
                  />
                </label>
                <div className="flex flex-wrap gap-1">
                  {EDGE_CONDITION_EXAMPLES.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => setEdgeCondition(item.expr)}
                      className="px-1.5 py-0.5 rounded-md bg-[#161c28] border border-[#263146] text-[10px] text-[#9aa7bd] hover:text-[#f4f7fc] hover:border-[#47597c] cursor-pointer transition-colors"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <button type="submit" disabled={!from || !to} className={`${primaryBtnClass} w-full`}>
                添加连线
              </button>
            </form>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-[#8b94a3]">
          <span>全部连线</span>
          <span className="text-[10px] text-[#5e6878]">拖拽底/右实心口 → 顶/左空心口</span>
        </div>
        {edges.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#263044] px-2.5 py-4 text-center text-[11px] text-[#667285]">
            画布暂无连线
          </div>
        ) : (
          <ul className="space-y-1.5">
            {edges.map((edge) => {
              const isSelected = edge.id === selectedEdgeId;
              const sName = nodes.find((n) => n.id === edge.source)?.label ?? edge.source;
              const tName = nodes.find((n) => n.id === edge.target)?.label ?? edge.target;
              const kindMeta = EDGE_KIND_META[edge.kind];
              return (
                <li
                  key={edge.id}
                  onClick={() => selectEdge(edge.id)}
                  className={`rounded-xl border px-3 py-2 transition-all cursor-pointer space-y-1 ${
                    isSelected ? "border-[#5e8bff] bg-[#162036]" : "border-[#202838] bg-[#141925] hover:border-[#394866]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs text-[#edf1f7] truncate" title={`${sName} → ${tName}`}>
                      {sName} → {tName}
                    </span>
                    <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        title={edge.breakpoint ? "点击关闭断点" : "点击开启人工断点"}
                        onClick={() => void toggleBreakpoint(edge.id)}
                        className={`p-1 rounded transition-colors cursor-pointer ${
                          edge.breakpoint ? "bg-[#2c2210] text-[#fbbf24]" : "text-[#636f82] hover:text-[#dce2ec] hover:bg-[#222a38]"
                        }`}
                      >
                        <span className={`block w-2 h-2 rounded-full ${edge.breakpoint ? "bg-[#fbbf24]" : "border border-[#697589]"}`} />
                      </button>
                      {editable && (
                        <button
                          type="button"
                          title="移除连线"
                          onClick={() => void edit({ action: "removeEdge", edgeId: edge.id })}
                          className="p-1 rounded text-[#6c7789] hover:text-[#fda4af] hover:bg-[#331c21] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 text-[10px] text-[#8b94a3]">
                    <span style={{ color: kindMeta.color }}>{kindMeta.shortLabel}</span>
                    {edge.label && <span className="truncate">· {edge.label}</span>}
                    {edge.condition && (
                      <span className="ml-auto font-mono text-[#7c8799] truncate max-w-[130px]" title={edge.condition}>
                        {edge.condition}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};
