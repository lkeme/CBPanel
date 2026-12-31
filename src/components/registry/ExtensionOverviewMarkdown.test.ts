import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { byTag, click, find, mount } from "../../testing/reactDom";
import { ExtensionOverviewMarkdown } from "./ExtensionOverviewMarkdown";

const render = (markdown: string) =>
  renderToStaticMarkup(React.createElement(ExtensionOverviewMarkdown, { markdown, onOpenLink: () => undefined }));

/**
 * The markup comes from React, which escapes every "<" that is not a tag it created. So the tags in the
 * string are the live elements, and each has to be one of these with nothing but these attributes.
 */
const ALLOWED: Record<string, RegExp> = {
  a: /^ href="https:\/\/[^"]*" rel="noopener noreferrer nofollow" target="_blank" title="https:\/\/[^"]*"$/,
  div: /^ class="acquisition-detail-markdown"$/,
  input: /^ disabled="" readOnly="" type="checkbox"( checked="")?\/$/,
  ol: /^( start="\d+")?$/,
};
const PLAIN = new Set([
  "blockquote", "br", "code", "del", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "p", "pre", "strong",
  "table", "tbody", "td", "th", "thead", "tr", "ul",
]);

function assertOnlyAllowedElements(html: string, source: string) {
  assert.equal(html.replace(/<[^<>]*>/g, "").search(/[<>]/), -1, `stray bracket for ${source}: ${html}`);
  for (const [tag, name, attributes] of html.matchAll(/<\/?([^\s/>]+)([^>]*)>/g)) {
    if (tag.startsWith("</")) continue;
    if (PLAIN.has(name!)) assert.match(attributes!, /^\/?$/, `${tag} for ${source}`);
    else assert.match(attributes!, ALLOWED[name!] ?? /^\b$/, `${tag} for ${source}`);
  }
}

const TAGS = [
  "<img src=x onerror=alert(1) / >",
  "<img/src=x/onerror=alert(1)>",
  "<img src=x onerror=alert(1)>",
  "<img src=x onerror=alert(1)",
  "<svg/onload=alert(1)>",
  "<svg><script>alert(1)</script></svg>",
  "<svg><animate onbegin=alert(1) attributeName=x dur=1s>",
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<script>alert(1)</script>",
  "<script src=//evil.example/x.js></script >",
  "<style>*{background:url(//evil.example)}</style>",
  "<iframe srcdoc='<script>alert(1)</script>'>",
  "<a href=javascript:alert(1)>x</a>",
  "<form action=//evil.example><input name=q><button>go</button></form>",
  "<details open ontoggle=alert(1)>",
  "<base href=//evil.example>",
  "<meta http-equiv=refresh content='0;url=//evil.example'>",
  "<!--><img src=x onerror=alert(1)>-->",
  "<![CDATA[<img src=x onerror=alert(1)>]]>",
  "<?x <img src=x onerror=alert(1)>?>",
  "<IMG SRC=x ONERROR=alert(1)\u000c/ >",
  "<\u0000img src=x onerror=alert(1)>",
  "&lt;img src=x onerror=alert(1)&gt;",
  "&#60;img src=x onerror=alert(1)&#62;",
  "&#x3c;script&#x3e;alert(1)",
];

test("no payload in any position becomes an element that is not on the list", () => {
  const positions: Array<(tag: string) => string> = [
    (tag) => tag,
    (tag) => `a ${tag} b`,
    ...["code", "kbd", "pre", "script", "samp", "a", "p", "div"].flatMap((name) => [
      (tag: string) => `a <${name}>${tag}</${name}> b`,
      (tag: string) => `a <${name}>${tag}`,
      (tag: string) => `<${name}>\n${tag}\n</${name}>`,
    ]),
    (tag) => `\`${tag}\``,
    (tag) => `\`\`\`${tag}\n${tag}\n\`\`\``,
    (tag) => `# ${tag}`,
    (tag) => `- [ ] ${tag}\n- ${tag}`,
    (tag) => `> ${tag}`,
    (tag) => `| ${tag} | b |\n| --- | --- |\n| ${tag} | c |`,
    (tag) => `**${tag}** ~~${tag}~~ *${tag}*`,
    (tag) => `[${tag}](https://example.com "${tag}")`,
    (tag) => `![${tag}](https://example.com/x.png "${tag}")`,
    (tag) => `[x][ref]\n\n[ref]: https://example.com "${tag}"`,
  ];
  for (const tag of TAGS) for (const position of positions) assertOnlyAllowedElements(render(position(tag)), position(tag));
});

