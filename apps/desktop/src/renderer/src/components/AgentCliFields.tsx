import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { agentName, agentRuntimeForNode, agentRuntimeLabel, findConfiguredModel, type AgentRuntime, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../store/useAppStore";

export function AgentCliFields({ node, className, fieldClass }: {
  node: WorkflowNodeSpec;
  className: string;
  fieldClass: string;
}) {
  const scan = useAppStore((s) => s.agentCliScan);
  const codexModels = useAppStore((s) => s.codexModels);
  const agyModels = useAppStore((s) => s.agyModels);
  const loading = useAppStore((s) => s.capabilitiesLoading);
  const catalogErrors = useAppStore((s) => s.catalogErrors);
  const permissionPolicy = useAppStore((s) => s.permissionPolicy);
  const refresh = useAppStore((s) => s.refreshCapabilities);
  const updateModel = useAppStore((s) => s.updateNodeModelAndEffort);
  const [saving, setSaving] = useState(false);

  const provider = agentRuntimeForNode(node);
  if (!provider) return null;
  const native = provider === "codex" || provider === "agy";
  const local = scan?.agents.filter((entry) => entry.runtime !== "codex" && entry.runtime !== "agy") ?? [];
  const selected = local.find((entry) => entry.runtime === provider);
  const catalog = provider === "codex" ? codexModels : provider === "agy" ? agyModels : [];
  const model = findConfiguredModel(catalog, node.config.model ?? "");
  const modelId = model?.id ?? node.config.model ?? "";
  const efforts = model?.supportedEfforts ?? [];
  const effort = node.config.reasoningEffort ?? model?.defaultEffort ?? "";

  async function save(runtime: AgentRuntime, id?: string, strength?: string): Promise<boolean> {
    setSaving(true);
    try { return await updateModel(node.id, id, strength, runtime); }
    finally { setSaving(false); }
  }

  return (
    <fieldset
      disabled={saving}
      aria-label={`${agentName(node)}的 Agent CLI 配置`}
      className={`${className} nodrag nopan nowheel text-[11px] text-[#8e9bb2]`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className={`grid gap-1.5 ${native ? "grid-cols-2" : "grid-cols-1"}`}>
        <label className="block space-y-1">
          <span>Agent CLI</span>
          <select
            className={fieldClass}
            value={provider}
            onChange={(event) => {
              const runtime = event.target.value as AgentRuntime;
              if (runtime === "codex" || runtime === "agy") {
                const models = runtime === "codex" ? codexModels : agyModels;
                const next = models.find((entry) => !entry.hidden) ?? models[0];
                if (next) void save(runtime, next.id, next.defaultEffort);
              } else {
                void save(runtime);
              }
            }}
          >
            <option value="codex" disabled={!codexModels.length}>Codex</option>
            <option value="agy" disabled={!agyModels.length}>AGY</option>
            {!native && !selected && <option value={provider} disabled>{agentRuntimeLabel(provider)}（未发现）</option>}
            {local.map((entry) => (
              <option key={entry.runtime} value={entry.runtime} title={entry.path} disabled={!entry.runnable}>
                {entry.label}{entry.runnable ? "" : "（待配置）"}
              </option>
            ))}
          </select>
        </label>
        {native && (
          <label className="block space-y-1">
            <span>思考强度</span>
            <select className={fieldClass} value={effort} disabled={!efforts.length} onChange={(event) => void save(provider, modelId, event.target.value)}>
              {!efforts.includes(effort) && <option value={effort}>{effort || (model ? "模型固定" : "待选模型")}</option>}
              {efforts.map((item) => <option key={item}>{item}</option>)}
            </select>
          </label>
        )}
      </div>

      {native ? (
        <label className="block space-y-1">
          <span>模型</span>
          <select className={fieldClass} value={modelId} onChange={(event) => {
            const next = catalog.find((entry) => entry.id === event.target.value);
            if (next) void save(provider, next.id, next.supportedEfforts.includes(effort) ? effort : next.defaultEffort);
          }}>
            {!model && <option value={modelId}>{modelId || "选择模型"}</option>}
            {catalog.map((entry) => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
          </select>
        </label>
      ) : selected?.acceptsModel && (
        <label className="block space-y-1">
          <span>模型</span>
          <input
            key={`${node.id}/${provider}/${modelId}`}
            className={fieldClass}
            defaultValue={modelId}
            placeholder="CLI 默认模型"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            onBlur={(event) => {
              const field = event.currentTarget;
              const value = field.value.trim();
              if (value !== modelId) void save(provider, value || undefined).then((ok) => { if (!ok) field.value = modelId; });
            }}
          />
        </label>
      )}
      {!native && permissionPolicy === "role_read_only" && <p>当前 CLI 需要全权限运行策略。</p>}

      <button
        type="button"
        disabled={loading}
        className="flex items-center gap-1.5 text-[#7ea6ff] hover:text-[#a8c5ff] disabled:opacity-50 cursor-pointer"
        title={Object.values(catalogErrors).join("\n")}
        onClick={() => void refresh()}
      >
        <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
        {loading ? "正在扫描本机 CLI…" : "重新扫描本机 CLI"}
      </button>
      {scan && (
        <details className="break-all">
          <summary className="cursor-pointer">检测到 {scan.agents.length} 个 CLI</summary>
          <ul className="my-1 space-y-1">
            {scan.agents.map((entry) => (
              <li key={entry.runtime}>
                <span className="text-[#c7d0dd]">{entry.label}{entry.runnable ? "" : "（待配置）"}</span>
                <span className="block font-mono text-[10px]">{entry.path}</span>
              </li>
            ))}
          </ul>
          <p>自定义 CLI 配置文件 <span className="font-mono">{scan.configPath}</span></p>
          {scan.configError && <p role="alert" className="text-[#fda4af]">配置读取失败　{scan.configError}</p>}
        </details>
      )}
    </fieldset>
  );
}
