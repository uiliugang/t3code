import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadSelectionOverrideContext } from "../../state/use-thread-selection";
import { useWorkspaceState } from "../../state/workspace";
import { useQuietThreadShell } from "../../state/entities";
import { ThreadRouteScreen, type BotTabChromeProps } from "../threads/ThreadRouteScreen";

const FALSE_PERMISSION_ATOM = Atom.make(false);

interface BotEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
}

export function BotTabScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const tabActive = tabActivity?.active ?? true;
  const { environments } = useWorkspaceState();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);

  const botTargets: BotEnvironmentTarget[] = [];
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const config = serverConfigs.get(environment.environmentId);
    if (config?.settings.botEnabled === true) {
      botTargets.push({
        environmentId: environment.environmentId,
        label: config.environment.label,
        settings: config.settings,
      });
    }
  }

  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const activeTarget =
    (selectedEnvironmentId !== null
      ? botTargets.find((target) => target.environmentId === selectedEnvironmentId)
      : undefined) ??
    botTargets[0] ??
    null;

  const activeEnvironmentId = activeTarget?.environmentId ?? null;
  const botName = activeTarget ? effectiveBotName(activeTarget.settings.botName) : DEFAULT_BOT_NAME;

  const canEnsureBot = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_PERMISSION_ATOM
      : serverEnvironment.ensureBot.permissionAtom(activeEnvironmentId),
  );
  const canMutateWechat = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_PERMISSION_ATOM
      : serverEnvironment.mutateWechat.permissionAtom(activeEnvironmentId),
  );

  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const wechatQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && canMutateWechat && !headerOnly
      ? serverEnvironment.wechat({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );

  const [ensuredState, setEnsuredState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [ensureFailure, setEnsureFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly error: string | null;
  } | null>(null);
  const ensuringEnvRef = useRef<EnvironmentId | null>(null);
  const [wechatBusy, setWechatBusy] = useState(false);

  const configuredThreadId = activeTarget?.settings.botThreadId ?? null;
  const effectiveEnsuredId =
    ensuredState !== null &&
    ensuredState.environmentId === activeEnvironmentId &&
    ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const candidateThreadId = effectiveEnsuredId ?? configuredThreadId;
  const candidateThreadRef =
    activeEnvironmentId !== null && candidateThreadId !== null
      ? scopeThreadRef(activeEnvironmentId, candidateThreadId)
      : null;
  const existingShell = useQuietThreadShell(candidateThreadRef);
  // An archived or settled thread shell cannot host the assistant; once ensureBot confirms a live
  // thread, ThreadRouteScreen can hydrate from projection even outside the bounded shell window.
  const shellBlocked =
    existingShell !== null &&
    (existingShell.archivedAt !== null || existingShell.settledOverride === "settled");
  const shellReady =
    candidateThreadId !== null &&
    !shellBlocked &&
    (existingShell !== null || effectiveEnsuredId !== null);
  const activeThreadId: ThreadId | null = candidateThreadId;

  const runEnsure = useEffectEvent((environmentId: EnvironmentId) => {
    if (ensuringEnvRef.current === environmentId) return;
    ensuringEnvRef.current = environmentId;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (ensuringEnvRef.current === environmentId) {
        ensuringEnvRef.current = null;
      }
      if (result._tag === "Success") {
        setEnsuredState({
          environmentId,
          forConfiguredId: configuredThreadId,
          threadId: result.value.threadId,
        });
        setEnsureFailure(null);
        return;
      }
      if (isAtomCommandInterrupted(result)) {
        return;
      }
      setEnsureFailure({
        environmentId,
        error:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      });
    });
  });

  const needsEnsure =
    !headerOnly &&
    tabActive &&
    activeEnvironmentId !== null &&
    !shellReady &&
    canEnsureBot &&
    ensureFailure?.environmentId !== activeEnvironmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates or loads the active environment's persistent Bot thread when missing
  useEffect(() => {
    if (!needsEnsure || activeEnvironmentId === null) return;
    runEnsure(activeEnvironmentId);
  }, [activeEnvironmentId, needsEnsure]);

  const wechatState = wechatQuery.data;
  const wechatPaired = Boolean(wechatState?.botId);
  const wechatBoundToBot =
    wechatPaired &&
    (wechatState?.threadId === null ||
      (activeThreadId !== null && wechatState?.threadId === activeThreadId));

  const handleWechatPress = async () => {
    if (activeEnvironmentId === null || wechatBusy) return;
    if (!canMutateWechat || !wechatPaired || !wechatState?.botId) {
      navigation.dispatch(
        StackActions.push("SettingsSharingAccess", { environmentId: activeEnvironmentId }),
      );
      return;
    }
    if (wechatBoundToBot) {
      navigation.dispatch(
        StackActions.push("SettingsSharingAccess", { environmentId: activeEnvironmentId }),
      );
      return;
    }
    let targetThreadId = activeThreadId;
    setWechatBusy(true);
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setWechatBusy(false);
        Dialog.alert(gt`Could not bind WeChat`, gt`Permission required to start the assistant.`);
        return;
      }
      const ensured = await ensureBot({ environmentId: activeEnvironmentId, input: {} });
      if (ensured._tag !== "Success") {
        setWechatBusy(false);
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not bind WeChat`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
      setEnsuredState({
        environmentId: activeEnvironmentId,
        forConfiguredId: configuredThreadId,
        threadId: targetThreadId,
      });
    }
    const result = await mutateWechat({
      environmentId: activeEnvironmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: true,
        pushAllThreads: wechatState.pushAllThreads,
      },
    });
    setWechatBusy(false);
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Dialog.alert(gt`WeChat bound`, gt`WeChat is now bound to ${{ name: botName }}.`);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not bind WeChat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  const handleOpenSettings = () => {
    navigation.dispatch(StackActions.push("SettingsBot"));
  };

  const menus: AppBarMenu[] =
    botTargets.length > 1 && activeTarget !== null
      ? [
          {
            title: activeTarget.label,
            icon: "server.rack",
            items: botTargets.map((target) => ({
              id: target.environmentId,
              title: target.label,
              subtitle: effectiveBotName(target.settings.botName),
              selected: target.environmentId === activeTarget.environmentId,
              onPress: () => setSelectedEnvironmentId(target.environmentId),
            })),
          },
        ]
      : [];

  const actions: AppBarAction[] = [
    ...(activeEnvironmentId !== null
      ? [
          {
            accessibilityLabel: wechatBoundToBot
              ? gt`WeChat bound to ${{ name: botName }}`
              : gt`Bind WeChat to ${{ name: botName }}`,
            icon: "qrcode.viewfinder" as const,
            selected: wechatBoundToBot,
            loading: wechatBusy,
            separateBackground: false,
            onPress: () => void handleWechatPress(),
          },
        ]
      : []),
    {
      accessibilityLabel: gt`${{ name: botName }} settings`,
      icon: "slider.horizontal.3",
      separateBackground: false,
      onPress: handleOpenSettings,
    },
  ];

  const botChrome: BotTabChromeProps = {
    title: botName,
    subtitle: botTargets.length > 1 ? (activeTarget?.label ?? null) : null,
    actions,
    menus,
  };

  if (headerOnly) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          hideBottomBorder
        />
      </View>
    );
  }

  if (activeTarget === null || activeEnvironmentId === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={botChrome.title} actions={botChrome.actions} hideBottomBorder />
        <ScreenContent surface="screen">
          <View className="flex-1 items-center justify-center px-8">
            <EmptyState
              icon="cat"
              title={gt`Assistant unavailable`}
              detail={gt`Enable Bot on a connected environment in Maintenance settings.`}
              action={
                <Button
                  label={gt`Open settings`}
                  onPress={() =>
                    navigation.dispatch(StackActions.push("SettingsEnvironmentMaintenance"))
                  }
                />
              }
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  if (!shellReady || activeThreadId === null) {
    const failed = ensureFailure?.environmentId === activeEnvironmentId;
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          hideBottomBorder
        />
        <ScreenContent surface="screen">
          {failed ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon="exclamationmark.triangle"
                title={gt`Could not open ${{ name: botName }}`}
                detail={ensureFailure.error ?? gt`Try again in a moment.`}
                action={
                  <Button
                    label={gt`Retry`}
                    disabled={!canEnsureBot}
                    onPress={() => {
                      setEnsureFailure(null);
                      runEnsure(activeEnvironmentId);
                    }}
                  />
                }
              />
            </View>
          ) : (
            <LoadingScreen
              message={gt`Starting ${{ name: botName }}…`}
              messagePlacement="above-spinner"
              embedded
            />
          )}
        </ScreenContent>
      </View>
    );
  }

  const routeParams = {
    environmentId: String(activeEnvironmentId),
    threadId: String(activeThreadId),
  };

  return (
    <ThreadSelectionOverrideContext value={routeParams}>
      <ThreadRouteScreen botTab={botChrome} route={{ params: routeParams }} />
    </ThreadSelectionOverrideContext>
  );
}
