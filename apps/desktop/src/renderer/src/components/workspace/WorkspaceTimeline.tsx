import { useEffect, useState } from "react";
import type { RpcResult, WorkspaceTask } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";

type Turns = RpcResult<"workspace/timeline">;
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function tokens(values: Array<number | null>) {
  const known = values.filter((n): n is number => n !== null);
  if (!known.length) return "—";
  const count = known.reduce((sum, n) => sum + n, 0).toLocaleString();
  return known.length === values.length ? count : `${count}（${known.length}/${values.length} 轮已上报）`;
}

export function WorkspaceTimeline({ workspaceId, tasks, onOpen }: {
  workspaceId: string; tasks: WorkspaceTask[]; onOpen: (id: string) => void;
}) {
  const [turns, setTurns] = useState<Turns>();
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  // Accepting or finishing a turn changes the task state. Text deltas do not require a new query.
  const revision = JSON.stringify(tasks.map(t => [t.id, t.turnId, t.status, t.activeSince]));
  useEffect(() => {
    let current = true;
    void getBridge().rpc("workspace/timeline", { workspaceId }).then(rows => {
      if (current) { setError(""); setTurns(rows); setNow(Date.now()); }
    }, reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [workspaceId, revision]);
  const active = turns?.some(turn => turn.endedAt === null);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (error) return <p role="alert">{error}</p>;
  if (!turns) return <p role="status">正在读取时间线…</p>;
  const first = tasks.reduce((start, task) => Math.min(start, task.createdAt), turns[0]?.startedAt ?? now);
  const last = turns.reduce((end, turn) => Math.max(end, turn.endedAt ?? now), first);
  const span = Math.max(1, last - first);
  const grouped = new Map<string, Turns>();
  for (const turn of turns) {
    const list = grouped.get(turn.taskId);
    if (list) list.push(turn);
    else grouped.set(turn.taskId, [turn]);
  }
  return <div className="aw-table-wrap">
    <p>已记录 {turns.length} 轮 · {clock.format(first)} 至 {clock.format(last)}</p>
    <table className="aw-table"><thead><tr>
      <th>任务</th><th>排队与执行</th><th>Turn</th><th>输入 Token</th><th>输出 Token</th>
    </tr></thead><tbody>{tasks.map(task => {
      const rows = grouped.get(task.id) ?? [];
      const start = rows[0]?.startedAt;
      const waiting = Math.max(0, (start ?? (task.status === "queued" ? now : task.createdAt)) - task.createdAt);
      return <tr key={task.id}><td><button onClick={() => onOpen(task.id)}>{task.brief.title}</button></td>
        <td><div className="aw-time-track">
          {rows.map((turn, index) => <span key={turn.turnId} data-running={turn.endedAt === null}
            title={`第 ${index + 1} 轮 · ${clock.format(turn.startedAt)} 至 ${turn.endedAt === null ? "执行中" : clock.format(turn.endedAt)}`}
            style={{ left: `${100 * (turn.startedAt - first) / span}%`, width: `${100 * ((turn.endedAt ?? now) - turn.startedAt) / span}%` }} />)}
        </div><small>{start ? `首轮等待 ${(waiting / 1000).toFixed(1)} 秒` : task.status === "queued" ? "排队中" : "暂无回合记录"}</small></td>
        <td>{rows.length}</td><td>{tokens(rows.map(row => row.inputTokens))}</td><td>{tokens(rows.map(row => row.outputTokens))}</td>
      </tr>;
    })}</tbody></table>
  </div>;
}
