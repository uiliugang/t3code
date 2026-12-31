import { useAtomValue } from "@effect/atom-react";
import type { AccessSettingsEnvironment } from "@t3tools/client-runtime/access-settings";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthRelayConfigureScope,
  AuthRelayWriteScope,
  managedCapabilityDenial,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { relayEnvironmentDiscovery } from "../../../state/relay";
import { useAtomCommand } from "../../../state/use-atom-command";
import { refreshManagedRelayEnvironments } from "../../cloud/managedRelayState";
import { personalRelaySessions } from "../../cloud/mobileRelay";
import { changeRelay, type RelayAction } from "../../cloud/hostRelayCommands";
import { activeRelayConfig } from "../../cloud/publicConfig";
import { openAccount } from "../../layout/account-presentation";
import { SettingsSection } from "../components/SettingsSection";
import { SettingsSelectRow } from "../components/SettingsSelectRow";

export function HostRelays({
  entry,
  refresh,
}: {
  readonly entry: AccessSettingsEnvironment;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const session = useAtomValue(managedRelaySessionAtom);
  const [busy, setBusy] = useState(false);
  const change = useAtomCommand(changeRelay, { reportFailure: false });
  const discover = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const { environment, link, config } = entry;
  if (!link?.relays?.length) return null;
  const { relays } = link;
  const canManage =
    link.linkableHere &&
    environment.scopes?.includes(AuthRelayConfigureScope) &&
    environment.scopes.includes(AuthRelayWriteScope) &&
    (!config?.managedPolicy ||
      managedCapabilityDenial(config.managedPolicy, "connect") === undefined);
  const primary = activeRelayConfig();
  const available = [
    ...(session && primary.relayUrl && !primary.personalRelayUrl ? [primary.relayUrl] : []),
    ...(link.supportsPersonalRelay ? personalRelaySessions().map(({ relayUrl }) => relayUrl) : []),
  ].filter((url) => !relays.some((relay) => relay.relayUrl === url));

  const statuses = {
    active: gt`Active`,
    standby: gt`Standby`,
    paused: gt`Paused`,
    retrying: gt`Retrying`,
    revoked: gt`Revoked`,
  };
  const labels = {
    add: gt`Add standby relay`,
    activate: gt`Switch to this relay`,
    pause: gt`Pause`,
    resume: gt`Resume`,
    retry: gt`Retry`,
    remove: gt`Remove from host`,
  };
  const submit = async (relayUrl: string, action: RelayAction) => {
    setBusy(true);
    const result = await change({
      target: { environmentId: environment.environmentId },
      relayUrl,
      action,
    });
    setBusy(false);
    refresh();
    refreshManagedRelayEnvironments();
    void discover(undefined);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update T3 Connect access.`,
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`The environment request failed.`,
      );
    }
  };
  const confirm = (relayUrl: string, action: RelayAction) => {
    Dialog.confirm({
      title: labels[action],
      message:
        action === "remove"
          ? gt`Remove ${{ relayUrl }} from ${{ host: environment.label }}? Remove any remaining account record separately.`
          : gt`This changes ${{ relayUrl }} on ${{ host: environment.label }} for all devices. Switching relays may interrupt connections.`,
      confirmText: labels[action],
      destructive: action === "remove",
      onConfirm: () => void submit(relayUrl, action),
    });
  };

  return (
    <SettingsSection
      separated
      title={gt`Host relays`}
      trailing={busy ? <AppActivityIndicator size="small" /> : undefined}
      footer={
        canManage
          ? gt`Only one relay runs at a time. Standby relays take over on failure. Switching affects all devices.`
          : relays.length > 1
            ? gt`Remove standby relays on the host before turning off T3 Connect. Switching affects all devices.`
            : gt`This connection needs the relay configuration permission to configure T3 Connect.`
      }
    >
      {relays.map(({ relayUrl, status }) => {
        const actions: RelayAction[] = [];
        if (canManage && !busy && status !== "active" && relayUrl !== link.relayUrl) {
          if (status === "standby" || status === "retrying") actions.push("activate");
          if (status === "retrying") actions.push("retry");
          if (status === "paused") actions.push("resume");
          if (relays.length > 1) {
            if (status === "standby" || status === "retrying") actions.push("pause");
            actions.push("remove");
          }
        }
        return (
          <SettingsSelectRow
            key={relayUrl}
            label={statuses[status]}
            value={relayUrl}
            actions={actions.map((id) => ({
              id,
              title: labels[id],
              attributes: { destructive: id === "remove" },
            }))}
            onSelect={(id) => {
              const action = actions.find((value) => value === id);
              if (action) confirm(relayUrl, action);
            }}
          />
        );
      })}
      {link.activityRelayUrl ? (
        <ListRowLayout
          label={gt`Activity notification source`}
          description={link.activityRelayUrl}
        />
      ) : null}
      {canManage
        ? available.map((url) => (
            <ListRow
              key={url}
              label={labels.add}
              description={url}
              disabled={busy}
              onPress={() => confirm(url, "add")}
            />
          ))
        : null}
      {canManage && available.length === 0 ? (
        <ListRow label={gt`Add a relay account`} disabled={busy} onPress={openAccount} />
      ) : null}
    </SettingsSection>
  );
}