test("the reviewed payload is shown as the text it is", () => {
  assert.equal(
    render("a <code><img src=x onerror=alert(1) / ></code> b"),
    '<div class="acquisition-detail-markdown"><p>a &lt;img src=x onerror=alert(1) / &gt; b</p></div>',
  );
});

test("only plain https addresses become links", () => {
  for (const href of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "javascript&colon;alert(1)",
    "javascript&#58;alert(1)",
    "java&#10;script:alert(1)",
    "&#x6a;avascript:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/svg+xml;base64,PHN2Zy8+",
    "vbscript:x",
    "file:///etc/passwd",
    "blob:https://example.com/x",
    "http://example.com",
    "//example.com",
    "/api/state",
    "#x",
    "tauri://localhost",
    "https://github.com@evil.example/",
  ]) {
    for (const source of [`[label](${href})`, `[label](<${href}>)`, `<${href}>`, `[label][r]\n\n[r]: ${href}`]) {
      assert.doesNotMatch(render(source), /<a/, source);
    }
  }
  assert.match(render("[label](https://example.com/a?b=1&amp;c=2)"), /href="https:\/\/example\.com\/a\?b=1&amp;c=2"/);
  // The destination is what the tooltip shows, whatever title the author wrote.
  assert.match(render('[label](https://example.com "https://bank.example")'), /title="https:\/\/example\.com\/"/);
});

test("ordinary markdown keeps its structure and its characters", () => {
  assert.equal(
    render("## A &amp; B\n\n1. **x** `a<b`\n2. [y](https://e.example/)\n\n***\n\n```js\nif (a < b) {}\n```\n\n| h |\n| --- |\n| c |\n\n![alt &quot;t&quot;](https://e.example/p.png)"),
    '<div class="acquisition-detail-markdown"><h2>A &amp; B</h2>'
      + '<ol start="1"><li><strong>x</strong> <code>a&lt;b</code></li>'
      + '<li><a href="https://e.example/" rel="noopener noreferrer nofollow" target="_blank" title="https://e.example/">y</a></li></ol>'
      + "<hr/><pre><code>if (a &lt; b) {}</code></pre>"
      + "<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>c</td></tr></tbody></table>"
      + "<p>alt &quot;t&quot;</p></div>",
  );
});

test("a click hands the checked address to the app instead of following the link", async () => {
  const opened: string[] = [];
  const view = await mount(React.createElement(ExtensionOverviewMarkdown, {
    markdown: "[docs](https://example.com/docs)",
    onOpenLink: (url: string) => opened.push(url),
  }));
  let prevented = false;
  const listener = (event: Event) => { prevented = event.defaultPrevented; };
  window.addEventListener("click", listener);
  await click(find(byTag("a")));
  window.removeEventListener("click", listener);
  assert.deepEqual(opened, ["https://example.com/docs"]);
  assert.ok(prevented);
  await view.unmount();
});

test("an overview nested past any real use still shows its text instead of taking the panel down", async () => {
  // The server passes on up to 8192 characters.
  for (const mark of [">", "> ", "- "]) {
    for (const length of [100, 1500, 3000, 8180]) {
      const view = await mount(React.createElement(ExtensionOverviewMarkdown, {
        markdown: `${mark.repeat(length / mark.length)}the end`,
        onOpenLink: () => undefined,
      }));
      assert.match(view.container.textContent!, /the end$/, `${length} characters of "${mark}"`);
      await view.unmount();
    }
  }
  assert.equal(render("> > - **a**"), '<div class="acquisition-detail-markdown"><blockquote><blockquote><ul><li><strong>a</strong></li></ul></blockquote></blockquote></div>');
});
