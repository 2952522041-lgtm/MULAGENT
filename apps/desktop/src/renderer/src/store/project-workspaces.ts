import { useEffect, useState } from "react";
import type { Workspace } from "@simflow/protocol";
import { getBridge } from "./app-state";

export const workspaceStatusLabels: Record<Workspace["status"], string> = {
  active: "进行中", ready: "可合入", finished: "已完成", failed: "执行失败", interrupted: "执行中断", cancelled: "已停止", merged: "已合入",
};

export function workspaceTitle(workspace: Workspace): string {
  return workspace.goal.split("\n", 1)[0]!;
}

export function useProjectWorkspaces(projectIds: string[]) {
  const signature = JSON.stringify(projectIds);
  const [items, setItems] = useState<Record<string, Workspace[]>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});

  function remember(workspace: Workspace) {
    setItems(current => ({
      ...current,
      [workspace.projectId]: [workspace, ...(current[workspace.projectId] ?? []).filter(item => item.id !== workspace.id)],
    }));
  }

  useEffect(() => {
    const ids = JSON.parse(signature) as string[];
    if (!ids.length) return;
    const projects = new Set(ids);
    let active = true;
    const pending = new Set<string>();
    const versions = new Map<string, number>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bridge = getBridge();

    async function refresh(projectId: string) {
      const revision = (versions.get(projectId) ?? 0) + 1;
      versions.set(projectId, revision);
      try {
        const workspaces = await bridge.rpc("workspace/list", { projectId });
        if (!active || versions.get(projectId) !== revision) return;
        setItems(current => ({ ...current, [projectId]: workspaces }));
        setErrors(current => current[projectId] ? { ...current, [projectId]: undefined } : current);
      } catch (error) {
        if (!active || versions.get(projectId) !== revision) return;
        setErrors(current => ({ ...current, [projectId]: error instanceof Error ? error.message : String(error) }));
      }
    }

    for (const id of ids) void refresh(id);
    const unsubscribe = bridge.onEvent(event => {
      if (event.type === "daemon_reconnected") {
        for (const id of ids) pending.add(id);
      } else if (event.type === "workspace_changed" && typeof event.projectId === "string" && projects.has(event.projectId)) {
        pending.add(event.projectId);
      }
      if (pending.size && !timer) timer = setTimeout(() => {
        timer = undefined;
        for (const id of pending) void refresh(id);
        pending.clear();
      }, 120);
    });
    return () => {
      active = false;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [signature]);

  function clearError(projectId: string) {
    setErrors(current => ({ ...current, [projectId]: undefined }));
  }
  return { items, errors, remember, clearError };
}
