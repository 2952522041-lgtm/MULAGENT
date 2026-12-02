import { SafeMathMarkdown } from "../ChatContent";

const reference = /(?<![\w.:/@-])(?:[0-9a-f]{7,64}\b|(?:\.\/)?(?:[\w@.+-]+\/)*(?:[\w@+-]+(?:\.[\w+-]+)+|Dockerfile|Makefile|LICENSE)(?::\d+(?::\d+)?)?)(?![\w/@-])/gi;
const hash = /^[0-9a-f]{7,64}$/i;
const marker = "#workspace-diff=";
export function gitReference(value: string) {
  return hash.test(value) ? value.toLowerCase() : value.replace(/^\.\//, "").replace(/:\d+(?::\d+)?$/, "");
}

interface MarkdownNode { type: string; value?: string; url?: string; children?: MarkdownNode[] }

function referencePlugin(enabled: (value: string) => boolean) {
  return () => (tree: MarkdownNode) => {
    function visit(parent: MarkdownNode) {
      if (!parent.children || parent.type === "code" || parent.type === "link" || parent.type === "linkReference") return;
      parent.children = parent.children.flatMap(node => {
        if (node.type !== "text" && node.type !== "inlineCode") { visit(node); return [node]; }
        const value = node.value ?? "";
        const parts: MarkdownNode[] = [];
        let cursor = 0;
        for (const match of value.matchAll(reference)) {
          const name = gitReference(match[0]);
          if (!enabled(name)) continue;
          if (match.index > cursor) parts.push({ type: node.type, value: value.slice(cursor, match.index) });
          parts.push({ type: "link", url: marker + encodeURIComponent(name), children: [{ type: node.type, value: match[0] }] });
          cursor = match.index + match[0].length;
        }
        if (!parts.length) return [node];
        if (cursor < value.length) parts.push({ type: node.type, value: value.slice(cursor) });
        return parts;
      });
    }
    visit(tree);
  };
}

export function WorkspaceReferenceMarkdown({ content, enabled, onSelect }: {
  content: string; enabled: (value: string) => boolean; onSelect: (value: string) => void;
}) {
  return <SafeMathMarkdown content={content} remarkPlugins={[referencePlugin(enabled)]} components={{
    a: ({ href, children }) => {
      const local = href?.startsWith(marker) ? href.slice(marker.length) :
        href && !/^(?:[a-z]+:|\/|#|\.\.\/)/i.test(href) ? href.replace(/#L\d+(?:-L\d+)?$/, "") : undefined;
      let value = "";
      try { if (local) value = gitReference(decodeURIComponent(local)); } catch { /* keep malformed URLs inert */ }
      return value && enabled(value) ? <button type="button" className="aw-diff-link" onClick={() => onSelect(value)}>{children}</button>
        : <a href={href?.startsWith(marker) ? undefined : href}>{children}</a>;
    },
  }} />;
}
