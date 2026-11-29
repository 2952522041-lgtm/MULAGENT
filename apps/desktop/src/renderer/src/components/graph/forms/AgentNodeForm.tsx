import React from "react";
import { isCompanionRole, type NodeRole, type WorkflowNodeSpec } from "@simflow/protocol";
import { AGENT_ROLE_OPTIONS, getRoleTemplate } from "../../nodeCatalog";
import { inputClass, selectClass } from "../styles";

interface AgentNodeFormProps {
  node: WorkflowNodeSpec;
  isEntry: boolean;
  graphEditable: boolean;
  paramsEditable: boolean;
  role: NodeRole;
  setRole: (role: NodeRole) => void;
  instructions: string;
  setInstructions: (val: string) => void;
  timeoutSeconds: string;
  setTimeoutSeconds: (val: string) => void;
  maxReviewRetries: string;
  setMaxReviewRetries: (val: string) => void;
  reuseSession: boolean;
  setReuseSession: (val: boolean) => void;
  reviewerMode: "auto" | "refactor";
  setReviewerMode: (val: "auto" | "refactor") => void;
  structuredOutput: boolean;
  setStructuredOutput: (val: boolean) => void;
}

export const AgentNodeForm: React.FC<AgentNodeFormProps> = ({
  node,
  isEntry,
  graphEditable,
  paramsEditable,
  role,
  setRole,
  instructions,
  setInstructions,
  timeoutSeconds,
  setTimeoutSeconds,
  maxReviewRetries,
  setMaxReviewRetries,
  reuseSession,
  setReuseSession,
  reviewerMode,
  setReviewerMode,
  structuredOutput,
  setStructuredOutput,
}) => (
  <>
    <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
      <span>角色语义</span>
      <select
        className={selectClass}
        value={role}
        disabled={!graphEditable}
        onChange={(e) => setRole(e.target.value as NodeRole)}
      >
        {AGENT_ROLE_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value} disabled={isEntry && isCompanionRole(opt.value)}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>

    <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
      <span>职责说明 / 提示词指令</span>
      <textarea
        rows={4}
        className={`${inputClass} resize-y leading-relaxed`}
        value={instructions}
        disabled={!paramsEditable}
        placeholder={getRoleTemplate(role).defaultInstructionsHint}
        onChange={(e) => setInstructions(e.target.value)}
      />
    </label>

    <div className="grid grid-cols-2 gap-2">
      <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
        <span>群聊等待提醒（秒）</span>
        <input
          type="number"
          min={1}
          className={inputClass}
          value={timeoutSeconds}
          disabled={!paramsEditable}
          placeholder="300"
          onChange={(e) => setTimeoutSeconds(e.target.value)}
        />
      </label>
      {role === "reviewer" ? (
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>最大打回次数</span>
          <input
            type="number"
            min={0}
            className={inputClass}
            value={maxReviewRetries}
            disabled={!paramsEditable}
            onChange={(e) => setMaxReviewRetries(e.target.value)}
          />
        </label>
      ) : (
        <div className="flex items-end pb-1">
          <label className="inline-flex items-center gap-2 text-xs text-[#c7d0dd] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={reuseSession}
              disabled={!paramsEditable}
              onChange={(e) => setReuseSession(e.target.checked)}
              className="accent-[#5b8cff]"
            />
            <span>复用会话记忆</span>
          </label>
        </div>
      )}
    </div>

    {role === "reviewer" && (
      <div className="space-y-2">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>审查执行模式</span>
          <select
            className={selectClass}
            value={reviewerMode}
            disabled={!paramsEditable}
            onChange={(e) => setReviewerMode(e.target.value as "auto" | "refactor")}
          >
            <option value="auto">标准审查（角色只读策略下禁止改代码）</option>
            <option value="refactor">重构审查（允许在可写工作树直接修改）</option>
          </select>
        </label>
        <label className="inline-flex items-center gap-2 text-xs text-[#c7d0dd] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={reuseSession}
            disabled={!paramsEditable}
            onChange={(e) => setReuseSession(e.target.checked)}
            className="accent-[#5b8cff]"
          />
          <span>复用会话记忆（跨轮保留审查上下文）</span>
        </label>
        {node.type === "agent.agy" && (
          <label className="inline-flex items-center gap-2 text-xs text-[#c7d0dd] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={structuredOutput}
              disabled={!paramsEditable}
              onChange={(e) => setStructuredOutput(e.target.checked)}
              className="accent-[#5b8cff]"
            />
            <span>强制 AGY JSON Schema 结构化审查输出</span>
          </label>
        )}
      </div>
    )}
  </>
);
