import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { SCHEMA_VERSION, SimFlowStore, getSchemaVersion } from "@simflow/db";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function legacyFile(version: number) {
  const dir = mkdtempSync(join(tmpdir(), "simflow-upgrade-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "projects.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL UNIQUE,
      conda_env TEXT, default_sim_config TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id));
    INSERT INTO projects VALUES ('p', '旧项目', '/repo/p', NULL, NULL, 1);
    INSERT INTO workflow_runs VALUES ('run', 'p');
  `);
  db.prepare("INSERT INTO schema_meta VALUES ('schema_version', ?)").run(String(version));
  return { path, db };
}

it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("upgrades older project data from v%i while retaining referenced workflow rows", version => {
  const legacy = legacyFile(version);
  legacy.db.close();
  const store = new SimFlowStore(legacy.path);
  cleanups.push(() => store.close());
  expect(getSchemaVersion(store.db)).toBe(SCHEMA_VERSION);
  expect(store.getProject("p")).toMatchObject({ id: "p", repo_path: "/repo/p" });
  expect(store.db.prepare("SELECT project_id FROM workflow_runs").pluck().get()).toBe("p");
  expect(store.db.pragma("foreign_key_check")).toEqual([]);
  const backup = new DatabaseSync(legacy.path + ".bak.v" + version, { readOnly: true });
  try {
    expect(backup.prepare("SELECT value FROM schema_meta").get()?.value).toBe(String(version));
    expect(backup.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'workspace_tasks'").get()?.n).toBe(0);
  } finally { backup.close(); }
});

it("migrates the complete v10 SQLite file, preserves sequence and retry IDs, and reopens without duplicating history", async () => {
  const { gunzipSync } = await import("node:zlib");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "simflow-v10-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "projects.db");
  // Golden database initialized with the full SCHEMA_VERSION 10 SQL at commit 3e1a035.
  writeFileSync(path, gunzipSync(readFileSync(new URL("../fixtures/legacy-v10.sqlite.gz", import.meta.url))));
  const old = new DatabaseSync(path);
  const saved = old.prepare("SELECT data FROM workspace_teams WHERE project_id = 'p'").get()!;
  const team = JSON.parse(String(saved.data));
  team.members.push({ ...team.members[0], id: "chat-ineligible", runtime: "cli:opencode", role: "developer", capability: "write" });
  old.prepare("UPDATE workspace_teams SET data = ? WHERE project_id = 'p'").run(JSON.stringify(team));
  old.close();
  const first = new SimFlowStore(path);
  let channelId: string;
  try {
    const channels = first.meetings.channels("p");
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ name: "默认讨论", memberIds: ["coordinator"], maxRounds: 3 });
    channelId = channels[0]!.id;
    expect(first.meetings.messages(channelId).map(m => [m.seq, m.kind])).toEqual([[1, "user"], [3, "agent"], [4, "handoff"]]);
    expect(first.meetings.request(channelId, "handoff-first")).toMatchObject({ channelId, workspaceMode: "swarm", workspaceId: "ws", time: 103 });
    const q = first.meetings.channels("q")[0]!;
    expect(q.memberIds).toContain("lead");
    expect(first.meetings.messages(q.id).map(m => m.seq)).toEqual([2]);
    expect(first.meetings.channels("r")).toEqual([]);
    expect(first.workspace.team("p")).not.toHaveProperty("evaluation");
    expect(first.workspace.team("p")).not.toHaveProperty("securityMode");
    expect(first.workspace.workspace("ws")?.mode).toBe("swarm");
    expect(first.db.pragma("foreign_key_check")).toEqual([]);
    expect(first.db.prepare("SELECT count(*) FROM project_meeting_messages").pluck().get()).toBe(4);
  } finally { first.close(); }
  // Reopen an already migrated v11 database with its original invalid membership.
  const previous = new DatabaseSync(path);
  previous.prepare("UPDATE schema_meta SET value='11' WHERE key='schema_version'").run();
  previous.prepare("UPDATE meeting_channels SET data=json_insert(data,'$.memberIds[#]',?) WHERE id=?").run("chat-ineligible", channelId);
  previous.close();
  const reopened = new SimFlowStore(path);
  cleanups.push(() => reopened.close());
  expect(getSchemaVersion(reopened.db)).toBe(SCHEMA_VERSION);
  expect(reopened.meetings.channels("p")).toMatchObject([{ id: channelId, memberIds: ["coordinator"] }]);
  expect(reopened.meetings.messages(channelId)).toHaveLength(3);
  const backup = new DatabaseSync(path + ".bak.v10", { readOnly: true });
  try { expect(backup.prepare("SELECT value FROM schema_meta").get()?.value).toBe("10"); }
  finally { backup.close(); }
});

it("initializes exactly the retained tables and enforces request uniqueness for source-less DMs", () => {
  const store = new SimFlowStore(":memory:");
  try {
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all())
      .toEqual(["meeting_channels", "meeting_dm_messages", "meeting_messages", "projects", "schema_meta", "team_presets",
        "workspace_entries", "workspace_tasks", "workspace_teams", "workspaces"]);
    const project = store.upsertProject({ name: "P", repoPath: "/p" });
    const scope = { projectId: project.id, memberId: "lead" };
    const text = { kind: "user" as const, author: "你", text: "hi" };
    store.meetings.appendDm(scope, text, "test");
    expect(() => store.meetings.appendDm(scope, text, "test")).toThrow(/UNIQUE/);
  } finally { store.close(); }
});
