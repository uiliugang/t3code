import { useGT } from "gt-react-native";

import { useUiTranslation } from "../../lib/useUiTranslation";

import {
  AppBar,
  type AppBarAction,
  type AppBarMenu,
  type AppBarMenuItem,
} from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | {
      readonly onMaximize: () => void;
      readonly onBack?: () => void;
      readonly onSwapWithMain?: () => void;
      readonly onOpenAsMain?: () => void;
    }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
    readonly activityMenu?: AppBarMenu | null;
  },
) {
  const t = useUiTranslation();
  const gt = useGT();
  if ("onMaximize" in props) {
    const actions: AppBarAction[] = [
      ...(props.onSwapWithMain
        ? [
            {
              accessibilityLabel: gt`Swap with main view`,
              icon: "arrow.left.arrow.right" as const,
              onPress: props.onSwapWithMain,
            },
          ]
        : []),
      {
        accessibilityLabel: t("Maximize thread"),
        icon: "arrow.up.left.and.arrow.down.right",
        onPress: props.onMaximize,
      },
    ];
    const menuItems: AppBarMenuItem[] = [
      ...(props.onOpenAsMain
        ? [
            {
              id: "inspector-open-in-main",
              title: gt`Open in main view`,
              icon: "arrow.up.right",
              onPress: props.onOpenAsMain,
            },
          ]
        : []),
      ...(props.activityMenu?.items ?? []),
    ];
    const menus: AppBarMenu[] =
      menuItems.length > 0
        ? [
            {
              title: props.activityMenu?.title ?? gt`More actions`,
              icon: props.activityMenu?.icon ?? "ellipsis",
              items: menuItems,
            },
          ]
        : [];
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        onBack={props.onBack}
        menus={menus}
        actions={actions}
      />
    );
  }
  const menus = props.activityMenu ? [props.activityMenu] : [];
  return (
    <SheetHeader
      title={props.title}
      subtitle={props.subtitle}
      onClose={props.onClose}
      menus={menus}
      accessibilityLabel={t("Close thread")}
    />
  );
}
