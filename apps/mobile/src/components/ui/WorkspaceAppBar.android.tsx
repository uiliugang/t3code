import { useUiTranslation } from "../../lib/useUiTranslation";

import { RNHostView } from "@expo/ui/jetpack-compose";
import type { MenuAction } from "@react-native-menu/menu";
import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { View } from "react-native";

import type { AppSymbolName } from "./AppSymbol";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidHeaderIconButton, FlatNativeAppBar } from "./AndroidScreenHeader.android";
import { AppText } from "./AppText";
import { useToolbarLayout } from "./useToolbarLayout";

// Material TopAppBar: 48dp icon buttons, the last one 4dp from the end.
const ACTION_END_INSET = 4;

export interface WorkspaceAppBarAction {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
}

export interface WorkspaceAppBarProps {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly actions?: ReadonlyArray<WorkspaceAppBarAction>;
  readonly trailing?: ReactNode;
  readonly search?: {
    readonly accessibilityLabel: string;
    readonly active: boolean;
    readonly field: ReactNode;
    readonly trailing?: ReactNode;
    readonly onOpen: () => void;
    readonly onClose: () => void;
  };
  /** Stays trailing while searching, so it never moves and still narrows the results. */
  readonly filter?: {
    readonly accessibilityLabel: string;
    readonly customized: boolean;
    readonly actions: MenuAction[];
    readonly onSelect: (id: string) => void;
  };
}

function createWorkspaceAppBarStore() {
  let owner: object | null = null;
  let content: WorkspaceAppBarProps | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => content,
    set: (nextOwner: object, next: WorkspaceAppBarProps) => {
      owner = nextOwner;
      content = next;
      emit();
    },
    clear: (previousOwner: object) => {
      if (owner !== previousOwner) return;
      owner = null;
      content = null;
      emit();
    },
  };
}

const WorkspaceAppBarStoreContext = createContext<ReturnType<
  typeof createWorkspaceAppBarStore
> | null>(null);

/**
 * Hosts one app bar above a set of workspace tab panes, so a tab switch swaps the bar's contents
 * instead of mounting a Compose bar per pane. The shown tab projects its contents into it.
 */
export function WorkspaceAppBarScope(props: {
  readonly children: ReactNode;
  /** Off, panes draw their own bars; the children keep their place so toggling keeps their state. */
  readonly enabled?: boolean;
}) {
  const [store] = useState(createWorkspaceAppBarStore);
  const enabled = props.enabled ?? true;
  return (
    <WorkspaceAppBarStoreContext value={enabled ? store : null}>
      {enabled ? <WorkspaceAppBarHost /> : null}
      {props.children}
    </WorkspaceAppBarStoreContext>
  );
}

function WorkspaceAppBarHost() {
  const store = use(WorkspaceAppBarStoreContext)!;
  const content = useSyncExternalStore(store.subscribe, store.get, store.get);
  return <WorkspaceAppBarView {...(content ?? { title: "" })} />;
}

export function useHasWorkspaceAppBar() {
  return use(WorkspaceAppBarStoreContext) !== null;
}

/** Shows a tab's header in the enclosing scope's bar, or inline outside one. */
export function WorkspaceAppBar(props: WorkspaceAppBarProps) {
  const store = use(WorkspaceAppBarStoreContext);
  const [owner] = useState(() => ({}));
  // A retained tab stays mounted while hidden and still re-renders, so only the shown tab writes.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projects this tab's header into the out-of-tree workspace bar after every commit
  useLayoutEffect(() => {
    if (tabActive) store?.set(owner, props);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the workspace bar when this tab hides or unmounts
  useLayoutEffect(
    () => (store && tabActive ? () => store.clear(owner) : undefined),
    [store, owner, tabActive],
  );
  return store ? null : <WorkspaceAppBarView {...props} />;
}

/**
 * Every tab draws the same bar, so a switch only changes its contents. The actions are Compose nodes
 * and the title host keeps one height: React Native content hosted in Compose lags Compose's layout
 * by a frame whenever its size changes, which showed as the filter jumping between tabs.
 */
function WorkspaceAppBarView(props: WorkspaceAppBarProps) {
  const t = useUiTranslation();

  const { search, filter } = props;
  const searching = search?.active === true;
  const { height, paddingTop, paddingBottom } = useToolbarLayout();
  const filterMenu = filter ? (
    <AndroidAnchoredMenu
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => filter.onSelect(nativeEvent.event)}
    >
      {(open) => (
        <View className="relative">
          <AndroidHeaderIconButton
            accessibilityLabel={filter.accessibilityLabel}
            icon={
              filter.customized
                ? "line.3.horizontal.decrease.circle.fill"
                : "line.3.horizontal.decrease.circle"
            }
            onPress={open}
          />
          {filter.customized ? (
            <View
              pointerEvents="none"
              className="absolute right-2.5 top-2.5 size-2 rounded-full bg-foreground"
            />
          ) : null}
        </View>
      )}
    </AndroidAnchoredMenu>
  ) : null;
  const inlineActions = props.actions ?? [];
  const hasSecondarySearchRow = Boolean(search?.trailing || filterMenu);
  const hasRightControls = Boolean(
    filterMenu || props.trailing || search || inlineActions.length > 0,
  );
  return (
    <View
      className="border-b border-border-subtle bg-screen"
      style={{
        paddingTop,
        paddingBottom: searching && hasSecondarySearchRow ? 0 : paddingBottom,
      }}
    >
      {searching ? (
        <View>
          <View
            className="flex-row items-center gap-1"
            style={{
              height,
              paddingStart: ACTION_END_INSET,
              paddingEnd: 16,
            }}
          >
            <AndroidHeaderIconButton
              accessibilityLabel={t("Close search")}
              icon="arrow.left"
              onPress={search.onClose}
            />
            {search.field}
          </View>
          {hasSecondarySearchRow ? (
            <View className="flex-row items-center gap-1.5 px-3 pb-2">
              {search.trailing ? (
                <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                  {search.trailing}
                </View>
              ) : null}
              {filterMenu ? <View className="shrink-0">{filterMenu}</View> : null}
            </View>
          ) : null}
        </View>
      ) : (
        <View>
          <FlatNativeAppBar
            actions={
              hasRightControls ? (
                <View collapsable={false} className="flex-row items-center">
                  {filterMenu}
                  {props.trailing}
                  {search ? (
                    <AndroidHeaderIconButton
                      accessibilityLabel={search.accessibilityLabel}
                      icon="magnifyingglass"
                      onPress={search.onOpen}
                    />
                  ) : null}
                  {inlineActions.map((action) => (
                    <AndroidHeaderIconButton
                      key={action.accessibilityLabel}
                      accessibilityLabel={action.accessibilityLabel}
                      icon={action.icon}
                      disabled={action.disabled}
                      selected={action.selected}
                      onPress={action.onPress}
                    />
                  ))}
                </View>
              ) : undefined
            }
            title={
              <RNHostView matchContents={{ vertical: true }}>
                <View collapsable={false} className="justify-center" style={{ height }}>
                  {props.titleContent ?? (
                    <AppText
                      textRole="title"
                      numberOfLines={1}
                      className="font-t3-semibold text-foreground"
                    >
                      {props.title}
                    </AppText>
                  )}
                </View>
              </RNHostView>
            }
          />
        </View>
      )}
    </View>
  );
}
