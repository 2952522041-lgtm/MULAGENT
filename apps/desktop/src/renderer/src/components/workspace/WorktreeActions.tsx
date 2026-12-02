import { useState } from "react";
import { getBridge } from "../../store/app-state";

export function WorktreeActions({ workspaceId, taskId, path }: { workspaceId: string; taskId?: string; path: string }) {
  const [message, setMessage] = useState("");
  async function open(app: "code" | "cursor" | "terminal" | "copy") {
    try {
      if (app === "copy") { await navigator.clipboard.writeText(path); setMessage("路径已复制"); }
      else { await getBridge().openWorktree(workspaceId, taskId, app); setMessage(""); }
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }
  return <details><summary>打开工作树</summary>
    <code>{path}</code><div className="aw-inline">
      <button type="button" className="aw-button" onClick={() => void open("code")}>VS Code</button>
      <button type="button" className="aw-button" onClick={() => void open("cursor")}>Cursor</button>
      <button type="button" className="aw-button" onClick={() => void open("terminal")}>终端</button>
      <button type="button" className="aw-button" onClick={() => void open("copy")}>复制路径</button>
    </div>{message && <p role="status">{message}</p>}
  </details>;
}
