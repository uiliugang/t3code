import type { MenuAction } from "@react-native-menu/menu";
import type {
  SidebarGroupDot,
  SidebarGroupKind,
} from "@t3tools/client-runtime/state/sidebar-tag-projection";
import type { TagEntity, TagId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { memo, useMemo } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { tagDotClassName } from "./tagColors";

const STATUS_DOT_CLASS_NAME: Record<SidebarGroupDot, string> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  working: "bg-adaptive-sky-600-400",
  unread: "bg-adaptive-emerald-600-400",
};

export interface TagGroupHeaderProps {
  readonly groupKey: string;
  readonly kind: SidebarGroupKind;
  readonly tag: TagEntity | null;
  readonly tagId: TagId | null;
  readonly repositoryKey: string | null;
  readonly label: string;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly totalCount: number;
  readonly dot: SidebarGroupDot | null;
  readonly disabled?: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly onToggle: (groupKey: string) => void;
  readonly onNewThreadForTag?: ((tagId: TagId) => void) | undefined;
  readonly onChooseRepositoriesForTag?: ((tagId: TagId) => void) | undefined;
  readonly onTogglePinTag?: ((tag: TagEntity) => void) | undefined;
  readonly onEditTag?: ((tag: TagEntity) => void) | undefined;
  readonly onDeleteTag?: ((tag: TagEntity) => void) | undefined;
}

export const TagGroupHeader = memo(function TagGroupHeader(props: TagGroupHeaderProps) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const mutedText = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const tag = props.kind === "tag" ? props.tag : null;

  const accessibilityLabel = useMemo(() => {
    if (props.dot === "attention") return gt`${{ group: props.label }}, needs you`;
    if (props.dot === "failed") return gt`${{ group: props.label }}, failed`;
    if (props.dot === "unread") return gt`${{ group: props.label }}, done`;
    if (props.dot === "working") return gt`${{ group: props.label }}, working`;
    return props.label;
  }, [gt, props.dot, props.label]);

  const menuActions = useMemo<MenuAction[]>(() => {
    if (tag === null) return [];
    const actions: MenuAction[] = [];
    if (props.onChooseRepositoriesForTag) {
      actions.push({
        id: "choose-repositories",
        title: gt`Choose repositories…`,
        image: "folder.badge.plus",
      });
    }
    if (props.onTogglePinTag) {
      actions.push({
        id: "pin-toggle",
        title: props.pinned ? gt`Unpin tag` : gt`Pin tag`,
        image: props.pinned ? "pin.slash" : "pin",
      });
    }
    if (props.onEditTag) {
      actions.push({
        id: "edit",
        title: gt`Edit tag`,
        image: "pencil",
      });
    }
    if (props.onDeleteTag) {
      actions.push({
        id: "delete",
        title: gt`Delete tag`,
        image: "trash",
        attributes: { destructive: true },
      });
    }
    return actions;
  }, [
    gt,
    props.onChooseRepositoriesForTag,
    props.onDeleteTag,
    props.onEditTag,
    props.onTogglePinTag,
    props.pinned,
    tag,
  ]);

  const handleMenuAction = ({
    nativeEvent,
  }: {
    readonly nativeEvent: { readonly event: string };
  }) => {
    if (tag === null) return;
    if (nativeEvent.event === "choose-repositories") props.onChooseRepositoriesForTag?.(tag.id);
    else if (nativeEvent.event === "pin-toggle") props.onTogglePinTag?.(tag);
    else if (nativeEvent.event === "edit") props.onEditTag?.(tag);
    else if (nativeEvent.event === "delete") props.onDeleteTag?.(tag);
  };

  const toggleButton = (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, expanded: !props.collapsed }}
      className="min-h-10 flex-1 flex-row items-center gap-2 pr-2 android:min-h-[48px]"
      disabled={props.disabled}
      onPress={() => props.onToggle(props.groupKey)}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {tag !== null ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no"
          className={cn("size-2.5 shrink-0 rounded-full", tagDotClassName(tag.color))}
        />
      ) : props.kind === "scratch" ? (
        <SymbolView name="text.bubble" size={14} tintColorClassName={mutedTint} type="monochrome" />
      ) : (
        <SymbolView name="folder" size={14} tintColorClassName={mutedTint} type="monochrome" />
      )}
      <Text
        className={cn(
          "min-w-0 flex-1 text-base font-t3-medium",
          sidebarPane ? "text-drawer-foreground" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      {props.pinned ? (
        <SymbolView name="pin" size={11} tintColorClassName={mutedTint} type="monochrome" />
      ) : null}
      {props.dot !== null ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no"
          className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS_NAME[props.dot])}
        />
      ) : null}
      <Text className={cn("shrink-0 text-xs tabular-nums", mutedText)}>{props.totalCount}</Text>
    </Pressable>
  );

  return (
    <View className={cn("mt-2 flex-row items-center", sidebarPane ? "pl-3 pr-1" : "pl-5 pr-3")}>
      {menuActions.length > 0 ? (
        <Menu
          accessibilityLabel={gt`Tag actions for ${{ tag: props.label }}`}
          actions={menuActions}
          longPressAccessibilityLabel={gt`More actions`}
          onPressAction={handleMenuAction}
          shouldOpenOnLongPress
          className="flex-1"
        >
          {toggleButton}
        </Menu>
      ) : (
        toggleButton
      )}
      {props.kind === "tag" && props.tagId !== null && props.onNewThreadForTag ? (
        <Pressable
          accessibilityLabel={gt`New thread in ${{ tag: props.label }}`}
          accessibilityRole="button"
          className="h-10 w-8 items-center justify-center android:h-[48px] android:w-[48px]"
          onPress={() => props.onNewThreadForTag?.(props.tagId!)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="plus" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no"
        className="h-10 w-7 items-center justify-center android:h-[48px] android:w-[40px]"
        disabled={props.disabled}
        onPress={() => props.onToggle(props.groupKey)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName={mutedTint}
          type="monochrome"
          style={{ transform: [{ rotate: props.collapsed ? "-90deg" : "0deg" }] }}
        />
      </Pressable>
    </View>
  );
});
