import { lexer, type Token, type Tokens } from "marked";
import { Fragment, useMemo, type MouseEvent, type ReactNode } from "react";

import { overviewLinkUrl } from "../../lib/extensionExternalNavigation";

/**
 * The catalogue's extension description, drawn as React elements.
 *
 * The text is written by the extension's author and relayed by CRX搜搜, so it is hostile input. Marked
 * only tokenises it; every element below is created from a fixed list and every piece of text is a React
 * text node, so there is no HTML string that a malformed tag could break out of. Anything not listed
 * (raw HTML first of all) has no element to turn into. Images show their alt text: loading them would
 * tell the author's server who opened the page.
 */
export function ExtensionOverviewMarkdown({ markdown, onOpenLink }: { markdown: string; onOpenLink: (url: string) => void }) {
  const tokens = useMemo(() => tokenize(markdown), [markdown]);
  return <div className="acquisition-detail-markdown">{tokens ? renderTokens(tokens, onOpenLink) : <p>{markdown}</p>}</div>;
}

type OpenLink = (url: string) => void;

/** Marked recurses into nested blocks, so a few kilobytes of ">" exhaust the stack. Undefined then. */
function tokenize(markdown: string): Token[] | undefined {
  try {
    return lexer(markdown);
  } catch {
    return undefined;
  }
}

/** Far deeper than any real description. React recurses into the elements too, and an error there empties the window. */
const MAX_DEPTH = 40;

function renderTokens(tokens: readonly Token[] | undefined, onOpenLink: OpenLink, depth = 0): ReactNode {
  return tokens?.map((token, index) => (
    <Fragment key={index}>{depth < MAX_DEPTH ? renderToken(token as MarkedToken, onOpenLink, depth) : token.raw}</Fragment>
  ));
}

type MarkedToken =
  | Tokens.Blockquote | Tokens.Br | Tokens.Checkbox | Tokens.Code | Tokens.Codespan | Tokens.Def | Tokens.Del | Tokens.Em
  | Tokens.Escape | Tokens.Heading | Tokens.Hr | Tokens.HTML | Tokens.Image | Tokens.Link | Tokens.List | Tokens.Paragraph
  | Tokens.Space | Tokens.Strong | Tokens.Table | Tokens.Tag | Tokens.Text;

function renderToken(token: MarkedToken, onOpenLink: OpenLink, depth: number): ReactNode {
  const renderInner = (tokens?: readonly Token[]) => renderTokens(tokens, onOpenLink, depth + 1);
  const children = () => renderInner((token as { tokens?: Token[] }).tokens);
  switch (token.type) {
    case "blockquote":
      return <blockquote>{children()}</blockquote>;
    case "br":
      return <br />;
    case "code":
      return <pre><code>{token.text}</code></pre>;
    case "checkbox":
      return <input checked={token.checked} disabled readOnly type="checkbox" />;
    case "codespan":
      return <code>{token.text}</code>;
    case "del":
      return <del>{children()}</del>;
    case "em":
      return <em>{children()}</em>;
    case "escape":
      return token.text;
    case "heading": {
      const Heading = HEADINGS[token.depth - 1] ?? "h6";
      return <Heading>{children()}</Heading>;
    }
    case "hr":
      return <hr />;
    case "image":
      return decodeEntities(token.text);
    case "link": {
      const url = overviewLinkUrl(decodeEntities(token.href));
      if (!url) return children();
      return (
        <a
          href={url}
          onClick={(event: MouseEvent) => {
            event.preventDefault();
            onOpenLink(url);
          }}
          rel="noopener noreferrer nofollow"
          target="_blank"
          title={url}
        >
          {children()}
        </a>
      );
    }
    case "list": {
      const items = token.items.map((item, index) => <li key={index}>{renderInner(item.tokens)}</li>);
      return token.ordered ? <ol start={token.start === "" ? undefined : token.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "paragraph":
      return <p>{children()}</p>;
    case "strong":
      return <strong>{children()}</strong>;
    case "table":
      return (
        <table>
          <thead>
            <tr>{token.header.map((cell, index) => <th key={index}>{renderInner(cell.tokens)}</th>)}</tr>
          </thead>
          <tbody>
            {token.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>{row.map((cell, index) => <td key={index}>{renderInner(cell.tokens)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    case "text":
      return "tokens" in token && token.tokens ? children() : decodeEntities(token.text);
    // "html" (block and inline tags), "def", "space" and whatever a later marked adds.
    default:
      return null;
  }
}

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", apos: "'", bull: "•", copy: "©", gt: ">", hellip: "…", ldquo: "“", lsquo: "‘", lt: "<", mdash: "—",
  middot: "·", nbsp: "\u00a0", ndash: "–", quot: "\"", rdquo: "”", reg: "®", rsquo: "’", trade: "™",
};

/** Marked leaves entities for the HTML parser that no longer runs. The result is only ever text or a checked URL. */
function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (match, decimal, hex, name) => {
    if (name) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : match;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
  });
}
