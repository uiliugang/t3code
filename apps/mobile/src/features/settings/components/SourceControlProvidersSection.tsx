import { useAtomValue } from "@effect/atom-react";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { hostAccountRows } from "@t3tools/client-runtime/source-control-accounts";
import {
  readHostCredentialSettings,
  configuredSourceControlTokenHosts,
  sourceControlClients,
  sourceControlHostTokenPatch,
  sourceControlHostSettingsFields,
  sourceControlProviderReady,
  sourceControlProviderSummary,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlHostSettings,
} from "@t3tools/client-runtime/source-control-clients";
import {
  isMeituanServiceEnabled,
  sourceControlTokenForHost,
  sourceControlTokenHost,
  type EnvironmentId,
  type SourceControlProviderDiscoveryItem,
  type SourceControlProviderKind,
  type VcsDiscoveryItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useNavigation } from "@react-navigation/native";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Eyebrow } from "../../../components/ui/Eyebrow";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { appAtomRegistry } from "../../../state/atom-registry";
import { serverEnvironment } from "../../../state/server";
import { sourceControlDiscoveries } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { ConnectionFormField } from "../../connection/ConnectionFormField";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsProviderRow } from "./SettingsProviderRow";
import { SettingsSection } from "./SettingsSection";

export function GitStatusRow(props: { readonly git: VcsDiscoveryItem | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const { git } = props;
  return (
    <ListRowLayout
      icon="arrow.triangle.branch"
      label={git?.label ?? gt`Version control`}
      description={
        !git
          ? m(msg("Git status is unavailable."))
          : git.status === "available"
            ? (Option.getOrNull(git.version) ?? gt`Installed`)
            : gt`Not installed`
      }
    />
  );
}

export function providerStatus(
  item: SourceControlProviderDiscoveryItem,
  environment: SettingsTarget,
  m: M,
) {
  const { auth } = item;
  if (item.status === "missing") return { ready: false, description: m(msg("Not installed")) };
  if (auth.status === "unknown") return { ready: false, description: m(msg("Unknown")) };
  const credentials = sourceControlClients.find(item.kind)?.credentials;
  const host = Option.getOrNull(auth.host);
  let account = auth.account;
  if (credentials) {
    const settings = readHostCredentialSettings(environment.serverConfig.settings, item.kind);
    const row = hostAccountRows(item, credentials, settings).find(
      (entry) => entry.group.host === host,
    );
    if (row?.unknown || (!row?.login && auth.status === "authenticated")) {
      return { ready: false, description: m(msg("Unknown")) };
    }
    if (row?.login) account = Option.some(row.login);
  }
  if (auth.status === "unauthenticated") {
    return { ready: false, description: m(msg("Not signed in")) };
  }
  return {
    ready: sourceControlProviderReady(item),
    description: [
      host,
      !credentials ? item.executable : null,
      sourceControlProviderSummary(
        { ...item, auth: { ...auth, account, detail: Option.none() } },
        m,
      ),
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

interface ProviderCell {
  readonly environment: SettingsTarget;
  readonly item: SourceControlProviderDiscoveryItem;
  readonly label: string;
}

/**
 * Every hosting integration each selected environment knows: whether it works there, whether
 * the project pickers offer it, and its credentials where the app can set them.
 */
export function SourceControlProvidersSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}) {
  const gt = useGT();
  const scans = useAtomValue(
    sourceControlDiscoveries(props.environments.map((env) => env.environmentId)),
  );
  const providers = new Map<SourceControlProviderKind, ProviderCell[]>();
  const multiple = props.environments.length > 1;
  const statuses = [];
  for (const environment of props.environments) {
    const scan = scans.get(environment.environmentId);
    if (!scan) continue;
    const { query, result } = scan;
    const data = AsyncResult.getOrElse(result, () => null);
    const label = props.environments.some(
      (other) =>
        other.environmentId !== environment.environmentId && other.label === environment.label,
    )
      ? `${environment.label} · ${environment.environmentId}`
      : environment.label;
    const seen = new Set<SourceControlProviderKind>();
    for (const item of data?.sourceControlProviders ?? []) {
      if (seen.has(item.kind)) continue;
      if (
        item.kind === "meituan" &&
        !isMeituanServiceEnabled(environment.serverConfig.settings, "sourceControl")
      ) {
        continue;
      }
      seen.add(item.kind);
      const cells = providers.get(item.kind) ?? [];
      cells.push({ environment, item, label: multiple ? label : item.label });
      providers.set(item.kind, cells);
    }
    const needsGit =
      environment.serverConfig.environment.capabilities.sourceControlToolMaintenance !== true;
    if (data && !needsGit && result._tag !== "Failure") continue;
    statuses.push(
      <SettingsSection
        key={environment.environmentId}
        title={gt`Source control providers · ${{ environment: label }}`}
        problem={result._tag === "Failure" ? gt`Could not scan the server environment` : undefined}
      >
        {data && needsGit ? (
          <GitStatusRow git={data.versionControlSystems.find((vcs) => vcs.kind === "git")} />
        ) : null}
        <ListActionRow
          icon="arrow.clockwise"
          label={result.waiting ? gt`Checking…` : gt`Scan again`}
          loading={result.waiting}
          onPress={() => appAtomRegistry.refresh(query)}
        />
      </SettingsSection>,
    );
  }
  const row = (cell: ProviderCell, index: number) => (
    <EnvironmentProvider
      key={`${cell.environment.environmentId}:${cell.item.kind}`}
      {...cell}
      separated={index > 0}
      disabled={!props.canWrite(cell.environment.environmentId)}
    />
  );
  return (
    <>
      {statuses}
      {multiple ? (
        [...providers].map(([kind, cells]) => (
          <SettingsSection key={kind} title={cells[0]!.item.label}>
            {cells.map(row)}
          </SettingsSection>
        ))
      ) : providers.size > 0 ? (
        <SettingsSection title={gt`Source control providers`}>
          {[...providers.values()].flat().map(row)}
        </SettingsSection>
      ) : null}
    </>
  );
}

function EnvironmentProvider(
  props: ProviderCell & {
    readonly separated: boolean;
    readonly disabled: boolean;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const { environment, item } = props;
  const { environmentId } = environment;
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control providers",
  });
  const navigation = useNavigation();
  const offered = environment.serverConfig.settings.offeredSourceControlProviders;
  const disabled = props.disabled || !canUpdate;
  const definition = sourceControlClients.find(item.kind);
  return (
    <SettingsProviderRow
      icon={
        <SourceControlIcon
          icon={definition?.icon ?? null}
          size={Platform.OS === "android" ? 20 : 18}
          colorClassName="accent-icon"
        />
      }
      label={props.label}
      detail={Option.getOrNull(item.version)}
      {...providerStatus(item, environment, messages)}
      separated={props.separated}
      {...(definition
        ? {
            onPress: () =>
              navigation.navigate("SettingsSourceControlProvider", {
                environmentId,
                kind: item.kind,
              }),
          }
        : {})}
      toggle={{
        accessibilityLabel: gt`Offer ${{ provider: item.label }} when adding or publishing a project`,
        value:
          item.kind === "meituan"
            ? isMeituanServiceEnabled(environment.serverConfig.settings, "sourceControl")
            : isSourceControlProviderOffered(offered, item.kind),
        disabled:
          disabled ||
          (item.kind === "meituan" &&
            environment.serverConfig.environment.capabilities.meituanIntegration !== true),
        onValueChange: (value) =>
          void updateSettings({
            environmentId,
            input: {
              patch:
                item.kind === "meituan"
                  ? { meituanSourceControlEnabled: value }
                  : { offeredSourceControlProviders: { [item.kind]: value } },
            },
          }),
      }}
    />
  );
}

export function SourceControlTokenForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { definition, credentials } = props;
  const { environmentId } = props.environment;
  // Translates the GitHub definition's English `tokenAccess`, as the web settings do.
  const tokenAccess =
    definition.kind === "github"
      ? gt`read and write access to pull requests and contents`
      : credentials.tokenAccess;
  const { tokens } = readHostCredentialSettings(
    props.environment.serverConfig.settings,
    definition.kind,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} token`,
    reportFailure: false,
  });
  const defaultHost = definition.publicHost ?? "";
  const [host, setHost] = useState(defaultHost);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = sourceControlTokenHost(definition.kind, host);
  const saved = sourceControlTokenForHost(definition.kind, tokens, target) !== undefined;
  const savedHosts = configuredSourceControlTokenHosts(definition.kind, tokens);

  const save = async (token: string) => {
    if (!target) return;
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            [definition.kind]: {
              tokens: sourceControlHostTokenPatch(definition.kind, tokens, target, token),
            },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(m(msg("The settings could not be saved.")));
      return;
    }
    setDraft("");
    props.onSaved();
  };
  const locked = props.disabled || saving;
  return (
    <View className="gap-3 p-4">
      <Text className="text-xs leading-relaxed text-foreground-muted">
        {gt`A token saved here is used before ${{ envVar: credentials.tokenEnvVar }} and the ${{ cliName: credentials.cliName }} login, so ${{ provider: definition.label }} works without the ${{ cliLabel: credentials.cliLabel }}. Give it ${{ access: tokenAccess }}.`}
      </Text>
      <ConnectionFormField
        label={gt({ context: "source control host name field" })`Host`}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder={defaultHost}
        editable={!locked}
        value={host}
        onChangeText={setHost}
      />
      <SecretTextInput
        accessibilityLabel={gt`${{ provider: definition.label }} token`}
        placeholder={
          saved
            ? gt`Saved. Enter a new token to replace it`
            : gt({ context: "access token field" })`Token`
        }
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={(value) => {
          if (value.trim()) void save(value.trim());
        }}
        editable={!locked}
      />
      <Text className="text-xs text-foreground-muted">
        {savedHosts.length === 0
          ? gt`No token saved; the server uses ${{ envVar: credentials.tokenEnvVar }} or the ${{ cliName: credentials.cliName }} login.`
          : gt`Saved for ${{ hosts: savedHosts.join(", ") }}.`}
      </Text>
      {failure ? (
        <Text selectable className="text-xs text-danger-foreground">
          {failure}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {target || defaultHost ? (
          <Button
            label={gt`Create a token`}
            tone="text"
            size="compact"
            onPress={() =>
              void tryOpenExternalUrl(
                credentials.newTokenUrl(target || defaultHost),
                "provider-auth",
              )
            }
          />
        ) : null}
        {saved ? (
          <Button
            label={gt({ context: "verb, removes a saved token" })`Remove`}
            tone="secondary"
            size="compact"
            disabled={locked}
            onPress={() => void save("")}
          />
        ) : null}
        <Button
          label={gt`Save`}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={locked || !target || !draft.trim()}
          onPress={() => void save(draft.trim())}
        />
      </View>
    </View>
  );
}

/** Credentials for a host that names its own fields rather than one token per host. */
export function SourceControlHostFieldsForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly settings: SourceControlHostSettings;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { definition } = props;
  const { environmentId } = props.environment;
  const saved: Readonly<Record<string, unknown>> =
    props.environment.serverConfig.settings.sourceControlHosts[definition.kind] ?? {};
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} settings`,
    reportFailure: false,
  });
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fields = sourceControlHostSettingsFields(props.settings);
  const isSet = (key: string) => {
    const value = saved[key];
    return typeof value === "string" ? value.length > 0 : value !== undefined;
  };
  const changed = Object.fromEntries(
    Object.entries(drafts).flatMap(([key, value]) => (value.trim() ? [[key, value.trim()]] : [])),
  );
  const save = async (patch: Record<string, string>) => {
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { sourceControlHosts: { [definition.kind]: patch } } },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(m(msg("The settings could not be saved.")));
      return;
    }
    setDrafts({});
    props.onSaved();
  };
  const locked = props.disabled || saving;
  const submit = () => {
    if (Object.keys(changed).length > 0) void save(changed);
  };
  return (
    <View className="gap-4 p-4">
      {fields.map((field) => (
        <View key={field.key} className="gap-1.5">
          {field.secret ? (
            <>
              <Eyebrow>{field.label}</Eyebrow>
              <SecretTextInput
                accessibilityLabel={field.label}
                placeholder={
                  isSet(field.key) ? gt`Saved. Enter a new value to replace it` : field.label
                }
                value={drafts[field.key] ?? ""}
                onChangeText={(value) => setDrafts({ ...drafts, [field.key]: value })}
                onSubmitEditing={submit}
                editable={!locked}
              />
            </>
          ) : (
            <ConnectionFormField
              label={field.label}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={
                typeof saved[field.key] === "string" && saved[field.key] !== ""
                  ? String(saved[field.key])
                  : field.placeholder
              }
              editable={!locked}
              value={drafts[field.key] ?? ""}
              onChangeText={(value) => setDrafts({ ...drafts, [field.key]: value })}
              onSubmitEditing={submit}
            />
          )}
          {field.description ? (
            <Text className="text-xs text-foreground-muted">{field.description}</Text>
          ) : null}
        </View>
      ))}
      {failure ? (
        <Text selectable className="text-xs text-danger-foreground">
          {failure}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {fields.some((field) => isSet(field.key)) ? (
          <Button
            label={gt({ context: "verb, removes saved credentials" })`Remove`}
            tone="secondary"
            size="compact"
            disabled={locked}
            onPress={() => void save(Object.fromEntries(fields.map((field) => [field.key, ""])))}
          />
        ) : null}
        <Button
          label={gt`Save`}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={locked || Object.keys(changed).length === 0}
          onPress={submit}
        />
      </View>
    </View>
  );
}
