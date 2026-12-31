import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import type { AnyRouter } from "@tanstack/react-router";
import * as Exit from "effect/Exit";

import { resolveThreadRouteTarget } from "../threadRoutes";
import { performanceTimeToEpochNanos, recordClientSpan } from "./clientTracer";

const MAX_ROUTE_LENGTH = 96;
const MAX_ERROR_SUMMARY_LENGTH = 160;
const INP_AGGREGATION_WINDOW_MS = 100;
const INP_EMITTED_MAX = 512;
const ALLOWED_ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "DOMException",
  "AbortError",
  "SecurityError",
  "NetworkError",
  "QuotaExceededError",
  "TimeoutError",
  "ChunkLoadError",
  "UnhandledRejection",
]);
const ACTION_RATE_LIMIT = 60;
const ACTION_RATE_WINDOW_MS = 10_000;
const INP_RATE_LIMIT = 20;
const LONG_TASK_RATE_LIMIT = 30;
const ERROR_RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const ERROR_DEDUPE_WINDOW_MS = 5_000;
const ERROR_DEDUPE_MAX = 128;
const INP_INTERACTION_MAX = 128;
const NAV_ANCESTOR_MAX_DEPTH = 24;
const MAX_ROUTE_HISTORY = 32;

const STATIC_ROUTE_SEGMENTS = new Set([
  "about",
  "access",
  "agents",
  "appearance",
  "approve-agent",
  "archived",
  "beta",
  "bot",
  "browser",
  "chat",
  "communication",
  "connect",
  "connect-agent",
  "connections",
  "devices",
  "diagnostics",
  "diffs",
  "draft",
  "general",
  "guest",
  "integrations",
  "issues",
  "keybindings",
  "labs",
  "linked",
  "maintenance",
  "meituan",
  "new",
  "open-source-licenses",
  "pair",
  "projects",
  "providers",
  "pull-requests",
  "requirements",
  "scheduled-tasks",
  "secrets",
  "settings",
  "skills",
  "snap-shot",
  "source-control",
  "storage",
  "tags",
  "tasks",
  "threads",
  "tools",
  "usage",
  "voice",
  "welcome",
  "workflows",
  "worktrees",
]);

const INTERACTIVE_SELECTOR =
  'button, a, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [data-ui-action]';

const ACTION_TOKEN_ATTRIBUTES = [
  "data-ui-action",
  "data-command-id",
  "data-sidebar",
  "data-slot",
] as const;

const TEXT_INPUT_TYPES = new Set([
  "",
  "date",
  "datetime-local",
  "email",
  "file",
  "month",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "time",
  "url",
  "week",
]);

const DISCRETE_INTERACTION_EVENTS = new Set([
  "click",
  "keydown",
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "input",
  "submit",
]);

const SECRET_PREFIX_PATTERN = /(?:^|[^A-Za-z0-9])(?:sk-|ghp_|gho_|github_pat_|bearer|eyj)/i;

interface MatchSnapshot {
  readonly routeId?: string | undefined;
  readonly params: Readonly<Record<string, string | undefined>>;
}

interface SessionDescriptor {
  readonly key: string | null;
  readonly kind: "server" | "draft" | "linked" | null;
  readonly environmentId: string | null;
}

interface RateLimiter {
  allow(timestamp: number): boolean;
  reset(): void;
}

function createRateLimiter(limit: number, windowMs: number): RateLimiter {
  let timestamps: number[] = [];
  return {
    allow(timestamp: number) {
      timestamps = timestamps.filter((entry) => timestamp - entry < windowMs);
      if (timestamps.length >= limit) return false;
      timestamps.push(timestamp);
      return true;
    },
    reset() {
      timestamps = [];
    },
  };
}

function defaultNowMs(): number {
  try {
    if (typeof performance !== "undefined") {
      const value = performance.now();
      if (Number.isFinite(value)) return value;
    }
  } catch {}
  try {
    return Date.now();
  } catch {
    return 0;
  }
}

function defaultEpochNanos(perfMs: number): bigint {
  return performanceTimeToEpochNanos(perfMs);
}

let moduleNowMs: () => number = defaultNowMs;
let moduleEpochNanos: (perfMs: number) => bigint = defaultEpochNanos;
let currentRouteTemplate = "unknown";
let currentSession: SessionDescriptor = { key: null, kind: null, environmentId: null };
const actionLimiter = createRateLimiter(ACTION_RATE_LIMIT, ACTION_RATE_WINDOW_MS);

function stripQueryAndHash(value: string): string {
  const queryIndex = value.indexOf("?");
  const hashIndex = value.indexOf("#");
  let end = value.length;
  if (queryIndex >= 0) end = Math.min(end, queryIndex);
  if (hashIndex >= 0) end = Math.min(end, hashIndex);
  return value.slice(0, end);
}

function clampRoute(route: string): string {
  const normalized = route.length === 0 ? "/" : route;
  return normalized.length > MAX_ROUTE_LENGTH ? normalized.slice(0, MAX_ROUTE_LENGTH) : normalized;
}

function sanitizeRouteId(routeId: string): string {
  const cleaned = stripQueryAndHash(routeId.trim()).replace(/\\/g, "/");
  if (cleaned.length === 0) return "";
  const withLeading = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const segments = withLeading.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return "/";
  const safeSegments = segments.map((segment) => {
    if (/^\$[A-Za-z0-9_]+$/.test(segment)) return segment;
    if (/^_[A-Za-z0-9_-]+$/.test(segment)) return segment;
    if (STATIC_ROUTE_SEGMENTS.has(segment)) return segment;
    if (SECRET_PREFIX_PATTERN.test(segment)) return ":id";
    if (/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(segment)) return segment;
    return ":id";
  });
  return clampRoute(`/${safeSegments.join("/")}`);
}

function sanitizePathname(pathname: string): string {
  const cleaned = stripQueryAndHash(pathname.trim()).replace(/\\/g, "/");
  if (cleaned.length === 0) return "unknown";
  const withLeading = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const segments = withLeading.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return "/";
  const safeSegments = segments.map((segment) =>
    STATIC_ROUTE_SEGMENTS.has(segment) ? segment : ":id",
  );
  return clampRoute(`/${safeSegments.join("/")}`);
}

