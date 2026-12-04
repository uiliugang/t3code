import { useState, type ReactNode } from "react";
import { useGT } from "gt-react-native";

import { AndroidAnchoredMenu } from "../../components/ui/AndroidAnchoredMenu.android";
import {
  AndroidFilterBar,
  AndroidFilterButton,
} from "../../components/ui/AndroidFilterBar.android";
import type { HomeListSelection } from "./home-list-filter-menu";

const ALL_PROJECTS = "all";
const PROJECT_DONE = "done";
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
  const [projectDraft, setProjectDraft] = useState<ReadonlyArray<string> | null>(null);
  const environment = props.environments.find(
    (item) => item.environmentId === props.selectedEnvironmentId,
  );
  const allEnvironments = gt`All environments`;
  const environmentLabel = environment?.label ?? allEnvironments;
  const projectCount = props.selectedProjectKeys.length;
  const projectLabel =
    projectCount > 1
      ? gt`${{ count: projectCount }} projects selected`
      : (props.projects.find((project) => project.key === props.selectedProjectKeys[0])?.label ??
        gt`All projects`);
  const selectedProjects = new Set(projectDraft ?? props.selectedProjectKeys);
  const hiddenProjectKeys =
    props.selectedEnvironmentId === null ? [] : (props.hiddenProjectKeys ?? []);

  const environmentActions = [
    {
      id: actionId("environment", null),
      title: allEnvironments,
      state: props.selectedEnvironmentId === null ? ("on" as const) : ("off" as const),
    },
    ...props.environments.map((item) => ({
      id: actionId("environment", item.environmentId),
      title: item.label,
      ...(item.displayUrl ? { subtitle: item.displayUrl } : {}),
      state:
        item.environmentId === props.selectedEnvironmentId ? ("on" as const) : ("off" as const),
    })),
  ];
  const projectActions = [
    {
      id: actionId("project", ALL_PROJECTS),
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
    { id: actionId("project", PROJECT_DONE), title: gt`Done` },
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
  const applyProjectDraft = () => {
    props.onProjectsChange([
      ...props.projects.filter((project) => selectedProjects.has(project.key)).map((p) => p.key),
      ...hiddenProjectKeys,
    ]);
    setProjectDraft(null);
  };
  const selectProject = (id: string) => {
    const parsed = parseActionId(id);
    if (parsed?.[0] !== "project" || parsed[1] === null) return;
    const key = parsed[1];
    if (key === ALL_PROJECTS) {
      setProjectDraft([]);
      return;
    }
    if (key === PROJECT_DONE) {
      applyProjectDraft();
      return;
    }
    setProjectDraft((current) => {
      const keys = current ?? props.selectedProjectKeys;
      return keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key];
    });
  };

  return (
    <AndroidFilterBar trailing={props.trailing}>
      <AndroidAnchoredMenu
        className="min-w-0 max-w-full shrink"
        title={gt`Filter environments`}
        actions={environmentActions}
        onPressAction={({ nativeEvent }) => selectEnvironment(nativeEvent.event)}
      >
        {(open, expanded) => (
          <AndroidFilterButton
            label={environmentLabel}
            accessibilityLabel={gt`Filter threads by environment: ${{ environment: environmentLabel }}`}
            active={environment !== undefined}
            expanded={expanded}
            icon={props.compact ? "desktopcomputer" : undefined}
            pill={props.pill}
            onPress={open}
          />
        )}
      </AndroidAnchoredMenu>
      <AndroidAnchoredMenu
        className="min-w-0 max-w-full shrink"
        title={gt`Filter projects`}
        actions={projectActions}
        keepOpen={(action) => {
          const parsed = action.id === undefined ? null : parseActionId(action.id);
          return parsed?.[0] === "project" && parsed[1] !== PROJECT_DONE;
        }}
        onPressAction={({ nativeEvent }) => selectProject(nativeEvent.event)}
      >
        {(open, expanded) => (
          <AndroidFilterButton
            label={projectLabel}
            accessibilityLabel={gt`Filter threads by project: ${{ projects: projectLabel }}`}
            active={projectCount > 0}
            expanded={expanded}
            icon={props.compact ? "folder" : undefined}
            pill={props.pill}
            onPress={() => {
              setProjectDraft(props.selectedProjectKeys);
              open();
            }}
          />
        )}
      </AndroidAnchoredMenu>
    </AndroidFilterBar>
  );
}
