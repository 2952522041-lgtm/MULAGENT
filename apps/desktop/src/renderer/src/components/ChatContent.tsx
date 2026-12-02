import { useEffect, useRef, useState } from "react";
import ReactMarkdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";

/**
 * Smart auto-scroll hook (OPT-08):
 * Follows streaming output when the user is near the bottom; pauses auto-scroll when the user
 * scrolls upward to read earlier messages, exposing a quick jump-to-bottom button.
 */
export function useSmartAutoScroll(watchValue: unknown) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 48;
    pinnedRef.current = nearBottom;
    setShowJumpToBottom(!nearBottom);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [watchValue]);

  const jumpToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJumpToBottom(false);
    el.scrollTop = el.scrollHeight;
  };

  return { containerRef, handleScroll, showJumpToBottom, jumpToBottom };
}

/**
 * Streaming-safe Markdown + KaTeX renderer (§7.2):
 * Prevents flicker when an incomplete `$$` display block is still streaming.
 */
function streamingMath(source: string) {
  interface Node {
    type: string; value?: string; data?: unknown; children?: Node[];
    position?: { start: { offset?: number }; end: { offset?: number } };
  }
  return () => (root: Node) => {
    function visit(node: Node) {
      if (node.type === "math" && node.position) {
        const raw = source.slice(node.position.start.offset, node.position.end.offset);
        const fence = raw.match(/^\$\$+/)?.[0];
        const lines = raw.trimEnd().split(/\r?\n/);
        const closing = lines.at(-1)?.replace(/^\s*(?:>\s*)*/, "").trim();
        if (fence && !(lines.length > 1 && closing && /^\$+$/.test(closing) && closing.length >= fence.length)) {
          node.type = "code";
          node.value = raw;
          delete node.data;
        }
      }
      node.children?.forEach(visit);
    }
    visit(root);
  };
}
export function SafeMathMarkdown({ content, remarkPlugins = [], components }: { content: string } & Pick<Options, "remarkPlugins" | "components">) {
  return (
    <div className="simflow-markdown">
      <ReactMarkdown components={components} remarkPlugins={[remarkGfm, remarkMath, streamingMath(content), ...(remarkPlugins ?? [])]} rehypePlugins={[rehypeKatex]}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
