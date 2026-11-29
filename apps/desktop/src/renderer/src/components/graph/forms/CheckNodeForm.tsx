import React from "react";
import { CHECK_CMD_EXAMPLES, inputClass, selectClass } from "../styles";

interface CheckNodeFormProps {
  paramsEditable: boolean;
  checkCommand: string;
  setCheckCommand: (val: string) => void;
  failMode: "retry_or_route" | "hard_fail";
  setFailMode: (val: "retry_or_route" | "hard_fail") => void;
  timeoutSeconds: string;
  setTimeoutSeconds: (val: string) => void;
  maxReviewRetries: string;
  setMaxReviewRetries: (val: string) => void;
}

export const CheckNodeForm: React.FC<CheckNodeFormProps> = ({
  paramsEditable,
  checkCommand,
  setCheckCommand,
  failMode,
  setFailMode,
  timeoutSeconds,
  setTimeoutSeconds,
  maxReviewRetries,
  setMaxReviewRetries,
}) => (
  <>
    <div className="space-y-1">
      <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
        <span>门禁检查命令</span>
        <textarea
          rows={3}
          required
          disabled={!paramsEditable}
          className={`${inputClass} font-mono text-[11px] resize-y`}
          value={checkCommand}
          onChange={(e) => setCheckCommand(e.target.value)}
          placeholder="pytest -q"
        />
      </label>
      {paramsEditable && (
        <div className="flex flex-wrap gap-1">
          {CHECK_CMD_EXAMPLES.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => setCheckCommand(item.cmd)}
              className="px-1.5 py-0.5 rounded bg-[#181e28] border border-[#2b3444] text-[10px] text-[#9aa4b4] hover:text-[#e6e8ec] hover:border-[#4b5b76] cursor-pointer"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>

    <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
      <span>失败处理策略</span>
      <select
        className={selectClass}
        value={failMode}
        disabled={!paramsEditable}
        onChange={(e) => setFailMode(e.target.value as "retry_or_route" | "hard_fail")}
      >
        <option value="retry_or_route">失败时走打回/反馈/条件连线（推荐）</option>
        <option value="hard_fail">失败时立即中止运行并报错</option>
      </select>
    </label>

    <div className="grid grid-cols-2 gap-2">
      <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
        <span>超时上限 (秒)</span>
        <input
          type="number"
          min={1}
          className={inputClass}
          value={timeoutSeconds}
          disabled={!paramsEditable}
          placeholder="120"
          onChange={(e) => setTimeoutSeconds(e.target.value)}
        />
      </label>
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
    </div>
  </>
);
