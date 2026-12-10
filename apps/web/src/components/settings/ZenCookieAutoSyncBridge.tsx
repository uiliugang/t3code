import { DEFAULT_ZEN_COOKIE_AUTO_SYNC, type ZenCookieAutoSyncMapping } from "@t3tools/contracts";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useEffect } from "react";
import { useMessages } from "gt-react";

import { previewBridge } from "~/components/preview/previewBridge";
import { usePrimarySettings } from "~/hooks/useSettings";
import { usePrimaryEnvironment } from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";

export const mappingSignature = (mapping: ZenCookieAutoSyncMapping) =>
  `${mapping.sourceId}\u0000${mapping.sourceProfileDirectory}\u0000${mapping.sourceContainerId}\u0000${mapping.targetProfileId}`;

/**
 * Keeps the desktop main process in step with this device's opt-in Zen cookie sync setting.
 * Mounted at the app root so a restart or reconnect starts the watchers without opening Settings.
 */
export function ZenCookieAutoSyncBridge() {
  const messages = useMessages();
  const settings = usePrimarySettings((current) => current.zenCookieAutoSync);
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const policy = usePrimaryManagedPolicy();
  const denial = managedCapabilityDenial(policy, "browserCookieImport", messages);

  const current = settings ?? DEFAULT_ZEN_COOKIE_AUTO_SYNC;
  const enabledForSync = denial === undefined && current.enabled;
  // `current` is a new object on every server settings update; a primitive key keeps unrelated
  // updates from restarting the main process watchers and re-importing every cookie.
  const mappingsKey = current.mappings.map(mappingSignature).join("|");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the desktop main process, which owns the cookie watchers, in step with this saved setting.
  useEffect(() => {
    if (previewBridge === null || environmentId === null) return;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `mappingsKey` represents `current.mappings`, so an unrelated settings update does not restart the watchers.
    const mappings = denial === undefined ? current.mappings : [];
    void previewBridge
      .configureZenCookieAutoSync({
        environmentId,
        enabled: enabledForSync,
        mappings: [...mappings],
      })
      .catch(() => undefined);
  }, [environmentId, enabledForSync, mappingsKey, denial]);

  return null;
}
