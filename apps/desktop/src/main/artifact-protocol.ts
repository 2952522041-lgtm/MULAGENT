import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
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
): Promise<Response> {
  let requestedPath = "";
  try {
    const parsedUrl = new URL(request.url);
    requestedPath = parsedUrl.searchParams.get("path") ?? "";
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const repoPaths = await getRegisteredRepoPaths();
  const realFile = resolveAllowedArtifactFile(requestedPath, repoPaths);
  if (!realFile) {
    return new Response("Forbidden: artifact path outside registered project runs directory", { status: 403 });
  }

  const stat = statSync(realFile);
  const fileSize = stat.size;
  const mime = MIME_BY_EXT[extname(realFile).toLowerCase()] ?? "application/octet-stream";
  const range = parseByteRange(request.headers.get("range"), fileSize);

  if (range === "invalid") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  if (range) {
    const { start, end } = range;
    const chunkSize = end - start + 1;
    const nodeStream = createReadStream(realFile, { start, end });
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

  const nodeStream = createReadStream(realFile);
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
