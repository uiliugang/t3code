import { describe, expect, it } from "vite-plus/test";

import {
  compactAccessibilityTree,
  diffAccessibilityTree,
  SnapshotTabState,
} from "./SnapshotPipeline.ts";

const box = (index: number) => `[box=0,${index * 20},1280,20]`;

/** A page shaped like a real app: chrome, a form, a long table, a list, an iframe and a footer. */
const rawTree = () =>
  [
    `- generic [ref=e1] [box=0,0,1280,900]:`,
    `  - banner [ref=e2] ${box(0)}:`,
    `    - generic [ref=e3] [box=0,0,1280,20]:`,
    `      - heading "Acme Console" [level=1] [ref=e4] ${box(0)}`,
    `      - generic [ref=e5] [box=0,0,0,0]:`,
    `      - generic [ref=e6] ${box(0)}:`,
    `        - link "Docs" [ref=e7] ${box(0)}:`,
    `          - /url: https://docs.example.test/`,
    `        - link "Sign out" [ref=e8] ${box(0)}:`,
    `          - /url: https://example.test/sign-out`,
    `    - navigation "Primary" [ref=e9] ${box(0)}:`,
    `      - generic [ref=e10] ${box(0)}:`,
    `        - link "Overview" [ref=e11] ${box(0)}:`,
    `          - /url: /overview`,
    `        - link "Reports" [ref=e12] ${box(0)}:`,
    `          - /url: /reports`,
    `        - link "Settings" [ref=e13] ${box(0)}:`,
    `          - /url: /settings`,
    `  - main [ref=e14] ${box(1)}:`,
    `    - generic [ref=e15] [box=240,20,1040,880]:`,
    `      - heading "Team members" [level=2] [ref=e16] ${box(2)}`,
    `      - text: Manage who can sign in and what they can do.`,
    `      - generic [ref=e17] ${box(3)}:`,
    `        - generic [ref=e18] ${box(3)}:`,
    `          - generic [ref=e19] [box=0,0,0,0]:`,
    `            - text: ""`,
    `            - text: " "`,
    `        - form "Invite member" [ref=e20] ${box(4)}:`,
    `          - heading "Invite someone" [level=3] [ref=e21] ${box(4)}`,
    `          - textbox "Email address" [ref=e22] ${box(4)}: ada@example.test`,
    `          - combobox "Role" [ref=e23] ${box(4)}: Member`,
    `          - button "Send invite" [ref=e24] ${box(4)}`,
    `          - generic [ref=e25] [box=0,0,0,0]:`,
    `      - table "Members" [ref=e26] ${box(5)}:`,
    `        - rowgroup [ref=e27] ${box(5)}:`,
    `          - row "Name Role Actions" [ref=e28] ${box(5)}:`,
    `            - columnheader "Name" [ref=e29] ${box(5)}`,
    `            - columnheader "Role" [ref=e30] ${box(5)}`,
    `            - columnheader "Actions" [ref=e31] ${box(5)}`,
    ...Array.from({ length: 30 }, (_, i) => {
      const base = 40 + i * 4;
      return [
        `          - row "Member ${i + 1}" [ref=e${base}] ${box(6 + i)}:`,
        `            - cell "Member ${i + 1}" [ref=e${base + 1}] ${box(6 + i)}:`,
        `              - text: member${i + 1}@example.test`,
        `            - cell "Member" [ref=e${base + 2}] ${box(6 + i)}:`,
        `              - generic [ref=e${base + 3}] ${box(6 + i)}:`,
        `                - generic [ref=e${base + 3}] ${box(6 + i)}`,
        `            - cell "Actions" [ref=e${base + 4}] ${box(6 + i)}:`,
        `              - button "Edit ${i + 1}" [ref=e${base + 3}] ${box(6 + i)}`,
        `              - button "Remove ${i + 1}" [ref=e${base + 4}] ${box(6 + i)}`,
      ].join("\n");
    }),
    `      - heading "Recent activity" [level=3] [ref=e200] ${box(45)}`,
    `      - list [ref=e201] ${box(46)}:`,
    ...Array.from({ length: 20 }, (_, i) =>
      [
        `        - listitem [ref=e${210 + i}] ${box(46 + i)}:`,
        `          - generic [ref=e${230 + i}] ${box(46 + i)}:`,
        `            - text: Activity item ${i + 1} was recorded.`,
      ].join("\n"),
    ),
    `      - iframe "Payment form" [ref=e300] ${box(66)}:`,
    `        - generic [ref=e301] ${box(66)}:`,
    `          - textbox "Card number" [ref=e302] ${box(66)}: 4242 4242 4242 4242`,
    `          - button "Pay" [ref=e303] ${box(66)}`,
    `      - generic [ref=e304] [box=0,0,0,0]:`,
    `        - generic [ref=e305] [box=0,0,0,0]:`,
    `          - text: "  "`,
    `  - contentinfo [ref=e400] ${box(70)}:`,
    `    - generic [ref=e401] ${box(70)}:`,
    `      - text: "© 2026 Acme. All rights reserved. Built with care for teams that ship."`,
    `      - link "Privacy" [ref=e402] ${box(70)}:`,
    `        - /url: /privacy`,
    `  - dialog "Cookie notice" [ref=e403] ${box(71)}:`,
    `    - generic [ref=e404] ${box(71)}:`,
    `      - text: "We use cookies to remember your preferences and measure what helps."`,
    `      - button "Accept" [ref=e405] ${box(71)}`,
    `      - button "Reject" [ref=e406] ${box(71)}`,
  ].join("\n");

