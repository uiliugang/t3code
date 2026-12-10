import { Schema } from "effect";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserBackendId, BrowserBackendKind, PreviewTabId } from "./preview.ts";
import {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
  PreviewAutomationOperation,
  PreviewAutomationProfile,
} from "./previewAutomation.ts";

/**
 * The operations a WebExtension bridge may expose. Everything else needs a capability the
 * extension protocol does not carry: OS file pickers, native dialogs, recording encoders, or
 * window geometry. The server intersects a bridge's advertised set with this list.
 */
export const WEB_EXTENSION_SUPPORTED_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "evaluate",
  "waitFor",
  "run",
  "handoff",
  "close",
] as const;

export type WebExtensionSupportedOperation = (typeof WEB_EXTENSION_SUPPORTED_OPERATIONS)[number];

/** One browser container (Firefox/Zen's `cookieStoreId`), mapped to a preview profile. */
export const BrowserBridgeContainer = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  color: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
});
export type BrowserBridgeContainer = typeof BrowserBridgeContainer.Type;

export const BrowserBridgeHello = Schema.Struct({
  bridgeId: TrimmedNonEmptyString,
  browserName: TrimmedNonEmptyString,
  browserVersion: Schema.optional(Schema.String),
  platform: Schema.optional(Schema.String),
  supportedOperations: Schema.Array(PreviewAutomationOperation),
  containers: Schema.Array(BrowserBridgeContainer),
});
export type BrowserBridgeHello = typeof BrowserBridgeHello.Type;

const BridgeTabKey = {
  threadId: ThreadId,
  tabId: PreviewTabId,
};

export const BrowserBridgeTabEvent = Schema.Literals([
  "navigated",
  "loading",
  "loadFailed",
  "humanInput",
  "closed",
  "consoleError",
]);
export type BrowserBridgeTabEvent = typeof BrowserBridgeTabEvent.Type;

export const BrowserBridgeErrorMessage = Schema.Struct({
  _tag: TrimmedNonEmptyString,
  message: Schema.String,
  detail: Schema.optional(Schema.Unknown),
});
export type BrowserBridgeErrorMessage = typeof BrowserBridgeErrorMessage.Type;

/** Extension → server. */
export const BrowserBridgeClientMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("bridge.hello"),
    ...BrowserBridgeHello.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.containersChanged"),
    containers: Schema.Array(BrowserBridgeContainer),
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.response"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Boolean,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(BrowserBridgeErrorMessage),
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.tabEvent"),
    ...BridgeTabKey,
    event: BrowserBridgeTabEvent,
    url: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    code: Schema.optional(Schema.Int),
    description: Schema.optional(Schema.String),
    consoleEntry: Schema.optional(PreviewAutomationConsoleEntry),
    networkEntry: Schema.optional(PreviewAutomationNetworkEntry),
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.frame"),
    ...BridgeTabKey,
    mimeType: Schema.Literal("image/jpeg"),
    data: Schema.String.check(Schema.isMaxLength(12 * 1024 * 1024)),
    width: Schema.Int.check(Schema.isGreaterThan(0)),
    height: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({ type: Schema.Literal("bridge.pong") }),
]);
export type BrowserBridgeClientMessage = typeof BrowserBridgeClientMessage.Type;

/** Server → extension. */
export const BrowserBridgeServerMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("bridge.welcome"),
    backendId: BrowserBackendId,
    environmentId: EnvironmentId,
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.request"),
    requestId: TrimmedNonEmptyString,
    threadId: ThreadId,
    tabId: Schema.optional(PreviewTabId),
    operation: PreviewAutomationOperation,
    input: Schema.Unknown,
    timeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.viewerState"),
    ...BridgeTabKey,
    activeViewers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    paused: Schema.Boolean,
    maxWidth: Schema.Int.check(Schema.isGreaterThan(0)),
    maxHeight: Schema.Int.check(Schema.isGreaterThan(0)),
    quality: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  }),
  Schema.Struct({
    type: Schema.Literal("bridge.turn"),
    threadId: ThreadId,
    active: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("bridge.ping") }),
]);
export type BrowserBridgeServerMessage = typeof BrowserBridgeServerMessage.Type;

/** One browser engine a client can ask the server to route preview work to. */
export const PreviewBackendSummary = Schema.Struct({
  id: BrowserBackendId,
  kind: BrowserBackendKind,
  label: Schema.String,
  available: Schema.Boolean,
  supportedOperations: Schema.Array(PreviewAutomationOperation),
  profiles: Schema.Array(PreviewAutomationProfile),
  sessionId: Schema.optional(Schema.String),
});
export type PreviewBackendSummary = typeof PreviewBackendSummary.Type;

export const PreviewListBackendsResult = Schema.Struct({
  backends: Schema.Array(PreviewBackendSummary),
  defaultBackendId: Schema.NullOr(BrowserBackendId),
});
export type PreviewListBackendsResult = typeof PreviewListBackendsResult.Type;

/** A remote client (or the user through the viewer) finished the step the agent handed off. */
export const PreviewResolveHandoffInput = Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  outcome: Schema.Literals(["resumed", "cancelled"]),
});
export type PreviewResolveHandoffInput = typeof PreviewResolveHandoffInput.Type;

export const PreviewResolveHandoffResult = Schema.Struct({
  resolved: Schema.Boolean,
});
export type PreviewResolveHandoffResult = typeof PreviewResolveHandoffResult.Type;

/** The base64 size below which a WebExtension frame is forwarded to viewers. */
export const BROWSER_BRIDGE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const BROWSER_BRIDGE_HANDSHAKE_TIMEOUT_MS = 10_000;
