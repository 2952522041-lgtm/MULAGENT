/// <reference types="electron-vite/node" />

import { agentCliEnvironment, resolveDaemonNode } from "@simflow/adapters";
import { isRpcMethod, WorkspaceDetailsSchema } from "@simflow/protocol";
import { app, BrowserWindow, Notification, dialog, ipcMain, protocol, shell, type IpcMainInvokeEvent } from "electron";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import appIconPath from "../renderer/public/simflow-icon.png?asset";
import { handleArtifactProtocolRequest } from "./artifact-protocol";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "simflow-artifact",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let daemonProcess: ChildProcess | undefined;
let daemonPort: number | undefined;
let daemonAuthToken: string | undefined;
let daemonWs: WebSocket | undefined;
let shuttingDown = false;
let rpcSeq = 1;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectAttempt = 0;
let connectedChild: ChildProcess | undefined;
let reconnecting = false;
let projectRootsCache: { fetchedAt: number; roots: string[] } | null = null;

const pendingRpc = new Map<string, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}>();

const rendererHtml = join(__dirname, "../renderer/index.html");
const rendererUrl = new URL(process.env.ELECTRON_RENDERER_URL || pathToFileURL(rendererHtml).href).href;

function sendToRenderer(payload: Record<string, unknown>): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("simflow:event", payload);
  }
}

function showWorkspaceNotification(event: Record<string, unknown>): void {
  if (!Notification.isSupported() || typeof event.title !== "string" || typeof event.body !== "string") return;
  const notification = new Notification({ title: event.title, body: event.body.slice(0, 200) });
  notification.on("click", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    sendToRenderer({ type: "workspace_focus", workspaceId: event.workspaceId, taskId: event.taskId });
  });
  notification.show();
}

function sendDaemonRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const ws = daemonWs;
  if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("SimFlow 后台连接已断开"));
  const id = `ipc_${rpcSeq++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`后台操作超时 (${method})`));
    }, 60_000);
    pendingRpc.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }), (error) => {
      if (!error || !pendingRpc.delete(id)) return;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function getRegisteredRepoPaths(): Promise<string[]> {
  const now = Date.now();
  if (projectRootsCache && now - projectRootsCache.fetchedAt < 2_000) {
    return projectRootsCache.roots;
  }
  try {
    const projects = (await sendDaemonRpc("projects/list")) as Array<{ repo_path?: string }>;
    const roots = projects
      .map((p) => p.repo_path)
      .filter((p): p is string => typeof p === "string" && p.length > 0);
    projectRootsCache = { fetchedAt: Date.now(), roots };
    return roots;
  } catch {
    return projectRootsCache?.roots ?? [];
  }
}

async function startDaemon(): Promise<{ port: number; authToken: string }> {
  const node = await resolveDaemonNode();
  const env = { ...process.env };
  if (process.platform === "linux" && (!env.DBUS_SESSION_BUS_ADDRESS || env.DBUS_SESSION_BUS_ADDRESS === "disabled:")) {
    const bus = join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, "bus");
    if (statSync(bus, { throwIfNoEntry: false })?.isSocket()) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
  }
  const child = fork(join(__dirname, "daemon.js"), { execPath: node, execArgv: [], env });
  daemonPort = undefined;
  daemonAuthToken = undefined;
  daemonProcess = child;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (daemonProcess === child) daemonProcess = undefined;
      child.kill();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("SimFlow 后台启动超时")), 15_000);
    child.on("error", fail);
    child.once("exit", (code) => {
      const current = daemonProcess === child;
      if (current) daemonProcess = undefined;
      fail(new Error(`SimFlow 后台退出 (${code})`));
      if (current && connectedChild) {
        scheduleReconnect();
      }
    });
    child.once("message", (message: { port?: number; authToken?: string; error?: string }) => {
      if (settled) return;
      if (message.error || !message.port || !message.authToken) {
        fail(new Error(message.error ?? "后台启动信息不完整"));
        return;
      }
      settled = true;
      clearTimeout(timer);
      daemonPort = message.port;
      daemonAuthToken = message.authToken;
      resolve({ port: message.port, authToken: message.authToken });
    });
  });
}

function scheduleReconnect(): void {
  if (shuttingDown || reconnectTimer || reconnecting) return;
  const delayMs = Math.min(2_500, 250 * 2 ** Math.min(reconnectAttempt++, 4));
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = undefined;
    if (shuttingDown) return;
    reconnecting = true;
    const previous = connectedChild;
    try {
      if (!daemonProcess || daemonProcess.exitCode !== null) await startDaemon();
      if (shuttingDown) return;
      if (!daemonPort || !daemonAuthToken) throw new Error("后台连接信息不完整");
      await connectMainToDaemon(daemonPort, daemonAuthToken);
      projectRootsCache = null;
      sendToRenderer({ type: "daemon_reconnected", restarted: previous !== connectedChild });
    } catch {
      // Retry after releasing the in-flight attempt below.
    } finally {
      reconnecting = false;
      if (daemonWs?.readyState !== WebSocket.OPEN || !daemonProcess) scheduleReconnect();
    }
  }, delayMs);
}

function connectMainToDaemon(port: number, authToken: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { Authorization: `Bearer ${authToken}` },
      handshakeTimeout: 10_000,
    });
    daemonWs = ws;
    ws.on("open", () => {
      settled = true;
      connectedChild = daemonProcess;
      reconnectAttempt = 0;
      resolve();
    });
    ws.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.on("close", () => {
      const error = new Error("SimFlow 后台连接已断开");
      if (!settled) {
        settled = true;
        reject(error);
      }
      if (daemonWs !== ws) return;
      daemonWs = undefined;
      for (const entry of pendingRpc.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pendingRpc.clear();
      if (!shuttingDown) {
        sendToRenderer({ type: "daemon_disconnected" });
        scheduleReconnect();
      }
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as { id?: string; result?: unknown; error?: string; type?: string };
        const pending = msg.id ? pendingRpc.get(msg.id) : undefined;
        if (pending && msg.id) {
          pendingRpc.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.result);
        } else if (msg.type === "workspace_attention") {
          showWorkspaceNotification(msg);
        } else if (msg.type) {
          sendToRenderer(msg as Record<string, unknown>);
        }
      } catch {
        // Discard malformed transport frames.
      }
    });
  });
}

function assertRenderer(event: IpcMainInvokeEvent): void {
  if (event.sender !== mainWindow?.webContents || event.senderFrame?.parent !== null || event.senderFrame.url !== rendererUrl) {
    throw new Error("无权使用 SimFlow IPC");
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle("simflow:rpc", (event, method: unknown, params?: Record<string, unknown>) => {
    assertRenderer(event);
    if (!isRpcMethod(method)) throw new Error("未知的 SimFlow IPC 操作");
    if (method === "projects/upsert") projectRootsCache = null;
    return sendDaemonRpc(method, params);
  });
  ipcMain.handle("simflow:openWorktree", async (event, workspaceId: unknown, taskId: unknown, target: unknown) => {
    assertRenderer(event);
    if (typeof workspaceId !== "string" || taskId !== undefined && typeof taskId !== "string") throw new Error("无效的工作树请求");
    const { workspace, tasks } = WorkspaceDetailsSchema.parse(await sendDaemonRpc("workspace/state", { workspaceId }));
    const path = taskId === undefined ? workspace.candidate?.worktreePath : tasks.find(task => task.id === taskId)?.worktreePath;
    if (!path || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error("工作树已回收或未就绪");
    let commands: Array<[string, string[]]>;
    if (target === "terminal") {
      commands = process.platform === "darwin" ? [["open", ["-a", "Terminal", path]]] : process.platform === "win32"
        ? [["wt.exe", ["-d", path]], ["powershell.exe", ["-NoProfile", "-NoExit"]]]
        : [["x-terminal-emulator", []], ["gnome-terminal", ["--working-directory", path]], ["konsole", ["--workdir", path]], ["xterm", []]];
    } else if (target === "code" || target === "cursor") {
      commands = [[target, [path]]];
    } else throw new Error("未知的打开方式");
    for (const [command, args] of commands) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(command, args, { cwd: path, env: agentCliEnvironment(), detached: true, stdio: "ignore" });
          child.once("error", reject);
          child.once("spawn", () => { child.unref(); resolve(); });
        });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    throw new Error("未找到所选应用的启动命令，请检查本机安装和 PATH");
  });
  ipcMain.handle("simflow:pickRepoDir", async (event) => {
    assertRenderer(event);
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ["openDirectory"],
      title: "选择本地 Git 仿真项目仓库",
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
}

async function createWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1024, minHeight: 680,
    backgroundColor: "#0a0c10", title: "SimFlow Studio",
    icon: appIconPath,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  window.on("closed", () => { if (mainWindow === window) mainWindow = null; });
  window.webContents.on("will-navigate", (event, url) => {
    if (url === rendererUrl) return;
    event.preventDefault();
    openExternalLink(url);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: "deny" };
  });
  await window.loadURL(rendererUrl);
}

function openExternalLink(url: string): void {
  if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url).catch(() => {});
}

async function shutdown(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  daemonWs?.close();
  const child = daemonProcess;
  if (!child || !child.connected) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill("SIGTERM"), 20_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.send("shutdown", (error) => { if (error) child.kill("SIGTERM"); });
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app.whenReady().then(async () => {
    app.dock?.setIcon(appIconPath);
    protocol.handle("simflow-artifact", (request) =>
      handleArtifactProtocolRequest(request, getRegisteredRepoPaths, async (workspaceId, evalId, index) =>
        ((await sendDaemonRpc("workspace/evalMedia", { workspaceId, evalId, index })) as { path: string; identity: string; mime: "image/png" | "video/mp4" })),
    );
    const daemon = await startDaemon();
    await connectMainToDaemon(daemon.port, daemon.authToken);
    registerIpcHandlers();
    await createWindow();
    app.on("activate", () => { if (!mainWindow) void createWindow(); });
  }).catch((error: unknown) => {
    dialog.showErrorBox("SimFlow Studio", error instanceof Error ? error.message : String(error));
    app.quit();
  });
  app.on("second-instance", () => { mainWindow?.focus(); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    shuttingDown = true;
    void shutdown().finally(() => app.quit());
  });
}
