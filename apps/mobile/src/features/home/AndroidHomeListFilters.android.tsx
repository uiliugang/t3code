import { useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import { useGT } from "gt-react-native";
import ReiconCheck from "reicon-react-native/icons/Check";
import ReiconChevronDown from "reicon-react-native/icons/ChevronDown";

import { AndroidAnchoredMenu } from "../../components/ui/AndroidAnchoredMenu.android";
import { AndroidHeaderMenuButton } from "../../components/ui/AndroidScreenHeader.android";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { Sheet } from "../../components/ui/Sheet";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { WorkspaceAppBarScope } from "../../components/ui/WorkspaceAppBar.android";
import { cn } from "../../lib/cn";
import type { HomeListSelection } from "./home-list-filter-menu";

export function AndroidHomeListFilters(
  props: HomeListSelection & {
    readonly moreActions: ReadonlyArray<AppBarMenuItem>;
  },
) {
  const gt = useGT();
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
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

  return (
    <>
      <View className="flex-row items-stretch gap-2 bg-header px-3 pb-2">
        <AndroidAnchoredMenu
          className="min-w-0 flex-1 justify-center"
          accessibilityLabel={gt("Filter threads by environment: {environment}", {
            environment: environmentLabel,
          })}
          accessibilityState={{ selected: environment !== undefined }}
          actions={[
            { id: "all", title: allEnvironments, state: environment ? "off" : "on" },
            ...props.environments.map((item) => ({
              id: `environment:${item.environmentId}`,
              title: item.label,
              state: item === environment ? ("on" as const) : ("off" as const),
            })),
          ]}
          onPressAction={({ nativeEvent: { event } }) => {
            if (event === "all") props.onEnvironmentChange(null);
            else {
              const item = props.environments.find(
                (candidate) => `environment:${candidate.environmentId}` === event,
              );
              if (item) props.onEnvironmentChange(item.environmentId);
            }
          }}
        >
          <FilterLabel label={environmentLabel} active={environment !== undefined} />
        </AndroidAnchoredMenu>
        <Pressable
          className="min-w-0 flex-1 justify-center active:opacity-70"
          accessibilityRole="button"
          accessibilityLabel={gt("Filter threads by project: {projects}", {
            projects: projectLabel,
          })}
          accessibilityState={{ selected: projectCount > 0, expanded: projectPickerOpen }}
          onPress={() => {
            Keyboard.dismiss();
            setProjectPickerOpen(true);
          }}
        >
          <FilterLabel label={projectLabel} active={projectCount > 0} />
        </Pressable>
        <View className="justify-center">
          <AndroidHeaderMenuButton
            menu={{ title: gt("More actions"), icon: "ellipsis", items: props.moreActions }}
          />
        </View>
      </View>
      {projectPickerOpen ? (
        <ProjectPicker
          key={props.selectedEnvironmentId}
          projects={props.projects}
          selectedProjectKeys={props.selectedProjectKeys}
          onProjectsChange={props.onProjectsChange}
          onClose={() => setProjectPickerOpen(false)}
        />
      ) : null}
    </>
  );
}

function FilterLabel({ label, active }: { readonly label: string; readonly active: boolean }) {
  const { colors } = useControlTheme();
  return (
    <View
      className={cn(
        "min-h-[48px] flex-row items-center gap-1 rounded-xl px-2 py-2",
        active ? "bg-subtle-strong" : "bg-subtle",
      )}
    >
      <AppText
        className="min-w-0 flex-1 text-sm font-t3-medium text-header-foreground"
        numberOfLines={2}
      >
        {label}
      </AppText>
      <View className="size-[24px] shrink-0 items-center justify-center">
        <ReiconChevronDown size={18} color={colors["--color-icon-muted"]} />
      </View>
    </View>
  );
}

function ProjectPicker(
  props: Pick<HomeListSelection, "projects" | "selectedProjectKeys" | "onProjectsChange"> & {
    readonly onClose: () => void;
  },
) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const [draft, setDraft] = useState<ReadonlyArray<string> | null>(null);
  const selected = new Set(draft ?? props.selectedProjectKeys);
  const apply = () => {
    if (draft !== null) {
      props.onProjectsChange(
        props.projects.filter((project) => selected.has(project.key)).map((project) => project.key),
      );
    }
    props.onClose();
  };

  return (
    <WorkspaceAppBarScope enabled={false}>
      <Sheet expanded title={gt("Filter projects")} onClose={props.onClose}>
        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-1 px-3 py-2"
          keyboardShouldPersistTaps="handled"
        >
          {props.projects.map((project) => {
            const checked = selected.has(project.key);
            return (
              <NavigationRow
                key={project.key}
                className={cn("rounded-xl", checked ? "bg-subtle" : "bg-transparent")}
                title={project.label}
                accessibilityRole="checkbox"
                accessibilityState={{ checked }}
                trailing={
                  <View
                    className={cn(
                      "size-[24px] items-center justify-center rounded-md border",
                      checked ? "border-focus" : "border-foreground-muted",
                    )}
                  >
                    {checked ? <ReiconCheck size={18} color={colors["--color-focus"]} /> : null}
                  </View>
                }
                onPress={() => {
                  setDraft((current) => {
                    const keys = current ?? props.selectedProjectKeys;
                    return keys.includes(project.key)
                      ? keys.filter((key) => key !== project.key)
                      : [...keys, project.key];
                  });
                }}
              />
            );
          })}
          {props.projects.length === 0 ? (
            <AppText className="px-4 py-4 text-foreground-muted">{gt("No projects yet")}</AppText>
          ) : null}
        </ScrollView>
        <View className="flex-row flex-wrap items-center justify-between gap-2 px-4 py-3">
          <Button label={gt("Reset all")} tone="text" onPress={() => setDraft([])} />
          <Button label={gt("Done")} tone="primary" onPress={apply} />
        </View>
      </Sheet>
    </WorkspaceAppBarScope>
  );
}
