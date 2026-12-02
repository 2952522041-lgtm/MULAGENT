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
export function SafeMathMarkdown({ content, remarkPlugins = [], components }: { content: string } & Pick<Options, "remarkPlugins" | "components">) {
  const dollarPairs = (content.match(/\$\$/g) ?? []).length;
  const isUnclosedDisplayMath = dollarPairs % 2 === 1;
  if (isUnclosedDisplayMath) {
    const lastOpen = content.lastIndexOf("$$");
    const safePrefix = content.slice(0, lastOpen);
    const streamingTail = content.slice(lastOpen);
    return (
      <div className="space-y-1.5">
        <div className="simflow-markdown">
          <ReactMarkdown components={components} remarkPlugins={[remarkGfm, remarkMath, ...(remarkPlugins ?? [])]} rehypePlugins={[rehypeKatex]}>
            {safePrefix}
          </ReactMarkdown>
        </div>
        <pre className="rounded-lg bg-[#0a0d13] border border-[#1e2636] px-2.5 py-1.5 font-mono text-[11.5px] text-[#8e9bb2] whitespace-pre-wrap">
          {streamingTail}
        </pre>
      </div>
    );
  }
  return (
    <div className="simflow-markdown">
      <ReactMarkdown components={components} remarkPlugins={[remarkGfm, remarkMath, ...(remarkPlugins ?? [])]} rehypePlugins={[rehypeKatex]}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
