import { expect, it } from "vitest";
import type { WorkspaceDetails, WorkspaceTask } from "@simflow/protocol";
import { candidateNodeId, layoutSwarm } from "../apps/desktop/src/renderer/src/components/workspace/swarm-layout";
import { newWorkspaceTask } from "../packages/daemon/src/workspace-scheduler";
import { defaultWorkspaceTeam } from "../packages/daemon/src/workspace-prompts";

it("lays out dispatched agents by dependency depth and connects only real candidate and review inputs", () => {
  const members = defaultWorkspaceTeam().members;
  const task = (id: string, memberId: string, parentId: string | null, dependencies: string[] = []): WorkspaceTask => ({
    ...newWorkspaceTask("work", members.find(member => member.id === memberId)!, {
      title: id, deliverable: id, scope: [], interfaces: "shared", dependencies, acceptance: "pass",
    }, id, parentId), id, createdAt: 1,
  });
  const tasks = [task("owner", "lead", null), task("a", "developer", "owner"), task("b", "architect", "owner"),
    task("dependent", "developer", "owner", ["a","b"]), { ...task("review", "reviewer", "owner", ["dependent"]), reviewOf: "candidate-sha" }];
  const details: WorkspaceDetails = { tasks, workspace: { id: "work", projectId: "project", mode: "swarm", goal: "ship", status: "active",
    leadTaskId: "owner", targetBranch: "main", baseSha: "base", worktreePath: "/tmp/work", createdAt: 0, updatedAt: 0,
    requireReview: true, summary: null, mergeSha: null, candidate: { sha: "candidate-sha", leadSha: "lead-sha",
      workerCommits: { a: "a-sha", dependent: "d-sha" }, validation: "passed", validationCommand: "true", validationLog: null,
      validationSummary: "passed", worktreePath: null, reviewTaskId: "review", reviewRequired: true, error: null } } };
  const result = layoutSwarm(details);
  const p = (id: string) => result.positions.get(id)!;
  expect(p("owner").x).toBeLessThan(p("a").x);
  expect(p("a").x).toBe(p("b").x);
  expect(p("a").y).not.toBe(p("b").y);
  expect(p("dependent").x).toBeGreaterThan(p("a").x);
  expect(p("review").x).toBeGreaterThan(p("dependent").x);
  expect(p(candidateNodeId).x).toBeGreaterThan(p("review").x);
  expect(result.edges).toContainEqual({ source: "owner", target: "b", kind: "dispatch" });
  expect(result.edges).toContainEqual({ source: "a", target: "dependent", kind: "dependency" });
  expect(result.edges).toContainEqual({ source: "review", target: candidateNodeId, kind: "review" });
  expect(result.edges.filter(e => e.kind === "integration").map(e => e.source).sort()).toEqual(["a","dependent","owner"]);
  expect(layoutSwarm({ ...details, tasks: tasks.toReversed() })).toEqual(result);
  const initial = layoutSwarm({ tasks: tasks.slice(0,1), workspace: { ...details.workspace, candidate: null } });
  expect(initial.edges).toEqual([]);
});
