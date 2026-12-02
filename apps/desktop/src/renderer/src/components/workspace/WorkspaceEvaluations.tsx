import { useEffect, useState } from "react";
import type { WorkspaceEval } from "@simflow/protocol";
import { WorkspaceDiff, ExportBranch } from "./WorkspaceDiff";
import { getBridge } from "../../store/app-state";

const status = { running: "执行中", completed: "已完成", failed: "失败", interrupted: "已中断" };
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

function EvaluationMedia({ row }: { row: WorkspaceEval }) {
  const [open, setOpen] = useState(false);
  const files = [...row.images, ...(row.videos ?? [])];
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>查看 {files.length} 个媒体产物</summary>
    {open && files.map((file, index) => {
      const url = `simflow-artifact://evaluation/${row.workspaceId}/${row.id}/${index}`;
      return <figure key={index}>{index < row.images.length ? <img src={url} alt={file}/> : <video controls preload="metadata" src={url}/>}
        <figcaption>{file}</figcaption></figure>;
    })}</details>;
}

function EvaluationSeries({ rows, readySha }: { rows: WorkspaceEval[]; readySha?: string }) {
  const [error, setError] = useState("");
  const { config } = rows[0]!;
  const done = rows.filter(row => row.status === "completed");
  const values = done.map(row => row.metrics[config.metric]!);
  const min = values.reduce((prev, value) => Math.min(prev, value), Infinity);
  const max = values.reduce((prev, value) => Math.max(prev, value), -Infinity);
  const best = config.direction === "minimize" ? min : max;
  const coords = values.map((value, index) => [8 + 320 * index / Math.max(1, values.length - 1),
    min === max ? 37 : 68 - 62 * (value - min) / (max - min)]);
  return <section>
    <h3>{config.metric} · {config.direction === "minimize" ? "越小越好" : "越大越好"}</h3>
    <code>{config.command}</code>{rows[0]?.condaEnv && <p>Conda 环境 · {rows[0].condaEnv}</p>}
    {done.length > 0 && <p>最佳 {best} · <button className="aw-link" onClick={() => document.getElementById("eval-" + done[values.indexOf(best)]!.id)?.scrollIntoView({ block: "center" })}>{done[values.indexOf(best)]!.sha.slice(0, 12)} · 查看该轮</button></p>}
    {values.length > 1 && <svg viewBox="0 0 336 76" width="336" role="img" aria-label={config.metric + " 按完成轮次的趋势：" + values.join("，")}>
      <polyline points={coords.map(point => point.join(",")).join(" ")} fill="none" stroke="currentColor" strokeWidth="2" />
      {coords.map(([x, y], i) => <circle key={done[i]!.id} cx={x} cy={y} r="3" fill="currentColor"><title>{values[i]} · {done[i]!.sha.slice(0, 12)}</title></circle>)}
    </svg>}
    <table className="aw-table"><thead><tr><th>开始时间</th><th>候选提交</th><th>状态</th><th>指标与产物</th></tr></thead>
      <tbody>{rows.slice().reverse().map(row => <tr id={"eval-" + row.id} key={row.id}>
        <td>{date.format(row.startedAt)}</td><td><code title={row.sha}>{row.sha.slice(0, 12)}</code>{readySha === row.sha && <small>当前合入候选</small>}</td><td>{status[row.status]}</td>
        <td>{Object.entries(row.metrics).map(([name, value]) => <div key={name}>{name} <strong>{value}</strong></div>)}
          {row.error && <pre>{row.error}</pre>}{(row.images.length > 0 || !!row.videos?.length) && <EvaluationMedia row={row} />}
          <WorkspaceDiff workspaceId={row.workspaceId} expectedSha={row.sha} evalId={row.id} />
          <ExportBranch workspaceId={row.workspaceId} sha={row.sha} evalId={row.id} />
          {row.candidate && row.status === "completed" && readySha && readySha !== row.sha &&
            <button className="aw-button" onClick={() => void getBridge().rpc("workspace/selectEvaluation", { workspaceId: row.workspaceId,
              evalId: row.id, expectedCandidateSha: readySha }).then(() => setError(""), err => setError(String(err)))}>设为合入候选</button>}</td>
      </tr>)}</tbody></table>
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function WorkspaceEvaluations({ workspaceId, readySha }: { workspaceId: string; readySha?: string }) {
  const [rows, setRows] = useState<WorkspaceEval[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const bridge = getBridge();
    let active = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      const request = ++revision;
      try {
        const items = await bridge.rpc("workspace/evaluations", { workspaceId });
        if (active && request === revision) { setRows(items); setError(""); }
      } catch (reason) { if (active && request === revision) setError(String(reason)); }
    }
    void refresh();
    const unsubscribe = bridge.onEvent(event => {
      if (event.type !== "daemon_reconnected" && !(event.type === "workspace_changed" && event.workspaceId === workspaceId)) return;
      if (!timer) timer = setTimeout(() => { timer = undefined; void refresh(); }, 150);
    });
    return () => { active = false; clearTimeout(timer); unsubscribe(); };
  }, [workspaceId]);
  const series = new Map<string, WorkspaceEval[]>();
  for (const row of rows ?? []) {
    const key = JSON.stringify([row.config.metric, row.config.command, row.config.direction, row.condaEnv]);
    const group = series.get(key);
    if (group) group.push(row); else series.set(key, [row]);
  }
  return <div className="aw-table-wrap aw-experiments">
    {error && <p role="alert">{error}</p>}
    {!error && !rows && <p>正在读取评测记录…</p>}
    {rows?.length === 0 && <p>暂无评测。集成候选后，Lead 可调用 run_eval 运行项目评测。</p>}
    {[...series].map(([key, group]) => <EvaluationSeries key={key} rows={group} readySha={readySha} />)}
  </div>;
}
