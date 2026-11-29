import React from "react";
import { Info, RotateCcw } from "lucide-react";
import { agentName, isCompanionRole, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore } from "../../store/useAppStore";
import { getNodeTemplate } from "../nodeCatalog";
import { NodeRoleIcon } from "../SimFlowNodeCard";
import { selectClass } from "./styles";
import { AgentCliFields } from "../AgentCliFields";

interface NodeRuntimeHeaderProps {
  node: WorkflowNodeSpec;
  isEntry: boolean;
}

export const NodeRuntimeHeader: React.FC<NodeRuntimeHeaderProps> = ({ node, isEntry }) => {
  const condaEnvs = useAppStore((s) => s.condaEnvs);
  const configuredEnv = useAppStore((s) => s.selectedCondaEnv);
  const retryId = useAppStore((s) => s.retryableExecutions[node.id]);
  const retry = useAppStore((s) => s.retryExecution);
  const setCondaEnv = useAppStore((s) => s.setCondaEnv);

  const isAgent = node.type.startsWith("agent.");
  const meta = getNodeTemplate(node);

  return (
    <>
      <div className="rounded-xl border border-[#232c3d] bg-[#0e121a] px-3 py-2.5 flex items-center gap-2.5">
        <div
          className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border border-white/8"
          style={{ background: meta.accentBg, color: meta.accent }}
        >
          <NodeRoleIcon role={meta.role} className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold text-[#f4f7fc] truncate">{isAgent ? agentName(node) : node.label}</span>
            {isEntry && (
              <span className="px-1.5 py-[1px] rounded-md text-[10px] bg-[#1a2b4d] text-[#93c5fd] border border-[#2f4c85]">
                入口
              </span>
            )}
          </div>
          <div className="text-[10px] font-mono text-[#6b7688] truncate mt-0.5" title={node.id}>
            {node.type} · {node.id}
          </div>
        </div>
      </div>

      {isCompanionRole(node.role) && (
        <div className="rounded-xl border border-[#2a3852] bg-[#11192a] px-3 py-2 flex items-start gap-2 text-[11px] text-[#a7c2f2]">
          <Info className="w-3.5 h-3.5 text-[#7ea6ff] shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            {node.role === "watchdog"
              ? "仿真监察员是旁置节点，无需在画布上连线。请在「MuJoCo 仿真实验」节点属性中开启 AI 监察并选择绑定它（默认自动匹配）。"
              : "答疑助手是独立旁置顾问，无需在画布上连线。随时在右侧群聊 @点名或打开其私聊窗口提问即可。"}
          </p>
        </div>
      )}

      {retryId && (
        <button
          type="button"
          onClick={() => void retry(retryId)}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#785c1e] bg-[#2c2210] hover:bg-[#3a2d15] px-3 py-2 text-xs font-medium text-[#fde68a] transition-colors cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>重试此失败节点</span>
        </button>
      )}

      {isAgent && (
        <AgentCliFields
          node={node}
          className="rounded-xl border border-[#222a3a] bg-[#0e121a] p-3 space-y-2"
          fieldClass={selectClass}
        />
      )}

      {(node.type === "sim.mujoco" || node.type === "check.shell") && (
        <div className="rounded-xl border border-[#222a3a] bg-[#0e121a] p-3 space-y-1.5">
          <div className="flex items-center justify-between text-[10.5px] text-[#7f8ba1]">
            <span className="font-medium text-[#a5b2c7]">Python / Conda 环境</span>
            <span className={node.type === "check.shell" ? "text-[#38bdf8]" : "text-[#fbbf24]"}>随时可切换</span>
          </div>
          <select
            aria-label="Conda 环境"
            className={selectClass}
            value={node.config.condaEnv ?? ""}
            onChange={(e) => void setCondaEnv(node.id, e.target.value)}
          >
            <option value="">{node.type === "check.shell" ? "默认 Shell / 项目环境" : "项目默认"}</option>
            {Array.from(new Set([configuredEnv, ...condaEnvs].filter(Boolean))).map((env) => (
              <option key={env}>{env}</option>
            ))}
          </select>
        </div>
      )}
    </>
  );
};
