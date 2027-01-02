import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { LegendList } from "@legendapp/list/react-native";
import { useGT, select } from "gt-react-native";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { useMemo } from "react";
import { View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { AuthFilesystemReadScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useThreadSelection } from "../../state/use-thread-selection";
import {
  LinkedPullRequestRow,
  linkedPullRequestKey,
  useLinkedPullRequestLines,
} from "./LinkedPullRequestList";
import { useLinkedPullRequestActions } from "./useLinkedPullRequestActions";
import { useUiTranslation } from "../../lib/useUiTranslation";

export function ThreadPullRequestsSheet(
  _props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>,
) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedThread, selectedThreadProject, selectedEnvironmentRuntime } =
    useThreadSelection();
  const canReadFiles = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthFilesystemReadScope,
  );
  const { data: batch } = useEnvironmentQuery(
    selectedThread && selectedEnvironmentRuntime?.serverConfig?.settings.modelComparisonEnabled
      ? threadEnvironment.modelComparison({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, evidence: canReadFiles },
        })
      : null,
  );
  const lines = useLinkedPullRequestLines(selectedThread, selectedEnvironmentRuntime);
  const openCount = useMemo(
    () =>
      lines.filter((line) => line.link.snapshot === null || line.link.snapshot.state === "open")
        .length,
    [lines],
  );
  const openPullRequest = useOpenPullRequest({
    context: selectedThread ?? undefined,
  });
  const actions = useLinkedPullRequestActions({
    thread: selectedThread,
    project: selectedThreadProject,
    runtime: selectedEnvironmentRuntime,
  });
  const rowInputs = { lines, actions };
  const term = changeRequestTermKind(actions.terminology);
  const title = gt`${select(
    { term },
    {
      mr: "Linked merge requests",
      cr: "Linked change requests",
      other: "Linked pull requests",
    },
  )}`;

  const content = (
    <View className="flex-1 bg-screen">
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling. */}
      <LegendList
        data={lines}
        keyExtractor={linkedPullRequestKey}
        extraData={rowInputs}
        renderItem={({ item, index }) => (
          <LinkedPullRequestRow
            line={item}
            separator={index < lines.length - 1}
            surfaceClassName="text-screen"
            openPullRequest={openPullRequest}
            actions={actions}
          />
        )}
        estimatedItemSize={88}
        recycleItems
        alwaysBounceVertical
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          paddingHorizontal: 8,
        }}
        ListHeaderComponent={
          <>
            {batch && selectedThread && (
              <View className="mx-3 gap-2 rounded-xl bg-surface p-3">
                <Text className="font-t3-bold">{gt`Solution comparison`}</Text>
                <Text numberOfLines={3}>{batch.task}</Text>
                <Text className="text-xs text-foreground-muted">
                  {batch.branch} ·{" "}
                  {batch.baselines.map((pin) => pin.commit.slice(0, 10)).join(", ")}
                </Text>
                {batch.candidates.map((candidate) => (
                  <View key={candidate.threadId} className="gap-1">
                    <Text className="font-t3-semibold">
                      {candidate.selection.instanceId} · {candidate.selection.model}
                    </Text>
                    <Text numberOfLines={4}>
                      {candidate.summary || candidate.reason || candidate.status}
                    </Text>
                    {candidate.files && (
                      <Text className="text-xs text-foreground-muted">{gt`${{ count: candidate.files.length }} files changed`}</Text>
                    )}
                    {candidate.threadId === selectedThread.id ? (
                      <Text>{gt`Current thread`}</Text>
                    ) : candidate.title && candidate.status !== "unavailable" ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          navigation.dispatch(
                            StackActions.replace("Thread", {
                              environmentId: selectedThread.environmentId,
                              threadId: candidate.threadId,
                            }),
                          )
                        }
                      >
                        <Text className="py-2 text-accent">{gt`Continue this thread`}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ))}
                {batch.review?.report ? (
                  <Text numberOfLines={6}>
                    {batch.review.version === batch.version
                      ? batch.review.report
                      : gt`Review outdated`}
                  </Text>
                ) : null}
              </View>
            )}
            {lines.length > 0 ? (
              <Text className="px-4 pt-2 pb-1 text-xs text-foreground-muted">
                {t("{open} open · {linked} linked", { open: openCount, linked: lines.length })}
              </Text>
            ) : null}
          </>
        }
        ListEmptyComponent={
          batch ? null : (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {gt`${select(
                { term },
                {
                  mr: "No linked merge requests.",
                  cr: "No linked change requests.",
                  other: "No linked pull requests.",
                },
              )}`}
            </Text>
          )
        }
      />
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={batch ? gt`Linked items` : title}
        onClose={() => navigation.goBack()}
        actions={
          actions.canLink
            ? [
                {
                  accessibilityLabel: gt`${select(
                    { term },
                    {
                      mr: "Link merge request",
                      cr: "Link change request",
                      other: "Link pull request",
                    },
                  )}`,
                  icon: "plus",
                  onPress: actions.promptLink,
                },
              ]
            : undefined
        }
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
