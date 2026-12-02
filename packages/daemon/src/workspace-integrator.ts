import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ShellCheckRunner } from "@simflow/adapters";
import type { Workspace, WorkspaceCandidate, WorkspaceTask, WorkspaceTeam } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";

export async function createCandidate(workspace: Workspace, leadSha: string, workerCommits: Record<string, string>,
  validationCommand: string, requireReview: boolean, worktrees: WorktreeManager, signal: AbortSignal): Promise<WorkspaceCandidate> {
  const sha = await worktrees.combineCommits(workspace.worktreePath!, [
    workspace.baseSha!, leadSha, ...Object.values(workerCommits),
  ]);
  signal.throwIfAborted();
  const created = await worktrees.createCandidateFromSha({
    repoPath: workspace.worktreePath!, sourceRunId: `workspace-${workspace.id}`, targetSha: sha, candidateLabel: `candidate-${randomUUID()}`,
  });
  signal.throwIfAborted();
  return {
    sha, leadSha, workerCommits, worktreePath: created.worktreePath, validation: validationCommand ? "pending" : "skipped",
    validationCommand, validationLog: null, validationSummary: null,
    reviewTaskId: null, reviewRequired: requireReview, error: null,
  };
}

export async function validateCandidate(candidate: WorkspaceCandidate, team: WorkspaceTeam, artifacts: string,
  checks: ShellCheckRunner, worktrees: WorktreeManager, signal: AbortSignal): Promise<WorkspaceCandidate> {
  if (team.validationCommand) {
    try {
      const { check, logPath, diagnostics } = await checks.run({
        cwd: candidate.worktreePath!, command: team.validationCommand,
        outDir: join(artifacts, "validation", candidate.sha + "-" + randomUUID()),
        timeoutSeconds: team.validationTimeoutSeconds, signal,
      });
      candidate = { ...candidate, validation: check.passed ? "passed" : "failed", validationLog: logPath, validationSummary: [diagnostics, check.stdoutTail, check.stderrTail].filter(Boolean).join("\n"),
        error: check.passed ? null : [diagnostics, check.stderrTail, check.stdoutTail].filter(Boolean).join("\n") };
      if (check.passed) await worktrees.verifyValidationTree(candidate.worktreePath!, candidate.sha);
    } catch (error) {
      signal.throwIfAborted();
      candidate = { ...candidate, validation: "failed", validationSummary: "候选验证失败。", error: error instanceof Error ? error.message : String(error) };
    }
  } else {
    candidate = { ...candidate, validationSummary: "团队未设置统一验证命令。" };
  }
  return candidate;
}

export async function prepareReviewEvidence(task: WorkspaceTask, workspace: Workspace, artifacts: string, worktrees: WorktreeManager) {
  if (task.member.role !== "reviewer") return "";
  const variant = workspace.candidate?.reviewTaskId === task.id && workspace.candidate.sha === task.reviewOf ? workspace.candidate : null;
  const info = await worktrees.getStructuredDiff({
    worktreePath: workspace.worktreePath!, fromSha: workspace.baseSha!, toSha: task.inputSha!,
    includeAllFiles: true, maxBytes: 2_000_000,
  });
  const evidence = join(artifacts, "evidence");
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, "review.patch"), info.patch, { mode: 0o444, flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (variant?.validationLog) {
    const log = join(evidence, "validation.log");
    await copyFile(variant.validationLog, log, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await chmod(log, 0o444);
  }
  return [
    `tree/ 是 ${task.inputSha} 的只读快照。候选对比基线 ${workspace.baseSha}。`,
    `候选 diff evidence/review.patch${info.truncated ? "（内容已截断，请同时查看当前文件）" : ""}`,
    `变更文件 ${info.files.map(file => file.path).join("、").slice(0, 24_000) || "无"}`,
    variant ? `统一验证 ${variant.validation}，${variant.validationSummary ?? ""}。日志 ${variant.validationLog ? "evidence/validation.log" : "无"}` : "",
  ].filter(Boolean).join("\n");
}

export async function mergeCandidate(workspace: Workspace, expectedCandidateSha: string, repo: string, worktrees: WorktreeManager,
  confirmation?: { targetHeadSha: string; mode: "ff" | "three-way" }) {
  const preview = await worktrees.previewMerge({ repoPath: repo, targetSha: expectedCandidateSha });
  if (preview.targetBranch === workspace.targetBranch && preview.targetHeadSha === expectedCandidateSha) {
    return expectedCandidateSha;
  }
  const result = await worktrees.mergeToTarget({
    repoPath: repo, targetSha: expectedCandidateSha, expectedTargetBranch: workspace.targetBranch!,
    expectedTargetHeadSha: confirmation?.targetHeadSha ?? workspace.baseSha!, fastForwardOnly: confirmation?.mode !== "three-way",
  });
  return result.mergeCommitSha;
}
