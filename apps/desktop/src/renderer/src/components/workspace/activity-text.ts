import { WorkspaceActionSchema, type WorkspaceAction, type WorkspaceEntry } from "@simflow/protocol";

const toolNames: Record<string, string> = {
  commandexecution: "执行命令", exec_command: "执行命令", bash: "执行命令",
  read: "读取文件", read_file: "读取文件", write: "写入文件", edit: "编辑文件",
  filechange: "修改文件", websearch: "搜索网页", grep: "搜索内容", glob: "查找文件",
};
export function toolLabel(name: string) {
  return toolNames[name.toLowerCase()] ?? name;
}
export const shortCommits = (text: string) => text.replace(/\b(?:[a-f\d]{64}|[a-f\d]{40})\b/gi, sha => sha.slice(0, 7));

function actionSummary(action: WorkspaceAction): string {
  switch (action.action) {
    case "report": return action.report.summary;
    case "ask": return action.question;
    case "dispatch": return "派发任务 · " + action.task.title;
    case "message": return action.content;
    case "finish": return action.summary;
    case "integrate": return "集成候选";
    case "wait": return "等待任务回报";
    case "status": return "查询任务状态";
    case "cancel_task": return "撤回子任务";
  }
}

export function activityText(entry: Pick<WorkspaceEntry, "text" | "tool">): string {
  const text = entry.text.trim();
  const tool = /^\$\s+(\S+)\s*(.*)$/s.exec(text);
  if (tool) {
    const label = toolLabel(tool[1]!);
    try {
      const args = JSON.parse(tool[2]!);
      const detail = args?.command ?? args?.cmd ?? args?.path ?? args?.file_path;
      return typeof detail === "string" ? shortCommits(label + " · " + detail) : label;
    } catch { return label; }
  }
  const tail = /(?:^|\n)(?:```(?:json)?\s*\n)?(\{[\s\S]*\})\s*(?:\n```)?$/i.exec(text);
  if (tail) {
    try {
      const action = WorkspaceActionSchema.safeParse(JSON.parse(tail[1]!));
      if (action.success) return shortCommits(actionSummary(action.data));
    } catch { /* A partial action can arrive in streaming output. */ }
  }
  if (/^(?:```(?:json)?\s*)?\{\s*"action"/.test(text)) return "正在处理任务动作";
  return shortCommits(text);
}