/** What the page shows as visible text; the old snapshot repeated all of it. */
const visibleText = Array.from(
  { length: 120 },
  (_, i) =>
    `Line ${i + 1}: team members, roles and recent activity for the Acme console workspace.`,
).join("\n");

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const ratio = (smaller: string, larger: string) => 1 - bytes(smaller) / bytes(larger);

describe("SnapshotPipeline compaction", () => {
  const original = `${rawTree()}\n${visibleText}`;

  it("shrinks a full page by at least half with the default options", () => {
    const compact = compactAccessibilityTree(rawTree());
    const savings = ratio(compact, original);
    expect(savings).toBeGreaterThanOrEqual(0.5);
  });

  it("shrinks further when only interactive controls are kept", () => {
    const interactive = compactAccessibilityTree(rawTree(), { interactiveOnly: true });
    const savings = ratio(interactive, original);
    expect(savings).toBeGreaterThanOrEqual(0.5);
    expect(interactive).toContain('button "Send invite"');
    expect(interactive).toContain('navigation "Primary"');
    expect(interactive).not.toContain("Activity item");
  });

  it("keeps refs, quoted names and iframe boundaries while collapsing empty containers", () => {
    const compact = compactAccessibilityTree(rawTree(), { interactiveOnly: true });
    expect(compact).toMatch(/button "Send invite" \[ref=e24\]/);
    expect(compact).toMatch(/iframe "Payment form" \[ref=e300\]:/);
    expect(compact).toMatch(/  - textbox "Card number" \[ref=e302\]: 4242 4242 4242 4242/);
    expect(compact).not.toMatch(/generic \[ref=e(5|19|25|304|305)\][^\n]*\n(?=\s*$)/m);
    expect(compact).not.toContain("[box=");
    expect(compact).toContain('link "Privacy" [ref=e402]');
  });

  it("keeps boxes when asked, and drops blank text nodes either way", () => {
    const withBoxes = compactAccessibilityTree(rawTree(), { includeBoxes: true });
    expect(withBoxes).toContain("[box=0,0,1280,20]");
    expect(withBoxes).not.toMatch(/^\s*- text: ""$/m);
    expect(withBoxes).not.toMatch(/^\s*- text: " "$/m);
  });
});

