import { useUiTranslation } from "../../lib/useUiTranslation";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  CommandId,
  type ChatAttachment,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { isDelegatableQueuedMessage } from "@t3tools/shared/composerTrigger";
import { Atom } from "effect/reactivity";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { useAssetUrl } from "../../state/assets";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import { beginQueuedRunEdit, useQueuedRunEdit } from "../../state/queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";

const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "edit" | "remove";

function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}

export function useThreadQueuedCount(target: QueueTarget | null) {
  return useAtomValue(
    target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
  );
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof useThreadQueueWorkflow>>["queuedRuns"][number]["message"]
>;

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution, scheduledTaskId } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const tasks = useEnvironmentQuery(
    scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label:
            tasks.data?.tasks.find((task) => task.id === scheduledTaskId)?.title ?? gt`Automation`,
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt`Agent`,
          }
        : attribution === "t3code"
          ? { icon: null, label: gt`Sent by T3 Code` }
          : null;
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const t = useUiTranslation();
  const theme = useUniwindTheme();
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const workflow = useThreadQueueWorkflow(target);
  const workspaceMissing = useMissingWorkspace(useQuietThreadShell(target)) !== null;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingRequests?.userInputs.length ?? 0,
    },
    m,
  );
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, "promote queued message");
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const delegate = useAtomCommand(threadEnvironment.delegateQueuedRun, { reportFailure: false });
  const canDelegate = useAtomValue(
    threadEnvironment.delegateQueuedRun.permissionAtom(target.environmentId),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  const threadModelSelection = useAtomValue(environmentThreadDetails.quietThreadAtom(target))
    ?.projection.thread.modelSelection;
  const profileOptions = (config?.settings.delegationProfiles ?? []).filter(
    (profile) =>
      profile.providerInstanceId === undefined && profile.capabilities?.queuedDelegate !== false,
  );
  const delegationModelLabel = (
    selection:
      | {
          readonly instanceId: string;
          readonly model: string;
          readonly options?: ReadonlyArray<{ readonly value: string | boolean }>;
        }
      | undefined,
  ) => {
    if (!selection) return undefined;
    const provider = config?.providers?.find((entry) => entry.instanceId === selection.instanceId);
    return [
      provider?.displayName ?? selection.instanceId,
      selection.model,
      ...(selection.options?.map(({ value }) => String(value)) ?? []),
    ].join(" · ");
  };
  const currentThreadModelLabel = delegationModelLabel(threadModelSelection);
  const [profileIds, setProfileIds] = useState<ReadonlyMap<RunId, string>>(new Map());
  const [delegatedChild, setDelegatedChild] = useState<ThreadId | null>(null);
  const resumeHeldQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const [resuming, setResuming] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    readonly runId: RunId;
    readonly kind: QueueAction | "delegate";
  } | null>(null);
  const busyRunId = busyAction?.runId ?? null;
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const busyRef = useRef(false);
  const queuedRuns = workflow?.queuedRuns ?? [];

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had runs
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current && busyRunId === null && delegatedChild === null) navigation.goBack();
  }, [navigation, queuedRuns.length, busyRunId, delegatedChild]);

  const delegateMessage = async (runId: RunId, profileId: string | undefined) => {
    if (busyRef.current) return;
    if (profileId !== undefined && !profileOptions.some((profile) => profile.id === profileId)) {
      return;
    }
    busyRef.current = true;
    setBusyAction({ runId, kind: "delegate" });
    void Haptics.selectionAsync();
    const result = await delegate({
      environmentId: target.environmentId,
      input: {
        type: "queued-run.delegate",
        commandId: CommandId.make(uuidv4()),
        createdBy: "user",
        creationSource: "mobile",
        threadId: target.threadId,
        runId,
        ...(profileId === undefined ? {} : { profileId }),
      },
    }).finally(() => {
      busyRef.current = false;
      setBusyAction(null);
    });
    if (result._tag === "Success") {
      setDelegatedChild(result.value.childThreadId ?? null);
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not delegate queued message`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
  };

  const act = async (runId: RunId, action: QueueAction) => {
    if (busyRef.current) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "edit") {
      if (editBlockedReason !== null) return;
      const entry = queuedRuns[index]!;
      void Haptics.selectionAsync();
      beginQueuedRunEdit(
        threadKey,
        {
          runId,
          messageId: entry.messageId,
          originalText: entry.text,
          modelSelection: entry.message?.followsThreadSelection
            ? (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection
                .thread.modelSelection ?? entry.run.modelSelection)
            : entry.run.modelSelection,
          followsThreadSelection: entry.message?.followsThreadSelection === true,
          existingAttachments: entry.attachments,
          ...(entry.context ? { context: entry.context } : {}),
        },
        makeQueuedRunsAtom({
          threadId: target.threadId,
          snapshot: threadEnvironment.snapshotAtom(target.environmentId),
          detailStatus: environmentThreadDetails.statusAtom(target),
          runs: Atom.make(
            (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
          ),
        }),
      );
      navigation.goBack();
      return;
    }
    if (action !== "steer" && action !== "remove") return;
    if (action === "steer" && workspaceMissing) return;
    busyRef.current = true;
    setBusyAction({ runId, kind: action });
    void Haptics.selectionAsync();
    const result =
      action === "remove"
        ? await cancel(buildCancelQueuedRunCommand({ ...target, runId }))
        : workflow?.canSendNow
          ? await resume({ ...target, input: { threadId: target.threadId, runId } })
          : workflow?.activeRun && workflow.canPromoteToSteer
            ? await promote({
                ...target,
                input: {
                  threadId: target.threadId,
                  queuedRunId: runId,
                  targetRunId: workflow.activeRun.id,
                },
              })
            : null;
    busyRef.current = false;
    setBusyAction(null);
    if (action === "steer" && result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not send queued message")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      );
    }
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View className="gap-2 py-3">
          <Text className="text-sm text-foreground-muted">{t("Queue paused")}</Text>
          <Button
            label={t("Resume queue")}
            disabled={workspaceMissing || resuming || busyRunId !== null}
            onPress={async () => {
              if (workspaceMissing || busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const result = await resumeHeldQueue({
                ...target,
                input: { threadId: target.threadId },
              });
              busyRef.current = false;
              setResuming(false);
              // A usage limit holds the queue until the composer's Resume thread continues the run.
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const error = squashAtomCommandFailure(result);
                Dialog.alert(
                  gt`Could not resume queue`,
                  errorDisplayMessage(error, m) ?? gt`Try again.`,
                );
              }
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text className="py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {delegatedChild === null ? null : (
        <View className="mt-2 mb-1 flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-subtle px-3.5 py-2.5">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <SymbolView
              name="checkmark.circle.fill"
              size={16}
              tintColorClassName="accent-primary"
            />
            <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
              {gt`Message delegated`}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`View messages`}
            onPress={() => {
              navigation.dispatch(
                StackActions.replace("Thread", {
                  environmentId: target.environmentId,
                  threadId: delegatedChild,
                }),
              );
            }}
            className="min-h-9 shrink-0 flex-row items-center justify-center rounded-full bg-primary px-3.5 active:opacity-70"
          >
            <Text className="font-t3-medium text-sm text-primary-foreground">
              {gt`View messages`}
            </Text>
          </Pressable>
        </View>
      )}
      {queuedRuns.length === 0 && delegatedChild === null ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          {t("No messages waiting in this queue.")}
        </Text>
      ) : null}
      {queuedRuns.map(({ run, text, attachments, context, message }, index) => {
        const controls = resolveThreadQueueRowControls({
          busy: busyRunId !== null,
          // A fresh message starts its own turn: it may skip compaction, but not steer into a turn.
          canPromoteToSteer:
            !workspaceMissing &&
            (workflow?.canPromoteToSteer ?? false) &&
            !queuedRuns[index]!.stopBlocksPromotion &&
            (run.freshContext !== true || workflow?.promoteSkipsCompaction === true),
          canSendNow: !workspaceMissing && workflow?.canSendNow === true,
          editBlocked: editBlockedReason !== null,
          isEditing: editing?.runId === run.id,
          isGuestMessage: context?.guest !== undefined,
          text,
        });
        const title =
          controls.displayText || (attachments.length > 0 ? gt`Attachments` : gt`Queued message`);
        const profileId = profileIds.get(run.id);
        const selectedProfile = profileOptions.find((profile) => profile.id === profileId);
        const unavailableProfile = profileId !== undefined && selectedProfile === undefined;
        const showSendNow = workflow?.canPromoteToSteer === true || workflow?.canSendNow === true;
        const showDelegation =
          canDelegate &&
          config?.environment.capabilities.queuedRunDelegation === true &&
          workflow?.canDelegate === true &&
          !controls.isEditing &&
          message !== undefined &&
          isDelegatableQueuedMessage(message);
        const hasProfileMenu = profileOptions.length > 0 || profileId !== undefined;
        const delegationLabelText = selectedProfile
          ? gt`Delegate · ${{ name: selectedProfile.name }}`
          : unavailableProfile
            ? gt`Unavailable agent`
            : hasProfileMenu
              ? gt`Delegate`
              : gt`Delegate to new agent`;
        const delegationAccessibilityLabel =
          profileId === undefined ? gt`Delegate to new agent` : delegationLabelText;
        const isSteeringRun = busyAction?.runId === run.id && busyAction.kind === "steer";
        const isDelegatingRun = busyAction?.runId === run.id && busyAction.kind === "delegate";
        const delegateDisabled = busyRunId !== null || unavailableProfile;
        const menuDisabled = busyRunId !== null;
        const showActionRow = showSendNow || showDelegation;
        return (
          <View key={run.id} className="border-b border-border bg-sheet">
            <QueueRowSwipeable
              enabled={busyRunId === null && controls.canDismiss}
              background={theme["--color-sheet-solid"]}
              onRemove={() => void act(run.id, "remove")}
            >
              <View>
                <Menu
                  accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
                  shouldOpenOnLongPress
                  actions={[
                    ...(showSendNow
                      ? [
                          {
                            id: "steer",
                            title: t("Send now"),
                            attributes: { disabled: !controls.canSend },
                            image: "arrow.up",
                          },
                        ]
                      : []),
                    ...(showDelegation
                      ? [
                          {
                            id: "delegate",
                            title: selectedProfile
                              ? gt`Delegate · ${{ name: selectedProfile.name }}`
                              : gt`Delegate to new agent`,
                            attributes: { disabled: delegateDisabled },
                            image: "arrow.triangle.branch",
                          },
                        ]
                      : []),
                    {
                      id: "edit",
                      title: t("Edit"),
                      attributes: { disabled: !controls.canEdit },
                      image: "pencil",
                    },
                    {
                      id: "remove",
                      title: t("Remove"),
                      attributes: { disabled: !controls.canDismiss, destructive: true },
                    },
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "delegate") {
                      void delegateMessage(run.id, profileId);
                      return;
                    }
                    void act(run.id, nativeEvent.event as QueueAction);
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={title}
                    accessibilityHint={
                      controls.canEdit
                        ? gt`Opens this message in the composer for editing`
                        : (editBlockedReason ?? undefined)
                    }
                    disabled={!controls.canEdit}
                    onPress={() => void act(run.id, "edit")}
                    className={cn(
                      "flex-row items-center gap-2.5 active:opacity-70",
                      showActionRow ? "min-h-11 pt-3 pb-2" : "min-h-14 py-2.5",
                    )}
                  >
                    <QueueAttachmentThumbnails
                      environmentId={target.environmentId}
                      attachments={attachments}
                      onPressPreview={setPreviewFile}
                    />
                    <View className="min-w-0 flex-1 gap-0.5">
                      {message ? (
                        <QueuedRunSender environmentId={target.environmentId} message={message} />
                      ) : null}
                      <Text
                        className={
                          controls.isEditing
                            ? "text-sm text-foreground-muted"
                            : "text-sm text-foreground"
                        }
                        numberOfLines={2}
                      >
                        {context?.guest === undefined ? null : (
                          <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                            {`${context.guest.name}  `}
                          </Text>
                        )}
                        {title}
                      </Text>
                    </View>
                    {controls.isEditing ? (
                      <Text className="shrink-0 text-2xs uppercase tracking-wide text-primary">
                        {t("Editing")}
                      </Text>
                    ) : null}
                  </Pressable>
                </Menu>
                {showActionRow ? (
                  <View className="flex-row flex-wrap items-center justify-end gap-2 pb-3">
                    {showSendNow ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Send now, queued message ${{ number: index + 1 }}`}
                        accessibilityState={{ disabled: !controls.canSend, busy: isSteeringRun }}
                        disabled={!controls.canSend}
                        hitSlop={{ top: 4, bottom: 4 }}
                        onPress={() => void act(run.id, "steer")}
                        className="min-h-9 shrink-0 flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 active:opacity-70 disabled:opacity-40"
                      >
                        {isSteeringRun ? (
                          <AppActivityIndicator
                            size="small"
                            colorClassName="accent-primary-foreground"
                          />
                        ) : (
                          <SymbolView
                            name="arrow.up"
                            size={13}
                            tintColorClassName="accent-primary-foreground"
                          />
                        )}
                        <Text className="font-t3-medium text-sm text-primary-foreground">
                          {t("Send now")}
                        </Text>
                      </Pressable>
                    ) : null}
                    {showDelegation ? (
                      <View
                        className={cn(
                          "max-w-full flex-row items-center overflow-hidden rounded-full border border-secondary-border",
                          delegateDisabled && !hasProfileMenu ? "bg-subtle-strong" : "bg-secondary",
                        )}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={delegationAccessibilityLabel}
                          accessibilityState={{
                            disabled: delegateDisabled,
                            busy: isDelegatingRun,
                          }}
                          disabled={delegateDisabled}
                          hitSlop={{ top: 4, bottom: 4 }}
                          onPress={() => void delegateMessage(run.id, profileId)}
                          className={cn(
                            "min-h-9 min-w-0 shrink flex-row items-center gap-1.5 py-1.5 active:opacity-70",
                            hasProfileMenu ? "pl-3.5 pr-2.5" : "px-3.5",
                            delegateDisabled && "opacity-50",
                          )}
                        >
                          {isDelegatingRun ? (
                            <AppActivityIndicator
                              size="small"
                              colorClassName="accent-secondary-foreground"
                            />
                          ) : (
                            <SymbolView
                              name="arrow.triangle.branch"
                              size={13}
                              tintColorClassName={
                                delegateDisabled
                                  ? "accent-foreground-muted"
                                  : "accent-secondary-foreground"
                              }
                            />
                          )}
                          <Text
                            numberOfLines={1}
                            className={cn(
                              "min-w-0 shrink font-t3-medium text-sm",
                              delegateDisabled
                                ? "text-foreground-muted"
                                : "text-secondary-foreground",
                            )}
                          >
                            {delegationLabelText}
                          </Text>
                        </Pressable>
                        {hasProfileMenu ? (
                          <View
                            pointerEvents={menuDisabled ? "none" : "auto"}
                            className="flex-row items-center self-stretch"
                          >
                            <View className="my-2 w-px self-stretch bg-secondary-border" />
                            <Menu
                              title={gt`Delegation agent`}
                              accessibilityLabel={gt`Delegation agent`}
                              actions={[
                                {
                                  id: "current",
                                  title: gt`Follow current thread`,
                                  ...(currentThreadModelLabel
                                    ? { subtitle: currentThreadModelLabel }
                                    : {}),
                                  state: profileId === undefined ? "on" : "off",
                                },
                                ...profileOptions.map((profile) => ({
                                  id: `profile:${profile.id}`,
                                  title: profile.name,
                                  subtitle: delegationModelLabel(
                                    profile.modelSelection ?? threadModelSelection,
                                  ),
                                  state:
                                    profile.id === profileId ? ("on" as const) : ("off" as const),
                                })),
                              ]}
                              onPressAction={({ nativeEvent }) => {
                                if (busyRef.current) return;
                                void Haptics.selectionAsync();
                                setProfileIds((previous) => {
                                  const next = new Map(previous);
                                  if (nativeEvent.event === "current") next.delete(run.id);
                                  else next.set(run.id, nativeEvent.event.slice("profile:".length));
                                  return next;
                                });
                              }}
                            >
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={
                                  selectedProfile
                                    ? `${gt`Delegation agent`}: ${selectedProfile.name}`
                                    : unavailableProfile
                                      ? `${gt`Delegation agent`}: ${gt`Unavailable agent`}`
                                      : `${gt`Delegation agent`}: ${gt`Follow current thread`}`
                                }
                                accessibilityState={{ disabled: menuDisabled }}
                                disabled={menuDisabled}
                                hitSlop={{ top: 4, bottom: 4, right: 4 }}
                                className={cn(
                                  "min-h-9 min-w-9 items-center justify-center pl-2 pr-2.5 active:opacity-70",
                                  menuDisabled && "opacity-50",
                                )}
                              >
                                <SymbolView
                                  name="chevron.down"
                                  size={12}
                                  tintColorClassName={
                                    menuDisabled
                                      ? "accent-foreground-muted"
                                      : "accent-secondary-foreground"
                                  }
                                />
                              </Pressable>
                            </Menu>
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </QueueRowSwipeable>
          </View>
        );
      })}
    </ScrollView>
  );

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader title={t("Queued")} onClose={() => navigation.goBack()} />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const t = useUiTranslation();
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableOpen={(direction) => {
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">{t("Remove")}</Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}

function QueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.filter((attachment) => attachment.mimeType.startsWith("image/"));
  const gallery = images.map((attachment) => queueImagePreview(props.environmentId, attachment));
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((attachment) => (
        <QueueAttachmentThumbnail
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          onPress={() =>
            props.onPressPreview({
              ...queueImagePreview(props.environmentId, attachment),
              gallery,
            })
          }
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function queueAttachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

function queueImagePreview(environmentId: EnvironmentId, attachment: ChatAttachment) {
  const resource = queueAttachmentResource(attachment);
  return {
    kind: "image",
    environmentId,
    resource,
    name: attachment.name,
    mimeType: attachment.mimeType,
    actionsSource: {
      name: attachment.name,
      mimeType: attachment.mimeType,
      environmentId,
      resource,
    },
  } as const;
}

function QueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly onPress: () => void;
}) {
  const resource = queueAttachmentResource(props.attachment);
  const url = useAssetUrl(props.environmentId, resource);
  const gt = useGT();
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={gt`Open ${{ name: props.attachment.name }}`}
      hitSlop={6}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      {url === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 4 }}
          accessibilityIgnoresInvertColors
        />
      )}
    </Pressable>
  );
}
