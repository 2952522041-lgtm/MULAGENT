import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

async function readFilePrefix(root: string, name: string): Promise<string | undefined> {
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return;
  try {
    if (!(await file.stat()).isFile()) return;
    const buffer = Buffer.alloc(name === "package.json" ? 256_000 : 12_000);
    const { bytesRead } = await file.read(buffer);
    return buffer.toString("utf8", 0, bytesRead);
  } finally { await file.close(); }
}

export async function readRepoProfile(root: string) {
  const names = ["AGENTS.md", "CLAUDE.md", "package.json", "pyproject.toml", "CMakeLists.txt", "pnpm-lock.yaml", "yarn.lock"];
  const contents = new Map(await Promise.all(names.map(async name => [name, await readFilePrefix(root, name)] as const)));
  const files = names.filter(name => contents.get(name) !== undefined);
  const instructions = ["AGENTS.md", "CLAUDE.md"].filter(name => files.includes(name)).map(name => name + "\n" + contents.get(name)).join("\n\n");
  let recommendedCommand = "";
  if (files.includes("package.json")) {
    try {
      const manifest = JSON.parse(contents.get("package.json")!);
      const script = ["test", "check", "typecheck", "build"].find(key => typeof manifest?.scripts?.[key] === "string");
      const manager = files.includes("pnpm-lock.yaml") ? "pnpm" : files.includes("yarn.lock") ? "yarn" : "npm";
      if (script) recommendedCommand = `${manager} run ${script}`;
    } catch { /* Other detected build systems can still supply a command. */ }
  }
  if (!recommendedCommand && /pytest/i.test(contents.get("pyproject.toml") ?? "")) recommendedCommand = "python -m pytest";
  if (!recommendedCommand && files.includes("CMakeLists.txt")) recommendedCommand = "cmake -S . -B build && cmake --build build && ctest --test-dir build --output-on-failure";
  return { files, instructions, recommendedCommand };
}