describe("SnapshotPipeline structure", () => {
  it("renders collapsed wrappers at their new depth so the tree reparses to the same shape", () => {
    const nested = [
      `- generic [ref=e1]:`,
      `  - generic:`,
      `    - generic:`,
      `      - button "Deep" [ref=e2]`,
      `      - link "Docs" [ref=e3]:`,
      `        - /url: https://docs.example.test/`,
    ].join("\n");
    const compact = compactAccessibilityTree(nested, { includeBoxes: true });
    expect(compact).toBe(
      [
        `- generic [ref=e1]:`,
        `  - button "Deep" [ref=e2]`,
        `  - link "Docs" [ref=e3]:`,
        `    - /url: https://docs.example.test/`,
      ].join("\n"),
    );
    for (const line of compact.split("\n")) {
      expect(line.length - line.trimStart().length).toBeGreaterThanOrEqual(0);
      expect((line.length - line.trimStart().length) % 2).toBe(0);
    }
    // A reparse after compaction sees exactly the tree that was written.
    expect(diffAccessibilityTree(compact, compact)).toMatchObject({ isDiff: true });
    expect(compactAccessibilityTree(compact, { includeBoxes: true })).toBe(compact);
  });

  it("parses a header Playwright wrapped in single quotes without cutting its ref", () => {
    const compact = compactAccessibilityTree(`- 'heading "Foo: Bar" [ref=e1]':`);
    expect(compact).toBe(`- heading "Foo: Bar" [ref=e1]`);
  });

  it("keeps a linked control's /url metadata under interactiveOnly", () => {
    const tree = [
      `- navigation "Primary" [ref=e1]:`,
      `  - link "Docs" [ref=e2]:`,
      `    - /url: https://docs.example.test/`,
      `  - link "Reports" [ref=e3]:`,
      `    - /url: /reports`,
    ].join("\n");
    const compact = compactAccessibilityTree(tree, { interactiveOnly: true });
    expect(compact).toContain(`link "Docs" [ref=e2]`);
    expect(compact).toContain(`- /url: https://docs.example.test/`);
    expect(compact).toContain(`- /url: /reports`);
  });

  it("collapses long select option lists while preserving head, selected, and tail options", () => {
    const options = Array.from({ length: 40 }, (_, i) =>
      i === 17 ? `    - option "Forum ${i + 1}" [selected]` : `    - option "Forum ${i + 1}"`,
    );
    const tree = [`- form "Post" [ref=e1]:`, `  - combobox "Forum" [ref=e2]:`, ...options].join(
      "\n",
    );
    const compact = compactAccessibilityTree(tree);
    expect(compact).toBe(
      [
        `- form "Post" [ref=e1]:`,
        `  - combobox "Forum" [ref=e2]:`,
        `    - option "Forum 1"`,
        `    - option "Forum 2"`,
        `    - option "Forum 3"`,
        `    - text: ... (14 more options)`,
        `    - option "Forum 18" [selected]`,
        `    - text: ... (20 more options)`,
        `    - option "Forum 39"`,
        `    - option "Forum 40"`,
      ].join("\n"),
    );
    // Selection changes still produce a clean minimal diff, and interactiveOnly keeps the summary.
    const moved = compactAccessibilityTree(
      tree
        .replace(`- option "Forum 18" [selected]`, `- option "Forum 18"`)
        .replace(`- option "Forum 25"`, `- option "Forum 25" [selected]`),
    );
    const diff = diffAccessibilityTree(compact, moved);
    expect(diff.isDiff).toBe(true);
    expect(diff.tree).toContain(`option "Forum 25" [selected]`);
    expect(compactAccessibilityTree(tree, { interactiveOnly: true })).toBe(compact);
  });

  it("keeps short option lists untouched and uses a higher cap for ref-bearing custom listboxes", () => {
    const shortSelect = [
      `- combobox "Sort" [ref=e1]:`,
      ...Array.from({ length: 12 }, (_, i) => `  - option "Item ${i + 1}"`),
    ].join("\n");
    expect(compactAccessibilityTree(shortSelect)).toBe(shortSelect);

    const customListbox = [
      `- listbox "Menu" [ref=e1]:`,
      ...Array.from({ length: 18 }, (_, i) => `  - option "Choice ${i + 1}" [ref=e${i + 2}]`),
    ].join("\n");
    expect(compactAccessibilityTree(customListbox)).toBe(customListbox);

    const largeCustom = [
      `- listbox "Countries" [ref=e1]:`,
      ...Array.from({ length: 30 }, (_, i) => `  - option "Country ${i + 1}" [ref=e${i + 2}]`),
    ].join("\n");
    const collapsed = compactAccessibilityTree(largeCustom);
    expect(collapsed).toContain(`... (25 more options)`);
    expect(collapsed).toContain(`option "Country 1" [ref=e2]`);
    expect(collapsed).toContain(`option "Country 30" [ref=e31]`);
  });

  it("collapses grouped optgroup option lists while keeping selected groups", () => {
    const makeGroup = (label: string, start: number, selectedIndex?: number) => [
      `  - group "${label}":`,
      ...Array.from({ length: 10 }, (_, i) =>
        i === selectedIndex
          ? `    - option "Opt ${start + i}" [selected]`
          : `    - option "Opt ${start + i}"`,
      ),
    ];
    const tree = [
      `- combobox "Region" [ref=e1]:`,
      ...makeGroup("Americas", 1),
      ...makeGroup("Europe", 11, 4),
      ...makeGroup("Asia", 21),
      ...makeGroup("Oceania", 31),
    ].join("\n");
    const compact = compactAccessibilityTree(tree);
    expect(compact).toContain(`group "Americas"`);
    expect(compact).toContain(`group "Europe"`);
    expect(compact).toContain(`option "Opt 15" [selected]`);
    expect(compact).not.toContain(`group "Asia"`);
    expect(compact).toContain(`group "Oceania"`);
    expect(compact).toContain(`... (10 more options)`);
  });

  it("strips redundant cursor=pointer on interactive roles while keeping it on generic nodes", () => {
    const tree = [
      `- navigation [ref=e1]:`,
      `  - link "Home" [ref=e2] [cursor=pointer]:`,
      `    - /url: /`,
      `  - button "Save" [ref=e3] [cursor=pointer]`,
      `  - generic [ref=e4] [cursor=pointer]: Clickable card`,
      `  - generic [ref=e5]:`,
      `  - generic [ref=e6]:`,
      `    - main [ref=e7]:`,
      `      - text: Content`,
    ].join("\n");
    expect(compactAccessibilityTree(tree)).toBe(
      [
        `- navigation [ref=e1]:`,
        `  - link "Home" [ref=e2]:`,
        `    - /url: /`,
        `  - button "Save" [ref=e3]`,
        `  - generic [ref=e4] [cursor=pointer]: Clickable card`,
        `  - main [ref=e7]:`,
        `    - text: Content`,
      ].join("\n"),
    );
  });

  it("prunes static refs conservatively while keeping interactive, stateful, landmark, and named container refs", () => {
    const tree = [
      `- main [ref=e1]:`,
      `  - heading "Orders" [level=1] [ref=e2]`,
      `  - paragraph [ref=e3]: Summary text`,
      `  - generic [ref=e4] [cursor=pointer]: Custom row action`,
      `  - generic [ref=e5] [active]: Active chip`,
      `  - generic "Scrollable feed" [ref=e6]:`,
      `    - dialog "Confirm" [ref=e7]:`,
      `      - button "Delete" [ref=e8]`,
    ].join("\n");
    const pruned = compactAccessibilityTree(tree, { pruneStaticRefs: true });
    expect(pruned).toContain(`- main [ref=e1]:`);
    expect(pruned).toContain(`- heading "Orders" [level=1]`);
    expect(pruned).not.toContain(`heading "Orders" [level=1] [ref=e2]`);
    expect(pruned).toContain(`- paragraph: Summary text`);
    expect(pruned).toContain(`- generic [ref=e4] [cursor=pointer]: Custom row action`);
    expect(pruned).toContain(`- generic [ref=e5] [active]: Active chip`);
    expect(pruned).toContain(`- generic "Scrollable feed" [ref=e6]:`);
    expect(pruned).toContain(`- dialog "Confirm" [ref=e7]:`);
    expect(pruned).toContain(`- button "Delete" [ref=e8]`);

    // interactiveOnly keeps non-standard pointer/active controls too.
    const interactive = compactAccessibilityTree(tree, {
      interactiveOnly: true,
      pruneStaticRefs: true,
    });
    expect(interactive).toContain(`Custom row action`);
    expect(interactive).toContain(`Active chip`);
    expect(interactive).not.toContain(`Summary text`);

    // includeBoxes preserves original refs for coordinate/layout inspection.
    expect(compactAccessibilityTree(tree, { includeBoxes: true, pruneStaticRefs: true })).toContain(
      `heading "Orders" [level=1] [ref=e2]`,
    );
  });

  it("flattens sole/semantic generic wrappers while preserving sibling card boundaries", () => {
    const cards = [
      `- main [ref=e1]:`,
      `  - generic:`,
      `    - generic:`,
      `      - heading "Card A" [level=3]`,
      `      - button "Edit" [ref=e2]`,
      `    - generic:`,
      `      - heading "Card B" [level=3]`,
      `      - button "Edit" [ref=e3]`,
    ].join("\n");
    const compact = compactAccessibilityTree(cards);
    // Outer sole wrapper inside main flattens; the two sibling card wrappers stay distinct.
    expect(compact).toBe(
      [
        `- main [ref=e1]:`,
        `  - generic:`,
        `    - heading "Card A" [level=3]`,
        `    - button "Edit" [ref=e2]`,
        `  - generic:`,
        `    - heading "Card B" [level=3]`,
        `    - button "Edit" [ref=e3]`,
      ].join("\n"),
    );
    expect(compactAccessibilityTree(compact)).toBe(compact);
  });
});

