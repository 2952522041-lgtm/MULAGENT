import { useEffect, useRef, useState } from "react";
import { Activity, RefreshCw, X } from "lucide-react";
import type { RpcResult } from "@simflow/protocol";
import { getBridge } from "../store/app-state";

export function EnvironmentDoctor({ sidebar, compact }: { sidebar?: boolean; compact?: boolean } = {}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<RpcResult<"system/doctor">>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    void getBridge().rpc("system/doctor", {}).then(
      data => { if (active) setResult(data); },
      failure => { if (active) setError(String(failure)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, revision]);

  const status = error || result?.configError
    ? "error"
    : result && (!result.gitMergeTree || !result.agents.some(agent => agent.runnable))
      ? "warning"
      : result
        ? "ok"
        : "unknown";

  const triggerClass = compact
    ? "sf-icon doctor-trigger"
    : sidebar
      ? "sf-util-btn doctor-trigger"
      : "aw-button doctor-trigger";

  return (
    <>
      <button
        type="button"
        className={triggerClass}
        data-status={status}
        aria-label="环境体检"
        title="环境体检"
        onClick={() => { dialog.current?.showModal(); setOpen(true); }}
      >
        <Activity size={14} />
        {!compact && <span>环境体检</span>}
      </button>
      <dialog
        ref={dialog}
        className="sf-modal sf-wide"
        aria-labelledby="doctor-title"
        onClose={() => setOpen(false)}
      >
        <div className="sf-modal-title">
          <h2 id="doctor-title">环境体检</h2>
          <button type="button" className="sf-icon" aria-label="关闭弹窗" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        <div className="sf-doctor-body">
          {loading && <p role="status" className="sf-muted">正在检查本机运行环境与 Agent CLI…</p>}
          {error && <p role="alert" className="aw-error">{error}</p>}
          {result && (
            <>
              <div className="sf-doctor-grid">
                <div className="sf-doctor-card">
                  <div className="sf-doctor-card-main">
                    <strong>Node.js {result.nodeVersion}</strong>
                    <code title={result.nodePath}>{result.nodePath}</code>
                  </div>
                  <div className="sf-doctor-badges">
                    <span className="sf-pill" data-tone="ok">就绪</span>
                  </div>
                </div>
                <div className="sf-doctor-card">
                  <div className="sf-doctor-card-main">
                    <strong>{result.gitVersion || "未找到 Git"}</strong>
                    <code>{result.gitMergeTree ? "支持三方合并预检 (git merge-tree)" : "合并预检需要 Git 2.38+"}</code>
                  </div>
                  <div className="sf-doctor-badges">
                    <span className="sf-pill" data-tone={result.gitMergeTree ? "ok" : "warn"}>
                      {result.gitMergeTree ? "支持预检" : "版本过旧"}
                    </span>
                  </div>
                </div>
              </div>

              <h3 className="sf-doctor-section-title">Agent CLI</h3>
              {result.configError && <p role="alert" className="aw-error">{result.configError}</p>}
              {!result.agents.length && <p className="sf-muted">未发现 Agent CLI</p>}
              <div className="sf-doctor-grid">
                {result.agents.map(agent => (
                  <div className="sf-doctor-card" key={agent.runtime}>
                    <div className="sf-doctor-card-main">
                      <strong>{agent.label}</strong>
                      <code title={agent.path || "未配置路径"}>{agent.path || "未找到可执行文件"}</code>
                    </div>
                    <div className="sf-doctor-badges">
                      <span className="sf-pill" data-tone={agent.runnable ? "ok" : "warn"}>
                        {agent.runnable ? "可执行" : "需要配置"}
                      </span>
                      <span
                        className="sf-pill"
                        data-tone={agent.loginStatus === "authenticated" ? "ok" : agent.loginStatus === "unauthenticated" ? "warn" : undefined}
                      >
                        {agent.loginStatus === "authenticated" ? "已登录" : agent.loginStatus === "unauthenticated" ? "需登录" : "登录未知"}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
        <div className="sf-modal-footer">
          <button type="button" className="aw-button" disabled={loading} onClick={() => setRevision(value => value + 1)}>
            <RefreshCw size={13} />
            重新检查
          </button>
          <button type="button" className="aw-button aw-primary" onClick={() => dialog.current?.close()}>
            关闭
          </button>
        </div>
      </dialog>
    </>
  );
}
