import { createContext, use, useEffect, useState, type ReactNode } from "react";
import { Animated, Platform, Pressable, View } from "react-native";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { useDeadlinePassed } from "../../lib/clock";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { syncingThreadsEnvironmentIdsAtom } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import {
  workspaceConnectionStatusPresentation,
  type WorkspaceConnectionStatusPresentation,
} from "./workspace-connection-status";

const STATUS_SHOW_DELAY_MS = 800;
const FADE_IN_MS = 250;

type ConnectionStatus = WorkspaceConnectionStatusPresentation & {
  /** Only while the status first appears. A header that shows it later shows it at once. */
  readonly fadeIn: boolean;
};

const ConnectionStatusContext = createContext<ConnectionStatus | null>(null);

/**
 * The delay hides brief reconnects, so it is the workspace's, not each header's: every header
 * shows the status from the same moment. Headers read it from context instead of subscribing
 * themselves, because a hidden Android tab drops its subscriptions and showed a stale status for
 * a moment when it came back, while context still reaches it.
 */
export function WorkspaceConnectionStatusProvider(props: { readonly children: ReactNode }) {
  const { state } = useWorkspaceState();
  const m = useMessages();
  // The syncing set is already delayed, so it shows without the delay below.
  const syncingRows = useAtomValue(syncingThreadsEnvironmentIdsAtom).size > 0;
  const presentation = workspaceConnectionStatusPresentation(state, m, syncingRows);
  const hasStatus = presentation !== null;
  // When the current status run began; a gap in the status restarts the delay.
  const [statusSince, setStatusSince] = useState(() => (hasStatus ? Date.now() : null));
  if (hasStatus !== (statusSince !== null)) {
    // oxlint-disable-next-line react/purity -- Reads the clock only in the render-phase adjustment that runs when the status appears.
    setStatusSince(hasStatus ? Date.now() : null);
  }
  const since = hasStatus ? statusSince : null;
  const fadeStarted = useDeadlinePassed(since === null ? null : since + STATUS_SHOW_DELAY_MS);
  const fadeEnded = useDeadlinePassed(
    since === null ? null : since + STATUS_SHOW_DELAY_MS + FADE_IN_MS,
  );

  const status =
    presentation === null
      ? null
      : presentation.syncing
        ? { ...presentation, fadeIn: false }
        : since === null || !fadeStarted
          ? null
          : { ...presentation, fadeIn: !fadeEnded };
  return <ConnectionStatusContext value={status}>{props.children}</ConnectionStatusContext>;
}

/** Native-driver animation blanks views re-hosted in RNSScreenStackHeaderSubview; use the JS style path. */
function StatusFadeIn(props: {
  readonly children: ReactNode;
  readonly animate: boolean;
  readonly grow?: boolean;
  readonly maxWidth?: number;
}) {
  const { animate } = props;
  const [opacity] = useState(() => new Animated.Value(0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the Animated opacity fade-in and stops it on cleanup
  useEffect(() => {
    if (!animate) return;
    const animation = Animated.timing(opacity, {
      duration: FADE_IN_MS,
      toValue: 1,
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [animate, opacity]);

  return (
    <Animated.View
      style={[
        {
          alignItems: "center",
          flexDirection: "row",
          maxWidth: props.maxWidth,
          // A hidden tab never runs the fade, so its value would still be 0 when the tab returns.
          opacity: animate ? opacity : 1,
        },
        props.grow ? { flex: 1, minWidth: 0 } : null,
      ]}
    >
      {props.children}
    </Animated.View>
  );
}

export function WorkspaceConnectionTitle(props: {
  readonly brand: ReactNode;
  readonly onPress?: () => void;
  readonly grow?: boolean;
  readonly size?: "navbar" | "pageTitle";
  readonly statusOffset?: number;
  readonly maxWidth?: number;
  readonly keepBrand?: boolean;
}) {
  const t = useUiTranslation();
  const status = use(ConnectionStatusContext);
  const size = props.size ?? "navbar";
  const { scale } = useAndroidControlSizing();

  if (status === null && !props.keepBrand) {
    return props.grow ? (
      <View style={{ alignItems: "center", flex: 1, flexDirection: "row", minWidth: 0 }}>
        {props.brand}
      </View>
    ) : (
      <>{props.brand}</>
    );
  }

  const StatusContainer = props.onPress === undefined ? View : Pressable;
  const statusAction =
    status === null || props.onPress === undefined || status.syncing
      ? status?.syncing
        ? {
            accessible: true,
            accessibilityLiveRegion: "polite" as const,
            accessibilityRole: "text" as const,
          }
        : { accessible: true }
      : {
          accessibilityHint: t("Opens environment settings"),
          accessibilityRole: "button" as const,
          hitSlop: 8,
          onPress: props.onPress,
        };
  const indicator =
    status === null ? null : (
      <StatusFadeIn
        animate={status.fadeIn}
        grow={props.keepBrand ? false : props.grow}
        maxWidth={props.maxWidth}
      >
        <StatusContainer
          {...statusAction}
          accessibilityLabel={status.label}
          className="flex-row items-center gap-2"
          style={[
            { flexShrink: 1, marginLeft: props.statusOffset ?? 0 },
            props.keepBrand && {
              minWidth: Platform.OS === "android" && props.onPress === undefined ? 24 : 48,
              minHeight: Platform.OS === "android" ? 48 : 44,
              justifyContent: "center",
            },
            Platform.OS === "android" && { gap: 7 * scale },
          ]}
        >
          {status.syncing ? (
            <SymbolView
              name="arrow.triangle.2.circlepath"
              size={Math.round((size === "pageTitle" ? 17 : 15) * scale)}
              tintColorClassName="accent-primary-text"
              type="monochrome"
            />
          ) : status.showsProgress ? (
            <AppActivityIndicator
              colorClassName={"accent-icon-muted"}
              size={Platform.OS === "android" ? Math.round(20 * scale) : "small"}
            />
          ) : (
            <SymbolView
              name="wifi.slash"
              size={Math.round((size === "pageTitle" ? 17 : 15) * scale)}
              tintColorClassName={"accent-icon-muted"}
              type="monochrome"
            />
          )}
          {props.keepBrand ? null : (
            <Text
              className={cn(
                "font-t3-bold",
                status.syncing ? "text-primary-text" : "text-foreground-muted",
              )}
              numberOfLines={1}
              style={{ flexShrink: 1, fontSize: (size === "pageTitle" ? 20 : 16) * scale }}
            >
              {status.label}
            </Text>
          )}
        </StatusContainer>
      </StatusFadeIn>
    );
  return props.keepBrand ? (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minWidth: 0,
        maxWidth: props.maxWidth,
        flex: props.grow ? 1 : undefined,
      }}
    >
      {props.brand}
      {indicator}
    </View>
  ) : (
    indicator
  );
}
