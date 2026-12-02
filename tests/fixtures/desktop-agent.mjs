#!/usr/bin/env node
// A local Codex app-server stand-in for the Electron smoke test. Each real
// daemon session still receives its own cwd, tools, sandbox and conversation.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv[2] === "login") {
  console.log("Logged in (fixture)");
  process.exit(0);
}
const sessions = new Map();
const pending = new Map();
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const notify = (method, params) => send({ method, params });

function answer(session, prompt) {
  if (session.sandbox === "read-only") {
    if (/已达成共识/.test(prompt)) return "已达成共识：先验证 README。分歧与取舍：保留原文。下一步：补充示例。";
    return "已阅读 README。建议补充示例，请 @开发者 检查验证命令。";
  }
  if (session.dynamicTools?.length) {
    if (session.turns === 1) return JSON.stringify({ action: "dispatch", key: "readme", memberId: "developer",
      task: { title: "更新示例", deliverable: "更新 README", scope: ["README.md"], interfaces: "保留原文",
        dependencies: [], acceptance: "检查示例" } });
    return JSON.stringify({ action: "ask", question: "是否继续集成示例？" });
  }
  if (prompt.includes("你负责当前任务单")) {
    appendFileSync(join(session.cwd, "README.md"), "\nSwarm example\n");
    return JSON.stringify({ action: "report", report: { summary: "已更新示例", verification: "已检查文件", artifacts: "README.md" } });
  }
  if (prompt.includes("补充单位")) {
    appendFileSync(join(session.cwd, "example.txt"), "单位：米\n");
    return "已按行内评论补充单位。";
  }
  writeFileSync(join(session.cwd, "example.txt"), "示例值 12\n");
  return "已添加 example.txt，等待审阅。";
}
function end(threadId, turnId, text) {
  notify("item/agentMessage/delta", { threadId, turnId, delta: text });
  notify("turn/completed", { threadId, turn: { id: turnId } });
}
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  const result = data => send({ id, result: data });
  if (method === "model/list") return result({ data: [{ id: "fixture", displayName: "Smoke fixture" }] });
  if (method === "thread/start" || method === "thread/resume") {
    const threadId = params.threadId || randomUUID();
    sessions.set(threadId, { ...sessions.get(threadId), turns: 0, ...params });
    return result({ thread: { id: threadId }, model: "fixture" });
  }
  if (method === "turn/start") {
    const { threadId } = params;
    const session = sessions.get(threadId);
    session.turns++;
    const turnId = randomUUID();
    result({ turn: { id: turnId } });
    notify("turn/started", { threadId, turn: { id: turnId } });
    notify("item/started", { threadId, turnId, item: { id: "read", type: "commandExecution", command: "cat README.md" } });
    notify("item/completed", { threadId, turnId, item: { id: "read", type: "commandExecution", status: "completed", exitCode: 0, aggregatedOutput: "Fixture" } });
    pending.set(turnId, setTimeout(() => {
      pending.delete(turnId);
      end(threadId, turnId, answer(session, params.input.map(item => item.text ?? "").join("\n")));
    }, 140));
    return;
  }
  if (method === "turn/interrupt") {
    clearTimeout(pending.get(params.turnId));
    pending.delete(params.turnId);
    result({});
    notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId } });
    return;
  }
  if (method === "turn/steer") return result({ turnId: params.expectedTurnId });
  result({});
});
