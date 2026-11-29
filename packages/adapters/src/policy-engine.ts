import { lstatSync, realpathSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import type { NodeRole } from "@simflow/protocol";

export interface ToolPolicyContext {
  role: NodeRole;
  nodeId: string;
  executionId?: string;
  mode?: "plan" | "accept-edits" | "auto" | "refactor";
  worktreeRoot: string;
  runArtifactsDir: string;
  writeScope?: string[];
  trustedCommandPrefixes?: string[];
  hasValidWorktreeLease?: boolean;
}

export interface ToolPolicyCall {
  kind: "read_file" | "write_file" | "command" | "network" | "other";
  targetPath?: string;
  command?: string;
  predefinedReadOnlyDaemonOp?: boolean;
}

export type ToolPolicyVerdict =
  | { decision: "AUTO_ALLOW" }
  | { decision: "ASK_HUMAN"; reason: string }
  | { decision: "AUTO_DENY_WITH_FEEDBACK"; feedback: string };

/**
 * Symlink-safe path canonicalization (§3.1) preventing `../` or symlink escape.
 */
export function resolveSymlinkSafe(baseDir: string, targetPath: string): string {
  let current = isAbsolute(targetPath) ? targetPath : `${resolve(baseDir)}${sep}${targetPath}`;
  const missing: string[] = [];
  // lstat recognizes dangling links, whose unresolved destination cannot be approved.
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return resolve(realpathSync.native(current), ...missing);
}

function isInsideDir(realTarget: string, rootDir: string): boolean {
  const realRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
  const rel = relative(realRoot, realTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Deterministic Tool Permission Guard (§3.1).
 * Note: complements OS/sandbox read-only enforcement; never used as sole security boundary when CLI bypasses approvals.
 */
export function evaluateToolPolicy(ctx: ToolPolicyContext, call: ToolPolicyCall): ToolPolicyVerdict {
  // 1. Boundary check on any file path target
  let realTarget: string | undefined;
  if (call.targetPath) {
    try {
      realTarget = resolveSymlinkSafe(ctx.worktreeRoot, call.targetPath);
    } catch {
      return { decision: "AUTO_DENY_WITH_FEEDBACK", feedback: "无法确认该路径的实际位置。" };
    }
    const inWorktree = isInsideDir(realTarget, ctx.worktreeRoot);
    const inArtifacts = isInsideDir(realTarget, ctx.runArtifactsDir);
    if (!inWorktree && !inArtifacts) {
      return {
        decision: "AUTO_DENY_WITH_FEEDBACK",
        feedback: `访问路径越出工作树与运行工件目录范围 (${call.targetPath})。新增授权目录需通过显式项目配置变更后另行生效。`,
      };
    }
  }

  // 2. Role-specific enforcement
  if (ctx.role === "architect") {
    if (call.kind === "read_file") {
      return { decision: "AUTO_ALLOW" };
    }
    if (call.kind === "write_file") {
      const scopes = ctx.writeScope && ctx.writeScope.length > 0 ? ctx.writeScope : ["specs/**"];
      if (realTarget && isInsideDir(realTarget, ctx.runArtifactsDir)) {
        const relArtifact = relative(
          existsSync(ctx.runArtifactsDir) ? realpathSync(ctx.runArtifactsDir) : resolve(ctx.runArtifactsDir),
          realTarget
        );
        const matcher = picomatch(scopes);
        if (matcher(relArtifact)) {
          return { decision: "AUTO_ALLOW" };
        }
      }
      return {
        decision: "AUTO_DENY_WITH_FEEDBACK",
        feedback:
          "架构师节点对业务源码为只读。请将修改方案、数学推导与接口定义写入 specs/spec_v{k}.md（或结构化方案输出），由 AGY Neon 实现。",
      };
    }
    if (call.kind === "command") {
      if (call.predefinedReadOnlyDaemonOp) {
        return { decision: "AUTO_ALLOW" };
      }
      return {
        decision: "ASK_HUMAN",
        reason: `架构师节点请求执行终端命令（仅限只读角色权限内）：${call.command ?? ""}`,
      };
    }
    return { decision: "ASK_HUMAN", reason: "架构师节点请求执行非标准工具操作" };
  }

  if (ctx.role === "reviewer") {
    if (call.kind === "read_file") {
      return { decision: "AUTO_ALLOW" };
    }
    if (ctx.mode !== "refactor") {
      return {
        decision: "AUTO_DENY_WITH_FEEDBACK",
        feedback:
          "审查节点当前处于只读审查模式（plan），禁止修改源码或执行写入命令。请输出结构化审查意见（issues）交由主开发节点修正。",
      };
    }
    if (!ctx.hasValidWorktreeLease) {
      return {
        decision: "AUTO_DENY_WITH_FEEDBACK",
        feedback: "重构模式尚未持有有效的工作树写锁租约，暂停写入直至获得租约。",
      };
    }
    return { decision: "ASK_HUMAN", reason: `审查节点（重构模式）请求写入：${call.targetPath ?? call.command ?? ""}` };
  }

  if (ctx.role === "lead_dev") {
    if (call.kind === "read_file") {
      return { decision: "AUTO_ALLOW" };
    }
    if (call.kind === "write_file") {
      if (!ctx.hasValidWorktreeLease) {
        return {
          decision: "AUTO_DENY_WITH_FEEDBACK",
          feedback: "主开发节点当前未持有有效工作树写锁租约（fencing token 失效或等待中），禁止写入。",
        };
      }
      if (!realTarget || !isInsideDir(realTarget, ctx.worktreeRoot)) {
        return { decision: "AUTO_DENY_WITH_FEEDBACK", feedback: "开发节点的写入必须指向工作树内的明确路径。" };
      }
      if (ctx.mode === "accept-edits" || ctx.mode === "auto") {
        return { decision: "AUTO_ALLOW" };
      }
      return { decision: "ASK_HUMAN", reason: `主开发节点请求写入：${call.targetPath ?? ""}` };
    }
    if (call.kind === "command") {
      if (!ctx.hasValidWorktreeLease) {
        return { decision: "AUTO_DENY_WITH_FEEDBACK", feedback: "工作树写锁已失效。" };
      }
      const cmd = (call.command ?? "").trim();
      const trusted = ctx.trustedCommandPrefixes ?? [];
      if (ctx.mode === "auto" && trusted.some((prefix) => cmd.startsWith(prefix))) {
        return { decision: "AUTO_ALLOW" };
      }
      return { decision: "ASK_HUMAN", reason: `主开发节点请求运行命令：${cmd}` };
    }
  }

  return { decision: "ASK_HUMAN", reason: `需要人工审批操作：${call.kind}` };
}
