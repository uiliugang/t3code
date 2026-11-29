import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { meituanSignInNotice } from "@t3tools/client-runtime/state/source-control";
import type { EnvironmentId, MeituanCodeSignInIssue } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useContext } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { sourceControlEnvironment } from "../../state/sourceControl";

export function MeituanCodeSignInNotice({
  environmentId,
  issue,
  environmentLabel,
  connected,
  reload,
}: {
  readonly environmentId: EnvironmentId;
  readonly issue: MeituanCodeSignInIssue;
  readonly environmentLabel?: string | undefined;
  readonly connected: boolean;
  readonly reload: (environmentId: EnvironmentId) => Promise<boolean>;
}) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const state = useAtomValue(sourceControlEnvironment.meituanSignInState(environmentId));
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(environmentId),
  );
  const { title, detail, action } = meituanSignInNotice(issue, state, canSignIn, connected);

  return (
    <View className="mx-3 mb-2 flex-row flex-wrap items-center justify-between gap-3 rounded-xl bg-subtle/80 px-4 py-3">
      <View className="shrink gap-1" accessibilityLiveRegion="polite">
        {environmentLabel ? (
          <Text className="text-xs text-foreground-muted">{environmentLabel}</Text>
        ) : null}
        <Text className="text-sm font-t3-medium text-foreground">{m(title)}</Text>
        {detail ? <Text className="text-xs text-foreground-muted">{m(detail)}</Text> : null}
      </View>
      {action ? (
        <Button
          label={m(action.label)}
          tone={action.kind === "signIn" ? "primary" : "secondary"}
          disabled={action.disabled}
          onPress={() => {
            if (action.kind === "cancel") {
              void sourceControlEnvironment.cancelMeituanCodeSignIn(registry, environmentId);
              return;
            }
            const run =
              action.kind === "refresh"
                ? sourceControlEnvironment.retryMeituanList
                : sourceControlEnvironment.reconnectMeituanCode;
            void run(registry, environmentId, () => reload(environmentId));
          }}
        />
      ) : null}
    </View>
  );
}