describe("SnapshotPipeline diff", () => {
  it("reports focus moving off the root without replacing its unchanged descendants", () => {
    const previous = [
      "- generic [active] [ref=e1]:",
      '  - button "Save" [ref=e2]',
      ...Array.from({ length: 10 }, (_, index) => `  - text: unchanged ${index}`),
    ].join("\n");
    const current = previous
      .replace(" [active] [ref=e1]", "")
      .replace("[ref=e2]", "[active] [ref=e3]");
    const diff = diffAccessibilityTree(previous, current);
    expect(diff.isDiff).toBe(true);
    expect(diff.tree).toContain('button "Save" [active]');
    expect(diff.tree).not.toContain("unchanged");
  });

  it("prints a shared ancestor once for consecutive sibling changes", () => {
    const previous = [
      `- list "Items" [ref=e1]:`,
      ...Array.from({ length: 10 }, (_, i) =>
        [`  - listitem "Item ${i + 1}" [ref=e${i + 2}]:`, `    - text: value ${i + 1}`].join("\n"),
      ),
    ].join("\n");
    const current = previous.replace("value 1", "changed 1").replace("value 2", "changed 2");
    const diff = diffAccessibilityTree(previous, current);
    expect(diff.isDiff).toBe(true);
    expect(diff.tree).toContain("changed 1");
    expect(diff.tree).toContain("changed 2");
    expect(diff.tree.match(/list "Items"/g)).toHaveLength(1);
  });

  const compact = () => compactAccessibilityTree(rawTree());

  it("returns only the changed form region for a local edit", () => {
    const previous = compact();
    const edited = previous.replace("ada@example.test", "grace@example.test");
    const diff = diffAccessibilityTree(previous, edited);
    expect(diff.isDiff).toBe(true);
    expect(diff.tree).toContain("grace@example.test");
    expect(diff.tree).toContain('form "Invite member"');
    expect(diff.tree).not.toContain("Activity item 1");
    const savings = ratio(diff.tree, edited);
    expect(savings).toBeGreaterThanOrEqual(0.8);
  });

  it("falls back to the whole tree when most of it changed", () => {
    const previous = compact();
    const other = compactAccessibilityTree(
      rawTree().replaceAll("Member", "Guest").replaceAll("button", "link"),
    );
    const diff = diffAccessibilityTree(previous, other);
    expect(diff.isDiff).toBe(false);
    expect(diff.tree).toBe(other);
  });

  it("reports no changes instead of resending the tree", () => {
    const tree = compact();
    const diff = diffAccessibilityTree(tree, tree);
    expect(diff).toMatchObject({ isDiff: true });
    expect(diff.tree).toContain("no changes");
  });

  it("tracks the previous compact tree per tab", () => {
    const state = new SnapshotTabState();
    const first = compactAccessibilityTree(rawTree());
    expect(state.tree(first, true)).toEqual({ tree: first, isDiff: false });
    state.commitTree(first);
    const edited = first.replace("ada@example.test", "grace@example.test");
    const second = state.tree(edited, true);
    expect(second.isDiff).toBe(true);
    expect(second.tree).not.toBe(edited);
  });

  it("detects deleting one of duplicate controls and swapping link URLs", () => {
    const prevButtons = [
      `- main [ref=e1]:`,
      `  - button "Edit" [ref=e2]`,
      `  - button "Edit" [ref=e3]`,
      `  - button "Keep" [ref=e4]`,
      `  - text: stable 1`,
      `  - text: stable 2`,
      `  - text: stable 3`,
    ].join("\n");
    const nextButtons = [
      `- main [ref=e10]:`,
      `  - button "Edit" [ref=e11]`,
      `  - button "Keep" [ref=e12]`,
      `  - text: stable 1`,
      `  - text: stable 2`,
      `  - text: stable 3`,
    ].join("\n");
    const buttonDiff = diffAccessibilityTree(prevButtons, nextButtons);
    expect(buttonDiff.isDiff).toBe(true);
    expect(buttonDiff.tree).toContain(`- - button "Edit"`);

    const prevLinks = [
      `- nav:`,
      `  - link "Alpha" [ref=e1]:`,
      `    - /url: /one`,
      `  - link "Beta" [ref=e2]:`,
      `    - /url: /two`,
      `  - text: a`,
      `  - text: b`,
      `  - text: c`,
      `  - text: d`,
      `  - text: e`,
    ].join("\n");
    const swappedLinks = prevLinks
      .replace(`/url: /one`, `/url: /TMP`)
      .replace(`/url: /two`, `/url: /one`)
      .replace(`/url: /TMP`, `/url: /two`);
    const linkDiff = diffAccessibilityTree(prevLinks, swappedLinks);
    expect(linkDiff.isDiff).toBe(true);
    expect(linkDiff.tree).toContain(`+     - /url: /two`);
    expect(linkDiff.tree).toContain(`+     - /url: /one`);
  });

  it("falls back to a full tree when the snapshot observation profile changes", () => {
    const state = new SnapshotTabState();
    const full = compactAccessibilityTree(rawTree());
    const inter = compactAccessibilityTree(rawTree(), { interactiveOnly: true });
    state.commitTree(full, '["full",null,false,false]');
    expect(state.tree(inter, true, '["full",null,true,false]')).toEqual({
      tree: inter,
      isDiff: false,
    });
  });
});

