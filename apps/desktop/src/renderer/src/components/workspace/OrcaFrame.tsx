import { useEffect, useState, type ReactNode } from "react";
import { PanelRightClose, PanelRightOpen } from "lucide-react";
import type { WorkspaceMember, WorkspaceTask } from "@simflow/protocol";
import { ResizableSplit, type SplitPaneSpec } from "../ResizableSplit";

export const taskLabels: Record<WorkspaceTask["status"], string> = {
  queued: "已排队",
  running: "执行中",
  waiting_tasks: "等待子任务",
  waiting_user: "等用户答复",
  validating: "验证中",
  succeeded: "已交付",
  failed: "执行失败",
  interrupted: "执行中断",
  stopping: "正在停止",
  cancelled: "已停止",
  blocked: "依赖受阻",
};

export function Avatar({ member }: { member: Pick<WorkspaceMember, "role" | "name"> }) {
  return (
    <span aria-hidden="true" className="sf-avatar" data-role={member.role}>
      {Array.from(member.name.trim())[0]?.toUpperCase()}
    </span>
  );
}
export function Status({ task }: { task: WorkspaceTask }) {
  return (
    <span className="sf-status" data-status={task.status}>
      <i />
      {taskLabels[task.status]}
    </span>
  );
}
export function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
}
export function Elapsed({ task }: { task: WorkspaceTask }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!task.activeSince) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.activeSince]);
  return (
    <span className="sf-elapsed" title="活动耗时">
      {duration(task.activeMs + (task.activeSince ? Math.max(0, now - task.activeSince) : 0))}
    </span>
  );
}

// Handoffs preserve the full source discussion after the explicit execution goal.
export function GoalText({ text }: { text: string }) {
  const source = /\n\n(群聊「[^\n]+」最近讨论|成员 1v1 讨论)\n/.exec(text);
  if (!source) return <div className="aw-line-text">{text}</div>;
  return (
    <>
      <div className="aw-line-text">{text.slice(0, source.index)}</div>
      <details className="sf-goal-context">
        <summary>{source[1]}</summary>
        <div>{text.slice(source.index + source[0].length)}</div>
      </details>
    </>
  );
}

export function OrcaFrame({
  title,
  actions,
  children,
  inspector,
  reveal,
}: {
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  inspector: ReactNode;
  reveal?: number;
}) {
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal]);
  return (
    <section className="sf-orca" aria-label="Agent 对话与审阅">
      <header className="sf-pane-head">
        <div className="sf-pane-title">{title}</div>
        <div className="sf-actions">
          {actions}
          <button
            className="sf-icon"
            title={expanded ? "收起检查面板" : "展开检查面板"}
            aria-label={expanded ? "收起检查面板" : "展开检查面板"}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <PanelRightClose /> : <PanelRightOpen />}
          </button>
        </div>
      </header>
      <div className="sf-pane-body">
        <ResizableSplit
          orientation="horizontal"
          storageKey="simflow:orca-v1"
          panes={[
            { id: "orca-conversation", defaultSize: 57, minSize: 26, maxSize: 80, content: children },
            ...(expanded
              ? [
                  {
                    id: "orca-inspector",
                    defaultSize: 43,
                    minSize: 20,
                    maxSize: 74,
                    content: (
                      <aside className="sf-inspector" aria-label="检查面板">
                        {inspector}
                      </aside>
                    ),
                  } satisfies SplitPaneSpec,
                ]
              : []),
          ]}
        />
      </div>
    </section>
  );
}