/** Reduces a router route id or pathname to a low-cardinality route template with no values. */
export function sanitizeRouteTemplate(input: {
  readonly routeId?: string | undefined;
  readonly pathname?: string | undefined;
}): string {
  try {
    const routeId = typeof input.routeId === "string" ? input.routeId.trim() : "";
    if (routeId.length > 0) {
      const sanitized = sanitizeRouteId(routeId);
      if (sanitized.length > 0) return sanitized;
    }
    const pathname = typeof input.pathname === "string" ? input.pathname.trim() : "";
    if (pathname.length > 0) return sanitizePathname(pathname);
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** Validates a low-cardinality telemetry token, rejecting credentials, paths and user text. */
export function sanitizeTelemetryToken(
  raw: string | null | undefined,
  maxLength = 64,
): string | null {
  try {
    if (typeof raw !== "string") return null;
    if (raw.length === 0 || raw.length > 256) return null;
    if (/[\s/\\?#=@&]/.test(raw)) return null;
    if (SECRET_PREFIX_PATTERN.test(raw)) return null;
    const limit = Number.isFinite(maxLength)
      ? Math.max(1, Math.min(64, Math.floor(maxLength)))
      : 64;
    const normalized = raw
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "id")
      .replace(/[0-9a-f]{8,}/gi, "id")
      .replace(/\d{4,}/g, "id");
    if (normalized.length === 0) return null;
    const sliced = normalized.slice(0, limit);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(sliced)) return null;
    return sliced;
  } catch {
    return null;
  }
}

interface DomElementLike {
  readonly tagName?: unknown;
  readonly parentElement?: unknown;
  readonly getAttribute?: (name: string) => string | null;
  readonly matches?: (selector: string) => boolean;
  readonly closest?: (selector: string) => unknown;
}

function asDomElement(value: unknown, depth = 0): DomElementLike | null {
  if (depth > 4 || typeof value !== "object" || value === null) return null;
  const candidate = value as {
    readonly tagName?: unknown;
    readonly parentElement?: unknown;
  };
  if (typeof candidate.tagName === "string") return value as DomElementLike;
  // Click targets can be Text nodes (e.g. the label inside a button); fall back to their parent.
  if (candidate.parentElement !== null && candidate.parentElement !== undefined) {
    return asDomElement(candidate.parentElement, depth + 1);
  }
  return null;
}

function readAttribute(element: DomElementLike, name: string): string | null {
  try {
    return typeof element.getAttribute === "function" ? element.getAttribute(name) : null;
  } catch {
    return null;
  }
}

function tagNameOf(element: DomElementLike): string {
  try {
    return typeof element.tagName === "string" ? element.tagName.toLowerCase() : "";
  } catch {
    return "";
  }
}

function matchesSelector(element: DomElementLike, selector: string): boolean {
  try {
    if (typeof element.matches === "function") return element.matches(selector);
    if (typeof element.closest === "function") return element.closest(selector) === element;
  } catch {}
  return false;
}

function parentElementOf(element: DomElementLike): DomElementLike | null {
  try {
    return asDomElement(element.parentElement);
  } catch {
    return null;
  }
}

function isTextInputElement(element: DomElementLike): boolean {
  const tag = tagNameOf(element);
  if (tag === "textarea") return true;
  if (tag === "input") {
    const type = (readAttribute(element, "type") ?? "text").trim().toLowerCase();
    return TEXT_INPUT_TYPES.has(type);
  }
  const contentEditable = readAttribute(element, "contenteditable");
  if (contentEditable !== null && contentEditable.trim().toLowerCase() !== "false") {
    return true;
  }
  return false;
}

function findLandmark(start: DomElementLike): string {
  let cursor: DomElementLike | null = start;
  let fallback: string | null = null;
  for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
    // The command palette is the highest-priority landmark: keep walking ancestors so a palette
    // dialog's outer marker always wins over its inner dialog/listbox roles.
    if (matchesSelector(cursor, "[data-command-palette]")) return "command_palette";
    const tag = tagNameOf(cursor);
    const role = (readAttribute(cursor, "role") ?? "").trim().toLowerCase();
    if (matchesSelector(cursor, '[data-slot="sidebar"]') || tag === "aside") {
      if (
        fallback === null ||
        fallback === "menu" ||
        fallback === "nav" ||
        fallback === "header" ||
        fallback === "main"
      ) {
        fallback = "sidebar";
      }
    } else if (role === "dialog" || role === "alertdialog") {
      if (
        fallback === null ||
        fallback === "menu" ||
        fallback === "header" ||
        fallback === "nav" ||
        fallback === "main"
      ) {
        fallback = "dialog";
      }
    } else if (role === "menu" || role === "listbox") {
      if (fallback === null) fallback = "menu";
    } else if (tag === "header") {
      if (fallback === null) fallback = "header";
    } else if (tag === "nav") {
      if (fallback === null) fallback = "nav";
    } else if (tag === "main") {
      if (fallback === null) fallback = "main";
    }
    cursor = parentElementOf(cursor);
  }
  return fallback ?? "page";
}

function readActionToken(element: DomElementLike): string | null {
  for (const attribute of ACTION_TOKEN_ATTRIBUTES) {
    const value = readAttribute(element, attribute);
    if (value === null) continue;
    const token = sanitizeTelemetryToken(value, 48);
    if (token !== null) return token;
  }
  const role = readAttribute(element, "role");
  if (role !== null) {
    const token = sanitizeTelemetryToken(role.trim().toLowerCase(), 32);
    if (token !== null) return token;
  }
  const tag = tagNameOf(element);
  if (tag.length > 0) return sanitizeTelemetryToken(tag, 32);
  return null;
}

function resolveActionCategory(input: {
  readonly landmark: string;
  readonly role: string;
  readonly tag: string;
}): string {
  if (input.landmark === "command_palette") return "command_palette";
  // `role="option"` inside a sidebar listbox is a navigation/control entry, not a menu item.
  if (input.landmark === "menu" || input.role.startsWith("menuitem")) {
    return "menu";
  }
  if (input.tag === "a" || input.landmark === "nav") return "navigation";
  return "control";
}

/**
 * Reads only whitelisted structural attributes from an interactive control. Never reads text,
 * labels, values, links or media attributes, which can carry thread titles, paths or user input.
 */
export function extractSanitizedActionTarget(
  target: EventTarget | null,
): { readonly actionId: string; readonly category: string; readonly landmark: string } | null {
  try {
    const start = asDomElement(target);
    if (start === null) return null;
    let cursor: DomElementLike | null = start;
    for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
      if (isTextInputElement(cursor)) return null;
      cursor = parentElementOf(cursor);
    }
    let interactive: DomElementLike | null = null;
    cursor = start;
    for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
      if (matchesSelector(cursor, INTERACTIVE_SELECTOR)) {
        interactive = cursor;
        break;
      }
      cursor = parentElementOf(cursor);
    }
    if (interactive === null) return null;
    const landmark = findLandmark(interactive);
    const token = readActionToken(interactive);
    if (token === null) return null;
    const role = (readAttribute(interactive, "role") ?? "").trim().toLowerCase();
    const category = resolveActionCategory({ landmark, role, tag: tagNameOf(interactive) });
    return { actionId: `${landmark}.${token}`, category, landmark };
  } catch {
    return null;
  }
}

