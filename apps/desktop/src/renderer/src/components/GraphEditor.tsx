import React from "react";
import { Copy, FilePlus2, GitBranch, Lock, Plus, SlidersHorizontal, X } from "lucide-react";
import type { WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../store/useAppStore";
import { getNodeTemplate } from "./nodeCatalog";
import { EdgeInspector } from "./graph/EdgeInspector";
import { NodeInspectorForm } from "./graph/NodeInspectorForm";
import { NodePalette } from "./graph/NodePalette";
import { NODE_DRAG_MIME, selectClass, type InspectorTab } from "./graph/styles";

export { NODE_DRAG_MIME, type InspectorTab };

interface GraphEditorProps {
  paletteOpen: boolean;
  setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  inspectorOpen: boolean;
  setInspectorOpen: React.Dispatch<React.SetStateAction<boolean>>;
  inspectorTab: InspectorTab;
  setInspectorTab: React.Dispatch<React.SetStateAction<InspectorTab>>;
  addingEdge: boolean;
  setAddingEdge: React.Dispatch<React.SetStateAction<boolean>>;
  connectSource: string;
  setConnectSource: React.Dispatch<React.SetStateAction<string>>;
  onAddNode: (opts: { role?: string; presetId?: string; label?: string; instructions?: string }) => Promise<void>;
}

export function nodeInspectorFormKey(node: WorkflowNodeSpec): string {
  // Live controls save independently of the form. Only a structural change should reset its draft.
  const { model, reasoningEffort, transport, mode, condaEnv, ...formConfig } = node.config;
  return JSON.stringify([node.id, node.label, node.role, formConfig]);
}

export const GraphEditor: React.FC<GraphEditorProps> = ({
  paletteOpen,
  setPaletteOpen,
  inspectorOpen,
  setInspectorOpen,
  inspectorTab,
  setInspectorTab,
  addingEdge,
  setAddingEdge,
  connectSource,
  setConnectSource,
  onAddNode,
}) => {
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const selectedNodeId = useAppStore((s) => s.selectedNodeId);
  const entryId = useAppStore((s) => s.entryNodeId);
  const editable = useAppStore((s) => s.graphEditable);
  const paramsEditable = useAppStore((s) => s.paramsEditable);
  const creating = useAppStore((s) => s.creatingRun);
  const selectNode = useAppStore((s) => s.selectNode);
  const selectEdge = useAppStore((s) => s.selectEdge);
  const copy = useAppStore((s) => s.copyCanvas);

  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? nodes.find((n) => n.id === entryId) ?? nodes[0];

  return (
    <>
      <div className="pointer-events-none absolute top-3 left-3 right-3 z-20 flex items-center justify-between gap-2 flex-wrap">
        <div className="pointer-events-auto flex items-center gap-1 rounded-xl border border-[#283144] bg-[#12161f]/92 p-1 shadow-[0_10px_28px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)] backdrop-blur-md">
          <button
            type="button"
            aria-expanded={paletteOpen}
            onClick={() => setPaletteOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all cursor-pointer ${
              paletteOpen
                ? "bg-[#223359] text-[#dce9ff] border border-[#4972cc]"
                : "text-[#dce4f2] hover:bg-[#1c2436] border border-transparent"
            }`}
          >
            <Plus className="w-3.5 h-3.5 text-[#7ea6ff]" />
            <span>节点库</span>
          </button>

          <button
            type="button"
            aria-expanded={inspectorOpen && inspectorTab === "node"}
            onClick={() => {
              if (inspectorOpen && inspectorTab === "node") setInspectorOpen(false);
              else {
                setInspectorTab("node");
                setInspectorOpen(true);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all cursor-pointer ${
              inspectorOpen && inspectorTab === "node"
                ? "bg-[#1f283b] text-[#f4f7fc] border border-[#3a4968]"
                : "text-[#9aa7bd] hover:text-[#edf1f7] hover:bg-[#1c2436] border border-transparent"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>节点属性</span>
          </button>

          <button
            type="button"
            aria-expanded={inspectorOpen && inspectorTab === "edge"}
            onClick={() => {
              if (inspectorOpen && inspectorTab === "edge") setInspectorOpen(false);
              else {
                setInspectorTab("edge");
                setInspectorOpen(true);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all cursor-pointer ${
              inspectorOpen && inspectorTab === "edge"
                ? "bg-[#1f283b] text-[#f4f7fc] border border-[#3a4968]"
                : "text-[#9aa7bd] hover:text-[#edf1f7] hover:bg-[#1c2436] border border-transparent"
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" />
            <span className="tabular-nums">连线 ({edges.length})</span>
          </button>

          <span className="mx-0.5 h-4 w-px bg-[#252f42]" />

          <button
            type="button"
            disabled={creating}
            onClick={() => void copy(false)}
            title="复制当前工作流画布到新运行（可自由增删改节点）"
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[#9aa7bd] hover:text-[#edf1f7] hover:bg-[#1c2436] disabled:opacity-45 cursor-pointer transition-colors"
          >
            <Copy className="w-3 h-3" />
            <span>复制画布</span>
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={() => void copy(true)}
            title="创建仅含入口节点和答疑助手的空白自定义画布"
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[#9aa7bd] hover:text-[#edf1f7] hover:bg-[#1c2436] disabled:opacity-45 cursor-pointer transition-colors"
          >
            <FilePlus2 className="w-3 h-3" />
            <span>新建空白</span>
          </button>
        </div>

        {!editable && (
          <div className="pointer-events-auto flex items-center gap-2 rounded-xl border border-[#5a451f] bg-[#1c170f]/92 px-3 py-1.5 text-[11px] text-[#fcd34d] shadow-lg backdrop-blur-md">
            <Lock className="w-3 h-3 shrink-0" />
            <span>{paramsEditable ? "拓扑已锁定（可热编辑参数）" : "画布结构已锁定"}</span>
            <button
              type="button"
              disabled={creating}
              onClick={() => void copy(false)}
              className="rounded-md bg-[#3c2f16] border border-[#6e5423] px-2 py-0.5 text-[11px] font-medium text-[#fef3c7] hover:bg-[#4c3c1d] disabled:opacity-50 cursor-pointer transition-colors"
            >
              复制以编辑
            </button>
          </div>
        )}
      </div>

      {paletteOpen && <NodePalette onClose={() => setPaletteOpen(false)} onAddNode={onAddNode} />}

      {inspectorOpen && (
        <aside
          aria-label="画布属性检查器"
          className="simflow-panel-in absolute top-16 right-3 bottom-14 z-20 w-[312px] max-w-[78vw] rounded-2xl border border-[#2a3448] bg-[#12161f]/95 shadow-[0_18px_46px_rgba(0,0,0,0.6),inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-xl flex flex-col overflow-hidden"
        >
          <div className="px-3 py-2.5 border-b border-[#1e2636] flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1 bg-[#0b0e14] p-0.5 rounded-lg border border-[#1f2737]">
              <button
                type="button"
                onClick={() => setInspectorTab("node")}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                  inspectorTab === "node" ? "bg-[#1d2638] text-[#f4f7fc]" : "text-[#7f8ba1] hover:text-[#edf1f7]"
                }`}
              >
                节点属性
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab("edge")}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer tabular-nums ${
                  inspectorTab === "edge" ? "bg-[#1d2638] text-[#f4f7fc]" : "text-[#7f8ba1] hover:text-[#edf1f7]"
                }`}
              >
                连线 ({edges.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setInspectorOpen(false)}
              title="关闭检查器 (Esc)"
              className="p-1.5 rounded-lg text-[#7f8ba1] hover:text-[#edf1f7] hover:bg-[#1e2638] cursor-pointer transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto custom-scroll p-3 space-y-3">
            {inspectorTab === "node" && (
              <>
                <label className="block space-y-1 text-[11px] text-[#8894aa]">
                  <span>当前选中节点</span>
                  <select
                    className={selectClass}
                    value={selectedNode?.id ?? ""}
                    onChange={(e) => selectNode(e.target.value)}
                  >
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.label} ({getNodeTemplate(n).shortTag})
                      </option>
                    ))}
                  </select>
                </label>

                {selectedNode && (
                  <NodeInspectorForm
                    key={nodeInspectorFormKey(selectedNode)}
                    node={selectedNode}
                    onOpenEdge={(edgeId) => {
                      selectEdge(edgeId);
                      setInspectorTab("edge");
                    }}
                    onStartConnectFrom={(nodeId) => {
                      setConnectSource(nodeId);
                      setAddingEdge(true);
                      setInspectorTab("edge");
                    }}
                  />
                )}
              </>
            )}

            {inspectorTab === "edge" && (
              <EdgeInspector
                selectedNodeId={selectedNode?.id}
                addingEdge={addingEdge}
                setAddingEdge={setAddingEdge}
                source={connectSource}
                setSource={setConnectSource}
              />
            )}
          </div>
        </aside>
      )}
    </>
  );
};
