import { Fragment, ReactNode, useMemo } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { t } from "../i18n";
import { Block, Inline, parseMarkdown } from "../markdown";
import { Icon } from "./icons";

/**
 * A link that opens outside. Not an `<a>`: the window must never go anywhere, not
 * even with a middle click. Its title says where it really goes.
 */
export function WebLink({ url, children }: { url: string; children: ReactNode }) {
  const open = () => void openUrl(url);
  return (
    <span
      className="web-link"
      role="link"
      tabIndex={0}
      title={url}
      onClick={(e) => {
        e.stopPropagation();
        open();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") open();
      }}
    >
      {children}
    </span>
  );
}

function inline(nodes: Inline[]): ReactNode {
  return nodes.map((node, i) => {
    if (typeof node === "string") return node;
    switch (node.kind) {
      case "strong":
        return <strong key={i}>{inline(node.children)}</strong>;
      case "em":
        return <em key={i}>{inline(node.children)}</em>;
      case "del":
        return <del key={i}>{inline(node.children)}</del>;
      case "code":
        return <code key={i}>{node.text}</code>;
      case "break":
        return <br key={i} />;
      case "link":
        return <WebLink key={i} url={node.url}>{inline(node.children)}</WebLink>;
      case "image":
        return <WebLink key={i} url={node.url}><Icon name="external-link" size={11} /> {node.alt || t("pulls.image")}</WebLink>;
    }
  });
}

function blocks(list: Block[]): ReactNode {
  return list.map((block, i) => {
    switch (block.kind) {
      case "heading":
        return <div key={i} className={`md-h md-h${Math.min(block.level, 4)}`} role="heading" aria-level={Math.min(block.level + 2, 6)}>{inline(block.children)}</div>;
      case "paragraph":
        return <p key={i}>{inline(block.children)}</p>;
      case "code":
        return <pre key={i}>{block.text}</pre>;
      case "quote":
        return <blockquote key={i}>{blocks(block.blocks)}</blockquote>;
      case "rule":
        return <hr key={i} />;
      case "list": {
        const items = block.items.map((item, j) => (
          <li key={j} className={item.done === null ? undefined : "md-task"}>
            {item.done !== null && <input type="checkbox" checked={item.done} readOnly disabled aria-label={t(item.done ? "pulls.taskDone" : "pulls.taskPending")} />}
            {/* A line of text needs no paragraph of its own. */}
            {item.blocks.map((b, k) => (b.kind === "paragraph" && k === 0 ? <Fragment key={k}>{inline(b.children)}</Fragment> : <Fragment key={k}>{blocks([b])}</Fragment>))}
          </li>
        ));
        return block.start === null ? <ul key={i}>{items}</ul> : <ol key={i} start={block.start}>{items}</ol>;
      }
    }
  });
}

/** A text of somebody else's, with its format. `more`: where to read it whole, if it is too long. */
export function Markdown({ text, more }: { text: string; more: string | null }) {
  const { blocks: list, cut } = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="md selectable">
      {blocks(list)}
      {cut && <p>{more ? <WebLink url={more}>{t("pulls.readMore")}</WebLink> : "…"}</p>}
    </div>
  );
}
