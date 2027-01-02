import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isMeituanServiceEnabled,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { use } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";

export function ThreadIssueCreationButton({
  environmentId,
  projectId,
  threadId,
  asSection = false,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
  asSection?: boolean;
}) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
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
  const content = (
    <View className={asSection ? "gap-2 px-4 py-2" : "gap-2"}>
      <Button
        label={t("Create issue")}
        icon="plus"
        disabled={!allowed || !defaultSource}
        onPress={() => {
          if (!defaultSource) return;
          const openCreate = () =>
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
          if (closeInspectorSheet) {
            closeInspectorSheet(openCreate);
          } else {
            openCreate();
          }
        }}
      />
      {sources.error ? <Text className="text-danger">{sources.error}</Text> : null}
    </View>
  );
  return asSection ? <ListSection>{content}</ListSection> : content;
}
