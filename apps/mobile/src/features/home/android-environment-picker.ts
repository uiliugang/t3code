import type { EnvironmentId } from "@t3tools/contracts";

import type { HomeListFilterMenuEnvironment } from "./home-list-filter-menu";

export const ANDROID_SEARCHABLE_SCOPE_THRESHOLD = 8;

export interface AndroidEnvironmentPickerOption {
  readonly environmentId: EnvironmentId | null;
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly offline: boolean;
}

export function shouldUseSearchableScopeSheet(entryCount: number): boolean {
  return entryCount > ANDROID_SEARCHABLE_SCOPE_THRESHOLD;
}

function isEnvironmentOffline(environment: HomeListFilterMenuEnvironment): boolean {
  return environment.connectionState !== undefined && environment.connectionState !== "connected";
}

/**
 * Orders environment choices with "All environments" first, then connected environments, then
 * offline ones. Only environments sharing a label include their URL so unique rows stay clean.
 */
export function buildAndroidEnvironmentPickerOptions(input: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly allEnvironmentsLabel: string;
  readonly offlineLabel: string;
}): readonly AndroidEnvironmentPickerOption[] {
  const labelCounts = new Map<string, number>();
  for (const environment of input.environments) {
    labelCounts.set(environment.label, (labelCounts.get(environment.label) ?? 0) + 1);
  }

  const connected: HomeListFilterMenuEnvironment[] = [];
  const disconnected: HomeListFilterMenuEnvironment[] = [];
  for (const environment of input.environments) {
    if (isEnvironmentOffline(environment)) disconnected.push(environment);
    else connected.push(environment);
  }

  const toOption = (environment: HomeListFilterMenuEnvironment): AndroidEnvironmentPickerOption => {
    const offline = isEnvironmentOffline(environment);
    const duplicateLabel = (labelCounts.get(environment.label) ?? 0) > 1;
    const url = duplicateLabel && environment.displayUrl ? environment.displayUrl : undefined;
    const subtitle = offline ? (url ? `${input.offlineLabel} · ${url}` : input.offlineLabel) : url;
    return {
      environmentId: environment.environmentId,
      title: environment.label,
      ...(subtitle ? { subtitle } : {}),
      selected: environment.environmentId === input.selectedEnvironmentId,
      offline,
    };
  };

  return [
    {
      environmentId: null,
      title: input.allEnvironmentsLabel,
      selected: input.selectedEnvironmentId === null,
      offline: false,
    },
    ...connected.map(toOption),
    ...disconnected.map(toOption),
  ];
}

export function filterAndroidScopeOptions<
  Option extends { readonly title: string; readonly subtitle?: string },
>(options: readonly Option[], query: string): readonly Option[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return options;
  return options.filter(
    (option) =>
      option.title.toLowerCase().includes(needle) ||
      (option.subtitle?.toLowerCase().includes(needle) ?? false),
  );
}
