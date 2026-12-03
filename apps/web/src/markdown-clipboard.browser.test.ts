import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "./markdown/wordsHast";
import { restorePastedMarkdownLinks } from "./markdown-clipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "line breaks within a link",
      plain: "First\nSecond",
      html: '<a href="https://example.com/">First<br>Second</a>',
      expected: "[First](https://example.com/)\n[Second](https://example.com/)",
    },
    {
      case: "a backslash immediately before a link",
      plain: "\\Guide",
      html: '\\<a href="https://example.com/">Guide</a>',
      expected: "\\\\[Guide](https://example.com/)",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "visible labels surrounded by hidden content",
      plain: "Read the guide.",
      html: '<span hidden>Skip</span>Read <a href="https://example.com/guide">the <span style="display: none">hidden </span>guide</a>.',
      expected: "Read [the guide](https://example.com/guide).",
    },
    {
      case: "visible link overrides inside a hidden ancestor",
      plain: "Guide",
      html: '<span style="visibility:hidden">Skip <a style="visibility:visible" href="https://example.com/"><span style="display:none;visibility:visible">Skip </span>Guide</a></span>',
      expected: "[Guide](https://example.com/)",
    },
    {
      case: "destinations without an external link scheme and anchors with no label",
      plain: "Local, unavailable, and !Guide",
      html: '<a href="/local">Local</a>, <a>unavailable</a>, and !<a href="https://example.com/guide">Guide</a><a href="https://example.com/empty"></a>',
      expected: "Local, unavailable, and \\![Guide](https://example.com/guide)",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "bare web addresses that URL normalization rewrites",
      plain:
        "See https://t3.codes, https://de.wikipedia.org/wiki/Straße, https://T3.CODES/docs, https://t3.codes:443/docs, http://t3.codes:80/docs, https://t3.codes?q=1, and https://t3.codes#top.",
      html: '<p>See <a href="https://t3.codes/">https://t3.codes</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://t3.codes/docs">https://T3.CODES/docs</a>, <a href="https://t3.codes/docs">https://t3.codes:443/docs</a>, <a href="http://t3.codes/docs">http://t3.codes:80/docs</a>, <a href="https://t3.codes/?q=1">https://t3.codes?q=1</a>, and <a href="https://t3.codes/#top">https://t3.codes#top</a>.</p>',
      expected:
        "See https://t3.codes, https://de.wikipedia.org/wiki/Straße, https://T3.CODES/docs, https://t3.codes:443/docs, http://t3.codes:80/docs, https://t3.codes?q=1, and https://t3.codes#top.",
    },
    {
      case: "URL-shaped labels whose destination differs or cannot autolink bare",
      plain:
        "Check https://t3.codes, https://t3.codes/docs, http://t3.codes, https://T3.CODES/docs., and https://t3.codes/a b.",
      html: '<p>Check <a href="https://example.org/other">https://t3.codes</a>, <a href="https://t3.codes/docs/">https://t3.codes/docs</a>, <a href="https://t3.codes/">http://t3.codes</a>, <a href="https://t3.codes/docs.">https://T3.CODES/docs.</a>, and <a href="https://t3.codes/a%20b">https://t3.codes/a b</a>.</p>',
      expected:
        "Check [https://t3.codes](https://example.org/other), [https://t3.codes/docs](https://t3.codes/docs/), [http://t3.codes](https://t3.codes/), [https://T3.CODES/docs.](https://t3.codes/docs.), and [https://t3.codes/a b](https://t3.codes/a%20b).",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });

  it("round trips literal entity names in the destination", () => {
    const text = restorePastedMarkdownLinks(
      "Guide",
      '<a href="https://example.com/?q=&amp;copy;">Guide</a>',
    );
    expect(markdownTree(text)).toMatchObject({
      children: [
        {
          tagName: "p",
          children: [{ tagName: "a", properties: { href: "https://example.com/?q=&copy;" } }],
        },
      ],
    });
  });
});
