import {
  hostAccountRows,
  nextHostAccountChoices,
} from "@t3tools/client-runtime/source-control-accounts";
import {
  readHostCredentialSettings,
  type HostCredentialSettings,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export function SourceControlAccounts(props: {
  readonly environment: SettingsTarget;
  readonly item: SourceControlProviderDiscoveryItem;
  readonly credentials: SourceControlHostCredentials;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { environment, item, credentials } = props;
  const { environmentId, serverConfig } = environment;
  const { kind } = item;
  const path = `sourceControlHosts.${kind}.hosts`;
  const policy = serverConfig.managedPolicy;
  const managed = policy && isManagedSettingPath(policy, path) ? policy : undefined;
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const pending = useRef(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // The RPC acknowledgement can arrive before the settings subscription catches up.
  const [confirmed, setConfirmed] = useState<{
    readonly base: typeof serverConfig.settings;
    readonly hosts: HostCredentialSettings["hosts"];
  } | null>(null);
  const current = readHostCredentialSettings(serverConfig.settings, kind);
  const hosts = confirmed?.base === serverConfig.settings ? confirmed.hosts : current.hosts;
  const rows = hostAccountRows(item, credentials, { ...current, hosts });
  const locked = props.disabled || managed !== undefined || saving !== null;

  const save = async (host: string, change: Parameters<typeof nextHostAccountChoices>[2]) => {
    if (locked || pending.current) return;
    const live = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId));
    const config = live?.serverConfig;
    if (
      live?.connection.phase !== "connected" ||
      !config ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope) ||
      !appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)) ||
      isManagedSettingPath(config.managedPolicy, path)
    ) {
      setFailed(host);
      return;
    }
    // The server replaces the whole hosts field. Rebase on this environment at press time.
    const latest =
      confirmed?.base === config.settings
        ? confirmed.hosts
        : readHostCredentialSettings(config.settings, kind).hosts;
    const next = nextHostAccountChoices(latest, host, change);
    pending.current = true;
    setSaving(host);
    setFailed(null);
    const result = await update({
      environmentId,
      input: { patch: { sourceControlHosts: { [kind]: { hosts: next } } } },
    });
    pending.current = false;
    setSaving(null);
    if (result._tag !== "Success") {
      setFailed(host);
      return;
    }
    setConfirmed({
      base: config.settings,
      hosts: readHostCredentialSettings(result.value, kind).hosts,
    });
    props.onSaved();
  };

  if (rows.length === 0) {
    return (
      <SettingsSection title={gt`Accounts`}>
        <ListRowLayout
          label={credentials.cliLabel}
          description={gt`Sign in with ${{ command: credentials.loginCommand }} on the server host, then scan again.`}
        />
      </SettingsSection>
    );
  }

  return rows.map((row) => {
    const { group, enabled, pin, stale, source, variable, login, unknown, hasOverrides } = row;
    const { host, selectable, activeAccount } = group;
    const sourceLabel =
      source === "saved"
        ? gt({ context: "access token field" })`Token`
        : source === "app"
          ? credentials.appSignIn?.appName
          : source === "environment"
            ? variable
            : credentials.cliLabel;
    const status = !enabled
      ? gt`Turned off`
      : (login ?? (unknown ? gt`Unknown` : gt`Not signed in`));
    const active = activeAccount
      ? gt`Active ${{ cli: credentials.cliName }} login (${{ account: activeAccount }})`
      : gt`Active ${{ cli: credentials.cliName }} login`;
    const canPick = enabled && source === "cli" && selectable.length > 0;
    const note = [
      managed ? gt`Managed by ${{ organization: managed.organization }}.` : null,
      enabled && source === "environment" && variable
        ? gt`${{ variable }} is set on the server and overrides this choice.`
        : null,
      stale && canPick
        ? gt`The chosen login is signed out, so the active ${{ cli: credentials.cliName }} login is used.`
        : null,
    ]
      .filter(Boolean)
      .join(" ");
    const summary = [
      hasOverrides && enabled ? gt`Default account` : null,
      sourceLabel,
      status,
      saving === host ? gt`Saving…` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <SettingsSection
        key={host}
        title={host}
        separated
        {...(note ? { footer: note } : {})}
        problem={
          failed === host ? gt`Could not save the ${{ provider: item.label }} account.` : undefined
        }
      >
        <SettingsSwitchRow
          label={gt`Use this host`}
          subtitle={summary}
          value={enabled}
          disabled={locked}
          onValueChange={(value) => void save(host, { enabled: value })}
        />
        {canPick ? (
          <ListChoiceRow
            label={active}
            selected={pin === null}
            disabled={locked}
            onPress={() => {
              if (pin !== null) void save(host, { account: null });
            }}
          />
        ) : null}
        {canPick
          ? selectable.map((account) => (
              <ListChoiceRow
                key={account}
                label={account}
                selected={pin === account}
                disabled={locked}
                onPress={() => {
                  if (pin !== account) void save(host, { account });
                }}
              />
            ))
          : null}
        {!canPick && pin !== null ? (
          <ListActionRow
            label={gt`Use active login`}
            description={pin}
            disabled={locked}
            onPress={() => void save(host, { account: null })}
          />
        ) : null}
        {stale && pin && !group.broken.some((entry) => entry.account === pin) ? (
          <ListRowLayout label={pin} problem={gt`Signed out`} />
        ) : null}
        {group.broken.map(({ account }) => (
          <ListRowLayout
            key={`invalid:${account}`}
            label={account}
            problem={gt`${{ cli: credentials.cliName }} reports this login as invalid.`}
          />
        ))}
      </SettingsSection>
    );
  });
}
