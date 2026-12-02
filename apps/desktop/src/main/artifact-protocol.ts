import { open } from "node:fs/promises";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

/**
 * Validates that a requested local artifact file exists, is a regular file, and resolves
 * (after symlink canonicalization) strictly inside `<repoPath>/.simflow/runs/` of at least
 * one registered project (OPT-08).
 */
export function resolveAllowedArtifactFile(requestedPath: string, registeredRepoPaths: string[]): string | null {
  if (!requestedPath || requestedPath.includes("\0")) return null;
  if (!existsSync(requestedPath)) return null;
  let realFile: string;
  try {
    realFile = realpathSync(requestedPath);
    if (!statSync(realFile).isFile()) return null;
  } catch {
    return null;
  }

  for (const repoPath of registeredRepoPaths) {
    if (!repoPath || !existsSync(repoPath)) continue;
    try {
      const runsRoot = join(realpathSync(repoPath), ".simflow", "runs");
      if (!existsSync(runsRoot)) continue;
      const realRunsRoot = realpathSync(runsRoot);
      if (runsRoot !== realRunsRoot) continue;
      const rel = relative(realRunsRoot, realFile);
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return realFile;
      }
    } catch {
      // Ignore inaccessible project paths
    }
  }
  return null;
}

export function parseByteRange(
  rangeHeader: string | null | undefined,
  fileSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  let start: number;
  let end: number;
  if (!rawStart && rawEnd) {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return "invalid";
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : fileSize - 1;
  }

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end >= fileSize ||
    start > end
  ) {
    return "invalid";
  }
  return { start, end };
}

/**
 * Handles `simflow-artifact://local?path=<encodedPath>` requests with strict root whitelisting
 * and HTTP Range support for seeking HTML5 `<video>` streams.
 */
export async function handleArtifactProtocolRequest(
  request: Request,
  getRegisteredRepoPaths: () => Promise<string[]> | string[],
  resolveEvaluation?: (workspaceId: string, evalId: string, index: number) => Promise<{ path: string; identity: string; mime: "image/png" | "video/mp4" }>,
): Promise<Response> {
  const url = new URL(request.url);
  let realFile: string | null = null;
  let media: Awaited<ReturnType<NonNullable<typeof resolveEvaluation>>> | undefined;
  if (url.hostname === "evaluation" && resolveEvaluation) {
    const match = /^\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/(\d{1,2})$/.exec(url.pathname);
    if (match) {
      try {
        media = await resolveEvaluation(match[1]!, match[2]!, Number(match[3]));
        if (realpathSync(media.path) === media.path) realFile = media.path;
      } catch { /* Missing and unregistered artifacts are inaccessible. */ }
    }
  } else if (url.hostname === "local") {
    realFile = resolveAllowedArtifactFile(url.searchParams.get("path") ?? "", await getRegisteredRepoPaths());
  }
  if (!realFile) {
    return new Response("Forbidden: artifact path outside registered project runs directory", { status: 403 });
  }

  const file = await open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return new Response(null, { status: 404 });
  const stat = await file.stat();
  if (!stat.isFile() || (media && media.identity !== [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(":"))) {
    await file.close();
    return new Response(null, { status: 403 });
  }
  const fileSize = stat.size;
  const mime = media?.mime ?? MIME_BY_EXT[extname(realFile).toLowerCase()] ?? "application/octet-stream";
  const range = parseByteRange(request.headers.get("range"), fileSize);

  if (range === "invalid") {
    await file.close();
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  if (range) {
    const { start, end } = range;
    const chunkSize = end - start + 1;
    const nodeStream = file.createReadStream({ start, end });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;
    return new Response(webStream, {
      status: 206,
      headers: {
        "Content-Type": mime,
        "Content-Length": String(chunkSize),
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      },
    });
  }

  const nodeStream = file.createReadStream();
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Content-Length": String(fileSize),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    },
  });
}
