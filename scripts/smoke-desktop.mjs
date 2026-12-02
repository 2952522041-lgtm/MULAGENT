// Run against the production bundle, with an isolated profile, database and Git repository.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = join(root, "apps/desktop");
const electron = createRequire(join(desktop, "package.json"))("electron");
const directory = await mkdtemp(join(tmpdir(), "simflow-electron-"));
const repo = join(directory, "repo");
const bin = join(directory, "bin");
const checks = [];
let child, ws, exited;
let logs = "";
async function until(label, action, timeout = 18000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw Error(`Electron exited (${child.exitCode})`);
    try { const value = await action(); if (value) return value; }
    catch (error) { last = error; }
    await delay(90);
  }
  throw Error(`Timed out: ${label}. ${last?.message || ""}`);
}
function pass(name) { checks.push(name); console.log("PASS", name); }

async function launch() {
  await mkdir(repo); await mkdir(bin);
  await copyFile(join(root, "tests/fixtures/desktop-agent.mjs"), join(bin, "codex"));
  await chmod(join(bin, "codex"), 0o755);
  await writeFile(join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Smoke");
  git("config", "user.email", "smoke@localhost");
  await writeFile(join(repo, "README.md"), "# Fixture\n");
  git("add", "README.md"); git("-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address(); await new Promise(resolve => server.close(resolve));
  const env = { ...process.env, SIMFLOW_DATA_DIR: join(directory, "data"),
    SIMFLOW_NODE_PATH: process.execPath, PATH: bin + delimiter + process.env.PATH,
    SIMFLOW_AGENT_CLI_CONFIG: join(directory, "agent-clis.json") };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  child = spawn(electron, ["--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(directory, "profile")}`, desktop], { env, stdio: ["ignore", "ignore", "pipe"] });
  exited = once(child, "exit");
  child.stderr.on("data", chunk => { logs = (logs + chunk).slice(-9000); });
  const page = await until("desktop renderer", async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find(page => page.type === "page" && page.url.startsWith("file:"));
  });
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, "open");
}

let sequence = 0;
const requests = new Map();
function cdp(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { requests.delete(id); reject(Error("CDP timeout: " + method)); }, 12000);
    requests.set(id, frame => {
      clearTimeout(timer);
      if (frame.error) reject(Error(frame.error.message)); else resolve(frame.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result.value;
}
const rpc = (method, params = {}) => evaluate(`window.simflow.rpc(${JSON.stringify(method)},${JSON.stringify(params)})`);
const state = id => rpc("workspace/state", { workspaceId: id });
const text = () => evaluate("document.body.innerText");
async function clickTarget(label, expression) {
  const point = await until(label, () => evaluate(`(() => {
    const el = ${expression};
    if (!el || el.disabled || !el.getClientRects().length) return;
    const center = () => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (el.contains(document.elementFromPoint(x, y))) return { x, y };
    };
    const point = center();
    if (point) return point;
    el.scrollIntoView({block: "nearest", inline: "nearest"});
    return center();
  })()`));
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}
function click(selector) {
  return clickTarget(selector, `[...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(el => el.getClientRects().length && !el.disabled)`);
}
function button(label) {
  return clickTarget(label, `[...document.querySelectorAll("button")].find(el => el.getClientRects().length && !el.disabled &&
    [el.textContent.trim(), el.getAttribute("aria-label"), el.title].includes(${JSON.stringify(label)}))`);
}
async function fill(selector, value) {
  await click(selector);
  await evaluate("document.activeElement.select()");
  await cdp("Input.insertText", { text: value });
}
async function snapshot(name) {
  if (!process.env.SIMFLOW_SMOKE_SCREENSHOTS) return;
  const path = resolve(process.env.SIMFLOW_SMOKE_SCREENSHOTS);
  await mkdir(path, { recursive: true });
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  await writeFile(join(path, name + ".png"), Buffer.from(data, "base64"));
}

async function test() {
  await launch();
  ws.addEventListener("message", event => {
    const frame = JSON.parse(event.data);
    const resolve = requests.get(frame.id);
    if (resolve) { requests.delete(frame.id); resolve(frame); }
  });
  await until("preload IPC connected", () => rpc("projects/list"));
  await until("project shell subscribed", () => evaluate('!!document.querySelector(`[role="tablist"]`)'));
  const project = await rpc("projects/upsert", { name: "示例仓库", repoPath: repo });
  // Project creation broadcasts to the renderer just as it does for another local client.
  await until("project visible", async () => (await text()).includes("示例仓库"));
  assert(!(await text()).includes("工作流画布"));
  pass("Production Electron renderer, preload and daemon connected");
  await scenario(project.id);
}

async function scenario(projectId) {
  await button("添加标签页");
  await until("launcher groups rendered", async () => {
    const body = await text();
    return body.includes("新建 Swarm 多人协作任务") && body.includes("新建 Solo 单 Agent 直做");
  });
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const team = await rpc("workspace/team", { projectId });
  assert(team.members.some(member => member.role === "lead"));
  await rpc("workspace/saveTeam", { projectId, team: { ...team, validationCommand: "test -s example.txt" } });
  // A second channel catches accidental routing by project instead of by channel.
  for (const name of ["实现讨论", "交付评审"]) {
    await button("新建群聊频道");
    await fill('input[aria-label="频道名称"]', name);
    await button("创建频道");
    await until("channel saved", async () => (await rpc("meeting/channels", { projectId })).some(c => c.name === name));
  }
  const channels = await rpc("meeting/channels", { projectId });
  const channel = channels.find(c => c.name === "交付评审");
  await rpc("meeting/updateChannel", { channelId: channel.id, memberIds: ["lead", "architect", "developer"], maxRounds: 2 });
  await click(`[data-channel-id="${channel.id}"]`);
  await fill('textarea[aria-label="群聊消息"]', "@");
  await until("mention completion", () => evaluate(`!!document.querySelector('[role="listbox"][aria-label="提及成员"]')`));
  await fill('textarea[aria-label="群聊消息"]', "@all 请讨论 README 示例");
  await button("发送讨论");
  const result = await until("Lead summary", async () => {
    const s = await rpc("meeting/state", { channelId: channel.id });
    return !s.running && s.messages.some(m => m.role === "lead") && s;
  });
  assert.deepEqual(result.messages.filter(m => m.round === 2).map(m => m.role), ["developer", "lead"]);
  assert.equal((await rpc("meeting/state", { channelId: channels.find(c => c.name === "实现讨论").id })).messages.length, 0);
  await until("summary rendered", async () => (await text()).includes("先验证 README"));
  assert(await evaluate('!!document.querySelector(".mc-message[data-conclusion=true]")'));
  await snapshot("channel");
  pass("Create two channels, @all roundtable, targeted second round and Lead summary");

  await click('button[data-member-id="architect"]');
  await fill('textarea[aria-label="私聊消息"]', "请单独复核 README 示例");
  await button("发送私聊");
  const scope = { projectId, channelId: channel.id, memberId: "architect" };
  await until("DM reply", async () => (await rpc("meeting/dmState", scope)).messages.some(m => m.kind === "agent"));
  await button("将结论同步回群聊");
  await fill('textarea[aria-label="同步摘要"]', "确认保留原文并补充示例");
  await button("确认同步");
  const synced = await until("source attribution in group", async () =>
    (await rpc("meeting/state", { channelId: channel.id })).messages.find(m => m.kind === "system" && m.text.includes("确认保留原文")));
  assert(synced.text.includes("架构师"));
  pass("Open a private member chat and sync its edited conclusion back to the source");

  async function handoff(mode, goal) {
    await button(mode === "solo" ? "转给单个 Agent 执行" : "交给 Swarm 执行");
    await fill('textarea[aria-label="执行目标"]', goal);
    await button("确认转交");
    return until(mode + " handoff", async () =>
      (await rpc("workspace/list", { projectId })).find(w => w.mode === mode && w.goal.startsWith(goal)));
  }
  const solo = await handoff("solo", "提供示例值");
  const singleScope = { workspaceId: solo.id, taskId: solo.leadTaskId };
  await until("Solo waiting for review", async () => (await state(solo.id)).tasks[0].status === "waiting_user");
  const patch = await rpc("workspace/taskLiveDiff", singleScope);
  assert(patch.patch.includes("+示例值 12"));
  const filename = "example.txt";
  const lineButton = `button[aria-label="评论 ${filename} 第 1 行"]`;
  if (!await evaluate(`!!document.querySelector(${JSON.stringify(lineButton)})`)) {
    await clickTarget("live diff file", `[...document.querySelectorAll("button")]
      .find(b => b.getClientRects().length && b.textContent.includes("example.txt"))`);
  }
  await click(lineButton);
  await fill('textarea[aria-label="行内评论"]', "请补充单位");
  await button("发送行内评论");
  const history = await until("inline delivery and reply", async () => {
    const entries = await rpc("workspace/history", singleScope);
    return entries.some(e => e.kind === "agent" && e.text.includes("已按行内评论补充单位")) && entries;
  });
  const inline = history.find(e => e.inlineComment);
  assert.equal(inline.delivery, "delivered");
  assert.deepEqual([inline.inlineComment.filePath, inline.inlineComment.side, inline.inlineComment.startLine], [filename, "new", 1]);
  await until("inline change in working tree", async () => (await rpc("workspace/taskLiveDiff", singleScope)).patch.includes("+单位：米"));
  await until("reviewed patch on screen", async () => (await text()).includes("单位：米"));
  assert(!await evaluate(`[...document.querySelectorAll("button")].some(b => b.textContent === "返回本任务差异")`));
  assert(await evaluate(`[...document.querySelectorAll(".aw-tool summary")].some(s => s.textContent.includes("执行命令"))`));
  await snapshot("solo-review");
  pass("DM handoff to Solo, live untracked patch, line comment delivery and Agent edit");

  const closeSelectedTab = async () => {
    await clickTarget("close active tab", `document.querySelector('[role="tab"][aria-selected="true"]')
      ?.parentElement?.querySelector('button[aria-label^="关闭"]')`);
  };
  await closeSelectedTab();
  await click(`[data-workspace-id="${solo.id}"]`);
  await until("persisted conversation", async () => (await text()).includes("已按行内评论补充单位"));
  pass("Reopen the Solo tab with its original history and review comment");

  await click(`[data-channel-id="${channel.id}"]`);
  const swarm = await handoff("swarm", "更新 README 示例");
  const worker = await until("real dispatched child", async () => (await state(swarm.id)).tasks.find(t => t.parentId && t.status === "succeeded"));
  const node = `.sg-task[data-task-id="${worker.id}"]`;
  await click(node);
  await until("graph node preview", () => evaluate(`!!document.querySelector('[aria-label="任务预览"]')`));
  assert((await rpc("workspace/board", { workspaceId: swarm.id })).some(e => e.kind === "dispatch"));
  await until("all DAG nodes fitted beside the preview", () => evaluate(`(() => {
    const graph = document.querySelector(".react-flow").getBoundingClientRect();
    const edge = document.querySelector('[aria-label="任务预览"]').getBoundingClientRect().left;
    const nodes = [...document.querySelectorAll(".react-flow__node")].map(n => n.getBoundingClientRect());
    return nodes.length === 3 && nodes.every(n => n.width > 0 && n.left >= graph.left - 1 &&
      n.right <= edge + 1 && n.top >= graph.top - 1 && n.bottom <= graph.bottom + 1);
  })()`));
  const activity = await until("readable recent activity", () => evaluate("document.querySelector('.sg-recent')?.textContent"));
  assert(!/commandExecution|\{"action"|\b[a-f0-9]{40}\b/i.test(activity));
  await snapshot("swarm-graph");
  const point = await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(node)}).getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  for (const clickCount of [1, 2]) {
    for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount });
  }
  await until("child Orca transcript", async () => (await text()).includes("已更新示例") &&
    !await evaluate('!!document.querySelector(".react-flow")'));
  pass("Swarm handoff, real DAG node, click preview and double click into child conversation");

  const beforeRestart = await rpc("workspace/history", singleScope);
  const pid = Number((await readFile(`/proc/${child.pid}/task/${child.pid}/children`, "utf8")).trim().split(/\s+/).find(pid => {
    try { return execFileSync("ps", ["-p", pid, "-o", "args="], { encoding: "utf8" }).includes("/out/main/daemon.js"); }
    catch { return false; }
  }));
  assert(Number.isInteger(pid) && pid > 1, "isolated daemon child must be identified");
  await evaluate(`window.smokeRestarted=false;window.simflow.onEvent(e=>{if(e.type==="daemon_reconnected" && e.restarted)window.smokeRestarted=true})`);
  process.kill(pid, "SIGTERM");
  await until("daemon restarted and reconnected", () => evaluate("window.smokeRestarted"));
  assert.deepEqual(await rpc("workspace/history", singleScope), beforeRestart);
  const restoredDm = await rpc("meeting/dmState", scope);
  assert(restoredDm.messages.some(m => m.kind === "synced"));
  assert((await rpc("meeting/state", { channelId: channel.id })).messages.some(m => m.workspaceId === swarm.id));
  assert.equal((await state(solo.id)).tasks.length, 1);
  pass("Daemon restart preserves channel, DM, workspaces and delivery history");

  await click(`[data-workspace-id="${solo.id}"]`);
  await button("运行验证");
  const candidate = await until("verified Solo candidate", async () => {
    const { workspace } = await state(solo.id);
    return workspace.status === "ready" && workspace.candidate?.validation === "passed" && workspace.candidate;
  });
  await button("导出分支");
  await fill("dialog[open] input", "verified-solo");
  await button("确认导出");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  await until("export branch", () => git("rev-parse", "refs/heads/verified-solo") === candidate.sha);
  await button("预览合入");
  await button("确认合入");
  await until("merge recorded", async () => (await state(solo.id)).workspace.status === "merged");
  assert.equal(git("rev-parse", "refs/heads/main"), candidate.sha);
  assert((await readFile(join(repo, filename), "utf8")).includes("单位：米"));
  pass("Run validation, export an independent branch, preview and confirm merge into isolated main");
}

try { await test(); console.log(`${checks.length} smoke checks passed`); }
catch (error) {
  if (ws?.readyState === WebSocket.OPEN) {
    console.error((await text().catch(() => "")).slice(-3000));
    await snapshot("failure").catch(() => {});
  }
  console.error(logs.slice(-2200), error);
  process.exitCode = 1;
} finally {
  ws?.close();
  if (child && child.exitCode === null) child.kill("SIGTERM");
  if (exited) {
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    await exited.catch(() => {}); clearTimeout(timer);
  }
  await rm(directory, { recursive: true, force: true });
}
