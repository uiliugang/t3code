import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import {
  homeListFilterEnvironments,
  homeAddProjectTarget,
  homeListScopeMenuItems,
} from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("keeps the environment and project scopes independently selectable in the same menu", () => {
  const id = "studio" as EnvironmentId;
  const changes: Array<string | null> = [];
  const [environments, projects] = homeListScopeMenuItems(
    {
      environments: [{ environmentId: id, label: "Studio" }],
      projects: [{ key: id, label: "Site" }],
      selectedEnvironmentId: id,
      selectedProjectKey: id,
      onEnvironmentChange: (value) => changes.push(value),
      onProjectChange: (value) => changes.push(value),
    },
    () => changes.push("manage"),
    (label) => label,
  );

  const [, studio, manage] = environments.items;
  const [allProjects, site] = projects.items;
  expect(studio).toMatchObject({ selected: true });
  expect(site).toMatchObject({ selected: true });
  expect(studio?.id).not.toBe(site?.id);
  allProjects?.onPress();
  manage?.onPress();
  expect(changes).toEqual([null, "manage"]);
});

it("adds projects only to connected environments with permission inside the current scope", () => {
  const desktop = "desktop" as EnvironmentId;
  const laptop = "laptop" as EnvironmentId;
  const guest = "guest" as EnvironmentId;
  const environments = homeListFilterEnvironments([
    environment(guest, "Guest", true),
    { ...environment(laptop, "Laptop", true), connectionState: "reconnecting" },
    environment(desktop, "Studio", true),
  ]);
  const permitted = new Set([desktop, laptop]);

  expect(homeAddProjectTarget(environments, permitted, null)).toBe(desktop);
  expect(homeAddProjectTarget(environments, permitted, desktop)).toBe(desktop);
  expect(homeAddProjectTarget(environments, permitted, laptop)).toBeNull();
  expect(homeAddProjectTarget(environments, permitted, guest)).toBeNull();
  expect(homeAddProjectTarget(environments, new Set(), null)).toBeNull();
});
