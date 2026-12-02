import { Fragment, useMemo, useState, type ReactNode } from "react";
import type { WorkspaceInlineComment } from "@simflow/protocol";

export interface PatchLine {
  text: string;
  kind: "add" | "del" | "context" | "hunk" | "meta";
  oldLine?: number;
  newLine?: number;
}
export function parsePatch(patch: string, truncated = false): PatchLine[] {
  let inside = false,
    old = 0,
    next = 0;
  const result: PatchLine[] = [];
  const lines = patch.split("\n");
  if (truncated || lines.at(-1) === "") lines.pop();
  for (const text of lines) {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (match) {
      inside = true;
      old = Number(match[1]);
      next = Number(match[2]);
      result.push({ text, kind: "hunk" });
      continue;
    }
    if (text.startsWith("diff --git ")) {
      inside = false;
      continue;
    }
    if (!inside) {
      if (/^(Binary files|rename (from|to)|old mode|new mode|new file mode|deleted file mode)/.test(text))
        result.push({ text, kind: "meta" });
      continue;
    }
    if (text.startsWith("+")) result.push({ text: text.slice(1), kind: "add", newLine: next++ });
    else if (text.startsWith("-")) result.push({ text: text.slice(1), kind: "del", oldLine: old++ });
    else if (text.startsWith(" ")) result.push({ text: text.slice(1), kind: "context", oldLine: old++, newLine: next++ });
    else result.push({ text, kind: "meta" });
  }
  return result;
}

const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "py", "rs", "go", "java", "kt", "swift", "c", "cc", "cpp", "h", "hpp", "cs",
  "css", "scss", "less", "json", "jsonc", "yaml", "yml", "toml",
  "sh", "bash", "zsh", "sql", "html", "vue", "svelte", "xml",
]);
const HASH_COMMENT_EXTS = new Set(["py", "sh", "bash", "zsh", "yaml", "yml", "toml"]);

const KEYWORDS = new Set([
  "import", "export", "from", "default", "as", "const", "let", "var", "function", "return",
  "async", "await", "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
  "class", "interface", "type", "enum", "extends", "implements", "new", "try", "catch", "finally",
  "throw", "typeof", "keyof", "in", "of", "readonly", "public", "private", "protected", "static",
  "void", "null", "undefined", "true", "false", "this", "super", "satisfies",
  "def", "lambda", "with", "yield", "pass", "raise", "elif", "None", "True", "False", "and", "or", "not",
  "fn", "pub", "struct", "impl", "trait", "mod", "use", "match", "mut", "ref", "where", "self", "Self",
  "package", "func", "chan", "defer", "select", "range", "go", "map",
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "UPDATE", "DELETE", "CREATE", "TABLE", "ALTER", "JOIN", "AND", "OR",
]);

function fileExtension(filePath: string): string {
  const base = filePath.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function highlightCode(text: string, ext: string): ReactNode {
  if (!text || !CODE_EXTS.has(ext) || text.length > 600) return text;
  const hashComments = HASH_COMMENT_EXTS.has(ext);
  const pattern = hashComments
    ? /(#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*\()|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
    : /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*\()|\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let idx = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    const [raw, comment, str, num, fnName, ident] = match;
    if (comment) {
      nodes.push(<span key={idx++} className="syn-com">{raw}</span>);
    } else if (str) {
      nodes.push(<span key={idx++} className="syn-str">{raw}</span>);
    } else if (num) {
      nodes.push(<span key={idx++} className="syn-num">{raw}</span>);
    } else if (fnName) {
      nodes.push(<span key={idx++} className={KEYWORDS.has(fnName) ? "syn-kw" : "syn-fn"}>{raw}</span>);
    } else if (ident) {
      if (KEYWORDS.has(ident)) nodes.push(<span key={idx++} className="syn-kw">{raw}</span>);
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident) && ident.length > 1) nodes.push(<span key={idx++} className="syn-type">{raw}</span>);
      else nodes.push(raw);
    } else {
      nodes.push(raw);
    }
    cursor = start + raw.length;
  }
  if (cursor === 0) return text;
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

const HIDDEN_META = /^(?:new file mode|deleted file mode|old mode|new mode)\b/;

export type CommentSender = (text: string, comment: WorkspaceInlineComment) => Promise<boolean>;
export function DiffPatch({
  path,
  patch,
  truncated,
  onComment,
  onEditing,
}: {
  path: string;
  patch: string;
  truncated: boolean;
  onComment?: CommentSender;
  onEditing: (editing: boolean) => void;
}) {
  const rows = useMemo(() => parsePatch(patch, truncated), [patch, truncated]);
  const ext = useMemo(() => fileExtension(path), [path]);
  const [active, setActive] = useState<{ row: number; comment: WorkspaceInlineComment }>();
  const [draft, setDraft] = useState(""),
    [busy, setBusy] = useState(false);
  function select(row: number, line: PatchLine, side: "old" | "new") {
    const n = side === "new" ? line.newLine : line.oldLine;
    if (n === undefined) return;
    onEditing(true);
    setActive({ row, comment: { filePath: path, side, startLine: n, endLine: n, codeSnippet: line.text.slice(0, 16000) } });
    setDraft("");
  }
  return (
    <div className="sf-patch">
      <table>
        <tbody>
          {rows.map((line, i) => {
            if (line.kind === "meta" && HIDDEN_META.test(line.text)) return null;
            return (
              <Fragment key={i}>
                <tr data-kind={line.kind}>
                  {line.kind === "hunk" || line.kind === "meta" ? (
                    <td colSpan={3} className="sf-code">
                      <code>{line.text}</code>
                    </td>
                  ) : (
                    <>
                      {(["old", "new"] as const).map((side) => {
                        const n = side === "old" ? line.oldLine : line.newLine;
                        return (
                          <td key={side} className="sf-gutter">
                            {n !== undefined &&
                              (onComment ? (
                                <button
                                  title={side === "new" ? "评论新版本行" : "评论旧版本行"}
                                  aria-label={"评论 " + path + " 第 " + n + " 行"}
                                  onClick={() => select(i, line, side)}
                                >
                                  {n}
                                </button>
                              ) : (
                                n
                              ))}
                          </td>
                        );
                      })}
                      <td className="sf-code">
                        <small>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</small>
                        <code>{highlightCode(line.text, ext)}</code>
                      </td>
                    </>
                  )}
                </tr>
                {active?.row === i && onComment && (
                  <tr>
                    <td colSpan={3}>
                      <form
                        className="sf-inline-form"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!draft.trim() || busy) return;
                          setBusy(true);
                          try {
                            if (await onComment(draft.trim(), active.comment)) {
                              onEditing(false);
                              setActive(undefined);
                              setDraft("");
                            }
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <strong>
                          {path}:L{active.comment.startLine}
                        </strong>
                        <textarea
                          autoFocus
                          aria-label="行内评论"
                          required
                          maxLength={16000}
                          value={draft}
                          rows={2}
                          placeholder="给 Agent 的修改意见…"
                          onChange={(e) => setDraft(e.target.value)}
                        />
                        <div className="sf-actions">
                          <button
                            className="aw-button"
                            type="button"
                            onClick={() => {
                              onEditing(false);
                              setActive(undefined);
                            }}
                          >
                            取消
                          </button>
                          <button className="aw-button aw-primary" disabled={busy || !draft.trim()}>
                            发送行内评论
                          </button>
                        </div>
                      </form>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