type ErrorCategory =
  | "chunk_load"
  | "dom_exception"
  | "type_error"
  | "syntax_error"
  | "reference_error"
  | "range_error"
  | "uri_error"
  | "unhandled_rejection"
  | "runtime_error";

type ErrorOrigin = "same_origin" | "cross_origin" | "unknown";

function readAllowedErrorLabel(value: unknown): string | null {
  return typeof value === "string" && ALLOWED_ERROR_NAMES.has(value) ? value : null;
}

function readErrorName(error: unknown): string | null {
  try {
    if (typeof error === "object" && error !== null && "name" in error) {
      const value = (error as { readonly name?: unknown }).name;
      return readAllowedErrorLabel(value);
    }
  } catch {}
  return null;
}

function readErrorTag(error: unknown): string | null {
  try {
    const attributes = safeErrorLogAttributes(error);
    return readAllowedErrorLabel(attributes.errorTag);
  } catch {}
  return null;
}

function classifyErrorCategory(
  errorName: string,
  errorTag: string | null,
  kind: "error" | "unhandledrejection",
): ErrorCategory {
  const labels = errorTag === null ? [errorName] : [errorName, errorTag];
  if (labels.includes("ChunkLoadError")) return "chunk_load";
  if (labels.includes("DOMException")) return "dom_exception";
  if (labels.includes("TypeError")) return "type_error";
  if (labels.includes("SyntaxError")) return "syntax_error";
  if (labels.includes("ReferenceError")) return "reference_error";
  if (labels.includes("RangeError")) return "range_error";
  if (labels.includes("URIError")) return "uri_error";
  if (kind === "unhandledrejection") return "unhandled_rejection";
  return "runtime_error";
}

function buildErrorSummary(errorName: string, errorTag: string | null): string {
  const label =
    errorTag !== null && errorTag !== errorName ? `${errorName}:${errorTag}` : errorName;
  return label.length > MAX_ERROR_SUMMARY_LENGTH ? label.slice(0, MAX_ERROR_SUMMARY_LENGTH) : label;
}

/** Classifies a script URL without ever surfacing its filename, path or URL. */
function classifyScriptOrigin(filename: string | undefined): ErrorOrigin | undefined {
  if (typeof filename !== "string" || filename.trim().length === 0) return undefined;
  try {
    const pageOrigin = readLocationOrigin();
    if (pageOrigin === null) return "unknown";
    const url = new URL(filename.trim(), readLocationHref());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
    return url.origin === pageOrigin ? "same_origin" : "cross_origin";
  } catch {
    return "unknown";
  }
}

/**
 * Reduces an uncaught error to a strict structural whitelist. Error names and tags come from a
 * closed finite allowlist, and script sources are reduced to an origin enum so free-form text,
 * filenames, credentials, URLs and paths are never echoed into the summary or span attributes.
 */
export function sanitizeErrorSummary(input: {
  readonly kind: "error" | "unhandledrejection";
  readonly error?: unknown;
  readonly message?: string | undefined;
  readonly filename?: string | undefined;
  readonly lineno?: number | undefined;
  readonly colno?: number | undefined;
}): {
  readonly errorName: string;
  readonly errorTag?: string | undefined;
  readonly category: ErrorCategory;
  readonly summary: string;
  readonly origin?: ErrorOrigin | undefined;
} {
  const fallbackName = input.kind === "unhandledrejection" ? "UnhandledRejection" : "Error";
  try {
    const errorName = readErrorName(input.error) ?? fallbackName;
    const errorTag = readErrorTag(input.error);
    const origin = classifyScriptOrigin(input.filename);
    const summary = buildErrorSummary(errorName, errorTag);
    const category = classifyErrorCategory(errorName, errorTag, input.kind);
    return {
      errorName,
      category,
      summary,
      ...(errorTag !== null ? { errorTag } : {}),
      ...(origin !== undefined ? { origin } : {}),
    };
  } catch {
    return {
      errorName: fallbackName,
      category: input.kind === "unhandledrejection" ? "unhandled_rejection" : "runtime_error",
      summary: fallbackName,
    };
  }
}

function reportUiAction(category: string, actionId: string, landmark: string, route: string): void {
  const timestamp = moduleNowMs();
  const elapsedNs = moduleEpochNanos(timestamp);
  recordClientSpan({
    name: "ui.action",
    startTimeNs: elapsedNs,
    endTimeNs: elapsedNs,
    attributes: {
      "ui.action.id": actionId,
      "ui.action.category": category,
      "ui.action.landmark": landmark,
      "ui.route": route,
    },
  });
}

export interface UiActionInput {
  readonly category: string;
  readonly action: string;
  readonly landmark?: string | undefined;
  readonly route?: string | undefined;
}

