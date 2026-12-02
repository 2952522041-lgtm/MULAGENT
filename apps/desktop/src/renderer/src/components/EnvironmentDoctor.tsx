import { useEffect, useRef, useState } from "react";
import type { RpcResult } from "@simflow/protocol";
import { getBridge } from "../store/app-state";

export function EnvironmentDoctor() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [env, setEnv] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<RpcResult<"system/doctor">>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    void getBridge().rpc("system/doctor", { condaEnv: env || undefined }).then(
      data => { if (active) setResult(data); },
      failure => { if (active) setError(String(failure)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, env, revision]);
  return <>
    <button type="button" className="aw-button" onClick={() => { dialog.current?.showModal(); setOpen(true); }}>环境体检</button>
    <dialog ref={dialog} aria-labelledby="doctor-title" onClose={() => setOpen(false)}
      className="m-auto rounded-lg p-5 space-y-3 bg-[#161c27] text-slate-200 backdrop:bg-black/60 max-h-[80vh] overflow-auto">
      <h2 id="doctor-title">环境体检</h2>
      {loading && <p role="status">正在检查本机环境…</p>}
      {error && <p role="alert">{error}</p>}
      {result && <div className="space-y-2 text-sm">
        <p>Node.js {result.nodeVersion} · <code>{result.nodePath}</code></p>
        <p>{result.gitVersion || "未找到 Git"} · {result.gitMergeTree ? "支持三方合并预检" : "合并预检需要 Git 2.38+"}</p>
        <p>Conda · {result.conda.condaBin ?? "未发现"}</p>
        <label>MuJoCo 环境 <select value={env} onChange={event => setEnv(event.target.value)}>
          <option value="">系统 Python</option>
          {result.conda.envs.map(item => <option key={item.path} value={item.name}>{item.name}</option>)}
        </select></label>
        {!loading && !error && <p>离屏渲染 · {result.gl === "none" ? "未检测到可用后端" : result.gl}</p>}
        <h3>Agent CLI</h3>
        {result.configError && <p role="alert">{result.configError}</p>}
        {!result.agents.length && <p>未发现 Agent CLI</p>}
        {result.agents.map(agent => <p key={agent.runtime}>{agent.label} · {agent.runnable ? "已找到可执行文件" : "需要配置"} · <code>{agent.path}</code></p>)}
      </div>}
      <button type="button" className="aw-button" disabled={loading} onClick={() => setRevision(value => value + 1)}>重新检查</button>
      <button type="button" className="aw-button" onClick={() => dialog.current?.close()}>关闭</button>
    </dialog>
  </>;
}
