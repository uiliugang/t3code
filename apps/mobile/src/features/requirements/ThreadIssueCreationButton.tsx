import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isMeituanServiceEnabled,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";

export function ThreadIssueCreationButton({
  environmentId,
  projectId,
  threadId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
}) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const config = useEnvironmentServerConfig(environmentId);
  const allowed = useAtomValue(sourceControlEnvironment.createIssue.permissionAtom(environmentId));
  const sources = useEnvironmentQuery(
    sourceControlEnvironment.issueSources({ environmentId, input: { projectIds: [projectId] } }),
  );
  const options =
    sources.data?.[0]?.sources.filter(
      (source) =>
        source.provider !== "meituan" || isMeituanServiceEnabled(config?.settings, "requirements"),
    ) ?? [];
  if (!sources.isPending && options.length === 0) return null;
  const defaultSource = options[0];
  return (
    <View className="gap-2">
      <Button
        label={t("Create issue")}
        icon="plus"
        disabled={!allowed || !defaultSource}
        onPress={() => {
          if (!defaultSource) return;
          navigation.dispatch(
            StackActions.push("IssueCreate", {
              environmentId,
              projectId,
              provider: defaultSource.provider,
              scope: options.length === 1 ? defaultSource.scope : undefined,
              host: options.length === 1 ? defaultSource.host : undefined,
              threadId,
              autoFillFromThread: true,
            }),
          );
        }}
      />
      {sources.error ? <Text className="text-danger">{sources.error}</Text> : null}
    </View>
  );
}
