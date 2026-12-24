import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ZenCookieAutoSyncSettings } from "./browserImport.ts";

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};

export const DesktopBrowserEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("attached"),
    ...TabKey,
    /** Advertised by desktop builds supporting direct pipe hot-path commands. */
    fastPath: Schema.optional(Schema.Boolean),
  }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String,
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("humanInput"), ...TabKey }),
  /** Response to a `readCookies` command: formatted Cookie header per requested URL. */
  Schema.Struct({
    type: Schema.Literal("cookies"),
    requestId: TrimmedNonEmptyString,
    cookies: Schema.Record(Schema.String, Schema.String),
  }),
  /** Response to `captureScaledScreenshot`. */
  Schema.Struct({
    type: Schema.Literal("scaledScreenshotResult"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Boolean,
    data: Schema.optional(Schema.String),
    width: Schema.optional(Schema.Int),
    height: Schema.optional(Schema.Int),
    fullData: Schema.optional(Schema.String),
    fullWidth: Schema.optional(Schema.Int),
    fullHeight: Schema.optional(Schema.Int),
    error: Schema.optional(Schema.String),
  }),
  /** Response to `collectSnapshotBundle`. */
  Schema.Struct({
    type: Schema.Literal("snapshotBundleResult"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Boolean,
    url: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    loading: Schema.optional(Schema.Boolean),
    visibleText: Schema.optional(Schema.String),
    ratio: Schema.optional(Schema.Number),
    width: Schema.optional(Schema.Number),
    height: Schema.optional(Schema.Number),
    zoom: Schema.optional(Schema.Number),
    dottedValues: Schema.optional(Schema.Array(Schema.String)),
    frameCount: Schema.optional(Schema.Int),
    error: Schema.optional(Schema.String),
  }),
  /** Response to `fastPageOp`. */
  Schema.Struct({
    type: Schema.Literal("fastPageOpResult"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Boolean,
    value: Schema.optional(Schema.Unknown),
    errorTag: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.Unknown),
  }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

export const DesktopBrowserCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** The size a streamed viewer asks for; the page takes it only while no desktop window shows it. */
  Schema.Struct({
    type: Schema.Literal("viewerSize"),
    ...TabKey,
    size: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  }),
  /** Whether an agent turn runs on the thread, so the tabs it uses stay focused between steps. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    threadId: TrimmedNonEmptyString,
    active: Schema.Boolean,
  }),
  /** Reads cookies for the listed URLs from the desktop browser's partition for `environmentId`. */
  Schema.Struct({
    type: Schema.Literal("readCookies"),
    requestId: TrimmedNonEmptyString,
    environmentId: TrimmedNonEmptyString,
    urls: Schema.Array(TrimmedNonEmptyString),
    profileId: Schema.optional(TrimmedNonEmptyString),
    zenCookieAutoSync: Schema.optional(ZenCookieAutoSyncSettings),
  }),
  /** Captures and natively scales a screenshot in Electron main process, avoiding canvas roundtrips. */
  Schema.Struct({
    type: Schema.Literal("captureScaledScreenshot"),
    requestId: TrimmedNonEmptyString,
    ...TabKey,
    format: Schema.Literals(["png", "jpeg"]),
    quality: Schema.optional(Schema.Int),
    maxWidth: Schema.optional(Schema.Int),
    maxHeight: Schema.optional(Schema.Int),
    fullScreenshot: Schema.optional(Schema.Boolean),
  }),
  /** Collects layout metrics, page state, and dotted password values across frames in one pipe hop. */
  Schema.Struct({
    type: Schema.Literal("collectSnapshotBundle"),
    requestId: TrimmedNonEmptyString,
    ...TabKey,
    includeVisibleText: Schema.Boolean,
    dottedScript: Schema.String,
  }),
  /** Runs selector-free hot-path operations directly on webContents.debugger, bypassing Loopback WS. */
  Schema.Struct({
    type: Schema.Literal("fastPageOp"),
    requestId: TrimmedNonEmptyString,
    ...TabKey,
    op: Schema.Literals(["evaluate", "insertText", "scroll", "press"]),
    expression: Schema.optional(Schema.String),
    awaitPromise: Schema.optional(Schema.Boolean),
    text: Schema.optional(Schema.String),
    deltaX: Schema.optional(Schema.Finite),
    deltaY: Schema.optional(Schema.Finite),
    key: Schema.optional(Schema.String),
    modifiers: Schema.optional(Schema.Array(Schema.String)),
    timeoutMs: Schema.optional(Schema.Int),
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;
