import { useUiTranslation } from "../../../lib/useUiTranslation";
import { createContext, use, type ComponentProps } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListSection } from "../../../components/ui/ListSection";

/**
 * Set while the Settings list is a split view's sidebar, naming the page open beside it. Like the
 * system Settings app, the sidebar lists plain rows and highlights that page instead of cards.
 */
export const SettingsSidebarContext = createContext<{ readonly selected: string | null } | null>(
  null,
);

export function SettingsSection(props: ComponentProps<typeof ListSection> & { plain?: boolean }) {
  const t = useUiTranslation();
  const sidebar = use(SettingsSidebarContext);
  if (!sidebar && !props.plain)
    return <ListSection {...props} title={props.title ? t(props.title) : props.title} />;
  return (
    <View className="gap-1">
      {props.title ? (
        <View
          className={
            props.plain
              ? "flex-row items-center justify-between gap-3 px-4"
              : "flex-row items-center justify-between gap-3 px-2"
          }
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            {props.titleIcon}
            <Text
              accessibilityRole="header"
              textRole="footnote"
              className="shrink font-t3-medium text-foreground-muted"
            >
              {t(props.title)}
            </Text>
          </View>
          {props.trailing}
        </View>
      ) : null}
      <View>{props.children}</View>
      {props.footer ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {typeof props.footer === "string" ? t(props.footer) : props.footer}
        </Text>
      ) : null}
    </View>
  );
}
