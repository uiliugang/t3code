import { useState, type ReactNode } from "react";
import { useGT } from "gt-react-native";

import { AndroidAnchoredMenu } from "../../components/ui/AndroidAnchoredMenu.android";
import {
  AndroidFilterBar,
  AndroidFilterButton,
} from "../../components/ui/AndroidFilterBar.android";
import { AndroidSearchableScopeSheet } from "../../components/ui/AndroidSearchableScopeSheet.android";
import {
  buildAndroidEnvironmentPickerOptions,
  shouldUseSearchableScopeSheet,
} from "./android-environment-picker";
import type { HomeListSelection } from "./home-list-filter-menu";

const ALL_PROJECTS = "projects:all";
// Project scope keys carry a NUL separator, so ids travel as JSON rather than raw strings.
const actionId = (field: "environment" | "project", value: string | null) =>
  JSON.stringify([field, value]);
const parseActionId = (id: string): readonly [string, string | null] | null => {
  try {
    const parsed: unknown = JSON.parse(id);
    return Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      (typeof parsed[1] === "string" || parsed[1] === null)
      ? [parsed[0], parsed[1]]
      : null;
  } catch {
    return null;
  }
};

export function AndroidHomeListFilters(
  props: HomeListSelection & {
    readonly compact?: boolean;
    readonly pill?: boolean;
    readonly trailing?: ReactNode;
  },
) {
  const gt = useGT();
  const [environmentSheetOpen, setEnvironmentSheetOpen] = useState(false);
  const environment = props.environments.find(
    (item) => item.environmentId === props.selectedEnvironmentId,
  );
  const allEnvironments = gt`All environments`;
  const environmentChipLabel = environment?.label ?? gt`Environment`;
  const environmentAccessibilityValue = environment?.label ?? allEnvironments;
  const projectCount = props.selectedProjectKeys.length;
  const singleSelectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKeys[0],
  )?.label;
  const projectChipLabel =
    projectCount > 1
      ? gt`${{ count: projectCount }} projects`
      : (singleSelectedProject ?? gt`Projects`);
  const projectAccessibilityValue =
    projectCount > 1
      ? gt`${{ count: projectCount }} projects selected`
      : (singleSelectedProject ?? gt`All projects`);
  const selectedProjects = new Set(props.selectedProjectKeys);
  const hiddenProjectKeys =
    props.selectedEnvironmentId === null ? [] : (props.hiddenProjectKeys ?? []);

  const environmentOptions = buildAndroidEnvironmentPickerOptions({
    environments: props.environments,
    selectedEnvironmentId: props.selectedEnvironmentId,
    allEnvironmentsLabel: allEnvironments,
    offlineLabel: gt`Offline`,
  });
  const useEnvironmentSheet = shouldUseSearchableScopeSheet(environmentOptions.length);
  const iconByEnvironmentId = new Map(
    props.environments.map((item) => [item.environmentId, item.icon] as const),
  );
  const environmentActions = environmentOptions.map((item) => {
    const icon =
      item.environmentId === null ? undefined : iconByEnvironmentId.get(item.environmentId);
    return {
      id: actionId("environment", item.environmentId),
      title: item.title,
      ...(item.subtitle ? { subtitle: item.subtitle } : {}),
      ...(icon ? { image: icon } : {}),
      state: item.selected ? ("on" as const) : ("off" as const),
    };
  });
  const projectActions = [
    {
      id: ALL_PROJECTS,
      title: gt`All projects`,
      state: selectedProjects.size === 0 ? ("on" as const) : ("off" as const),
    },
    ...props.projects.map((project) => ({
      id: actionId("project", project.key),
      title: project.label,
      state: selectedProjects.has(project.key) ? ("on" as const) : ("off" as const),
    })),
    ...(props.projects.length === 0
      ? [
          {
            id: "no-projects",
            title: gt`No projects yet`,
            attributes: { disabled: true },
          },
        ]
      : []),
  ];

  const selectEnvironment = (id: string) => {
    const parsed = parseActionId(id);
    if (parsed?.[0] !== "environment") return;
    const selected =
      parsed[1] === null
        ? undefined
        : props.environments.find((item) => item.environmentId === parsed[1]);
    if (parsed[1] === null) props.onEnvironmentChange(null);
    else if (selected) props.onEnvironmentChange(selected.environmentId);
  };
  const selectProject = (id: string) => {
    if (id === ALL_PROJECTS) {
      props.onProjectsChange([...hiddenProjectKeys]);
      return;
    }
    const parsed = parseActionId(id);
    if (parsed?.[0] !== "project" || parsed[1] === null) return;
    const key = parsed[1];
    const nextSelected = new Set(props.selectedProjectKeys);
    if (nextSelected.has(key)) nextSelected.delete(key);
    else nextSelected.add(key);
    props.onProjectsChange([
      ...props.projects.filter((project) => nextSelected.has(project.key)).map((p) => p.key),
      ...hiddenProjectKeys,
    ]);
  };

  const viewOptions = props.viewOptions;
  const viewActions = viewOptions
    ? [
        {
          id: "group:tag",
          title: gt`Group by tag`,
          state: viewOptions.groupBy === "tag" ? ("on" as const) : ("off" as const),
        },
        {
          id: "group:repository",
          title: gt`Group by repository`,
          state: viewOptions.groupBy === "repository" ? ("on" as const) : ("off" as const),
        },
        {
          id: "group:none",
          title: gt`No grouping`,
          state: viewOptions.groupBy === "none" ? ("on" as const) : ("off" as const),
        },
        ...(viewOptions.groupBy !== "none"
          ? [
              {
                id: "membership:multi",
                title: gt`Multi-home`,
                state: viewOptions.membershipMode === "multi" ? ("on" as const) : ("off" as const),
              },
              {
                id: "membership:single",
                title: gt`Single-home`,
                state: viewOptions.membershipMode === "single" ? ("on" as const) : ("off" as const),
              },
            ]
          : []),
      ]
    : [];
  const selectViewOption = (id: string) => {
    if (!viewOptions) return;
    if (id === "group:tag") viewOptions.onGroupByChange("tag");
    else if (id === "group:repository") viewOptions.onGroupByChange("repository");
    else if (id === "group:none") viewOptions.onGroupByChange("none");
    else if (id === "membership:multi") viewOptions.onMembershipModeChange("multi");
    else if (id === "membership:single") viewOptions.onMembershipModeChange("single");
  };
  const viewChipLabel =
    viewOptions?.groupBy === "tag"
      ? gt`Tags`
      : viewOptions?.groupBy === "repository"
        ? gt`Repos`
        : gt`Flat`;

  return (
    <AndroidFilterBar trailing={props.trailing}>
      {useEnvironmentSheet ? (
        <>
          <AndroidFilterButton
            label={environmentChipLabel}
            accessibilityLabel={gt`Filter threads by environment: ${{ environment: environmentAccessibilityValue }}`}
            active={environment !== undefined}
            expanded={environmentSheetOpen}
            icon={props.compact ? "desktopcomputer" : undefined}
            selectionIcon={environment?.icon}
            pill={props.pill}
            onPress={() => setEnvironmentSheetOpen(true)}
          />
          {environmentSheetOpen ? (
            <AndroidSearchableScopeSheet
              title={gt`Filter environments`}
              searchPlaceholder={gt`Search environments`}
              searchAccessibilityLabel={gt`Search environments`}
              emptyTitle={gt`No matching environments`}
              options={environmentOptions.map((item) => ({
                id: actionId("environment", item.environmentId),
                title: item.title,
                subtitle: item.subtitle,
                selected: item.selected,
                muted: item.offline,
              }))}
              onSelect={selectEnvironment}
              onClose={() => setEnvironmentSheetOpen(false)}
            />
          ) : null}
        </>
      ) : (
        <AndroidAnchoredMenu
          className="min-w-0 max-w-full shrink"
          title={gt`Filter environments`}
          actions={environmentActions}
          onPressAction={({ nativeEvent }) => selectEnvironment(nativeEvent.event)}
        >
          {(open, expanded) => (
            <AndroidFilterButton
              label={environmentChipLabel}
              accessibilityLabel={gt`Filter threads by environment: ${{ environment: environmentAccessibilityValue }}`}
              active={environment !== undefined}
              expanded={expanded}
              icon={props.compact ? "desktopcomputer" : undefined}
              selectionIcon={environment?.icon}
              pill={props.pill}
              onPress={open}
            />
          )}
        </AndroidAnchoredMenu>
      )}
      <AndroidAnchoredMenu
        className="min-w-0 max-w-full shrink"
        title={gt`Filter projects`}
        actions={projectActions}
        keepOpen={(action) => action.id !== ALL_PROJECTS}
        onPressAction={({ nativeEvent }) => selectProject(nativeEvent.event)}
      >
        {(open, expanded) => (
          <AndroidFilterButton
            label={projectChipLabel}
            accessibilityLabel={gt`Filter threads by project: ${{ projects: projectAccessibilityValue }}`}
            active={projectCount > 0}
            expanded={expanded}
            icon={props.compact ? "folder" : undefined}
            pill={props.pill}
            onPress={open}
          />
        )}
      </AndroidAnchoredMenu>
      {viewOptions ? (
        <AndroidAnchoredMenu
          className="min-w-0 max-w-full shrink"
          title={gt`Group threads`}
          actions={viewActions}
          onPressAction={({ nativeEvent }) => selectViewOption(nativeEvent.event)}
        >
          {(open, expanded) => (
            <AndroidFilterButton
              label={viewChipLabel}
              accessibilityLabel={gt`Group threads: ${{ mode: viewChipLabel }}`}
              active={viewOptions.groupBy !== "none"}
              expanded={expanded}
              icon={props.compact ? "tag" : undefined}
              pill={props.pill}
              onPress={open}
            />
          )}
        </AndroidAnchoredMenu>
      ) : null}
    </AndroidFilterBar>
  );
}
