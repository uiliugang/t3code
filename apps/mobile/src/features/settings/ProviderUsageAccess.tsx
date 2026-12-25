import { usageAccessReadsSentence } from "@t3tools/client-runtime/state/usage-access";
import {
  isManagedSettingPath,
  withProviderUsageAccess,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

/** Whether T3 Code may read an agent's usage, and what it reads. */
export function ProviderUsageAccess(props: {
  readonly instance: ProviderInstanceConfig;
  readonly disabled: boolean;
  readonly onApply: (next: ProviderInstanceConfig) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { instance } = props;
  const reads = usageAccessReadsSentence(instance.driver, m);
  if (reads === null) return null;
  return (
    <SettingsSection footer={reads}>
      <SettingsSwitchRow
        label={gt`Usage access`}
        value={instance.usageAccess === "allowed"}
        disabled={props.disabled}
        onValueChange={(allowed) =>
          props.onApply(
            withProviderUsageAccess(instance, instance.driver, allowed ? "allowed" : "denied"),
          )
        }
      />
    </SettingsSection>
  );
}

/** Inline usage access switch for expanded provider rows inside fork's provider settings screen. */
export function ProviderUsageAccessRow({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const m = useMessages();
  const [saving, setSaving] = useState(false);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, { reportFailure: true });
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const reads = usageAccessReadsSentence(provider.driver, m);
  if (reads === null) return null;
  const saved = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const locked = isManagedSettingPath(
    environment.serverConfig.managedPolicy,
    `providerInstances.${provider.instanceId}`,
  );
  const disabled = !canMutate || locked || saving;
  return (
    <View className="border-t border-border-subtle">
      <SettingsSwitchRow
        label={gt`Usage access`}
        subtitle={reads}
        value={saved?.usageAccess === "allowed"}
        disabled={disabled}
        onValueChange={(allowed) => {
          if (disabled) return;
          setSaving(true);
          void mutate({
            environmentId: environment.environmentId,
            input: {
              patch: {},
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: provider.instanceId,
                instance: withProviderUsageAccess(
                  saved,
                  provider.driver,
                  allowed ? "allowed" : "denied",
                ),
              },
            },
          }).finally(() => setSaving(false));
        }}
      />
    </View>
  );
}
