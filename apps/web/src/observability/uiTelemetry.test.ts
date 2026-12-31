import type { AnyRouter } from "@tanstack/react-router";
import * as Exit from "effect/Exit";
import * as Tracer from "effect/Tracer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
import { sanitizeShortcutCommand } from "../shortcuts/dispatcher";
import {
  performanceTimeToEpochNanos,
  nowEpochNanos,
  recordClientSpan,
  setDelegate,
} from "./clientTracer";
import {
  extractSanitizedActionTarget,
  recordUiAction,
  sanitizeErrorSummary,
  sanitizeRouteTemplate,
  sanitizeTelemetryToken,
  startUiTelemetry,
} from "./uiTelemetry";

interface RecordedSpan {
  readonly name: string;
  readonly startTime: bigint;
  endTime: bigint | undefined;
  exit: Exit.Exit<unknown, unknown> | undefined;
  readonly attributes: Map<string, unknown>;
}

function makeFakeTracer() {
  const spans: RecordedSpan[] = [];
  const tracer = Tracer.make({
    span(options) {
      const attributes = new Map<string, unknown>();
      let status: Tracer.SpanStatus = { _tag: "Started", startTime: options.startTime };
      const record: RecordedSpan = {
        name: options.name,
        startTime: options.startTime,
        endTime: undefined,
        exit: undefined,
        attributes,
      };
      spans.push(record);
      return {
        _tag: "Span",
        name: options.name,
        spanId: "0000000000000001",
        traceId: "00000000000000000000000000000001",
        parent: options.parent,
        annotations: options.annotations,
        get status() {
          return status;
        },
        attributes,
        links: options.links,
        sampled: options.sampled,
        kind: options.kind,
        end(endTime, exit) {
          record.endTime = endTime;
          record.exit = exit;
          status = { _tag: "Ended", startTime: options.startTime, endTime, exit };
        },
        attribute(key, value) {
          attributes.set(key, value);
        },
        event() {},
        addLinks() {},
      };
    },
  });
  return { tracer, spans };
}

const serializeSpans = (spans: ReadonlyArray<RecordedSpan>): string =>
  JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      attributes: Object.fromEntries(span.attributes),
      startTime: span.startTime.toString(),
      endTime: span.endTime?.toString(),
    })),
  );

const attributesOf = (span: RecordedSpan | undefined): Record<string, unknown> => {
  if (span === undefined) throw new Error("Expected span");
  return Object.fromEntries(span.attributes);
};

const exitTextOf = (span: RecordedSpan | undefined): string => {
  if (span === undefined || span.exit === undefined) return "";
  try {
    return JSON.stringify(span.exit, (_key, value: unknown) => {
      if (typeof value === "bigint") return value.toString();
      if (value instanceof Error) return value.message;
      return value;
    });
  } catch {
    return String(span.exit);
  }
};

type Listener = (event: unknown) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, Array<{ listener: Listener; capture: boolean }>>();

  addEventListener(
    type: string,
    listener: Listener,
    options?: boolean | { readonly capture?: boolean; readonly passive?: boolean },
  ): void {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const list = this.listeners.get(type) ?? [];
    list.push({ listener, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: Listener,
    options?: boolean | { readonly capture?: boolean },
  ): void {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const list = this.listeners.get(type) ?? [];
    const index = list.findIndex(
      (entry) => entry.listener === listener && entry.capture === capture,
    );
    if (index >= 0) list.splice(index, 1);
  }

  emit(type: string, event: unknown): void {
    for (const entry of this.listeners.get(type) ?? []) {
      entry.listener(event);
    }
  }

  listenerCount(): number {
    let count = 0;
    for (const list of this.listeners.values()) count += list.length;
    return count;
  }
}

class FakeDocument extends FakeEventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  hidden = false;

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.visibilityState = hidden ? "hidden" : "visible";
  }
}

class FakeWindow extends FakeEventTarget {
  readonly location = { origin: "https://app.example", href: "https://app.example/" };
}

class FakeElement {
  readonly tagName: string;
  readonly accessedAttributes: string[] = [];
  private readonly attributes = new Map<string, string>();
  private readonly children: FakeElement[] = [];
  private parent: FakeElement | null = null;

  constructor(tagName: string, attributes: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [name, value] of Object.entries(attributes)) {
      this.attributes.set(name.toLowerCase(), value);
    }
  }

  appendChildren(...children: FakeElement[]): this {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
    return this;
  }

  get parentElement(): FakeElement | null {
    return this.parent;
  }

  getAttribute(name: string): string | null {
    this.accessedAttributes.push(name.toLowerCase());
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSimple(part.trim()));
  }

  private matchesSimple(selector: string): boolean {
    const attribute = /^\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attribute !== null) {
      const name = (attribute[1] ?? "").toLowerCase();
      if (!this.attributes.has(name)) return false;
      const expected = attribute[2];
      if (expected === undefined) return true;
      return this.attributes.get(name) === expected;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this;
    while (current !== null) {
      if (current.matches(selector)) return current;
      current = current.parent;
    }
    return null;
  }

  get textContent(): string {
    throw new Error("telemetry must not read textContent");
  }

  get innerText(): string {
    throw new Error("telemetry must not read innerText");
  }

  get value(): string {
    throw new Error("telemetry must not read value");
  }

  get placeholder(): string {
    throw new Error("telemetry must not read placeholder");
  }

  get title(): string {
    throw new Error("telemetry must not read title");
  }

  get href(): string {
    throw new Error("telemetry must not read href");
  }

  get src(): string {
    throw new Error("telemetry must not read src");
  }

  get alt(): string {
    throw new Error("telemetry must not read alt");
  }
}

class FakeAnimationFrames {
  private nextId = 1;
  private readonly queue = new Map<number, () => void>();

  readonly request = vi.fn((callback: () => void) => {
    const id = this.nextId;
    this.nextId += 1;
    this.queue.set(id, callback);
    return id;
  });

  readonly cancel = vi.fn((id: number) => {
    this.queue.delete(id);
  });

  runNext(): boolean {
    const next = this.queue.entries().next();
    if (next.done) return false;
    const [id, callback] = next.value;
    this.queue.delete(id);
    callback();
    return true;
  }

  get pending(): number {
    return this.queue.size;
  }
}

interface MatchFixture {
  readonly routeId: string;
  readonly params?: Record<string, string>;
}

interface NavigationFixture {
  readonly fromPathname: string;
  readonly toPathname: string;
  readonly toMatch: MatchFixture;
}

class FakeRouter {
  state: {
    matches: Array<{ readonly routeId: string; readonly params: Record<string, string> }>;
    location: { readonly pathname: string };
  };
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(routeId: string, pathname: string, params: Record<string, string> = {}) {
    this.state = {
      matches: [{ routeId, params }],
      location: { pathname },
    };
  }

  subscribe(type: string, handler: (event: unknown) => void): () => void {
    const set = this.listeners.get(type) ?? new Set<(event: unknown) => void>();
    set.add(handler);
    this.listeners.set(type, set);
    return () => {
      set.delete(handler);
    };
  }

  emit(type: string, event: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  beginNavigation(fixture: NavigationFixture): void {
    this.emit("onBeforeLoad", {
      fromLocation: { pathname: fixture.fromPathname },
      toLocation: { pathname: fixture.toPathname },
    });
  }

  resolveNavigation(fixture: NavigationFixture): void {
    this.state = {
      matches: [
        {
          routeId: fixture.toMatch.routeId,
          params: fixture.toMatch.params ?? {},
        },
      ],
      location: { pathname: fixture.toPathname },
    };
    this.emit("onResolved", {
      fromLocation: { pathname: fixture.fromPathname },
      toLocation: { pathname: fixture.toPathname },
    });
  }

  asRouter(): AnyRouter {
    return this as unknown as AnyRouter;
  }
}

class FakePerformanceObserver {
  static supportedEntryTypes: ReadonlyArray<string> = [];
  static instances: FakePerformanceObserver[] = [];

