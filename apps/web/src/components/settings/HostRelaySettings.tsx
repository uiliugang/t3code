import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthRelayWriteScope,
  type EnvironmentCloudLinkStateResult,
  type EnvironmentCloudRelayAction,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { readCachedCloudLinkState } from "~/cloud/cloudLinkState";
import { changeHostRelay } from "~/cloud/linkEnvironmentAtoms";
import { refreshManagedTunnelUsage } from "~/cloud/managedRelayState";
import { officialRelayUrl, personalRelays, primaryPersonalRelay } from "~/cloud/personalRelay";
import { requestConfirmDialog } from "~/confirmDialog";
import { relayEnvironmentDiscovery } from "~/state/relay";
import { readEnvironmentCanConfigureRelay, readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

type RelayAction = EnvironmentCloudRelayAction["action"] | "add";

export function HostRelaySettings({
  environmentId,
  state,
  canManage,
  busy,
  setBusy,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly state: EnvironmentCloudLinkStateResult;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const session = useAtomValue(managedRelaySessionAtom);
  const change = useAtomCommand(changeHostRelay, { reportFailure: false });
  const discover = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [error, setError] = useState<string | null>(null);
  const relays = state.relays ?? [];
  const statuses = {
    active: gt`Active`,
    standby: gt`Standby`,
    paused: gt`Paused`,
    retrying: gt`Retrying`,
    revoked: gt`Revoked`,
  };
  const labels = {
    activate: gt`Switch to this relay`,
    pause: gt`Pause`,
    resume: gt`Resume`,
    retry: gt`Retry`,
    remove: gt`Remove from host`,
    add: gt`Add as backup`,
  };
  const available = [
    ...(session && !primaryPersonalRelay && officialRelayUrl ? [officialRelayUrl] : []),
    ...(state.supportsPersonalRelay ? personalRelays.map(({ relayUrl }) => relayUrl) : []),
  ].filter((url) => !relays.some(({ relayUrl }) => relayUrl === url));

  const update = async (relayUrl: string, action: RelayAction) => {
    const question =
      action === "activate"
        ? gt`Switch to ${{ relayUrl }}? All devices using this host will need to reconnect through the new relay.`
        : action === "remove"
          ? gt`Remove ${{ relayUrl }} from this host? Remove any remaining account record separately.`
          : null;
    if (question && !(await requestConfirmDialog(question, { variant: "destructive" }))) return;
    const target = { environmentId };
    if (
      !readEnvironmentScope(environmentId, AuthRelayWriteScope) ||
      !readEnvironmentCanConfigureRelay(environmentId) ||
      !readCachedCloudLinkState(target)?.linkableHere
    ) {
      refresh();
      return;
    }
    setError(null);
    setBusy(true);
    const result = await change({ target, relayUrl, action });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not update T3 Connect access.`,
      );
    }
    refresh();
    refreshManagedTunnelUsage();
    void discover(undefined);
    setBusy(false);
  };

  const button = (relayUrl: string, action: RelayAction) => (
    <Button
      size="xs"
      variant={action === "remove" ? "ghost" : "outline"}
      disabled={busy}
      onClick={() => void update(relayUrl, action)}
    >
      {labels[action]}
    </Button>
  );

  return (
    <SettingsRow
      title={gt`Host relays`}
      description={gt`Only one relay runs at a time. If it fails, this host tries a standby relay. Switching affects all devices.`}
      status={
        error && (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        )
      }
    >
      <div className="divide-y divide-border/60 pb-2 text-sm">
        {relays.map(({ relayUrl, status }) => (
          <div key={relayUrl} className="flex flex-wrap items-center gap-2 py-2">
            <div className="min-w-0 flex-1 basis-48">
              <div className="break-all" data-privacy="project">
                {relayUrl}
              </div>
              <span
                className={
                  status === "active"
                    ? "text-xs font-medium text-foreground"
                    : "text-xs text-muted-foreground"
                }
              >
                {statuses[status]}
              </span>
            </div>
            {canManage && status !== "active" && relayUrl !== state.relayUrl && (
              <div className="flex flex-wrap gap-1">
                {status === "standby" && button(relayUrl, "activate")}
                {status === "retrying" && button(relayUrl, "retry")}
                {status === "paused" && button(relayUrl, "resume")}
                {(status === "standby" || status === "retrying") && button(relayUrl, "pause")}
                {relays.length > 1 && button(relayUrl, "remove")}
              </div>
            )}
          </div>
        ))}
        {canManage &&
          available.map((url) => (
            <div key={url} className="flex flex-wrap items-center gap-2 py-2">
              <span className="min-w-0 flex-1 basis-48 break-all" data-privacy="project">
                {url}
              </span>
              {button(url, "add")}
            </div>
          ))}
        {canManage && available.length === 0 && relays.length === 1 && (
          <p className="pt-2 text-xs text-muted-foreground">
            <T>Sign in to another relay above to add a backup.</T>
          </p>
        )}
      </div>
    </SettingsRow>
  );
}
