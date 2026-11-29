import React, { useState } from "react";
import { BookmarkPlus, Check, X } from "lucide-react";
import { btnClass, inputClass } from "./styles";

interface PresetManagerProps {
  nodeId: string;
  defaultName: string;
  onSavePreset: (nodeId: string, name: string) => Promise<boolean>;
}

export const PresetManager: React.FC<PresetManagerProps> = ({ nodeId, defaultName, onSavePreset }) => {
  const [showPresetForm, setShowPresetForm] = useState(false);
  const [presetName, setPresetName] = useState(defaultName);
  const [presetSaved, setPresetSaved] = useState(false);

  return (
    <div className="border-t border-[#1e2636] pt-3">
      {!showPresetForm ? (
        <button
          type="button"
          className={`${btnClass} w-full`}
          onClick={() => {
            setPresetName(defaultName);
            setPresetSaved(false);
            setShowPresetForm(true);
          }}
        >
          <BookmarkPlus className="w-3.5 h-3.5 text-[#7ea6ff]" />
          <span>将该节点存为可复用组件</span>
        </button>
      ) : (
        <form
          className="space-y-2 rounded-xl border border-[#242e42] bg-[#0e121a] p-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await onSavePreset(nodeId, presetName);
            setPresetSaved(ok);
          }}
        >
          <div className="flex items-center justify-between text-[11px] text-[#9aa4b4]">
            <span>存入「我的组件」库</span>
            <button
              type="button"
              onClick={() => setShowPresetForm(false)}
              className="text-[#6e7a8c] hover:text-[#e6e8ec] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <input
            required
            className={inputClass}
            value={presetName}
            placeholder="输入组件名称"
            onChange={(e) => {
              setPresetSaved(false);
              setPresetName(e.target.value);
            }}
          />
          <button type="submit" className={`${btnClass} w-full`}>
            {presetSaved ? (
              <>
                <Check className="w-3.5 h-3.5 text-[#34d399]" />
                <span>已存入我的组件</span>
              </>
            ) : (
              <span>确认存入组件库</span>
            )}
          </button>
        </form>
      )}
    </div>
  );
};
