import { LegendList } from "@legendapp/list/react-native";
import { useRef, useState, type ReactNode } from "react";
import {
  Keyboard,
  Pressable,
  useWindowDimensions,
  View,
  type TextInputInstance,
} from "react-native";
import { useGT } from "gt-react-native";
import ReiconCheck from "reicon-react-native/icons/Check";
import ReiconChevronDown from "reicon-react-native/icons/ChevronDown";

import { AndroidHeaderMenuButton } from "../../components/ui/AndroidScreenHeader.android";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { WorkspaceAppBarScope } from "../../components/ui/WorkspaceAppBar.android";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import type { HomeListSelection } from "./home-list-filter-menu";

export function AndroidHomeListFilters(
  props: HomeListSelection & {
    readonly moreActions: ReadonlyArray<AppBarMenuItem>;
  },
) {
  const gt = useGT();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const { scale, buttonSize } = useAndroidControlSizing();
  const [filterWidth, setFilterWidth] = useState<number | null>(null);
  const [picker, setPicker] = useState<"environments" | "projects" | null>(null);
  const environment = props.environments.find(
    (item) => item.environmentId === props.selectedEnvironmentId,
  );
  const allEnvironments = gt("All environments");
  const environmentLabel = environment?.label ?? allEnvironments;
  const projectCount = props.selectedProjectKeys.length;
  const projectLabel =
    projectCount > 1
      ? gt("{count} projects selected", { count: projectCount })
      : (props.projects.find((project) => project.key === props.selectedProjectKeys[0])?.label ??
        gt("All projects"));
  // Each button needs typical label space in addition to its padding, gap and chevron.
  const minimumInlineWidth = 2 * (88 * fontScale * scale + 44) + 8;
  const stacked = (filterWidth ?? windowWidth - buttonSize - 32) < minimumInlineWidth;

  const openPicker = (next: "environments" | "projects") => {
    Keyboard.dismiss();
    setPicker(next);
  };
  const closePicker = () => setPicker(null);

  return (
    <>
      <View className="flex-row items-stretch gap-2 bg-header px-3 pb-2">
        <View
          className={cn("min-w-0 flex-1 gap-2", !stacked && "flex-row")}
          onLayout={(event) => setFilterWidth(event.nativeEvent.layout.width)}
        >
          <FilterButton
            label={environmentLabel}
            accessibilityLabel={gt("Filter threads by environment: {environment}", {
              environment: environmentLabel,
            })}
            active={environment !== undefined}
            expanded={picker === "environments"}
            stacked={stacked}
            onPress={() => openPicker("environments")}
          />
          <FilterButton
            label={projectLabel}
            accessibilityLabel={gt("Filter threads by project: {projects}", {
              projects: projectLabel,
            })}
            active={projectCount > 0}
            expanded={picker === "projects"}
            stacked={stacked}
            onPress={() => openPicker("projects")}
          />
        </View>
        <View className="shrink-0 justify-center">
          <AndroidHeaderMenuButton
            menu={{ title: gt("More actions"), icon: "ellipsis", items: props.moreActions }}
          />
        </View>
      </View>
      {picker === "environments" ? (
        <FilterPickerSheet
          title={gt("Filter environments")}
          searchLabel={gt("Search environments")}
          emptyLabel={gt("No matching environments")}
          options={[
            { key: null, label: allEnvironments },
            ...props.environments.map((item) => ({
              key: item.environmentId,
              label: item.label,
              subtitle: item.displayUrl,
            })),
          ]}
          selectedKeys={new Set([props.selectedEnvironmentId])}
          onSelect={(key) => {
            Keyboard.dismiss();
            props.onEnvironmentChange(key);
            closePicker();
          }}
          onClose={closePicker}
        />
      ) : null}
      {picker === "projects" ? (
        <ProjectPicker
          key={props.selectedEnvironmentId}
          projects={props.projects}
          selectedProjectKeys={props.selectedProjectKeys}
          hiddenProjectKeys={
            props.selectedEnvironmentId === null ? undefined : props.hiddenProjectKeys
          }
          onProjectsChange={props.onProjectsChange}
          onClose={closePicker}
        />
      ) : null}
    </>
  );
}

function FilterButton(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly active: boolean;
  readonly expanded: boolean;
  readonly stacked: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useControlTheme();
  return (
    <Pressable
      className={cn(
        "min-h-[48px] min-w-[48px] flex-row items-center gap-1 rounded-xl px-2 py-2 active:opacity-70",
        !props.stacked && "flex-1",
        props.active ? "bg-subtle-strong" : "bg-subtle",
      )}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: props.active, expanded: props.expanded }}
      onPress={props.onPress}
    >
      <AppText
        className="min-w-0 flex-1 text-sm font-t3-medium text-header-foreground"
        numberOfLines={props.stacked ? 1 : 2}
      >
        {props.label}
      </AppText>
      <View className="size-[24px] shrink-0 items-center justify-center">
        <ReiconChevronDown size={18} color={colors["--color-icon-muted"]} />
      </View>
    </Pressable>
  );
}

