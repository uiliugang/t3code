import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type BrowserBackendId,
  type BrowserBackendKind,
  type PreviewAutomationOperation,
  type PreviewAutomationProfile,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { ScriptPageHost } from "./ScriptRunner.ts";

/**
 * What a browser engine can do. The registry routes to engines that advertise the operation,
 * so a Phase 2 external backend can join without teaching every caller about it.
 */
export interface BrowserBackendCapabilities {
  readonly operations: ReadonlyArray<PreviewAutomationOperation>;
  readonly handoff: boolean;
  readonly screenshots: boolean;
}

export interface BrowserBackendDescriptor {
  readonly id: BrowserBackendId;
  readonly kind: BrowserBackendKind;
  readonly label: string;
  /** False while a configured backend is disconnected; routing then fails loudly instead of falling back. */
  readonly available: boolean;
  readonly capabilities: BrowserBackendCapabilities;
}

/**
 * The per-tab actions a script or tool may run. It mirrors the script `page` facade, so a backend
 * that exposes it can serve `preview_run` without a second adapter.
 */
export type BrowserTabDriver = ScriptPageHost;

export interface BrowserBackend {
  readonly descriptor: BrowserBackendDescriptor;
  readonly profiles: ReadonlyArray<PreviewAutomationProfile>;
}

export const BUILTIN_BACKEND_ID = "headless-chromium";
export const BUILTIN_DESKTOP_BACKEND_ID = "desktop-webview";

const BUILTIN_OPERATIONS: ReadonlyArray<PreviewAutomationOperation> =
  PREVIEW_AUTOMATION_SERVER_OPERATIONS;

/** The local server's own engines; they exist for every environment and never unregister. */
export const builtinBrowserBackends = (): ReadonlyArray<BrowserBackend> => [
  {
    descriptor: {
      id: BUILTIN_BACKEND_ID,
      kind: "headless",
      label: "Server Chromium",
      available: true,
      capabilities: { operations: BUILTIN_OPERATIONS, handoff: true, screenshots: true },
    },
    profiles: [],
  },
  {
    descriptor: {
      id: BUILTIN_DESKTOP_BACKEND_ID,
      kind: "desktop",
      label: "Desktop window",
      available: true,
      capabilities: { operations: BUILTIN_OPERATIONS, handoff: true, screenshots: true },
    },
    profiles: [],
  },
];

export class BrowserBackendError extends Schema.TaggedError<
  BrowserBackendError,
  { readonly brand: unique symbol }
>()("BrowserBackendError", {
  backendId: Schema.optional(Schema.String),
  reason: Schema.Literals(["not_found", "unavailable", "no_default"]),
}) {
  override get message(): string {
    if (this.reason === "not_found")
      return `No browser backend is named ${this.backendId ?? "(none)"}.`;
    if (this.reason === "unavailable")
      return `The browser backend ${this.backendId ?? "(none)"} is offline. Reconnect it or pick another backend.`;
    return "No browser backend is available for this request.";
  }
}
