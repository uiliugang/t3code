import { useAtomValue } from "@effect/atom-react";
import { deriveAvailableInstanceId } from "@t3tools/client-runtime/provider-instance-ids";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  isManagedDriverAllowed,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useId, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { FormAction, FormActionRow } from "./components/FormActionRow";
import { SettingsAddButton } from "./components/SettingsAddButton";
import { ControlPill } from "../../components/ui/ControlPill";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";
import { AddClaudeAccount } from "./ClaudeAccounts";
import { ClaudeByokEditor, ClaudeByokProviderSettings } from "./ClaudeByokProviderSettings";
import { useProviderDraftGuard, useRegisterProviderDraft } from "./ProviderDraftGuard";

export function AddProviderConnection({
  environment,
  providers,
  onCreated,
  variant = "icon",
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onCreated?: () => void;
  /** The empty state offers a labeled action; the section header keeps the compact icon. */
  readonly variant?: "icon" | "button";
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useState(false);
  const [driver, setDriver] = useState<ProviderDriverKind | null>(null);
  const [name, setName] = useState("");
  const [initialName, setInitialName] = useState("");
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [mode, setMode] = useState<"account" | "api" | null>(null);
  const guard = useProviderDraftGuard();
  const draftKey = `new-provider:${useId()}`;
  const [legacyEditor, setLegacyEditor] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const pending = creating;
  const pendingRef = useRef(false);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const locked = instanceId
    ? isManagedSettingPath(
        environment.serverConfig.managedPolicy,
        `providerInstances.${instanceId}`,
      )
    : environment.serverConfig.managedPolicy?.lockedSettings.includes("providerInstances") === true;
  const unified =
    environment.serverConfig.environment.capabilities?.providerConnectionProfiles === true;
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    ProviderDriverKind.make("claudeAgent"),
  );
  const canAddCodex = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    ProviderDriverKind.make("codex"),
  );
  const availableDrivers = providerClients.definitions.filter(
    (definition) =>
      definition.hasDefaultInstance !== false &&
      (unified || !["codex", "claudeAgent"].includes(definition.driverKind)) &&
      isManagedDriverAllowed(environment.serverConfig.managedPolicy, definition.driverKind),
  );
  const driverLabel =
    driver === "claudeAgent"
      ? "Claude Code"
      : (providerClients.get(driver ?? undefined)?.label ?? "");
  const create = async () => {
    if (!driver || pendingRef.current || !allowed || locked) return;
    pendingRef.current = true;
    setCreating(true);
    if (!instanceId) {
      pendingRef.current = false;
      setCreating(false);
      return;
    }
    const result = await mutate({
      environmentId: environment.environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make(driver),
            displayName: name.trim() || driverLabel,
            enabled: true,
            config:
              driver === "codex"
                ? { connectionMode: "chatgpt", runtimeSource: "auto", setupMode: "managed" }
                : {},
          },
        },
      },
    });
    pendingRef.current = false;
    setCreating(false);
    if (result._tag === "Success") {
      close();
      onCreated?.();
    }
  };
  const close = () => {
    setExpanded(false);
    setDriver(null);
    setName("");
    setInitialName("");
    setInstanceId(null);
    setMode(null);
    setLegacyEditor(null);
  };
  useRegisterProviderDraft(
    environment.environmentId,
    mode === "api" || legacyEditor ? `${draftKey}:inactive` : draftKey,
    {
      dirty: expanded && !!driver && mode !== "api" && name !== initialName,
      pending: creating,
      discard: () => setName(initialName),
    },
  );
  const guarded = (action: () => void) => {
    if (guard) guard.run(action, environment.environmentId, draftKey);
    else if (!pendingRef.current) action();
  };
  const chooseDriver = (next: ProviderDriverKind, label: string) => {
    const settings = environment.serverConfig.settings;
    const reserved = new Set([
      ...Object.keys(settings.providerInstances),
      ...providers.map((provider) => provider.instanceId),
      ...providerClients.definitions
        .filter((definition) => definition.hasDefaultInstance !== false)
        .map((definition) => definition.driverKind)
        .filter((id) => !settings.removedProviderInstances?.includes(ProviderInstanceId.make(id))),
    ]);
    setInstanceId(ProviderInstanceId.make(deriveAvailableInstanceId(() => next, label, reserved)));
    setName(label);
    setInitialName(label);
    setMode(null);
    setDriver(next);
  };
  return (
    <>
      {variant === "button" ? (
        <Button
          label={t("Add provider")}
          icon="plus"
          tone="secondary"
          disabled={!allowed || pending || locked}
          onPress={() => setExpanded(true)}
        />
      ) : (
        <SettingsAddButton
          accessibilityLabel={t("Add provider")}
          disabled={!allowed || pending || locked}
          onPress={() => setExpanded(true)}
        />
      )}
      {expanded ? (
        <Sheet
          title={driver ? driverLabel : t("Add provider")}
          onClose={close}
          onRequestClose={(dismiss) => guarded(dismiss)}
          dismissDisabled={pending}
          expanded
        >
          <KeyboardSheetBody>
            <ScreenScrollView
              className="flex-1"
              contentContainerClassName="gap-2 pb-2"
              contentInsetAdjustmentBehavior="never"
              keyboardShouldPersistTaps="handled"
              nestedScrollEnabled
            >
              {driver &&
              unified &&
              (driver === "claudeAgent" ||
                (driver === "codex" &&
                  environment.serverConfig.environment.capabilities?.codexByok)) &&
              !mode ? (
                <>
                  <ListSection>
                    <ListActionRow label={t("Account")} onPress={() => setMode("account")} />
                    <ListActionRow label={t("API Key")} onPress={() => setMode("api")} />
                  </ListSection>
                  <ControlPill
                    label={t("Cancel")}
                    onPress={() =>
                      guarded(() => {
                        setDriver(null);
                        setInstanceId(null);
                      })
                    }
                  />
                </>
              ) : driver && mode === "api" && instanceId ? (
                <ClaudeByokEditor
                  driver={driver as "claudeAgent" | "codex"}
                  environment={environment}
                  instanceId={instanceId}
                  draftScope={draftKey}
                  embeddedInSheet
                  onCancel={() => setMode(null)}
                  onCreated={() => {
                    close();
                    onCreated?.();
                  }}
                />
              ) : driver ? (
                <View className="gap-3">
                  <TextInput
                    accessibilityLabel={t("Display name")}
                    placeholder={t("Display name")}
                    placeholderTextColorClassName="accent-foreground-muted"
                    value={name}
                    onChangeText={setName}
                    editable={!pending}
                    className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                  />
                  <FormActionRow>
                    <FormAction>
                      <Button
                        fullWidth
                        stretch
                        tone="secondary"
                        label={t("Cancel")}
                        disabled={pending}
                        onPress={() =>
                          guarded(() => {
                            if (mode) setMode(null);
                            else {
                              setDriver(null);
                              setInstanceId(null);
                            }
                          })
                        }
                      />
                    </FormAction>
                    <FormAction>
                      <Button
                        fullWidth
                        stretch
                        tone="primary"
                        label={t("Add")}
                        disabled={!allowed || pending || locked}
                        onPress={() => void create()}
                      />
                    </FormAction>
                  </FormActionRow>
                </View>
              ) : (
                <>
                  <ListSection>
                    {!unified ? (
                      <>
                        {canAddClaude ? (
                          <>
                            {legacyEditor === null || legacyEditor === "account" ? (
                              <AddClaudeAccount
                                environment={environment}
                                draftScope={draftKey}
                                onEditingChange={(editing) =>
                                  setLegacyEditor(editing ? "account" : null)
                                }
                              />
                            ) : null}
                            {legacyEditor === null || legacyEditor === "claude" ? (
                              <ClaudeByokProviderSettings
                                environment={environment}
                                createOnly
                                embeddedInSheet
                                draftScope={draftKey}
                                onAddingChange={(adding) =>
                                  setLegacyEditor(adding ? "claude" : null)
                                }
                              />
                            ) : null}
                          </>
                        ) : null}
                        {canAddCodex &&
                        (legacyEditor === null || legacyEditor === "codex") &&
                        environment.serverConfig.environment.capabilities?.codexByok ? (
                          <ClaudeByokProviderSettings
                            environment={environment}
                            driver="codex"
                            createOnly
                            embeddedInSheet
                            draftScope={draftKey}
                            onAddingChange={(adding) => setLegacyEditor(adding ? "codex" : null)}
                          />
                        ) : null}
                      </>
                    ) : null}
                    {availableDrivers.map((definition, index) => {
                      const label =
                        definition.driverKind === "claudeAgent" ? "Claude Code" : definition.label;
                      return (
                        <View
                          key={definition.driverKind}
                          className={
                            index > 0 || !unified ? "border-t border-border-subtle" : undefined
                          }
                        >
                          <ListActionRow
                            leading={<ProviderIcon provider={definition.driverKind} size={22} />}
                            trailingIcon="plus"
                            label={label}
                            disabled={!allowed || pending || locked}
                            onPress={() => chooseDriver(definition.driverKind, label)}
                          />
                        </View>
                      );
                    })}
                  </ListSection>
                  <ControlPill
                    label={t("Cancel")}
                    disabled={pending}
                    onPress={() => guarded(close)}
                  />
                </>
              )}
            </ScreenScrollView>
          </KeyboardSheetBody>
        </Sheet>
      ) : null}
    </>
  );
}