function ProjectPicker(
  props: Pick<HomeListSelection, "projects" | "selectedProjectKeys" | "onProjectsChange"> & {
    readonly hiddenProjectKeys: ReadonlyArray<string> | undefined;
    readonly onClose: () => void;
  },
) {
  const gt = useGT();
  const [draft, setDraft] = useState<ReadonlyArray<string> | null>(null);
  const selected = new Set(draft ?? props.selectedProjectKeys);
  const apply = () => {
    if (draft !== null) {
      const keys = props.projects
        .filter((project) => selected.has(project.key))
        .map((project) => project.key);
      props.onProjectsChange([...keys, ...(props.hiddenProjectKeys ?? [])]);
    }
    Keyboard.dismiss();
    props.onClose();
  };

  return (
    <FilterPickerSheet
      title={gt("Filter projects")}
      searchLabel={gt("Search projects")}
      emptyLabel={props.projects.length === 0 ? gt("No projects yet") : gt("No matching projects")}
      options={props.projects}
      selectedKeys={selected}
      onSelect={(key) => {
        setDraft((current) => {
          const keys = current ?? props.selectedProjectKeys;
          return keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key];
        });
      }}
      onClose={props.onClose}
      footer={
        <View className="flex-row items-stretch gap-2 px-4 py-3">
          <View className="min-w-0 flex-1">
            <Button
              label={gt("Clear selection")}
              tone="text"
              fullWidth
              stretch
              onPress={() => setDraft([])}
            />
          </View>
          <View className="min-w-0 flex-1">
            <Button label={gt("Done")} tone="primary" fullWidth stretch onPress={apply} />
          </View>
        </View>
      }
    />
  );
}

function FilterPickerSheet<Key extends string | null>(props: {
  readonly title: string;
  readonly searchLabel: string;
  readonly emptyLabel: string;
  readonly options: ReadonlyArray<{
    readonly key: Key;
    readonly label: string;
    readonly subtitle?: string;
  }>;
  readonly selectedKeys: ReadonlySet<Key>;
  readonly onSelect: (key: Key) => void;
  readonly onClose: () => void;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const { scale } = useAndroidControlSizing();
  const { height, fontScale } = useWindowDimensions();
  const inputRef = useRef<TextInputInstance>(null);
  const [query, setQuery] = useState("");
  const searchable = props.options.length > 6;
  const halfHeight = !searchable && height >= 360 * Math.max(1, scale * fontScale);
  const needle = query.trim().toLocaleLowerCase();
  const options =
    searchable && needle
      ? props.options.filter(
          (item) =>
            item.label.toLocaleLowerCase().includes(needle) ||
            item.subtitle?.toLocaleLowerCase().includes(needle),
        )
      : props.options;
  const multiple = props.footer !== undefined;

  return (
    <WorkspaceAppBarScope enabled={false}>
      <Sheet
        halfHeight={halfHeight}
        expanded={!halfHeight}
        title={props.title}
        onClose={props.onClose}
      >
        {searchable ? (
          <View className="flex-row px-3 pt-3">
            <SearchField
              inputRef={inputRef}
              autoFocus={false}
              accessibilityLabel={props.searchLabel}
              clearAccessibilityLabel={gt("Clear search")}
              placeholder={props.searchLabel}
              value={query}
              onChangeText={setQuery}
            />
          </View>
        ) : null}
        <LegendList
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4 }}
          data={options}
          extraData={props.selectedKeys}
          estimatedItemSize={56}
          keyExtractor={(item) => (item.key === null ? "all" : `option:${item.key}`)}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <AppText className="px-4 py-4 text-foreground-muted">{props.emptyLabel}</AppText>
          }
          renderItem={({ item }) => {
            const checked = props.selectedKeys.has(item.key);
            return (
              <NavigationRow
                className={cn("rounded-xl", checked ? "bg-subtle" : "bg-transparent")}
                title={item.label}
                subtitle={item.subtitle}
                subtitleNumberOfLines={1}
                subtitleEllipsizeMode="middle"
                accessibilityRole={multiple ? "checkbox" : "radio"}
                accessibilityState={{ checked }}
                trailing={
                  <View
                    className={cn(
                      "size-6 shrink-0 items-center justify-center rounded-md",
                      multiple && "border",
                      multiple && (checked ? "border-focus" : "border-foreground-muted"),
                    )}
                  >
                    {checked ? <ReiconCheck size={18} color={colors["--color-focus"]} /> : null}
                  </View>
                }
                onPress={() => props.onSelect(item.key)}
              />
            );
          }}
        />
        {props.footer}
      </Sheet>
    </WorkspaceAppBarScope>
  );
}
