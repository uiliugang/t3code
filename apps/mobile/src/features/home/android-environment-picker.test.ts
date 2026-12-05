import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ANDROID_SEARCHABLE_SCOPE_THRESHOLD,
  buildAndroidEnvironmentPickerOptions,
  filterAndroidScopeOptions,
  shouldUseSearchableScopeSheet,
} from "./android-environment-picker";

describe("Android environment picker", () => {
  it("puts All environments first, then connected environments, then offline ones", () => {
    const options = buildAndroidEnvironmentPickerOptions({
      environments: [
        {
          environmentId: EnvironmentId.make("offline-a"),
          label: "Alpha",
          displayUrl: "http://10.0.0.1:3773/",
          connectionState: "offline",
        },
        {
          environmentId: EnvironmentId.make("connected-b"),
          label: "Beta",
          displayUrl: "http://10.0.0.2:3773/",
          connectionState: "connected",
        },
        {
          environmentId: EnvironmentId.make("error-c"),
          label: "Gamma",
          displayUrl: "http://10.0.0.3:3773/",
          connectionState: "error",
        },
        {
          environmentId: EnvironmentId.make("connected-d"),
          label: "Delta",
          displayUrl: "http://10.0.0.4:3773/",
          connectionState: "connected",
        },
      ],
      selectedEnvironmentId: EnvironmentId.make("error-c"),
      allEnvironmentsLabel: "All environments",
      offlineLabel: "Offline",
    });

    expect(options).toEqual([
      {
        environmentId: null,
        title: "All environments",
        selected: false,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("connected-b"),
        title: "Beta",
        selected: false,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("connected-d"),
        title: "Delta",
        selected: false,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("offline-a"),
        title: "Alpha",
        subtitle: "Offline",
        selected: false,
        offline: true,
      },
      {
        environmentId: EnvironmentId.make("error-c"),
        title: "Gamma",
        subtitle: "Offline",
        selected: true,
        offline: true,
      },
    ]);
  });

  it("includes displayUrl in the subtitle only when two or more environments share a label", () => {
    const options = buildAndroidEnvironmentPickerOptions({
      environments: [
        {
          environmentId: EnvironmentId.make("studio-1"),
          label: "Studio",
          displayUrl: "http://127.0.0.1:25874/",
          connectionState: "connected",
        },
        {
          environmentId: EnvironmentId.make("studio-2"),
          label: "Studio",
          displayUrl: "http://10.0.2.2:15236/",
          connectionState: "offline",
        },
        {
          environmentId: EnvironmentId.make("unique-1"),
          label: "Mac Mini",
          displayUrl: "http://192.168.1.5:3773/",
          connectionState: "connected",
        },
        {
          environmentId: EnvironmentId.make("unique-2"),
          label: "Linux Box",
          displayUrl: "http://192.168.1.6:3773/",
          connectionState: "offline",
        },
      ],
      selectedEnvironmentId: null,
      allEnvironmentsLabel: "All environments",
      offlineLabel: "Offline",
    });

    expect(options).toEqual([
      {
        environmentId: null,
        title: "All environments",
        selected: true,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("studio-1"),
        title: "Studio",
        subtitle: "http://127.0.0.1:25874/",
        selected: false,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("unique-1"),
        title: "Mac Mini",
        selected: false,
        offline: false,
      },
      {
        environmentId: EnvironmentId.make("studio-2"),
        title: "Studio",
        subtitle: "Offline · http://10.0.2.2:15236/",
        selected: false,
        offline: true,
      },
      {
        environmentId: EnvironmentId.make("unique-2"),
        title: "Linux Box",
        subtitle: "Offline",
        selected: false,
        offline: true,
      },
    ]);
  });

  it("switches to the searchable sheet only above 8 total entries", () => {
    expect(ANDROID_SEARCHABLE_SCOPE_THRESHOLD).toBe(8);
    expect(shouldUseSearchableScopeSheet(1)).toBe(false);
    expect(shouldUseSearchableScopeSheet(8)).toBe(false);
    expect(shouldUseSearchableScopeSheet(9)).toBe(true);
    expect(shouldUseSearchableScopeSheet(20)).toBe(true);
  });

  it("filters options by title or subtitle case-insensitively", () => {
    const options = [
      { title: "All environments" },
      { title: "Studio", subtitle: "http://127.0.0.1:25874/" },
      { title: "Workstation", subtitle: "Offline" },
    ];
    expect(filterAndroidScopeOptions(options, "   ")).toEqual(options);
    expect(filterAndroidScopeOptions(options, "STUDIO")).toEqual([options[1]]);
    expect(filterAndroidScopeOptions(options, "25874")).toEqual([options[1]]);
    expect(filterAndroidScopeOptions(options, "offline")).toEqual([options[2]]);
    expect(filterAndroidScopeOptions(options, "missing")).toEqual([]);
  });
});
