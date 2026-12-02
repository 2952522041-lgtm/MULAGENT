import { useState } from "react";
import { FolderOpen, Terminal, Ellipsis } from "lucide-react";
import { getBridge } from "../../store/app-state";
import { errorText } from "../../store/useDaemonResource";

export function WorktreeActions({ workspaceId, taskId, path }: { workspaceId: string; taskId?: string; path: string }) {
  const [message, setMessage] = useState("");
  async function open(app: "code" | "cursor" | "terminal" | "directory" | "copy") {
    try {
      if (app === "copy") {
        await navigator.clipboard.writeText(path);
        setMessage("已复制工作树路径");
      } else {
        await getBridge().openWorktree(workspaceId, taskId, app);
        setMessage("");
      }
    } catch (error) {
      setMessage(errorText(error));
    }
  }
  return (
    <div className="sf-worktree">
      <div className="sf-actions">
        <button className="sf-icon" title={path} aria-label="打开工作树目录" onClick={() => void open("directory")}>
          <FolderOpen />
        </button>
        <button className="sf-icon" title="打开本地终端" aria-label="打开本地终端" onClick={() => void open("terminal")}>
          <Terminal />
        </button>
        <details>
          <summary className="sf-icon" aria-label="更多工作树操作">
            <Ellipsis />
          </summary>
          <div className="sf-small-menu">
            <code>{path}</code>
            {(["code", "cursor", "copy"] as const).map((app, i) => (
              <button key={app} onClick={() => void open(app)}>
                {["VS Code", "Cursor", "复制路径"][i]}
              </button>
            ))}
          </div>
        </details>
      </div>
      {message && <p role="status" className="sf-worktree-status">{message}</p>}
    </div>
  );
}