  readonly observed: Array<Record<string, unknown>> = [];
  disconnected = false;
  private readonly callback: (list: { getEntries(): ReadonlyArray<PerformanceEntry> }) => void;

  constructor(callback: (list: { getEntries(): ReadonlyArray<PerformanceEntry> }) => void) {
    this.callback = callback;
    FakePerformanceObserver.instances.push(this);
  }

  observe(options: Record<string, unknown>): void {
    this.observed.push(options);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  emit(entries: ReadonlyArray<unknown>): void {
    this.callback({ getEntries: () => entries as unknown as ReadonlyArray<PerformanceEntry> });
  }

  static reset(supportedEntryTypes: ReadonlyArray<string>): void {
    FakePerformanceObserver.supportedEntryTypes = supportedEntryTypes;
    FakePerformanceObserver.instances = [];
  }
}

function createClock(start: number) {
  let value = start;
  return {
    now: () => value,
    set(next: number) {
      value = next;
    },
    advance(by: number) {
      value += by;
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const callbacks = new Map<number, () => void>();
  const scheduled: Array<number> = [];
  return {
    setTimeout: vi.fn((callback: () => void, ms: number) => {
      const id = nextId;
      nextId += 1;
      callbacks.set(id, callback);
      scheduled.push(ms);
      return id;
    }),
    clearTimeout: vi.fn((id: number) => {
      callbacks.delete(id);
    }),
    runNext(): boolean {
      const next = callbacks.entries().next();
      if (next.done) return false;
      const [id, callback] = next.value;
      callbacks.delete(id);
      callback();
      return true;
    },
    runAll(): void {
      while (callbacks.size > 0) {
        const [id, callback] = callbacks.entries().next().value as [number, () => void];
        callbacks.delete(id);
        callback();
      }
    },
    get pending(): number {
      return callbacks.size;
    },
    scheduled,
  };
}

function epochNanos(ms: number): bigint {
  return BigInt(Math.trunc(ms * 1_000_000));
}

const activeDisposers: Array<() => void> = [];

function setupTelemetry(options: {
  readonly routeId: string;
  readonly pathname: string;
  readonly params?: Record<string, string>;
  readonly supportedEntryTypes?: ReadonlyArray<string>;
  readonly emptyInitialMatches?: boolean;
}) {
  const router = new FakeRouter(options.routeId, options.pathname, options.params ?? {});
  if (options.emptyInitialMatches === true) {
    router.state = { ...router.state, matches: [] };
  }
  const document = new FakeDocument();
  const window = new FakeWindow();
  const frames = new FakeAnimationFrames();
  const timers = createFakeTimers();
  const clock = createClock(1_000);
  const { tracer, spans } = makeFakeTracer();
  FakePerformanceObserver.reset(options.supportedEntryTypes ?? []);
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("location", { origin: "https://app.example", href: "https://app.example/" });
  vi.stubGlobal("PerformanceObserver", FakePerformanceObserver);
  vi.stubGlobal("HTMLElement", FakeElement);
  setDelegate(tracer);
  const dispose = startUiTelemetry(router.asRouter(), {
    now: clock.now,
    epochNanos,
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  activeDisposers.push(dispose);
  return { router, document, window, frames, timers, clock, spans, dispose };
}

afterEach(() => {
  for (const dispose of activeDisposers.splice(0)) {
    dispose();
  }
  setDelegate(null);
  FakePerformanceObserver.reset([]);
  vi.unstubAllGlobals();
});

describe("uiTelemetry sanitizers", () => {
  it("collapses dynamic project script commands before reporting shortcuts", () => {
    expect(sanitizeShortcutCommand("script.deploy-acme-prod.run")).toBe("script.run");
    expect(sanitizeShortcutCommand("script.run")).toBe("script.run");
    expect(sanitizeShortcutCommand("chat.new")).toBe("chat.new");
    expect(sanitizeShortcutCommand("script.deploy-acme-prod.other")).toBe(
      "script.deploy-acme-prod.other",
    );
  });

  it("builds low-cardinality route templates without queries, hashes, ids or paths", () => {
    expect(
      sanitizeRouteTemplate({
        routeId: "/_chat/$environmentId/$threadId?wsTicket=secret#frag",
      }),
    ).toBe("/_chat/$environmentId/$threadId");
    expect(
      sanitizeRouteTemplate({
        pathname: "/environment-secret/thread-secret?wsTicket=secret&dpop=token#frag",
      }),
    ).toBe("/:id/:id");
    expect(sanitizeRouteTemplate({ pathname: "/draft/draft-secret?token=abc" })).toBe("/draft/:id");
    expect(sanitizeRouteTemplate({ pathname: "/threads/via-1/env-2/thread-3?q=secret" })).toBe(
      "/threads/:id/:id/:id",
    );
    expect(
      sanitizeRouteTemplate({
        pathname: "/linked/via-1/env-2/thread-3#section",
      }),
    ).toBe("/linked/:id/:id/:id");
    expect(
      sanitizeRouteTemplate({
        pathname: "/123e4567-e89b-12d3-a456-426614174000/12345/abcdef123456",
      }),
    ).toBe("/:id/:id/:id");
    expect(sanitizeRouteTemplate({ pathname: "/bot:lane:secret-lane" })).toBe("/:id");
    expect(sanitizeRouteTemplate({ pathname: "/Users/alice/secret/file.ts" })).toBe(
      "/:id/:id/:id/:id",
    );
    expect(sanitizeRouteTemplate({ pathname: "/settings/general?q=my%20query" })).toBe(
      "/settings/general",
    );
    expect(sanitizeRouteTemplate({ pathname: `/${"a".repeat(200)}` }).length).toBeLessThanOrEqual(
      96,
    );
    expect(sanitizeRouteTemplate({})).toBe("unknown");
  });

  it("rejects credential-looking tokens and normalizes embedded ids", () => {
    expect(sanitizeTelemetryToken("sidebar-menu-button")).toBe("sidebar-menu-button");
    expect(sanitizeTelemetryToken("mode.files")).toBe("mode.files");
    expect(sanitizeTelemetryToken("thread-12345678-1234-1234-1234-123456789012")).toBe("thread-id");
    expect(sanitizeTelemetryToken("item1234")).toBe("itemid");
    expect(sanitizeTelemetryToken("tokenabcdef123456")).toBe("tokenid");

    for (const rejected of [
      "",
      "has space",
      "/Users/alice",
      "a\\b",
      "a?b",
      "a#b",
      "a=b",
      "a@b",
      "a&b",
      "sk-secret",
      "ghp_secret",
      "gho_secret",
      "github_pat_secret",
      "Bearer token",
      "eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "-leading",
      "x".repeat(300),
    ]) {
      expect(sanitizeTelemetryToken(rejected)).toBeNull();
    }
  });

  it("never reads text, labels, values or links when extracting action targets", () => {
    const main = new FakeElement("main");
    const field = new FakeElement("input", {
      type: "password",
      value: "my-secret-password",
      "aria-label": "Secret Thread Title",
    });
    main.appendChildren(field);
    expect(extractSanitizedActionTarget(field as unknown as EventTarget)).toBeNull();
    expect(field.accessedAttributes).not.toContain("value");
    expect(field.accessedAttributes).not.toContain("aria-label");
  });
});

describe("uiTelemetry error sanitization", () => {
  it("only emits whitelisted structural fields and never echoes error text", () => {
    vi.stubGlobal("location", { origin: "https://app.example", href: "https://app.example/" });
    const result = sanitizeErrorSummary({
      kind: "error",
      error: Object.assign(
        new Error(
          'Failed https://app.example/cb?wsTicket=secret at /Users/alice/secret/app.ts Authorization: Bearer abc.def.ghi {"password":"example-pass"} sk-abcdef123456 ghp_secretToken user@example.com\nsecond line',
        ),
        { name: "TypeError" },
      ),
      filename: "/Users/alice/project/dist/app.def45678.js?token=abc#frag",
      lineno: 12,
      colno: 34,
    });
    expect(result).toEqual({
      errorName: "TypeError",
      category: "type_error",
      summary: "TypeError",
      origin: "same_origin",
    });
    for (const secret of [
      "Failed",
      "app.example",
      "wsTicket",
      "Users",
      "alice",
      "Authorization",
      "Bearer",
      "abc.def.ghi",
      "password",
      "example-pass",
      "sk-",
      "ghp_",
      "user@example.com",
      "second line",
      "app.def45678.js",
    ]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it("rejects arbitrary error names and script filenames behind a closed allowlist", () => {
    vi.stubGlobal("location", { origin: "https://app.example", href: "https://app.example/" });
    const sameOrigin = sanitizeErrorSummary({
      kind: "error",
      error: Object.assign(new Error("secret body"), {
        name: "ClientProjectApolloFailure",
        _tag: "BearerAlphaError",
      }),
      filename: "https://app.example/client-project-private.js",
      lineno: 1,
      colno: 2,
    });
    expect(sameOrigin).toEqual({
      errorName: "Error",
      category: "runtime_error",
      summary: "Error",
      origin: "same_origin",
    });
    expect(JSON.stringify(sameOrigin)).not.toContain("ClientProjectApolloFailure");
    expect(JSON.stringify(sameOrigin)).not.toContain("BearerAlphaError");
    expect(JSON.stringify(sameOrigin)).not.toContain("client-project-private.js");

    const crossOrigin = sanitizeErrorSummary({
      kind: "unhandledrejection",
      error: { name: "BearerAlphaError", _tag: "ClientProjectApolloFailure" },
      filename: "https://cdn.other.test/client-project-private.js",
    });
    expect(crossOrigin).toEqual({
      errorName: "UnhandledRejection",
      category: "unhandled_rejection",
      summary: "UnhandledRejection",
      origin: "cross_origin",
    });
  });

  it("never echoes authorization, credentials, private prose, paths or URLs", () => {
    const cases = [
      "Authorization: Bearer abc.def.ghi",
      '{"password":"example-pass"}',
      "My secret note about project X",
      "Failed at /Users/alice/secret/app.ts and https://app.example/private?token=secret",
    ];
    for (const message of cases) {
      const result = sanitizeErrorSummary({
        kind: "error",
        error: { name: "Error", message },
      });
      expect(result.errorName).toBe("Error");
      expect(result.category).toBe("runtime_error");
      expect(result.summary).toBe("Error");
      for (const fragment of [
        "Bearer",
        "abc.def.ghi",
        "password",
        "example-pass",
        "My secret note",
        "project X",
        "/Users/alice",
        "app.example",
        "token=secret",
      ]) {
        expect(result.summary).not.toContain(fragment);
      }
    }
  });

  it("derives the category and tag only from whitelisted labels", () => {
    expect(
      sanitizeErrorSummary({
        kind: "error",
        error: { name: "SyntaxError", _tag: "ChunkLoadError", message: "secret body" },
      }),
    ).toMatchObject({
      errorName: "SyntaxError",
      errorTag: "ChunkLoadError",
      category: "chunk_load",
      summary: "SyntaxError:ChunkLoadError",
    });
    expect(
      sanitizeErrorSummary({
        kind: "error",
        error: { name: "DOMException", message: "secret body" },
      }).category,
    ).toBe("dom_exception");
    expect(
      sanitizeErrorSummary({
        kind: "unhandledrejection",
        error: { name: "sk-secret", _tag: "not a label", message: "secret body" },
      }),
    ).toMatchObject({
      errorName: "UnhandledRejection",
      category: "unhandled_rejection",
      summary: "UnhandledRejection",
    });
    expect(sanitizeErrorSummary({ kind: "error", message: "boom" })).toMatchObject({
      errorName: "Error",
      category: "runtime_error",
      summary: "Error",
    });
  });
});

describe("uiTelemetry early span buffering", () => {
  it("flushes early spans in order when a delegate is installed and bounds the queue", () => {
    setDelegate(null);
    for (let index = 0; index < 70; index += 1) {
      recordClientSpan({
        name: `early-${index}`,
        startTimeNs: 100n,
        endTimeNs: 50n,
        attributes: { "index.value": index, "skip.me": undefined },
      });
    }
    const { tracer, spans } = makeFakeTracer();
    setDelegate(tracer);
    expect(spans).toHaveLength(64);
    expect(spans.map((span) => span.name)).toEqual(
      Array.from({ length: 64 }, (_, index) => `early-${index + 6}`),
    );
    expect(spans[0]?.endTime).toBe(100n);
    expect(attributesOf(spans[0])).toEqual({ "index.value": 6 });
    expect(spans[0]?.exit === undefined ? false : Exit.isSuccess(spans[0].exit)).toBe(true);

    setDelegate(null);
    recordClientSpan({ name: "late", startTimeNs: 1n, endTimeNs: 2n });
    setDelegate(null);
    setDelegate(tracer);
    expect(spans).toHaveLength(65);
    expect(spans.at(-1)?.name).toBe("late");
  });

  it("keeps early spans queued across the first setDelegate(null) and flushes them on install", () => {
    setDelegate(null);
    recordClientSpan({ name: "bootstrap-early", startTimeNs: 10n, endTimeNs: 20n });
    // Startup calls setDelegate(null) before any runtime or delegate exists.
    setDelegate(null);
    const { tracer, spans } = makeFakeTracer();
    setDelegate(tracer);
    expect(spans.map((span) => span.name)).toContain("bootstrap-early");
    expect(spans.find((span) => span.name === "bootstrap-early")?.endTime).toBe(20n);
  });

  it("converts performance readings to epoch nanoseconds with a wall-clock fallback", () => {
    vi.stubGlobal("performance", { timeOrigin: 1_000, now: () => 5 });
    expect(nowEpochNanos()).toBe(1_005_000_000n);
    expect(performanceTimeToEpochNanos(20)).toBe(1_020_000_000n);
    expect(performanceTimeToEpochNanos(Number.NaN)).toBe(1_005_000_000n);
    expect(performanceTimeToEpochNanos(Number.POSITIVE_INFINITY)).toBe(1_005_000_000n);
  });
});

describe("startUiTelemetry privacy and collectors", () => {
  it("records clicks on controls without leaking text, labels, values, paths or credentials", () => {
    const { document, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const main = new FakeElement("main");
    const plainButton = new FakeElement("button", {
      "aria-label": "Secret Thread Title",
      title: "Secret Thread Title",
    });
    const sidebar = new FakeElement("aside", { "data-slot": "sidebar" });
    const sidebarButton = new FakeElement("button", {
      "data-sidebar": "sidebar-menu-button",
      "aria-label": "/Users/alice/secret",
      title: "Secret Thread Title",
    });
    sidebar.appendChildren(sidebarButton);
    const palette = new FakeElement("div", { "data-command-palette": "" });
    const commandItem = new FakeElement("button", {
      "data-ui-action": "command-item",
      "aria-label": "Secret Thread Title",
    });
    palette.appendChildren(commandItem);
    const menu = new FakeElement("div", { role: "menu" });
    const menuItem = new FakeElement("button", {
      role: "menuitem",
      "data-command-id": "menu-item",
    });
    menu.appendChildren(menuItem);
    const link = new FakeElement("a", {
      href: "https://app.example/?wsTicket=secret&dpop=secret",
      title: "/Users/alice/secret",
      "data-testid": "link-item",
    });
    const passwordInput = new FakeElement("input", {
      type: "password",
      value: "my-secret-password",
      placeholder: "my-secret-password",
      "aria-label": "my-secret-password",
    });
    const textArea = new FakeElement("textarea", {
      placeholder: "my-secret-password",
      "aria-label": "my-secret-password",
    });
    const editable = new FakeElement("div", { contenteditable: "true" });
    const editableChild = new FakeElement("span", {
      "data-ui-action": "leaky-editable",
      "aria-label": "my-secret-password",
    });
    editable.appendChildren(editableChild);
    main.appendChildren(
      plainButton,
      sidebar,
      palette,
      menu,
      link,
      passwordInput,
      textArea,
      editable,
    );

    const click = (target: FakeElement) =>
      document.emit("click", { target: target as unknown as EventTarget });
    click(passwordInput);
    click(textArea);
    click(editableChild);
    expect(spans).toHaveLength(0);

    click(plainButton);
    click(sidebarButton);
    click(commandItem);
    click(menuItem);
    click(link);

    expect(spans.map((span) => span.name)).toEqual([
      "ui.action",
      "ui.action",
      "ui.action",
      "ui.action",
      "ui.action",
    ]);
    expect(spans.map((span) => span.attributes.get("ui.action.id"))).toEqual([
      "main.button",
      "sidebar.sidebar-menu-button",
      "command_palette.command-item",
      "menu.menu-item",
      "main.a",
    ]);
    expect(spans.map((span) => span.attributes.get("ui.action.category"))).toEqual([
      "control",
      "control",
      "command_palette",
      "menu",
      "navigation",
    ]);
    const serialized = serializeSpans(spans);
    for (const secret of [
      "Secret Thread Title",
      "/Users/alice/secret",
      "wsTicket",
      "dpop",
      "my-secret-password",
      "sk-",
      "Bearer",
      "link-item",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(link.accessedAttributes).not.toContain("data-testid");
    for (const element of [
      plainButton,
      sidebarButton,
      commandItem,
      menuItem,
      link,
      passwordInput,
      textArea,
      editableChild,
    ]) {
      for (const forbidden of [
        "aria-label",
        "title",
        "href",
        "src",
        "alt",
        "placeholder",
        "value",
      ]) {
        expect(element.accessedAttributes).not.toContain(forbidden);
      }
    }
  });

  it("measures route changes and thread switches without raw ids or query parameters", () => {
    const { router, frames, clock, spans } = setupTelemetry({
      routeId: "/_chat/$environmentId/$threadId",
      pathname: "/env-secret-1/thread-secret-1",
      params: { environmentId: "env-secret-1", threadId: "thread-secret-1" },
    });

    const routeNav: NavigationFixture = {
      fromPathname: "/env-secret-1/thread-secret-1",
      toPathname: "/settings/general?wsTicket=secret",
      toMatch: { routeId: "/settings/general" },
    };
    router.beginNavigation(routeNav);
    clock.set(1_012);
    router.resolveNavigation(routeNav);
    expect(spans).toHaveLength(0);
    expect(frames.pending).toBe(1);
    clock.set(1_040);
    expect(frames.runNext()).toBe(true);
    clock.set(1_055);
    expect(frames.runNext()).toBe(true);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe("ui.navigation.route_change");
    expect(attributesOf(spans[0])).toEqual({
      "ui.route.from": "/_chat/$environmentId/$threadId",
      "ui.route.to": "/settings/general",
      "ui.navigation.commit_ms": 12,
      "ui.navigation.first_frame_ms": 55,
      "ui.navigation.page_hidden": false,
    });
    expect(spans[0]?.startTime).toBe(epochNanos(1_000));
    expect(spans[0]?.endTime).toBe(epochNanos(1_055));
    const routeSerialized = serializeSpans(spans);
    for (const secret of ["env-secret-1", "thread-secret-1", "wsTicket", "secret", "?"]) {
      expect(routeSerialized).not.toContain(secret);
    }

    const settingsToThread: NavigationFixture = {
      fromPathname: "/settings/general",
      toPathname: "/env-secret-1/thread-secret-1",
      toMatch: {
        routeId: "/_chat/$environmentId/$threadId",
        params: { environmentId: "env-secret-1", threadId: "thread-secret-1" },
      },
    };
    router.beginNavigation(settingsToThread);
    clock.set(1_500);
    router.resolveNavigation(settingsToThread);
    clock.set(1_510);
    frames.runNext();
    clock.set(1_520);
    frames.runNext();
    const firstThreadSpan = spans.at(-1);
    expect(firstThreadSpan?.name).toBe("ui.navigation.thread_switch");
    expect(attributesOf(firstThreadSpan)).toMatchObject({
      "ui.thread.kind": "server",
      "ui.thread.cross_environment": false,
    });

    const threadNav: NavigationFixture = {
      fromPathname: "/env-secret-1/thread-secret-1",
      toPathname: "/env-secret-2/thread-secret-2?dpop=secret",
      toMatch: {
        routeId: "/_chat/$environmentId/$threadId",
        params: { environmentId: "env-secret-2", threadId: "thread-secret-2" },
      },
    };
    clock.set(2_000);
    router.beginNavigation(threadNav);
    clock.set(2_010);
    router.resolveNavigation(threadNav);
    clock.set(2_020);
    frames.runNext();
    clock.set(2_030);
    frames.runNext();
    const threadSpan = spans.at(-1);
    expect(threadSpan?.name).toBe("ui.navigation.thread_switch");
    expect(attributesOf(threadSpan)).toEqual({
      "ui.route.from": "/_chat/$environmentId/$threadId",
      "ui.route.to": "/_chat/$environmentId/$threadId",
      "ui.thread.kind": "server",
      "ui.thread.cross_environment": true,
      "ui.navigation.commit_ms": 10,
      "ui.navigation.first_frame_ms": 30,
      "ui.navigation.page_hidden": false,
    });
    const threadSerialized = serializeSpans([threadSpan as RecordedSpan]);
    for (const secret of ["env-secret-2", "thread-secret-2", "dpop", "secret"]) {
      expect(threadSerialized).not.toContain(secret);
    }

    const linkedNav: NavigationFixture = {
      fromPathname: "/env-secret-2/thread-secret-2",
      toPathname: "/linked/via-env/linked-env/linked-thread",
      toMatch: {
        routeId: "/_chat/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: "via-env",
          linkedEnvironmentId: "linked-env",
          linkedThreadId: "linked-thread",
        },
      },
    };
    clock.set(3_000);
    router.beginNavigation(linkedNav);
    clock.set(3_005);
    router.resolveNavigation(linkedNav);
    clock.set(3_010);
    frames.runNext();
    clock.set(3_015);
    frames.runNext();
    const linkedSpan = spans.at(-1);
    expect(linkedSpan?.name).toBe("ui.navigation.thread_switch");
    expect(linkedSpan?.attributes.get("ui.thread.kind")).toBe("linked");
    expect(linkedSpan?.attributes.get("ui.thread.cross_environment")).toBe(true);
  });

  it("finishes a pending first-frame measurement when the page becomes hidden", () => {
    const { router, document, frames, clock, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const nav: NavigationFixture = {
      fromPathname: "/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    clock.set(1_010);
    router.resolveNavigation(nav);
    expect(frames.pending).toBe(1);
    // The page hides long after commit; the span must not be stretched to the hidden moment.
    clock.set(61_010);
    document.setHidden(true);
    document.emit("visibilitychange", {});
    expect(spans).toHaveLength(1);
    expect(attributesOf(spans[0])).toMatchObject({
      "ui.navigation.first_frame_ms": 0,
      "ui.navigation.page_hidden": true,
    });
    expect(spans[0]?.endTime).toBe(epochNanos(1_010));
    expect(frames.cancel).toHaveBeenCalled();
    expect(frames.runNext()).toBe(false);
  });

  it("does not drop a pending first frame when a same-route navigation starts", () => {
    const { router, frames, clock, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const nav: NavigationFixture = {
      fromPathname: "/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    clock.set(1_010);
    router.resolveNavigation(nav);
    expect(frames.pending).toBe(1);
    // router.invalidate() fires onBeforeLoad with the same route before the first frame lands.
    router.beginNavigation({
      fromPathname: "/welcome",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    });
    expect(frames.pending).toBe(1);
    clock.set(1_030);
    frames.runNext();
    clock.set(1_040);
    frames.runNext();
    expect(spans.map((span) => span.name)).toEqual(["ui.navigation.route_change"]);
    expect(attributesOf(spans[0])).toMatchObject({
      "ui.route.to": "/welcome",
      "ui.navigation.first_frame_ms": 40,
    });
    expect(spans[0]?.endTime).toBe(epochNanos(1_040));
  });

  it("establishes the first resolved route on cold start without reporting a switch", () => {
    const { router, frames, clock, spans } = setupTelemetry({
      routeId: "/",
      pathname: "/",
      emptyInitialMatches: true,
    });
    const chatMatch: MatchFixture = {
      routeId: "/_chat/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    };
    const coldStart: NavigationFixture = {
      fromPathname: "/",
      toPathname: "/env-1/thread-1",
      toMatch: chatMatch,
    };
    router.beginNavigation(coldStart);
    clock.set(1_005);
    router.resolveNavigation(coldStart);
    expect(spans).toHaveLength(0);
    expect(frames.pending).toBe(0);

    const routeNav: NavigationFixture = {
      fromPathname: "/env-1/thread-1",
      toPathname: "/settings/general",
      toMatch: { routeId: "/settings/general" },
    };
    router.beginNavigation(routeNav);
    clock.set(1_050);
    router.resolveNavigation(routeNav);
    clock.set(1_060);
    frames.runNext();
    clock.set(1_070);
    frames.runNext();
    expect(spans).toHaveLength(1);
    expect(attributesOf(spans[0])).toMatchObject({
      "ui.route.from": "/_chat/$environmentId/$threadId",
      "ui.route.to": "/settings/general",
    });
  });

  it("never leaks dynamic data-testid values from clicks or slow INP observations", () => {
    const { document, window, spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const sidebar = new FakeElement("aside", { "data-slot": "sidebar" });
    const button = new FakeElement("button", {
      "data-testid": "sidebar-terminal-status-thread:acme-prod",
      "data-slot": "button",
    });
    sidebar.appendChildren(button);
    document.emit("click", { target: button as unknown as EventTarget });
    expect(button.accessedAttributes).not.toContain("data-testid");
    expect(spans.map((span) => span.attributes.get("ui.action.id"))).toEqual(["sidebar.button"]);

    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    observer.emit([
      {
        name: "click",
        startTime: 500,
        duration: 260,
        interactionId: 201,
        processingStart: 510,
        processingEnd: 560,
        target: button,
      },
    ]);
    timers.runAll();
    const inpSpan = spans.find((span) => span.name === "ui.performance.inp");
    expect(inpSpan?.attributes.get("ui.action.id")).toBe("sidebar.button");
    const serialized = `${serializeSpans(spans)} ${exitTextOf(inpSpan)} ${JSON.stringify(spans.map((span) => Object.fromEntries(span.attributes)))}`;
    expect(serialized).not.toContain("acme-prod");
    expect(serialized).not.toContain("thread:acme-prod");
    expect(window.listenerCount()).toBeGreaterThan(0);
  });

  it("merges slow events for one interaction into one max-duration span in either order", () => {
    const { spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");

    observer.emit([
      {
        name: "pointerdown",
        startTime: 100,
        duration: 240,
        interactionId: 101,
        processingStart: 110,
        processingEnd: 150,
      },
    ]);
    observer.emit([
      {
        name: "click",
        startTime: 100,
        duration: 320,
        interactionId: 101,
        processingStart: 110,
        processingEnd: 190,
      },
    ]);
    timers.runAll();

    observer.emit([
      {
        name: "click",
        startTime: 400,
        duration: 320,
        interactionId: 102,
        processingStart: 410,
        processingEnd: 490,
      },
    ]);
    observer.emit([
      {
        name: "pointerdown",
        startTime: 400,
        duration: 240,
        interactionId: 102,
        processingStart: 410,
        processingEnd: 450,
      },
    ]);
    timers.runAll();

    const inpSpans = spans.filter((span) => span.name === "ui.performance.inp");
    expect(inpSpans).toHaveLength(2);
    expect(inpSpans.map((span) => span.attributes.get("ui.inp.duration_ms"))).toEqual([320, 320]);
    expect(inpSpans.map((span) => span.startTime)).toEqual([epochNanos(100), epochNanos(400)]);
    expect(inpSpans.map((span) => span.endTime)).toEqual([epochNanos(420), epochNanos(720)]);
    expect(inpSpans.map((span) => span.attributes.get("ui.event.type"))).toEqual([
      "click",
      "click",
    ]);
  });

  it("flushes pending slow interactions on pagehide without waiting for the window", () => {
    const { window, spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    observer.emit([
      {
        name: "click",
        startTime: 500,
        duration: 260,
        interactionId: 301,
        processingStart: 510,
        processingEnd: 560,
      },
    ]);
    expect(spans.filter((span) => span.name === "ui.performance.inp")).toHaveLength(0);
    window.emit("pagehide", {});
    expect(spans.filter((span) => span.name === "ui.performance.inp")).toHaveLength(1);
    expect(timers.clearTimeout).toHaveBeenCalled();
    timers.runAll();
    expect(spans.filter((span) => span.name === "ui.performance.inp")).toHaveLength(1);
  });

  it("flushes overlapping interactions at their own deadlines without truncating later ones", () => {
    const { clock, spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    clock.set(1_000);
    observer.emit([
      {
        name: "click",
        startTime: 0,
        duration: 260,
        interactionId: 41,
        processingStart: 10,
        processingEnd: 40,
      },
    ]);
    expect(timers.pending).toBe(1);

    clock.set(1_090);
    observer.emit([
      {
        name: "pointerdown",
        startTime: 90,
        duration: 210,
        interactionId: 42,
        processingStart: 100,
        processingEnd: 130,
      },
    ]);

    clock.set(1_100);
    expect(timers.runNext()).toBe(true);
    let inpSpans = spans.filter((span) => span.name === "ui.performance.inp");
    expect(inpSpans).toHaveLength(1);
    expect(inpSpans[0]?.attributes.get("ui.event.type")).toBe("click");
    expect(inpSpans[0]?.attributes.get("ui.inp.duration_ms")).toBe(260);
    expect(timers.pending).toBe(1);

    clock.set(1_120);
    observer.emit([
      {
        name: "click",
        startTime: 120,
        duration: 480,
        interactionId: 42,
        processingStart: 130,
        processingEnd: 180,
      },
    ]);
    expect(timers.pending).toBe(1);

    clock.set(1_190);
    expect(timers.runNext()).toBe(true);
    inpSpans = spans.filter((span) => span.name === "ui.performance.inp");
    expect(inpSpans).toHaveLength(2);
    expect(inpSpans[1]?.attributes.get("ui.inp.duration_ms")).toBe(480);
    expect(inpSpans[1]?.attributes.get("ui.event.type")).toBe("click");
    expect(timers.pending).toBe(0);
  });

  it("attributes a pending INP to the route captured when the event happened", () => {
    const { router, clock, spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    clock.set(1_000);
    observer.emit([
      {
        name: "click",
        startTime: 0,
        duration: 300,
        interactionId: 51,
        processingStart: 10,
        processingEnd: 50,
      },
    ]);
    const nav: NavigationFixture = {
      fromPathname: "/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    router.resolveNavigation(nav);
    clock.set(1_100);
    timers.runNext();
    const inpSpan = spans.find((span) => span.name === "ui.performance.inp");
    expect(inpSpan?.attributes.get("ui.route")).toBe("/settings/general");
  });

  it("resolves INP route from entry.startTime after a click-triggered navigation commits", () => {
    const { router, clock, spans, timers } = setupTelemetry({
      routeId: "/_chat/settings/general",
      pathname: "/_chat/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    const nav: NavigationFixture = {
      fromPathname: "/_chat/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    clock.set(180);
    router.resolveNavigation(nav);
    clock.set(380);
    observer.emit([
      {
        name: "click",
        startTime: 100,
        duration: 260,
        interactionId: 401,
        processingStart: 110,
        processingEnd: 200,
      },
    ]);
    timers.runAll();
    const inpSpan = spans.find((span) => span.name === "ui.performance.inp");
    expect(inpSpan?.attributes.get("ui.route")).toBe("/_chat/settings/general");
  });

  it("breaks INP ties deterministically by larger startTime then event type", () => {
    const { spans, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event"],
    });
    const observer = FakePerformanceObserver.instances.find(
      (candidate) => candidate.observed[0]?.type === "event",
    );
    if (observer === undefined) throw new Error("Expected event observer");
    observer.emit([
      {
        name: "pointerdown",
        startTime: 500,
        duration: 260,
        interactionId: 61,
        processingStart: 510,
        processingEnd: 540,
      },
      {
        name: "click",
        startTime: 500,
        duration: 260,
        interactionId: 61,
        processingStart: 510,
        processingEnd: 540,
      },
    ]);
    observer.emit([
      {
        name: "keydown",
        startTime: 700,
        duration: 260,
        interactionId: 62,
        processingStart: 710,
        processingEnd: 740,
      },
      {
        name: "keydown",
        startTime: 650,
        duration: 260,
        interactionId: 62,
        processingStart: 660,
        processingEnd: 690,
      },
    ]);
    timers.runAll();
    const inpSpans = spans.filter((span) => span.name === "ui.performance.inp");
    expect(inpSpans).toHaveLength(2);
    expect(inpSpans[0]?.attributes.get("ui.event.type")).toBe("click");
    expect(inpSpans[1]?.startTime).toBe(epochNanos(700));
  });

  it("excludes background time when the page hid before navigation resolved", () => {
    const { router, document, frames, clock, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const nav: NavigationFixture = {
      fromPathname: "/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    document.setHidden(true);
    document.emit("visibilitychange", {});
    clock.set(61_000);
    document.setHidden(false);
    router.resolveNavigation(nav);

    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe("ui.navigation.route_change");
    expect(attributesOf(spans[0])).toEqual({
      "ui.route.from": "/settings/general",
      "ui.route.to": "/welcome",
      "ui.navigation.commit_ms": 0,
      "ui.navigation.first_frame_ms": 0,
      "ui.navigation.page_hidden": true,
    });
    expect(spans[0]?.startTime).toBe(epochNanos(1_000));
    expect(spans[0]?.endTime).toBe(epochNanos(1_000));
    expect(frames.request).not.toHaveBeenCalled();
  });

  it("classifies deeply nested controls and Text node click targets by landmark", () => {
    const { document, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const main = new FakeElement("main");
    const sidebarButton = new FakeElement("button", { "data-sidebar": "deep-sidebar" });
    // Ten wrapper levels sit between the button and its sidebar landmark.
    let sidebarInner: FakeElement = sidebarButton;
    for (let index = 0; index < 10; index += 1) {
      const wrapper = new FakeElement("div");
      wrapper.appendChildren(sidebarInner);
      sidebarInner = wrapper;
    }
    const sidebar = new FakeElement("aside", { "data-slot": "sidebar" });
    const sidebarListbox = new FakeElement("ul", { role: "listbox" });
    const sidebarOption = new FakeElement("li", {
      role: "option",
      "data-ui-action": "sidebar-item",
    });
    sidebarListbox.appendChildren(sidebarOption);
    sidebar.appendChildren(sidebarInner, sidebarListbox);

    // Nine divs plus a listbox and a dialog sit between the palette option and its palette marker.
    const paletteItem = new FakeElement("button", {
      role: "option",
      "data-ui-action": "deep-command",
    });
    let paletteInner: FakeElement = paletteItem;
    for (let index = 0; index < 9; index += 1) {
      const wrapper = new FakeElement("div");
      wrapper.appendChildren(paletteInner);
      paletteInner = wrapper;
    }
    const paletteListbox = new FakeElement("div", { role: "listbox" });
    paletteListbox.appendChildren(paletteInner);
    const paletteDialog = new FakeElement("div", { role: "dialog" });
    paletteDialog.appendChildren(paletteListbox);
    const palette = new FakeElement("div", { "data-command-palette": "" });
    palette.appendChildren(paletteDialog);
    main.appendChildren(sidebar, palette);

    document.emit("click", { target: sidebarButton as unknown as EventTarget });
    document.emit("click", { target: paletteItem as unknown as EventTarget });
    document.emit("click", { target: sidebarOption as unknown as EventTarget });
    const textNode = Object.create(null) as { parentElement?: unknown };
    textNode.parentElement = sidebarButton;
    document.emit("click", { target: textNode as unknown as EventTarget });

    expect(spans.map((span) => span.attributes.get("ui.action.landmark"))).toEqual([
      "sidebar",
      "command_palette",
      "sidebar",
      "sidebar",
    ]);
    expect(spans.map((span) => span.attributes.get("ui.action.id"))).toEqual([
      "sidebar.deep-sidebar",
      "command_palette.deep-command",
      "sidebar.sidebar-item",
      "sidebar.deep-sidebar",
    ]);
    expect(spans.map((span) => span.attributes.get("ui.action.category"))).toEqual([
      "control",
      "command_palette",
      "control",
      "control",
    ]);
  });

  it("records INP and long tasks through PerformanceObserver without leaking URLs", () => {
    const { document, spans, clock, timers } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event", "longtask"],
    });
    expect(FakePerformanceObserver.instances).toHaveLength(2);
    const eventObserver = FakePerformanceObserver.instances.find(
      (observer) => observer.observed[0]?.type === "event",
    );
    const longTaskObserver = FakePerformanceObserver.instances.find(
      (observer) => observer.observed[0]?.type === "longtask",
    );
    expect(eventObserver?.observed[0]).toEqual({
      type: "event",
      buffered: false,
      durationThreshold: 200,
    });
    expect(longTaskObserver?.observed[0]).toEqual({ type: "longtask", buffered: false });
    if (eventObserver === undefined || longTaskObserver === undefined) {
      throw new Error("Expected both performance observers");
    }

    const main = new FakeElement("main");
    const target = new FakeElement("button", { "data-ui-action": "inp-button" });
    main.appendChildren(target);

    eventObserver.emit([
      { name: "click", startTime: 400, duration: 180, interactionId: 7 },
      {
        name: "click",
        startTime: 500,
        duration: 260,
        interactionId: 42,
        processingStart: 550,
        processingEnd: 620,
        target,
      },
      {
        name: "click",
        startTime: 500,
        duration: 240,
        interactionId: 42,
        processingStart: 550,
        processingEnd: 620,
      },
      {
        name: "click",
        startTime: 500,
        duration: 260,
        interactionId: 42,
        processingStart: 550,
        processingEnd: 620,
      },
      { name: "scroll", startTime: 600, duration: 500, interactionId: 0 },
    ]);
    expect(spans.filter((span) => span.name === "ui.performance.inp")).toHaveLength(0);
    expect(timers.scheduled).toContain(100);
    timers.runAll();
    const inpSpans = spans.filter((span) => span.name === "ui.performance.inp");
    expect(inpSpans).toHaveLength(1);
    expect(attributesOf(inpSpans[0])).toEqual({
      "ui.route": "/settings/general",
      "ui.event.type": "click",
      "ui.inp.duration_ms": 260,
      "ui.inp.input_delay_ms": 50,
      "ui.inp.processing_ms": 70,
      "ui.inp.presentation_delay_ms": 140,
      "ui.inp.interaction_id_present": true,
      "ui.action.id": "main.inp-button",
    });
    expect(inpSpans[0]?.startTime).toBe(epochNanos(500));
    expect(inpSpans[0]?.endTime).toBe(epochNanos(760));

    eventObserver.emit([
      {
        name: "click",
        startTime: 700,
        duration: 300,
        interactionId: 42,
        processingStart: 750,
        processingEnd: 820,
      },
    ]);
    timers.runAll();
    // An interaction id is emitted at most once even if a later entry reports a larger duration.
    expect(spans.filter((span) => span.name === "ui.performance.inp")).toHaveLength(1);

    clock.set(5_000);
    longTaskObserver.emit([
      { name: "self", startTime: 800, duration: 80, attribution: [] },
      {
        name: "longtask",
        startTime: 900,
        duration: 150,
        attribution: [
          {
            name: "https://cdn.evil.test/secret.js",
            containerType: "window",
            containerSrc: "https://cdn.evil.test/secret.js",
          },
        ],
      },
      {
        name: "longtask",
        startTime: 1_100,
        duration: 200,
        attribution: [{ containerType: "iframe", containerSrc: "https://evil.test/frame.html" }],
      },
    ]);
    const longTaskSpans = spans.filter((span) => span.name === "ui.performance.long_task");
    expect(longTaskSpans).toHaveLength(2);
    expect(attributesOf(longTaskSpans[0])).toEqual({
      "ui.route": "/settings/general",
      "ui.long_task.duration_ms": 150,
      "ui.long_task.attribution": "cross-origin",
    });
    expect(longTaskSpans[0]?.startTime).toBe(epochNanos(900));
    expect(longTaskSpans[0]?.endTime).toBe(epochNanos(1_050));
    expect(attributesOf(longTaskSpans[1])).toMatchObject({
      "ui.long_task.attribution": "iframe",
    });

    clock.set(6_000);
    eventObserver.emit([
      {
        name: "click",
        startTime: Number.NaN,
        duration: 220,
        interactionId: 77,
        processingStart: Number.NaN,
        processingEnd: Number.NaN,
      },
    ]);
    timers.runAll();
    const fallbackInp = spans.filter((span) => span.name === "ui.performance.inp").at(-1);
    expect(fallbackInp?.startTime).toBe(epochNanos(5_780));
    expect(fallbackInp?.endTime).toBe(epochNanos(6_000));

    clock.set(6_500);
    longTaskObserver.emit([{ name: "longtask", startTime: Number.NaN, duration: 120 }]);
    const fallbackLongTask = spans
      .filter((span) => span.name === "ui.performance.long_task")
      .at(-1);
    expect(fallbackLongTask?.startTime).toBe(epochNanos(6_380));
    expect(fallbackLongTask?.endTime).toBe(epochNanos(6_500));

    const serialized = serializeSpans(longTaskSpans);
    expect(serialized).not.toContain("evil.test");
    expect(serialized).not.toContain("secret.js");
    expect(serialized).not.toContain("containerSrc");
    expect(document.listenerCount()).toBeGreaterThan(0);
  });

  it("classifies real browser long-task attribution shapes and attributes late entries to the source route", () => {
    const { router, clock, spans } = setupTelemetry({
      routeId: "/_chat/settings/general",
      pathname: "/_chat/settings/general",
      supportedEntryTypes: ["longtask"],
    });
    const longTaskObserver = FakePerformanceObserver.instances.find(
      (observer) => observer.observed[0]?.type === "longtask",
    );
    if (longTaskObserver === undefined) throw new Error("Expected longtask observer");
    const nav: NavigationFixture = {
      fromPathname: "/_chat/settings/general",
      toPathname: "/welcome",
      toMatch: { routeId: "/welcome" },
    };
    router.beginNavigation(nav);
    clock.set(500);
    router.resolveNavigation(nav);
    clock.set(2_000);
    longTaskObserver.emit([
      {
        name: "self",
        startTime: 100,
        duration: 150,
        attribution: [{ name: "unknown", containerType: "window", containerSrc: "" }],
      },
      {
        name: "unknown",
        startTime: 200,
        duration: 150,
        attribution: [{ name: "unknown", containerType: "window", containerSrc: "" }],
      },
      {
        name: "self",
        startTime: 300,
        duration: 150,
        attribution: [{ name: "unknown", containerType: "iframe", containerSrc: "" }],
      },
      {
        name: "cross-origin-descendant",
        startTime: 400,
        duration: 150,
        attribution: [
          {
            name: "unknown",
            containerType: "window",
            containerSrc: "https://third-party.test/app.js",
          },
        ],
      },
    ]);
    const longTaskSpans = spans.filter((span) => span.name === "ui.performance.long_task");
    expect(longTaskSpans.map((span) => span.attributes.get("ui.long_task.attribution"))).toEqual([
      "self",
      "unknown",
      "iframe",
      "cross-origin",
    ]);
    for (const span of longTaskSpans) {
      expect(span.attributes.get("ui.route")).toBe("/_chat/settings/general");
    }
  });

  it("records uncaught errors and rejections with strict whitelisted summaries and dedupe", () => {
    const { window, clock, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    const error = Object.assign(
      new Error(
        'Failed https://app.example/cb?wsTicket=secret at /Users/alice/secret/app.ts Authorization: Bearer abc.def.ghi {"password":"example-pass"} My secret note about project X sk-abcdef123456 user@example.com',
      ),
      { name: "TypeError" },
    );
    const errorEvent = {
      error,
      message: error.message,
      filename: "/Users/alice/project/dist/app.def45678.js?token=abc",
      lineno: 12,
      colno: 34,
    };
    window.emit("error", errorEvent);
    const errorSpans = spans.filter((span) => span.name === "ui.error");
    expect(errorSpans).toHaveLength(1);
    const first = errorSpans[0];
    expect(first?.exit !== undefined && Exit.isFailure(first.exit)).toBe(true);
    expect(attributesOf(first)).toEqual({
      "ui.error.kind": "error",
      "ui.error.name": "TypeError",
      "ui.error.category": "type_error",
      "ui.error.origin": "same_origin",
      "ui.error.summary": "TypeError",
      "ui.route": "/settings/general",
    });
    const serialized = `${serializeSpans(errorSpans)} ${exitTextOf(first)}`;
    for (const secret of [
      "Failed",
      "app.example",
      "wsTicket",
      "Users",
      "alice",
      "Authorization",
      "Bearer",
      "abc.def.ghi",
      "password",
      "example-pass",
      "My secret note",
      "project X",
      "sk-",
      "user@example.com",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    window.emit("error", errorEvent);
    expect(spans.filter((span) => span.name === "ui.error")).toHaveLength(1);

    clock.advance(6_000);
    window.emit("error", errorEvent);
    expect(spans.filter((span) => span.name === "ui.error")).toHaveLength(2);

    window.emit("unhandledrejection", {
      reason: new Error(
        'Rejected at /home/alice/project with ghp_secretToken123 {"password":"example-pass"}',
      ),
    });
    const rejectionSpan = spans.at(-1);
    expect(rejectionSpan?.name).toBe("ui.error");
    expect(rejectionSpan?.exit !== undefined && Exit.isFailure(rejectionSpan.exit)).toBe(true);
    expect(attributesOf(rejectionSpan)).toEqual({
      "ui.error.kind": "unhandledrejection",
      "ui.error.name": "Error",
      "ui.error.category": "unhandled_rejection",
      "ui.error.summary": "Error",
      "ui.route": "/settings/general",
    });
    const rejectionSerialized = `${serializeSpans([rejectionSpan as RecordedSpan])} ${exitTextOf(rejectionSpan)}`;
    expect(rejectionSerialized).not.toContain("alice");
    expect(rejectionSerialized).not.toContain("ghp_");
    expect(rejectionSerialized).not.toContain("example-pass");
    expect(rejectionSerialized).not.toContain("password");

    window.emit("unhandledrejection", {
      reason: "token=eyJhbGciOiJIUzI1NiJ9.payload.signature",
    });
    const stringRejection = spans.at(-1);
    expect(attributesOf(stringRejection)).toMatchObject({
      "ui.error.kind": "unhandledrejection",
      "ui.error.name": "UnhandledRejection",
      "ui.error.category": "unhandled_rejection",
      "ui.error.summary": "UnhandledRejection",
    });
    expect(
      `${serializeSpans([stringRejection as RecordedSpan])} ${exitTextOf(stringRejection)}`,
    ).not.toContain("eyJ");
  });

  it("never leaks private error names or script filenames into ui.error spans or exits", () => {
    const { window, spans } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
    });
    window.emit("error", {
      error: Object.assign(new Error("secret body"), {
        name: "ClientProjectApolloFailure",
        _tag: "BearerAlphaError",
      }),
      message: "secret body",
      filename: "https://app.example/client-project-private.js",
      lineno: 1,
      colno: 2,
    });
    const errorSpans = spans.filter((span) => span.name === "ui.error");
    expect(errorSpans).toHaveLength(1);
    expect(attributesOf(errorSpans[0])).toEqual({
      "ui.error.kind": "error",
      "ui.error.name": "Error",
      "ui.error.category": "runtime_error",
      "ui.error.origin": "same_origin",
      "ui.error.summary": "Error",
      "ui.route": "/settings/general",
    });
    const serialized = `${serializeSpans(errorSpans)} ${exitTextOf(errorSpans[0])} ${JSON.stringify(Object.fromEntries(errorSpans[0]?.attributes ?? []))}`;
    for (const leak of [
      "ClientProjectApolloFailure",
      "BearerAlphaError",
      "client-project-private.js",
      "app.example",
    ]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("does not write unrelated stores, validates tokens and removes every listener on dispose", () => {
    useCommandPaletteStore.setState(
      { open: false, mode: "command", openIntent: null, session: 0 },
      true,
    );
    let storeWrites = 0;
    const unsubscribeStore = useCommandPaletteStore.subscribe(() => {
      storeWrites += 1;
    });
    const { router, document, window, frames, spans, dispose } = setupTelemetry({
      routeId: "/settings/general",
      pathname: "/settings/general",
      supportedEntryTypes: ["event", "longtask"],
    });
    const main = new FakeElement("main");
    const button = new FakeElement("button", { "data-testid": "save-button" });
    main.appendChildren(button);

    document.emit("click", { target: button as unknown as EventTarget });
    expect(spans).toHaveLength(1);
    expect(storeWrites).toBe(0);
    expect(useCommandPaletteStore.getState()).toMatchObject({ open: false, session: 0 });

    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    expect(useCommandPaletteStore.getState().open).toBe(true);
    expect(spans.at(-1)?.attributes.get("ui.action.id")).toBe("command_palette.open");
    expect(spans.at(-1)?.attributes.get("ui.action.category")).toBe("command_palette");
    const writesAfterOpen = storeWrites;

    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    expect(spans).toHaveLength(2);
    expect(storeWrites).toBe(writesAfterOpen + 1);

    dispatchCommandPalette({ _tag: "ToggleMode", mode: "files" });
    expect(spans.at(-1)?.attributes.get("ui.action.id")).toBe("command_palette.mode.files");
    const writesAfterMode = storeWrites;

    dispatchCommandPalette({ _tag: "OpenSearch", query: "my-secret-search-query" });
    expect(spans.at(-1)?.attributes.get("ui.action.id")).toBe("command_palette.mode.command");
    expect(storeWrites).toBe(writesAfterMode + 1);
    expect(serializeSpans(spans)).not.toContain("my-secret-search-query");

    dispatchCommandPalette({ _tag: "SetOpen", open: false });
    expect(spans.at(-1)?.attributes.get("ui.action.id")).toBe("command_palette.close");

    const beforeInvalid = spans.length;
    recordUiAction({ category: "shortcut", action: "sk-secret" });
    recordUiAction({ category: "shortcut", action: "navigation.back", landmark: "keyboard" });
    expect(spans).toHaveLength(beforeInvalid + 1);
    expect(spans.at(-1)?.attributes.get("ui.action.id")).toBe("keyboard.navigation.back");
    expect(spans.at(-1)?.attributes.get("ui.action.category")).toBe("shortcut");

    expect(document.listenerCount()).toBe(2);
    expect(window.listenerCount()).toBe(3);
    expect(router.listenerCount("onBeforeLoad")).toBe(1);
    expect(router.listenerCount("onResolved")).toBe(1);
    expect(FakePerformanceObserver.instances).toHaveLength(2);
    expect(frames.request).not.toHaveBeenCalled();

    const spanCountBeforeDispose = spans.length;
    dispose();
    dispose();
    expect(document.listenerCount()).toBe(0);
    expect(window.listenerCount()).toBe(0);
    expect(router.listenerCount("onBeforeLoad")).toBe(0);
    expect(router.listenerCount("onResolved")).toBe(0);
    for (const observer of FakePerformanceObserver.instances) {
      expect(observer.disconnected).toBe(true);
    }

    document.emit("click", { target: button as unknown as EventTarget });
    window.emit("error", { error: new Error("after dispose"), message: "after dispose" });
    router.emit("onResolved", {
      fromLocation: { pathname: "/settings/general" },
      toLocation: { pathname: "/welcome" },
    });
    expect(spans).toHaveLength(spanCountBeforeDispose);
    unsubscribeStore();
    expect(storeWrites).toBeGreaterThan(0);
  });
});