describe("SnapshotPipeline diagnostics", () => {
  const consoleEntries = [
    { level: "log", text: "booting" },
    { level: "error", text: "first failure" },
  ];
  const networkEntries = [
    { url: "/ok", failed: false, status: 200 },
    { url: "/missing", failed: false, status: 404 },
  ];

  it("returns only new errors by default", () => {
    const state = new SnapshotTabState();
    expect(state.diagnostics({ consoleEntries, networkEntries }, "delta-errors")).toEqual({
      consoleEntries: [{ level: "error", text: "first failure" }],
      networkEntries: [{ url: "/missing", failed: false, status: 404 }],
    });
    state.commitDiagnostics({ consoleEntries, networkEntries });
    expect(
      state.diagnostics(
        {
          consoleEntries: [...consoleEntries, { level: "error", text: "second failure" }],
          networkEntries: [...networkEntries, { url: "/boom", failed: true, status: null }],
        },
        "delta-errors",
      ),
    ).toEqual({
      consoleEntries: [{ level: "error", text: "second failure" }],
      networkEntries: [{ url: "/boom", failed: true, status: null }],
    });
  });

  it("still reports new failures after the bounded ring buffer starts shifting", () => {
    const state = new SnapshotTabState();
    const entries = (size: number) => ({
      consoleEntries: Array.from({ length: size }, (_, i) => ({ level: "log", text: `line ${i}` })),
      networkEntries: Array.from({ length: size }, (_, i) => ({
        url: `/ok/${i}`,
        failed: false,
        status: 200,
      })),
    });
    const buffer = entries(200);
    state.commitDiagnostics(buffer);
    // The server's buffers hold the newest 200 entries, so a new one pushes the oldest out.
    buffer.consoleEntries.shift();
    buffer.consoleEntries.push({ level: "error", text: "new failure" });
    buffer.networkEntries.shift();
    buffer.networkEntries.push({ url: "/boom", failed: true, status: 500 });
    expect(state.diagnostics(buffer, "delta-errors")).toEqual({
      consoleEntries: [{ level: "error", text: "new failure" }],
      networkEntries: [{ url: "/boom", failed: true, status: 500 }],
    });
  });

  it("reports every entry once the buffer has rolled past the last seen one", () => {
    const state = new SnapshotTabState();
    const buffer = {
      consoleEntries: Array.from({ length: 200 }, (_, i) => ({ level: "log", text: `line ${i}` })),
      networkEntries: Array.from({ length: 200 }, (_, i) => ({
        url: `/ok/${i}`,
        failed: false,
        status: 200,
      })),
    };
    state.commitDiagnostics(buffer);
    buffer.consoleEntries.splice(0, 200);
    buffer.networkEntries.splice(0, 200);
    buffer.consoleEntries.push({ level: "error", text: "after rollover" });
    buffer.networkEntries.push({ url: "/boom", failed: true, status: 500 });
    expect(state.diagnostics(buffer, "delta-errors")).toEqual({
      consoleEntries: [{ level: "error", text: "after rollover" }],
      networkEntries: [{ url: "/boom", failed: true, status: 500 }],
    });
  });

  it("returns everything or nothing on request", () => {
    const state = new SnapshotTabState();
    state.commitDiagnostics({ consoleEntries, networkEntries });
    expect(state.diagnostics({ consoleEntries, networkEntries }, "all")).toEqual({
      consoleEntries,
      networkEntries,
    });
    expect(state.diagnostics({ consoleEntries, networkEntries }, "none")).toEqual({
      consoleEntries: [],
      networkEntries: [],
    });
  });
});
