import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { parallelEditLabel } from "@t3tools/client-runtime/state/vcs";
import type { EditBlock, ParallelEdit, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";

function useParallelEdits({ environmentId, threadId }: ScopedThreadRef, detailId?: string) {
  const focused = useIsFocused();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return useAtomValue(
    vcsEnvironment.parallelEdits(
      focused && settings?.parallelEditWarnings
        ? { environmentId, input: { threadId, ...(detailId ? { detailId } : {}) } }
        : null,
    ),
  );
}

function EditLabel({ edit, compact }: { edit: ParallelEdit; compact?: boolean }) {
  const m = useMessages();
  return (
    <Text className="text-sm text-foreground" numberOfLines={compact ? 2 : undefined}>
      {parallelEditLabel(edit, m)} · {edit.title} ({edit.peer.slice(-8)}) · {edit.repository} /{" "}
      {edit.path}
    </Text>
  );
}

export function ParallelEditNotice({
  thread,
  review,
}: {
  thread: ScopedThreadRef;
  review?: boolean;
}) {
  const snapshot = useParallelEdits(thread);
  const navigation = useNavigation();
  const gt = useGT();
  const edits = snapshot?.edits.filter((edit) => review || (edit.overlap && !edit.ignored)) ?? [];
  const first = edits[0];
  if (!first && !(review && snapshot?.limited)) return null;
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-12 gap-1 rounded-lg bg-sheet px-4 py-2"
      onPress={() =>
        navigation.dispatch(
          StackActions.push("ParallelEdits", {
            ...thread,
            ...(!review && first && edits.length === 1 ? { detailId: first.id } : {}),
          }),
        )
      }
    >
      {first ? <EditLabel edit={first} compact /> : null}
      <Text className="text-xs font-t3-medium text-primary-text">
        {review
          ? gt`Parallel edits`
          : edits.length > 1
            ? gt`Review overlaps (${{ count: edits.length }})`
            : gt`View both diffs`}
      </Text>
    </Pressable>
  );
}

function Changes({
  blocks,
  title,
  path,
}: {
  blocks: readonly EditBlock[];
  title: string;
  path: string;
}) {
  const gt = useGT();
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-foreground">{title}</Text>
      <Text selectable className="text-xs text-foreground-secondary">
        {path}
      </Text>
      {!blocks.length ? <Text>{gt`No changed text lines`}</Text> : null}
      {blocks.map((block) => (
        <View key={`${block.before.start}:${block.after.start}`}>
          {block.removed.length ? (
            <Text selectable className="bg-danger/10 font-mono text-xs text-foreground">
              {block.removed.map((line, i) => `- ${block.before.start + i}  ${line}`).join("\n")}
            </Text>
          ) : null}
          {block.added.length ? (
            <Text selectable className="bg-success/10 font-mono text-xs text-foreground">
              {block.added.map((line, i) => `+ ${block.after.start + i}  ${line}`).join("\n")}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function ParallelEditsScreen({
  route,
}: StaticScreenProps<ScopedThreadRef & { detailId?: string }>) {
  const { environmentId, threadId, detailId } = route.params;
  const snapshot = useParallelEdits(route.params, detailId);
  const navigation = useNavigation();
  const gt = useGT();
  const setIgnored = useAtomCommand(vcsEnvironment.setParallelEditIgnored);
  const resolve = useAtomCommand(vcsEnvironment.resolveParallelEdit);
  const edit = snapshot?.edits.find((item) => item.id === detailId);
  const detail = snapshot?.detail;
  const openPeer = async () => {
    if (!edit) return;
    const result = await resolve({ environmentId, input: { threadId, id: edit.id } });
    if (result._tag !== "Success" || result.value !== edit.peer || !navigation.isFocused()) return;
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId: result.value }));
  };
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt`Parallel edits`} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <NativeScrollView contentInsetAdjustmentBehavior="automatic">
          <View className="gap-4 px-4 py-3">
            {snapshot?.limited ? <Text>{gt`Parallel edit check is incomplete.`}</Text> : null}
            {!snapshot ? (
              <Text>{gt`Parallel edits unavailable`}</Text>
            ) : !snapshot.edits.length ? (
              <Text>{gt`This edit is no longer shared.`}</Text>
            ) : edit ? (
              <>
                <EditLabel edit={edit} />
                {edit.base ? (
                  <Text selectable className="text-xs text-foreground-secondary">
                    {gt`Baseline: ${{ commit: edit.base }}`} · {edit.original}
                  </Text>
                ) : null}
                {edit.reason === "pending" ? null : (
                  <View className="flex-row flex-wrap gap-2">
                    {edit.overlap && !edit.reason ? (
                      <Button
                        size="compact"
                        label={edit.ignored ? gt`Restore warning` : gt`Ignore this overlap`}
                        onPress={() =>
                          void setIgnored({
                            environmentId,
                            input: { threadId, id: edit.id, ignored: !edit.ignored },
                          })
                        }
                      />
                    ) : null}
                    <Button
                      size="compact"
                      label={gt`Open other thread`}
                      onPress={() => void openPeer()}
                    />
                  </View>
                )}
                {detail ? (
                  <>
                    <Changes
                      title={gt`Current thread`}
                      path={`${edit.cwd} / ${edit.path}`}
                      blocks={detail.current}
                    />
                    <Changes
                      title={`${edit.title} (${edit.peer.slice(-8)})`}
                      path={`${edit.peerCwd} / ${edit.peerPath}`}
                      blocks={detail.other}
                    />
                  </>
                ) : null}
              </>
            ) : (
              snapshot.edits.map((item) => (
                <Pressable
                  accessibilityRole="button"
                  key={item.id}
                  className="min-h-12 border-b border-border pb-3"
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("ParallelEdits", {
                        environmentId,
                        threadId,
                        detailId: item.id,
                      }),
                    )
                  }
                >
                  <EditLabel edit={item} />
                </Pressable>
              ))
            )}
          </View>
        </NativeScrollView>
      </ScreenContent>
    </View>
  );
}