export function recordUiAction(input: UiActionInput): void {
  try {
    const category = sanitizeTelemetryToken(input.category, 32);
    const action = sanitizeTelemetryToken(input.action, 48);
    if (category === null || action === null) return;
    const landmark = sanitizeTelemetryToken(input.landmark ?? "page", 32) ?? "page";
    const actionId = sanitizeTelemetryToken(`${landmark}.${action}`, 64);
    if (actionId === null) return;
    const route =
      input.route === undefined
        ? currentRouteTemplate
        : sanitizeRouteTemplate({ pathname: input.route });
    if (!actionLimiter.allow(moduleNowMs())) return;
    reportUiAction(category, actionId, landmark, route);
  } catch {}
}

function normalizeParams(params: unknown): Readonly<Record<string, string | undefined>> {
  const result: Record<string, string | undefined> = {};
  if (typeof params !== "object" || params === null) return result;
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function readLastMatch(router: AnyRouter): MatchSnapshot | null {
  try {
    const matches = router.state.matches;
    const last = matches.at(-1) as
      | { readonly routeId?: unknown; readonly params?: unknown }
      | undefined;
    if (last === undefined) return null;
    return {
      routeId: typeof last.routeId === "string" ? last.routeId : undefined,
      params: normalizeParams(last.params),
    };
  } catch {
    return null;
  }
}

function readRouterPathname(router: AnyRouter): string | undefined {
  try {
    const pathname = router.state.location.pathname;
    return typeof pathname === "string" ? pathname : undefined;
  } catch {
    return undefined;
  }
}

function readEventPathname(
  location: { readonly pathname?: unknown } | undefined,
): string | undefined {
  return location !== undefined && typeof location.pathname === "string"
    ? location.pathname
    : undefined;
}

function resolveSession(match: MatchSnapshot | null): SessionDescriptor {
  if (match === null) return { key: null, kind: null, environmentId: null };
  const routeId = match.routeId ?? "";
  const params = match.params;
  if (routeId.includes("/linked/") || params.linkedThreadId !== undefined) {
    const linkedEnvironmentId = params.linkedEnvironmentId ?? null;
    const linkedThreadId = params.linkedThreadId ?? null;
    if (linkedThreadId === null) return { key: null, kind: null, environmentId: null };
    return {
      key: `linked:${linkedEnvironmentId ?? ""}:${linkedThreadId}`,
      kind: "linked",
      environmentId: linkedEnvironmentId,
    };
  }
  const target = resolveThreadRouteTarget({
    environmentId: params.environmentId,
    threadId: params.threadId,
    draftId: params.draftId,
  });
  if (target?.kind === "server") {
    return {
      key: scopedThreadKey(target.threadRef),
      kind: "server",
      environmentId: target.threadRef.environmentId,
    };
  }
  if (target?.kind === "draft") {
    return { key: `draft:${target.draftId}`, kind: "draft", environmentId: null };
  }
  return { key: null, kind: null, environmentId: null };
}

function defaultIsPageHidden(): boolean {
  try {
    if (typeof document === "undefined") return false;
    return document.visibilityState === "hidden" || document.hidden === true;
  } catch {
    return false;
  }
}

function readDocument(): Document | null {
  try {
    return typeof document !== "undefined" ? document : null;
  } catch {
    return null;
  }
}

function readWindow(): Window | null {
  try {
    return typeof window !== "undefined" ? window : null;
  } catch {
    return null;
  }
}

function readLocationOrigin(): string | null {
  try {
    if (typeof location !== "undefined" && typeof location.origin === "string") {
      return location.origin;
    }
  } catch {}
  return null;
}

function readLocationHref(): string | undefined {
  try {
    if (typeof location !== "undefined" && typeof location.href === "string") {
      return location.href;
    }
  } catch {}
  return undefined;
}

interface EventTimingEntryLike extends PerformanceEntry {
  readonly interactionId?: number;
  readonly processingStart?: number;
  readonly processingEnd?: number;
  readonly target?: unknown;
}

interface LongTaskAttributionLike {
  readonly name?: string;
  readonly containerType?: string;
  readonly containerSrc?: unknown;
}

interface LongTaskEntryLike extends PerformanceEntry {
  readonly attribution?: ReadonlyArray<LongTaskAttributionLike>;
}

interface PerformanceObserverEntryListLike {
  getEntries(): ReadonlyArray<PerformanceEntry>;
}

interface PerformanceObserverLike {
  observe(options: Record<string, unknown>): void;
  disconnect?(): void;
}

interface PerformanceObserverConstructorLike {
  new (
    callback: (list: PerformanceObserverEntryListLike, observer: PerformanceObserverLike) => void,
  ): PerformanceObserverLike;
  readonly supportedEntryTypes?: ReadonlyArray<string>;
}

function readPerformanceObserver(): PerformanceObserverConstructorLike | null {
  try {
    if (typeof PerformanceObserver === "undefined") return null;
    return PerformanceObserver as unknown as PerformanceObserverConstructorLike;
  } catch {
    return null;
  }
}

function classifyLongTaskOrigin(candidate: unknown): "same-origin" | "cross-origin" | "unknown" {
  if (typeof candidate !== "string" || !/^https?:\/\//i.test(candidate)) return "unknown";
  try {
    const origin = readLocationOrigin();
    if (origin === null) return "unknown";
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
    return url.origin === origin ? "same-origin" : "cross-origin";
  } catch {
    return "unknown";
  }
}

const LONG_TASK_IFRAME_CONTAINERS = new Set(["iframe", "frame", "embed", "object"]);

function classifyLongTaskAttribution(
  entryName: unknown,
  attribution: ReadonlyArray<LongTaskAttributionLike> | undefined,
): "self" | "same-origin" | "cross-origin" | "iframe" | "unknown" {
  if (Array.isArray(attribution)) {
    for (const item of attribution) {
      if (typeof item !== "object" || item === null) continue;
      const containerType =
        typeof item.containerType === "string" ? item.containerType.toLowerCase() : "";
      if (LONG_TASK_IFRAME_CONTAINERS.has(containerType)) return "iframe";
      const fromContainer = classifyLongTaskOrigin(item.containerSrc);
      const classified =
        fromContainer !== "unknown" ? fromContainer : classifyLongTaskOrigin(item.name);
      if (classified !== "unknown") return classified;
    }
  }
  switch (entryName) {
    case "self":
      return "self";
    case "same-origin":
    case "same-origin-ancestor":
    case "same-origin-descendant":
      return "same-origin";
    case "cross-origin-ancestor":
    case "cross-origin-descendant":
    case "cross-origin-unreachable":
      return "cross-origin";
    default:
      return "unknown";
  }
}

export interface UiTelemetryOptions {
  readonly now?: () => number;
  readonly epochNanos?: (perfMs: number) => bigint;
  readonly isPageHidden?: () => boolean;
  readonly requestAnimationFrame?: (callback: () => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly setTimeout?: (callback: () => void, ms: number) => number;
  readonly clearTimeout?: (handle: number) => void;
}

/** Starts browser interaction telemetry and returns a disposer that removes every listener. */
export function startUiTelemetry(router: AnyRouter, options: UiTelemetryOptions = {}): () => void {
  const now = options.now ?? defaultNowMs;
  const epochNanos = options.epochNanos ?? defaultEpochNanos;
  const isPageHidden = options.isPageHidden ?? defaultIsPageHidden;
  const raf =
    options.requestAnimationFrame ??
    ((callback: () => void): number => {
      if (typeof requestAnimationFrame === "function") {
        return requestAnimationFrame(() => callback());
      }
      callback();
      return -1;
    });
  const caf =
    options.cancelAnimationFrame ??
    ((handle: number): void => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
    });
  const rafSafe = (callback: () => void): number | null => {
    try {
      return raf(callback);
    } catch {
      return null;
    }
  };
  const cafSafe = (handle: number | null): void => {
    if (handle === null) return;
    try {
      caf(handle);
    } catch {}
  };
  const setTimeoutFn =
    options.setTimeout ??
    ((callback: () => void, ms: number): number => {
      if (typeof setTimeout !== "function") return -1;
      return setTimeout(callback, ms) as unknown as number;
    });
  const clearTimeoutFn =
    options.clearTimeout ??
    ((handle: number): void => {
      if (typeof clearTimeout !== "function") return;
      clearTimeout(handle as never);
    });
  const setTimeoutSafe = (callback: () => void, ms: number): number | null => {
    try {
      return setTimeoutFn(callback, ms);
    } catch {
      return null;
    }
  };
  const clearTimeoutSafe = (handle: number | null): void => {
    if (handle === null) return;
    try {
      clearTimeoutFn(handle);
    } catch {}
  };
  const pageHiddenNow = (): boolean => {
    try {
      return isPageHidden() === true;
    } catch {
      return false;
    }
  };

  let disposed = false;
  let activeNav: {
    readonly startPerfMs: number;
    readonly startEpochNs: bigint;
    readonly fromRoute: string;
    readonly fromSession: SessionDescriptor;
    wasHidden: boolean;
  } | null = null;
  let pendingFirstFrame: {
    cancel(): void;
    finishHidden(): void;
  } | null = null;

  const initialMatch = readLastMatch(router);
  let hasInitialMatch = initialMatch !== null;
  currentRouteTemplate = sanitizeRouteTemplate({
    routeId: initialMatch?.routeId,
    pathname: readRouterPathname(router),
  });
  currentSession = resolveSession(initialMatch);
  moduleNowMs = now;
  moduleEpochNanos = epochNanos;
  actionLimiter.reset();

  const routeHistory: Array<{ atPerfMs: number; route: string }> = [
    { atPerfMs: -Infinity, route: currentRouteTemplate },
  ];
  const resolveRouteAt = (perfMs: number): string => {
    for (let index = routeHistory.length - 1; index >= 0; index -= 1) {
      const entry = routeHistory[index]!;
      if (entry.atPerfMs <= perfMs) return entry.route;
    }
    return routeHistory[0]?.route ?? currentRouteTemplate;
  };

  const cleanups: Array<() => void> = [];
  const addCleanup = (cleanup: () => void) => {
    cleanups.push(cleanup);
  };

  const cancelPendingFirstFrame = () => {
    const pending = pendingFirstFrame;
    pendingFirstFrame = null;
    try {
      pending?.cancel();
    } catch {}
  };

  const onBeforeLoad = (event: {
    readonly fromLocation?: { readonly pathname?: unknown } | undefined;
  }) => {
    try {
      const perf = now();
      const fromMatch = readLastMatch(router);
      const fromPathname = readEventPathname(event.fromLocation) ?? readRouterPathname(router);
      const fromRoute =
        currentRouteTemplate !== "unknown"
          ? currentRouteTemplate
          : sanitizeRouteTemplate({ routeId: fromMatch?.routeId, pathname: fromPathname });
      const fromSession =
        currentSession.key !== null || currentSession.kind !== null
          ? currentSession
          : resolveSession(fromMatch);
      activeNav = {
        startPerfMs: perf,
        startEpochNs: epochNanos(perf),
        fromRoute,
        fromSession,
        wasHidden: pageHiddenNow(),
      };
    } catch {}
  };

  const scheduleFirstFrame = (
    startPerfMs: number,
    commitPerfMs: number,
    emit: (firstFrameMs: number, pageHidden: boolean, endPerfMs: number) => void,
  ) => {
    let done = false;
    let handle1: number | null = null;
    let handle2: number | null = null;
    const cleanup = () => {
      cafSafe(handle1);
      handle1 = null;
      cafSafe(handle2);
      handle2 = null;
    };
    const task = {
      cancel() {
        if (done) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
      },
      finishHidden() {
        if (done || !isPageHidden()) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
        // A hidden page may never paint; end the span at commit rather than when hidden.
        if (!disposed) emit(0, true, commitPerfMs);
      },
    };
    pendingFirstFrame = task;
    handle1 = rafSafe(() => {
      handle1 = null;
      if (done || disposed) return;
      handle2 = rafSafe(() => {
        handle2 = null;
        if (done || disposed) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
        const endPerfMs = now();
        const firstFrameMs = Math.max(0, endPerfMs - startPerfMs);
        emit(firstFrameMs, false, endPerfMs);
      });
    });
  };

  const onResolved = (event: {
    readonly toLocation?: { readonly pathname?: unknown } | undefined;
  }) => {
    try {
      const perf = now();
      const toMatch = readLastMatch(router);
      const toPathname = readEventPathname(event.toLocation) ?? readRouterPathname(router);
      const toRoute = sanitizeRouteTemplate({
        routeId: toMatch?.routeId,
        pathname: toPathname,
      });
      const toSession = resolveSession(toMatch);
      if (!hasInitialMatch) {
        // Cold start resolves the first real route after mount; that is the baseline, not a switch.
        hasInitialMatch = true;
        activeNav = null;
        currentRouteTemplate = toRoute;
        currentSession = toSession;
        routeHistory[0] = { atPerfMs: -Infinity, route: toRoute };
        return;
      }
      const nav = activeNav;
      activeNav = null;
      const startPerfMs = nav?.startPerfMs ?? perf;
      const startEpochNs = nav?.startEpochNs ?? epochNanos(startPerfMs);
      const fromRoute = nav?.fromRoute ?? currentRouteTemplate;
      const fromSession = nav?.fromSession ?? currentSession;
      if (toRoute !== currentRouteTemplate) {
        routeHistory.push({ atPerfMs: perf, route: toRoute });
        if (routeHistory.length > MAX_ROUTE_HISTORY) {
          routeHistory.splice(0, routeHistory.length - MAX_ROUTE_HISTORY);
        }
      }
      currentRouteTemplate = toRoute;
      currentSession = toSession;
      const commitMs = Math.max(0, perf - startPerfMs);
      const shouldReportRoute = fromRoute !== toRoute;
      const shouldReportThread = toSession.key !== null && toSession.key !== fromSession.key;
      if (!shouldReportRoute && !shouldReportThread) return;
      cancelPendingFirstFrame();
      const crossEnvironment =
        toSession.environmentId !== null &&
        fromSession.environmentId !== null &&
        toSession.environmentId !== fromSession.environmentId;
      const recordNavigationSpans = (
        endEpochNs: bigint,
        commitLatencyMs: number,
        firstFrameMs: number,
        pageHidden: boolean,
      ) => {
        if (shouldReportRoute) {
          recordClientSpan({
            name: "ui.navigation.route_change",
            startTimeNs: startEpochNs,
            endTimeNs: endEpochNs,
            attributes: {
              "ui.route.from": fromRoute,
              "ui.route.to": toRoute,
              "ui.navigation.commit_ms": commitLatencyMs,
              "ui.navigation.first_frame_ms": firstFrameMs,
              "ui.navigation.page_hidden": pageHidden,
            },
          });
        }
        if (shouldReportThread) {
          recordClientSpan({
            name: "ui.navigation.thread_switch",
            startTimeNs: startEpochNs,
            endTimeNs: endEpochNs,
            attributes: {
              "ui.route.from": fromRoute,
              "ui.route.to": toRoute,
              "ui.thread.kind": toSession.kind ?? "server",
              "ui.thread.cross_environment": crossEnvironment,
              "ui.navigation.commit_ms": commitLatencyMs,
              "ui.navigation.first_frame_ms": firstFrameMs,
              "ui.navigation.page_hidden": pageHidden,
            },
          });
        }
      };
      const emit = (firstFrameMs: number, pageHidden: boolean, endPerfMs: number) => {
        if (disposed) return;
        recordNavigationSpans(epochNanos(endPerfMs), commitMs, firstFrameMs, pageHidden);
      };
      if (pageHiddenNow() || nav?.wasHidden === true) {
        if (disposed) return;
        // A navigation that sat hidden in the background must not report the dormant wall time
        // as commit or first-frame latency.
        recordNavigationSpans(startEpochNs, 0, 0, true);
        return;
      }
      scheduleFirstFrame(startPerfMs, perf, emit);
    } catch {}
  };

  try {
    const unsubscribeBeforeLoad = router.subscribe("onBeforeLoad", onBeforeLoad);
    if (typeof unsubscribeBeforeLoad === "function") addCleanup(unsubscribeBeforeLoad);
  } catch {}
  try {
    const unsubscribeResolved = router.subscribe("onResolved", onResolved);
    if (typeof unsubscribeResolved === "function") addCleanup(unsubscribeResolved);
  } catch {}

  const doc = readDocument();
  if (doc !== null) {
    const onClick = (event: Event) => {
      try {
        const target = extractSanitizedActionTarget(event.target);
        if (target === null) return;
        if (!actionLimiter.allow(now())) return;
        reportUiAction(target.category, target.actionId, target.landmark, currentRouteTemplate);
      } catch {}
    };
    try {
      doc.addEventListener("click", onClick, { capture: true, passive: true });
      addCleanup(() => {
        try {
          doc.removeEventListener("click", onClick, { capture: true });
        } catch {}
      });
    } catch {}
    const onVisibilityChange = () => {
      try {
        const hidden = pageHiddenNow();
        pendingFirstFrame?.finishHidden();
        if (hidden && activeNav !== null) activeNav.wasHidden = true;
      } catch {}
    };
    try {
      doc.addEventListener("visibilitychange", onVisibilityChange);
      addCleanup(() => {
        try {
          doc.removeEventListener("visibilitychange", onVisibilityChange);
        } catch {}
      });
    } catch {}
  }

  const win = readWindow();
  const errorLimiter = createRateLimiter(ERROR_RATE_LIMIT, RATE_WINDOW_MS);
  const errorDedupe = new Map<string, number>();
  const reportError = (
    kind: "error" | "unhandledrejection",
    sanitized: ReturnType<typeof sanitizeErrorSummary>,
  ) => {
    const timestamp = now();
    const dedupeKey = `${kind}|${sanitized.errorName}|${sanitized.summary}`;
    const last = errorDedupe.get(dedupeKey);
    if (last !== undefined && timestamp - last < ERROR_DEDUPE_WINDOW_MS) return;
    if (!errorLimiter.allow(timestamp)) return;
    errorDedupe.set(dedupeKey, timestamp);
    if (errorDedupe.size > ERROR_DEDUPE_MAX) {
      for (const [key, at] of errorDedupe) {
        if (timestamp - at >= ERROR_DEDUPE_WINDOW_MS) errorDedupe.delete(key);
      }
    }
    const elapsedNs = epochNanos(timestamp);
    const attributes: Record<string, unknown> = {
      "ui.error.kind": kind,
      "ui.error.name": sanitized.errorName,
      "ui.error.category": sanitized.category,
      "ui.error.summary": sanitized.summary,
      "ui.route": currentRouteTemplate,
    };
    if (sanitized.errorTag !== undefined) {
      attributes["ui.error.tag"] = sanitized.errorTag;
    }
    if (sanitized.origin !== undefined) {
      attributes["ui.error.origin"] = sanitized.origin;
    }
    recordClientSpan({
      name: "ui.error",
      startTimeNs: elapsedNs,
      endTimeNs: elapsedNs,
      exit: Exit.fail(sanitized.summary),
      attributes,
    });
  };
  if (win !== null) {
    const onWindowError = (event: ErrorEvent) => {
      try {
        const sanitized = sanitizeErrorSummary({
          kind: "error",
          error: event.error,
          message: typeof event.message === "string" ? event.message : undefined,
          filename: typeof event.filename === "string" ? event.filename : undefined,
          lineno: typeof event.lineno === "number" ? event.lineno : undefined,
          colno: typeof event.colno === "number" ? event.colno : undefined,
        });
        reportError("error", sanitized);
      } catch {}
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      try {
        const sanitized = sanitizeErrorSummary({
          kind: "unhandledrejection",
          error: event.reason,
        });
        reportError("unhandledrejection", sanitized);
      } catch {}
    };
    try {
      win.addEventListener("error", onWindowError);
      addCleanup(() => {
        try {
          win.removeEventListener("error", onWindowError);
        } catch {}
      });
    } catch {}
    try {
      win.addEventListener("unhandledrejection", onUnhandledRejection);
      addCleanup(() => {
        try {
          win.removeEventListener("unhandledrejection", onUnhandledRejection);
        } catch {}
      });
    } catch {}
  }

  const observerCtor = readPerformanceObserver();
  let eventObserver: PerformanceObserverLike | null = null;
  let longTaskObserver: PerformanceObserverLike | null = null;
  const inpLimiter = createRateLimiter(INP_RATE_LIMIT, RATE_WINDOW_MS);
  const longTaskLimiter = createRateLimiter(LONG_TASK_RATE_LIMIT, RATE_WINDOW_MS);
  interface InpCandidate {
    readonly interactionId: number;
    readonly duration: number;
    readonly eventType: string;
    readonly startTime: number;
    readonly processingStart: number;
    readonly processingEnd: number;
    readonly actionId: string | null;
    readonly flushAt: number;
    readonly route: string;
  }
  const pendingInpByInteraction = new Map<number, InpCandidate>();
  const emittedInteractionIds = new Set<number>();
  let inpFlushTimer: number | null = null;

  const isBetterInpCandidate = (candidate: InpCandidate, existing: InpCandidate): boolean => {
    if (candidate.duration !== existing.duration) return candidate.duration > existing.duration;
    if (candidate.startTime !== existing.startTime) return candidate.startTime > existing.startTime;
    return candidate.eventType.localeCompare(existing.eventType) < 0;
  };

  const emitInp = (candidate: InpCandidate): void => {
    if (disposed) return;
    if (!inpLimiter.allow(now())) return;
    const attributes: Record<string, unknown> = {
      "ui.route": candidate.route,
      "ui.event.type": candidate.eventType,
      "ui.inp.duration_ms": candidate.duration,
      "ui.inp.input_delay_ms": Math.max(0, candidate.processingStart - candidate.startTime),
      "ui.inp.processing_ms": Math.max(0, candidate.processingEnd - candidate.processingStart),
      "ui.inp.presentation_delay_ms": Math.max(
        0,
        candidate.startTime + candidate.duration - candidate.processingEnd,
      ),
      "ui.inp.interaction_id_present": candidate.interactionId > 0,
    };
    if (candidate.actionId !== null) attributes["ui.action.id"] = candidate.actionId;
    recordClientSpan({
      name: "ui.performance.inp",
      startTimeNs: epochNanos(candidate.startTime),
      endTimeNs: epochNanos(candidate.startTime + candidate.duration),
      attributes,
    });
  };

  const emitInpCandidates = (candidates: Iterable<InpCandidate>): void => {
    for (const candidate of candidates) {
      if (emittedInteractionIds.has(candidate.interactionId)) continue;
      emittedInteractionIds.add(candidate.interactionId);
      if (emittedInteractionIds.size > INP_EMITTED_MAX) {
        const oldest = emittedInteractionIds.values().next().value;
        if (typeof oldest === "number") emittedInteractionIds.delete(oldest);
      }
      emitInp(candidate);
    }
  };

  const clearInpFlushTimer = (): void => {
    if (inpFlushTimer === null) return;
    clearTimeoutSafe(inpFlushTimer);
    inpFlushTimer = null;
  };

  // Force-flushing ignores per-candidate deadlines; used on pagehide and dispose.
  const flushPendingInp = (): void => {
    clearInpFlushTimer();
    if (pendingInpByInteraction.size === 0) return;
    const candidates = [...pendingInpByInteraction.values()];
    pendingInpByInteraction.clear();
    emitInpCandidates(candidates);
  };

  const flushDueInp = (deadline: number): void => {
    const cutoff = Math.max(now(), deadline);
    const due: Array<InpCandidate> = [];
    for (const [interactionId, candidate] of pendingInpByInteraction) {
      if (candidate.flushAt > cutoff) continue;
      due.push(candidate);
      pendingInpByInteraction.delete(interactionId);
    }
    emitInpCandidates(due);
    if (pendingInpByInteraction.size > 0) scheduleInpFlush();
  };

  const scheduleInpFlush = (): void => {
    clearInpFlushTimer();
    if (pendingInpByInteraction.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const candidate of pendingInpByInteraction.values()) {
      if (candidate.flushAt < earliest) earliest = candidate.flushAt;
    }
    if (!Number.isFinite(earliest)) earliest = now() + INP_AGGREGATION_WINDOW_MS;
    const delay = Math.max(0, earliest - now());
    const handle = setTimeoutSafe(() => {
      inpFlushTimer = null;
      try {
        flushDueInp(earliest);
      } catch {}
    }, delay);
    inpFlushTimer = handle;
  };

  const handleInpEntries = (entries: ReadonlyArray<PerformanceEntry>) => {
    // Merge a single observer batch by interaction id first, keeping the largest duration.
    const batchByInteraction = new Map<number, InpCandidate>();
    const immediate: Array<InpCandidate> = [];
    for (const raw of entries) {
      try {
        const entry = raw as EventTimingEntryLike;
        const duration =
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? entry.duration
            : 0;
        if (duration <= 200) continue;
        const eventType = sanitizeTelemetryToken(
          typeof entry.name === "string" ? entry.name.toLowerCase() : "",
          32,
        );
        if (eventType === null) continue;
        const interactionId =
          typeof entry.interactionId === "number" &&
          Number.isFinite(entry.interactionId) &&
          entry.interactionId > 0
            ? entry.interactionId
            : 0;
        if (interactionId === 0 && !DISCRETE_INTERACTION_EVENTS.has(eventType)) continue;
        const startTime = Number.isFinite(entry.startTime)
          ? entry.startTime
          : Math.max(0, now() - duration);
        const processingStart =
          typeof entry.processingStart === "number" && Number.isFinite(entry.processingStart)
            ? entry.processingStart
            : startTime;
        const processingEnd =
          typeof entry.processingEnd === "number" && Number.isFinite(entry.processingEnd)
            ? entry.processingEnd
            : processingStart;
        const action = extractSanitizedActionTarget(entry.target as EventTarget | null);
        const candidate: InpCandidate = {
          interactionId,
          duration,
          eventType,
          startTime,
          processingStart,
          processingEnd,
          actionId: action === null ? null : action.actionId,
          flushAt: now() + INP_AGGREGATION_WINDOW_MS,
          route: resolveRouteAt(startTime),
        };
        if (interactionId === 0) {
          immediate.push(candidate);
          continue;
        }
        const previous = batchByInteraction.get(interactionId);
        if (previous === undefined || isBetterInpCandidate(candidate, previous)) {
          batchByInteraction.set(interactionId, candidate);
        }
      } catch {}
    }
    for (const candidate of immediate) emitInp(candidate);
    let addedPendingCandidate = false;
    for (const candidate of batchByInteraction.values()) {
      if (emittedInteractionIds.has(candidate.interactionId)) continue;
      const existing = pendingInpByInteraction.get(candidate.interactionId);
      if (existing !== undefined) {
        if (!isBetterInpCandidate(candidate, existing)) continue;
        // Keep the interaction's original aggregation deadline so overlapping later entries
        // cannot push out or truncate the pending flush.
        pendingInpByInteraction.set(candidate.interactionId, {
          ...candidate,
          flushAt: existing.flushAt,
        });
        continue;
      }
      if (pendingInpByInteraction.size >= INP_INTERACTION_MAX) {
        const oldest = pendingInpByInteraction.keys().next().value;
        if (typeof oldest === "number") pendingInpByInteraction.delete(oldest);
      }
      pendingInpByInteraction.set(candidate.interactionId, candidate);
      addedPendingCandidate = true;
    }
    if (addedPendingCandidate) scheduleInpFlush();
  };

  const handleLongTaskEntries = (entries: ReadonlyArray<PerformanceEntry>) => {
    for (const raw of entries) {
      try {
        const entry = raw as LongTaskEntryLike;
        const duration =
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? entry.duration
            : 0;
        if (duration <= 100) continue;
        if (!longTaskLimiter.allow(now())) continue;
        const startTime = Number.isFinite(entry.startTime)
          ? entry.startTime
          : Math.max(0, now() - duration);
        recordClientSpan({
          name: "ui.performance.long_task",
          startTimeNs: epochNanos(startTime),
          endTimeNs: epochNanos(startTime + duration),
          attributes: {
            "ui.route": resolveRouteAt(startTime),
            "ui.long_task.duration_ms": duration,
            "ui.long_task.attribution": classifyLongTaskAttribution(entry.name, entry.attribution),
          },
        });
      } catch {}
    }
  };

  if (win !== null) {
    const onPageHide = () => {
      try {
        flushPendingInp();
      } catch {}
    };
    try {
      win.addEventListener("pagehide", onPageHide);
      addCleanup(() => {
        try {
          win.removeEventListener("pagehide", onPageHide);
        } catch {}
      });
    } catch {}
  }

  const supportedEntryTypes = observerCtor?.supportedEntryTypes;
  if (observerCtor !== null && supportedEntryTypes?.includes("event")) {
    try {
      eventObserver = new observerCtor((list) => {
        try {
          handleInpEntries(list.getEntries());
        } catch {}
      });
      eventObserver.observe({ type: "event", buffered: false, durationThreshold: 200 });
    } catch {
      try {
        eventObserver?.disconnect?.();
      } catch {}
      eventObserver = null;
    }
  }
  if (observerCtor !== null && supportedEntryTypes?.includes("longtask")) {
    try {
      longTaskObserver = new observerCtor((list) => {
        try {
          handleLongTaskEntries(list.getEntries());
        } catch {}
      });
      longTaskObserver.observe({ type: "longtask", buffered: false });
    } catch {
      try {
        longTaskObserver?.disconnect?.();
      } catch {}
      longTaskObserver = null;
    }
  }

  return () => {
    if (disposed) return;
    try {
      flushPendingInp();
    } catch {}
    disposed = true;
    cancelPendingFirstFrame();
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {}
    }
    try {
      eventObserver?.disconnect?.();
    } catch {}
    try {
      longTaskObserver?.disconnect?.();
    } catch {}
    eventObserver = null;
    longTaskObserver = null;
    if (moduleNowMs === now) moduleNowMs = defaultNowMs;
    if (moduleEpochNanos === epochNanos) moduleEpochNanos = defaultEpochNanos;
    actionLimiter.reset();
  };
}
