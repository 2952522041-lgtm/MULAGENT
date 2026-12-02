import { isAbsolute } from "node:path";
import { evaluateToolPolicy } from "@simflow/adapters";
import type { UnifiedAgentEvent, WorkspaceTask } from "@simflow/protocol";

type Request = Extract<UnifiedAgentEvent, { type: "approval_request" }>;

export function strictApproval(task: WorkspaceTask, event: Request): { allow?: boolean; key?: string; reason?: string } {
  const root = task.worktreePath;
  if (!root) return { allow: false, reason: "工作树尚未就绪" };
  const raw = (event.raw ?? {}) as Record<string, unknown>;
  const targets = [...(event.targetPaths ?? []), event.targetPath].filter((path): path is string => !!path);
  const cwd = typeof raw.cwd === "string" && isAbsolute(raw.cwd) ? raw.cwd : root;
  const paths = new Set([...targets.map(path => isAbsolute(path) ? path : cwd + "/" + path), raw.grantRoot, raw.cwd]
    .filter((path): path is string => typeof path === "string" && !!path));
  const kind = event.kind === "file_write" ? "write_file" : event.kind === "file_read" ? "read_file" : event.kind;
  for (const path of paths) {
    const verdict = evaluateToolPolicy({ role: "lead_dev", nodeId: task.id, mode: "plan", worktreeRoot: root,
      runArtifactsDir: root, hasValidWorktreeLease: true }, { kind, targetPath: path });
    if (verdict.decision === "AUTO_DENY_WITH_FEEDBACK") return { allow: false, reason: verdict.feedback };
  }
  if (raw.proposedExecpolicyAmendment || raw.additionalPermissions || raw.grantRoot || raw.networkApprovalContext || raw.proposedNetworkPolicyAmendments) return {};
  if (kind === "read_file" && (event.targetPath || event.targetPaths?.length)) return { allow: true };
  // Only exact commands with an explicit in-tree cwd qualify. ACP titles are display strings.
  if (kind === "command" && event.runtime === "codex" && typeof raw.cwd === "string" && isAbsolute(raw.cwd) && typeof raw.command === "string") {
    if (["pwd", "git status --short", "git rev-parse HEAD"].includes(raw.command)) return { allow: true };
    return { key: JSON.stringify([kind, raw.cwd, raw.command]) };
  }
  if (kind === "write_file" && targets.length && event.runtime === "codex") return { key: JSON.stringify([kind, [...paths].sort()]) };
  return {};
}
