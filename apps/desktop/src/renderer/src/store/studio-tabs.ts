import type { MeetingChannel, Workspace, WorkspaceMember, WorkspaceTask } from "@simflow/protocol";
import { workspaceTitle } from "./project-workspaces";

export type WorkspacePage = "graph" | "tasks" | "diff" | "agent";
export type StudioTab =
  | { kind: "channel"; channelId: string; title: string }
  | { kind: "dm"; channelId?: string; memberId: string; title: string }
  | { kind: WorkspacePage; workspaceId: string; taskId?: string; title: string }
  | { kind: "team"; title: string };

export function tabId(tab: StudioTab) {
  if (tab.kind === "channel") return "channel/" + tab.channelId;
  if (tab.kind === "dm") return JSON.stringify(["dm", tab.channelId, tab.memberId]);
  if (tab.kind === "team") return "team";
  return JSON.stringify([tab.kind, tab.workspaceId, tab.taskId]);
}
export function channelTab(channel: MeetingChannel): StudioTab {
  return { kind: "channel", channelId: channel.id, title: channel.name };
}
export function dmTab(member: WorkspaceMember, channelId?: string): StudioTab {
  return { kind: "dm", memberId: member.id, channelId, title: member.name + " · 私聊" };
}
export function workspaceTab(workspace: Workspace, page?: WorkspacePage, task?: WorkspaceTask): StudioTab {
  const kind = page ?? (workspace.mode === "solo" ? "agent" : "graph");
  const title = workspaceTitle(workspace);
  if (kind === "agent")
    return {
      kind,
      workspaceId: workspace.id,
      taskId: task?.id ?? workspace.leadTaskId,
      title:
        task && (task.id !== workspace.leadTaskId || workspace.mode === "swarm")
          ? task.member.name + " · " + task.brief.title
          : title,
    };
  return {
    kind,
    workspaceId: workspace.id,
    title: (kind === "tasks" ? "任务列表 · " : kind === "diff" ? "代码差异 · " : "") + title,
  };
}
