import { HtmlPreviewColor, WS_METHODS, type ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  withEnvironmentRpcPermissions,
} from "./runtime.ts";

const idleHtmlPreviewTheme = Atom.make(null);
const isHtmlPreviewColor = Schema.is(HtmlPreviewColor);

export function createPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const statusScheduler = createAtomCommandScheduler();
  // Guarded read: the caller needs the environment session, which lives behind the scope check.
  const listBackends = Effect.fn("preview.listBackends")(function* (input: Record<string, never>) {
    const registry = yield* AtomRegistry.AtomRegistry;
    return yield* withEnvironmentRpcPermissions(
      runtime,
      registry,
    )(requestGuarded(WS_METHODS.previewListBackends, input));
  });
  const htmlPreviewTheme = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:preview:html-theme",
    tag: WS_METHODS.subscribeHtmlPreviewTheme,
    idleTtlMs: 0,
  });
  const lifecycleConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  return {
    htmlPreviewTheme: (ref: ScopedThreadRef | null, theme: HtmlRenderTheme) =>
      ref === null
        ? idleHtmlPreviewTheme
        : htmlPreviewTheme({
            environmentId: ref.environmentId,
            input: {
              threadId: ref.threadId,
              theme: {
                appearance: theme.appearance,
                colors: Object.fromEntries(
                  Object.entries(theme.variables).filter(([, value]) => isHtmlPreviewColor(value)),
                ),
              },
            },
          }),
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:preview:list",
      tag: WS_METHODS.previewList,
      // Web's `previewSessionSyncAtom` and mobile/Nitro's `threadPreviewTabsAtom` keep this mounted
      // while live preview events keep state current.
      idleTtlMs: 0,
      staleTimeMs: 5 * 60_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:events",
      tag: WS_METHODS.subscribePreviewEvents,
      // Stream atoms publish only the last value per chunk; every preview event must arrive.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
    discoveredServers: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:discovered-servers",
      tag: WS_METHODS.subscribeDiscoveredLocalServers,
      // Configured URLs are part of this atom's key. Dispose immediately so
      // unmounted projects stop contributing probe candidates on the server.
      idleTtlMs: 0,
    }),
    tests: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:tests",
      tag: WS_METHODS.previewTests,
    }),
    remoteBrowsing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:remote-browsing",
      tag: WS_METHODS.previewRemoteBrowsing,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:open",
      tag: WS_METHODS.previewOpen,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    resize: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:resize",
      tag: WS_METHODS.previewResize,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    adjust: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:adjust",
      tag: WS_METHODS.previewAdjust,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:close",
      tag: WS_METHODS.previewClose,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    clearProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:clear-profile",
      tag: WS_METHODS.previewClearProfile,
    }),
    reportProfiles: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-profiles",
      tag: WS_METHODS.previewReportProfiles,
      concurrency: { mode: "latest", key: ({ environmentId }) => environmentId },
    }),
    stopLocalServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:stop-local-server",
      tag: WS_METHODS.previewStopLocalServer,
    }),
    listBackends: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:preview:list-backends",
      // Settings lists backends while its panel is open; the atom releases them after that.
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      execute: listBackends,
    }),
    probeChromiumCdp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:probe-chromium-cdp",
      tag: WS_METHODS.previewProbeChromiumCdp,
    }),
    resolveHandoff: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:resolve-handoff",
      tag: WS_METHODS.previewResolveHandoff,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    reportStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-status",
      tag: WS_METHODS.previewReportStatus,
      scheduler: statusScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
  };
}
