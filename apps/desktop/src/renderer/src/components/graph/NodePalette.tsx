import React, { useMemo, useState } from "react";
import { GripVertical, Plus, Search, Trash2, X } from "lucide-react";
import { isCompanionRole } from "@simflow/protocol";
import { useAppStore } from "../../store/useAppStore";
import { BUILTIN_NODE_CATALOG, getRoleTemplate, NODE_CATEGORIES } from "../nodeCatalog";
import { NodeRoleIcon } from "../SimFlowNodeCard";
import { NODE_DRAG_MIME } from "./styles";

interface NodePaletteProps {
  onClose: () => void;
  onAddNode: (opts: { role?: string; presetId?: string; label?: string; instructions?: string }) => Promise<void>;
}

export const NodePalette: React.FC<NodePaletteProps> = ({ onClose, onAddNode }) => {
  const editable = useAppStore((s) => s.graphEditable);
  const creating = useAppStore((s) => s.creatingRun);
  const presets = useAppStore((s) => s.presets);
  const copy = useAppStore((s) => s.copyCanvas);
  const deletePreset = useAppStore((s) => s.deletePreset);

  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  const filteredCatalog = useMemo(() => {
    if (!normalizedQuery) return BUILTIN_NODE_CATALOG;
    return BUILTIN_NODE_CATALOG.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.shortTag.toLowerCase().includes(normalizedQuery) ||
        item.description.toLowerCase().includes(normalizedQuery) ||
        item.role.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredPresets = useMemo(() => {
    if (!normalizedQuery) return presets;
    return presets.filter(
      (p) =>
        p.name.toLowerCase().includes(normalizedQuery) ||
        (p.instructions ?? "").toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, presets]);

  const startDrag = (event: React.DragEvent, payload: { role?: string; presetId?: string }) => {
    if (!editable) return;
    event.dataTransfer.setData(NODE_DRAG_MIME, JSON.stringify(payload));
    event.dataTransfer.effectAllowed = "copy";
  };

  return (
    <aside
      aria-label="节点组件库"
      className="simflow-panel-in absolute top-16 left-3 bottom-14 z-20 w-[274px] max-w-[74vw] rounded-2xl border border-[#2a3448] bg-[#12161f]/95 shadow-[0_18px_46px_rgba(0,0,0,0.6),inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-xl flex flex-col overflow-hidden"
    >
      <div className="px-3.5 py-2.5 border-b border-[#1e2636] flex items-center justify-between gap-2 shrink-0">
        <div>
          <h3 className="text-xs font-semibold text-[#f4f7fc]">节点组件库</h3>
          <p className="text-[10.5px] text-[#7f8ba1]">点击添加或直接拖拽到画布</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="关闭节点库 (Esc)"
          className="p-1.5 rounded-lg text-[#7f8ba1] hover:text-[#edf1f7] hover:bg-[#1e2638] cursor-pointer transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="px-3 pt-2.5 pb-2 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#647086] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索节点或自定义组件…"
            className="w-full rounded-lg border border-[#263044] bg-[#0b0e15] pl-8 pr-2.5 py-1.5 text-xs text-[#edf1f7] placeholder-[#5a657a] focus:border-[#5e8bff] focus:ring-2 focus:ring-[#5e8bff]/15 focus:outline-none transition-all"
          />
        </div>
      </div>

      {!editable && (
        <div className="mx-3 mb-2 rounded-xl border border-[#5a451f] bg-[#1e180f] px-3 py-2 text-[11px] text-[#fcd34d] space-y-2 shrink-0">
          <p className="leading-snug">当前画布已产生执行记录，不能直接增删节点。</p>
          <button
            type="button"
            disabled={creating}
            onClick={() => void copy(false)}
            className="w-full rounded-lg bg-[#3c2f16] border border-[#6e5423] py-1 text-[11px] font-medium text-[#fef3c7] hover:bg-[#4c3c1d] cursor-pointer transition-colors"
          >
            复制画布为可编辑副本
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto custom-scroll px-3 pb-3 space-y-4">
        {NODE_CATEGORIES.map((category) => {
          const items = filteredCatalog.filter((item) => item.category === category.id);
          if (!items.length) return null;
          return (
            <section key={category.id} className="space-y-1.5">
              <div className="flex items-center justify-between px-0.5 pt-0.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#7f8ba1]">
                  {category.label}
                </span>
                <span className="text-[10px] font-mono tabular-nums text-[#556075]">{items.length}</span>
              </div>
              <div className="space-y-1.5">
                {items.map((item) => (
                  <div
                    key={item.role}
                    draggable={editable}
                    onDragStart={(e) => startDrag(e, { role: item.role })}
                    onClick={() => {
                      if (editable) void onAddNode({ role: item.role });
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if ((e.key === "Enter" || e.key === " ") && editable) {
                        e.preventDefault();
                        void onAddNode({ role: item.role });
                      }
                    }}
                    className={`group rounded-xl border border-[#202838] bg-[#151a25] p-2.5 transition-all flex items-start gap-2.5 ${
                      editable
                        ? "hover:border-[#3e4e6e] hover:bg-[#1a2130] hover:shadow-md cursor-pointer active:scale-[0.99]"
                        : "opacity-60 cursor-not-allowed"
                    }`}
                  >
                    <div
                      className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 border border-white/8"
                      style={{ background: item.accentBg, color: item.accent }}
                    >
                      <NodeRoleIcon role={item.role} className="w-3.5 h-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium text-[#edf1f7] truncate">{item.title}</span>
                          {isCompanionRole(item.role) && (
                            <span className="px-1 py-[1px] rounded bg-white/6 border border-white/10 text-[9.5px] text-[#9aa7bd] shrink-0">
                              免连线
                            </span>
                          )}
                        </div>
                        {editable && (
                          <span className="flex items-center gap-0.5 text-[#647086] group-hover:text-[#83b3ff] shrink-0 transition-colors">
                            <GripVertical className="w-3 h-3 opacity-55" />
                            <Plus className="w-3.5 h-3.5" />
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[10.5px] leading-snug text-[#7f8ba1] line-clamp-2">
                        {item.description}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          );
        })}

        <section className="space-y-1.5">
          <div className="flex items-center justify-between px-0.5 pt-2 border-t border-[#1e2636]">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#7f8ba1]">
              我的组件
            </span>
            <span className="text-[10px] font-mono tabular-nums text-[#556075]">{filteredPresets.length}</span>
          </div>
          {filteredPresets.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#263044] px-3 py-3.5 text-center text-[11px] text-[#647086]">
              {presets.length === 0
                ? "选中任意节点并点击「存为可复用组件」即可保存在此"
                : "无匹配的自定义组件"}
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredPresets.map((preset) => {
                const tpl = getRoleTemplate(preset.role);
                return (
                  <div
                    key={preset.id}
                    draggable={editable}
                    onDragStart={(e) => startDrag(e, { presetId: preset.id })}
                    onClick={() => {
                      if (editable) void onAddNode({ presetId: preset.id });
                    }}
                    className={`group rounded-xl border border-[#202838] bg-[#151a25] p-2.5 transition-all flex items-start gap-2.5 ${
                      editable
                        ? "hover:border-[#3e4e6e] hover:bg-[#1a2130] cursor-pointer"
                        : "opacity-60 cursor-not-allowed"
                    }`}
                  >
                    <div
                      className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 border border-white/8"
                      style={{ background: tpl.accentBg, color: tpl.accent }}
                    >
                      <NodeRoleIcon role={preset.role} className="w-3.5 h-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-medium text-[#edf1f7] truncate">{preset.name}</span>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            title="删除此组件"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deletePreset(preset.id);
                            }}
                            className="p-0.5 rounded-md text-[#6c7789] hover:text-[#fda4af] hover:bg-[#381b22] opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                          {editable && <Plus className="w-3.5 h-3.5 text-[#647086] group-hover:text-[#83b3ff]" />}
                        </div>
                      </div>
                      <p className="mt-0.5 text-[10.5px] leading-snug text-[#7f8ba1] line-clamp-1">
                        {preset.instructions || `${tpl.title}组件`}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
};
