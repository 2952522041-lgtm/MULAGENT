import { useState } from "react";
import { agentRuntimeLabel, findConfiguredModel, type AgentRuntime, type WorkspaceMember } from "@simflow/protocol";
import { useAppStore } from "../../store/useAppStore";

export type MemberSelection = Pick<WorkspaceMember, "runtime" | "model" | "effort">;

export function MemberSelectors({ member, strict, onChange }: {
  member: WorkspaceMember;
  strict: boolean;
  onChange: (selection: MemberSelection) => void;
}) {
  const codex = useAppStore(s => s.codexModels);
  const agy = useAppStore(s => s.agyModels);
  const discovered = useAppStore(s => s.agentCliScan?.agents);
  const loading = useAppStore(s => s.capabilitiesLoading);
  const refresh = useAppStore(s => s.refreshCapabilities);
  const [customFor, setCustomFor] = useState<AgentRuntime>();
  const runtimes = new Set<AgentRuntime>(["codex", "agy", member.runtime]);
  for (const agent of discovered ?? []) {
    if (!agent.runnable) continue;
    if (member.capability === "write" ? !strict : member.role !== "lead" && agent.supportsReadOnly) runtimes.add(agent.runtime);
  }
  const native = member.runtime === "codex" || member.runtime === "agy";
  const catalog = (member.runtime === "codex" ? codex : member.runtime === "agy" ? agy : []).filter(model => !model.hidden);
  const efforts = findConfiguredModel(catalog, member.model)?.supportedEfforts ?? [];
  const custom = customFor === member.runtime || !!member.model && !catalog.some(model => model.id === member.model);
  return <>
    <label>Agent<select aria-label={`${member.name} Agent`} value={member.runtime} onChange={event => {
      setCustomFor(undefined);
      onChange({ runtime: event.currentTarget.value as AgentRuntime, model: "", effort: "" });
    }}>
      {[...runtimes].map(runtime => <option key={runtime} value={runtime}>{agentRuntimeLabel(runtime)}</option>)}
    </select></label>
    <label>模型<select aria-label={`${member.name} 模型`} value={custom ? "@custom" : member.model} onChange={event => {
      const model = event.currentTarget.value;
      setCustomFor(model === "@custom" ? member.runtime : undefined);
      onChange({ runtime: member.runtime, model: model === "@custom" ? "" : model, effort: "" });
    }}>
      <option value="">CLI 默认模型</option>
      {catalog.map(model => <option key={model.id} value={model.id}>{model.displayName}</option>)}
      <option value="@custom">输入模型 ID…</option>
    </select></label>
    {custom && <label>模型 ID<input aria-label={`${member.name} 模型 ID`} maxLength={200} value={member.model}
      onChange={event => onChange({ runtime: member.runtime, model: event.currentTarget.value, effort: "" })}/></label>}
    <label>思考强度<select value={member.effort} onChange={event => onChange({ runtime: member.runtime, model: member.model, effort: event.currentTarget.value })}>
      <option value="">CLI 默认设置</option>
      {member.effort && !efforts.includes(member.effort) && <option disabled value={member.effort}>{member.effort}（已保存）</option>}
      {efforts.map(effort => <option key={effort}>{effort}</option>)}
    </select></label>
    {native && !catalog.length && <button type="button" className="aw-link" disabled={loading}
      onClick={() => void refresh()}>{loading ? "正在读取模型…" : "重新读取模型"}</button>}
  </>;
}
