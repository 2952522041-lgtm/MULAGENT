import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { AgentRuntime, LocalAgentCli } from "@simflow/protocol";

const cliProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  label: z.string().trim().min(1).optional(),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  promptViaStdin: z.boolean().default(false),
  modelFlagFormat: z.enum(["equals", "separate"]).optional(),
  modelFlag: z.string().regex(/^--[a-zA-Z][a-zA-Z0-9-]*$/).optional(),
}).refine((entry) => entry.promptViaStdin !== entry.args.includes("{prompt}"), {
  path: ["args"], message: "使用 {prompt} 参数或设置 promptViaStdin，两者选一",
});

type CliProfile = z.infer<typeof cliProfileSchema>;
export type CliInvocation = Pick<CliProfile, "args" | "promptViaStdin" | "modelFlag" | "modelFlagFormat">;
export type DiscoveredAgentCli = LocalAgentCli & { invocation?: CliInvocation; acp?: true; workspaceMcp?: "claude" | "gemini" | "opencode" };

const native = [
  { runtime: "codex", label: "Codex", commands: ["codex"] },
  { runtime: "agy", label: "AGY", commands: ["agy", "antigravity"] },
] as const;

const builtIn: CliProfile[] = [
  { id: "claude", label: "Claude Code", command: "claude", args: ["-p", "--output-format", "text", "--no-session-persistence", "--permission-mode", "acceptEdits"], promptViaStdin: true, modelFlag: "--model" },
  { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--prompt", "", "--output-format", "text", "--approval-mode", "auto_edit"], promptViaStdin: true, modelFlag: "--model" },
  { id: "opencode", label: "OpenCode", command: "opencode", args: ["run", "--standalone", "--", "{prompt}"], promptViaStdin: false, modelFlag: "--model" },
];

const otherAgentNames = new Set([
  "aider", "amp", "auggie", "copilot", "cursor", "claude-ds", "cline", "crush", "deepseek", "deepseek-flash",
  "droid", "goose", "hermes", "kimi", "kiro", "kitten", "kilo", "kilocode", "ollama", "pi", "qoder", "qwen",
  "rovodev", "tabby", "trae", "warp", "windsurf", "zcode", "zed",
]);

const unrelatedCommands = new Set([
  "gpg-agent", "gpg-connect-agent", "mulagent", "pkttyagent", "spa-acp-tool", "spice-vdagent", "ssh-agent",
  "sysprof-agent", "systemd-tty-ask-password-agent",
]);

function listDirectory(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

export function agentCliDirectories(env = process.env, home = homedir()): string[] {
  const nvm = env.NVM_DIR || join(home, ".nvm");
  const nvmVersions = join(nvm, "versions", "node");
  const nodeBins = listDirectory(nvmVersions).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const fnmRoots = [env.FNM_DIR, join(home, ".local", "share", "fnm"), join(home, "Library", "Application Support", "fnm")];
  const fnmBins = fnmRoots.flatMap(root => root ? listDirectory(join(root, "node-versions"))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(version => join(root, "node-versions", version, "installation", "bin")) : []);
  const dirs = [
    ...(env.PATH ?? "").split(delimiter), ...(env.SIMFLOW_AGENT_PATH ?? "").split(delimiter),
    dirname(process.execPath), env.NVM_BIN, env.PNPM_HOME, env.BUN_INSTALL && join(env.BUN_INSTALL, "bin"),
    join(home, ".local", "bin"), join(home, "bin"), join(home, ".opencode", "bin"),
    join(home, ".cursor", "bin"), join(home, ".codeium", "windsurf", "bin"),
    join(home, ".kiro", "bin"), join(home, ".amp", "bin"), join(home, ".aider", "bin"),
    join(home, ".cargo", "bin"), join(home, ".bun", "bin"), join(home, ".npm-global", "bin"),
    env.VOLTA_HOME && join(env.VOLTA_HOME, "bin"), ...fnmBins, join(home, ".volta", "bin"), join(home, ".local", "share", "pnpm"), join(home, "Library", "pnpm"),
    ...nodeBins.map((version) => join(nvmVersions, version, "bin")), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin",
  ];
  return [...new Set(dirs.filter((dir): dir is string => Boolean(dir && isAbsolute(dir))))];
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

function resolveCommand(command: string, directories: string[]): string | undefined {
  if (isAbsolute(command)) return executable(command) ? command : undefined;
  if (!/^[\w.-]+$/.test(command)) return undefined;
  for (const dir of directories) {
    for (const name of process.platform === "win32" ? [command, `${command}.exe`] : [command]) {
      const path = join(dir, name);
      if (executable(path)) return path;
    }
  }
  return undefined;
}

export async function resolveDaemonNode(env = process.env, home = homedir()): Promise<string> {
  const paths = agentCliDirectories(env, home);
  const binary = process.platform === "win32" ? "node.exe" : "node";
  const candidates = env.SIMFLOW_NODE_PATH ? [resolveCommand(env.SIMFLOW_NODE_PATH, paths)] :
    [env.npm_node_execpath, ...paths.map(dir => join(dir, binary))];
  const run = promisify(execFile);
  for (const path of new Set(candidates)) {
    if (!path || !executable(path)) continue;
    try {
      const { stdout } = await run(path, ["--version"], { timeout: 3000, windowsHide: true, env });
      if (Number(/^v(\d+)\./.exec(stdout.trim())?.[1]) >= 22) return path;
    } catch { /* Check the next installed runtime. */ }
  }
  throw new Error("找不到 Node.js 22+，请安装 Node 或将 SIMFLOW_NODE_PATH 指向可执行文件。");
}

export function resolveNativeAgentExecutable(runtime: "codex" | "agy", env = process.env): string {
  const directories = agentCliDirectories({ ...process.env, ...env });
  const commands = native.find((entry) => entry.runtime === runtime)!.commands;
  for (const command of commands) {
    const path = resolveCommand(command, directories);
    if (path) return path;
  }
  return runtime;
}

export function agentCliEnvironment(env = process.env, binary?: string): NodeJS.ProcessEnv {
  const environment = { ...process.env, ...env };
  const directories = agentCliDirectories(environment);
  if (binary && isAbsolute(binary)) directories.unshift(dirname(binary));
  return { ...environment, PATH: [...new Set(directories)].join(delimiter) };
}

export function discoverAgentClis(configPath: string, env = process.env, home = homedir()): {
  agents: DiscoveredAgentCli[]; configPath: string; configError?: string;
} {
  const directories = agentCliDirectories(env, home);
  let configError: string | undefined;
  let userProfiles: CliProfile[] = [];
  try {
    userProfiles = cliProfileSchema.array().refine((items) => new Set(items.map(({ id }) => id)).size === items.length, {
      message: "Agent CLI ID 必须唯一",
    }).parse(JSON.parse(readFileSync(configPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      configError = error instanceof z.ZodError
        ? error.issues.map(({ path, message }) => `${path.join(".")} ${message}`.trim()).join(" / ")
        : (error as NodeJS.ErrnoException).code ?? "无法解析 Agent CLI 配置 JSON";
    }
  }

  const agents: DiscoveredAgentCli[] = [];
  const paths = new Set<string>();
  const runtimes = new Set<AgentRuntime>();
  const add = (agent: DiscoveredAgentCli) => {
    let target: string;
    try { target = realpathSync(agent.path); } catch { return; }
    if (runtimes.has(agent.runtime) || (!agent.runnable && paths.has(target))) return;
    paths.add(target);
    runtimes.add(agent.runtime);
    agents.push(agent);
  };

  for (const entry of native) {
    for (const command of entry.commands) {
      const path = resolveCommand(command, directories);
      if (path) {
        add({ runtime: entry.runtime, label: entry.label, path, runnable: true, acceptsModel: false });
        break;
      }
    }
  }
  const profiles = new Map(builtIn.map((entry) => [entry.id, entry]));
  for (const entry of userProfiles) profiles.set(entry.id, entry);
  for (const { id, label, command, ...invocation } of profiles.values()) {
    const expanded = command.startsWith("~/") ? join(home, command.slice(2)) : command;
    const path = resolveCommand(expanded, directories);
    const workspaceMcp = !userProfiles.some(profile => profile.id === id) && (id === "claude" || id === "gemini" || id === "opencode") ? id : undefined;
    if (path) add({ runtime: `cli:${id}`, label: label ?? id, path, runnable: true, acceptsModel: Boolean(invocation.modelFlag), invocation, workspaceMcp,
      ...(["claude", "gemini"].includes(workspaceMcp ?? "") && { supportsReadOnly: true }) });
  }

  if (!profiles.has("hermes")) {
    const path = resolveCommand("hermes-acp", directories);
    if (path) add({ runtime: "cli:hermes", label: "Hermes Agent", path, runnable: true, acceptsModel: true, acp: true });
  }

  for (const dir of directories) {
    for (const name of listDirectory(dir)) {
      const id = (process.platform === "win32" ? name.replace(/\.exe$/i, "") : name).toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || unrelatedCommands.has(id)) continue;
      if ((id === "hermes" || id === "hermes-agent") && runtimes.has("cli:hermes")) continue;
      if (!otherAgentNames.has(id) && !/(?:^|[._-])(?:agent|acp)(?:$|[._-])|agent(?:-cli)?$/.test(id)) continue;
      const path = join(dir, name);
      if (executable(path)) add({ runtime: `cli:${id}`, label: name, path, runnable: false, acceptsModel: false });
    }
  }
  return { agents, configPath, configError };
}
