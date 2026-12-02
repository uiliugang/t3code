import { assert, it } from "@effect/vitest";

import { ThreadId } from "./baseSchemas.ts";
import { AssetWorkspaceContextResolutionError } from "./assets.ts";

const workspaceFile = {
  _tag: "workspace-file",
  threadId: ThreadId.make("thread:asset-resolution"),
  path: "images/diagram.png",
} as const;

it("names the resource kind and the first cause line in the resolution error", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: workspaceFile,
    cause: new Error("project store unavailable\nat ProjectStore.get"),
  });
  assert.equal(
    error.message,
    "Failed to resolve workspace context (workspace-file): project store unavailable",
  );
});

it("falls back to the cause tag when it has no message", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: { _tag: "project-favicon", cwd: "/workspace/project" },
    cause: { _tag: "ProjectionStoreReadError" },
  });
  assert.equal(
    error.message,
    "Failed to resolve workspace context (project-favicon): ProjectionStoreReadError",
  );
});

it("uses the tag when an Effect tagged error has an empty message", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: workspaceFile,
    cause: { message: "", _tag: "SomeTaggedError" },
  });
  assert.equal(
    error.message,
    "Failed to resolve workspace context (workspace-file): SomeTaggedError",
  );
});

it("summarizes a string cause on its first line", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: workspaceFile,
    cause: "database is locked\nretrying",
  });
  assert.equal(
    error.message,
    "Failed to resolve workspace context (workspace-file): database is locked",
  );
});

it("truncates a long cause summary to 160 characters", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: workspaceFile,
    cause: new Error("x".repeat(400)),
  });
  assert.equal(
    error.message,
    `Failed to resolve workspace context (workspace-file): ${"x".repeat(160)}`,
  );
});

it("keeps a stable message when the cause carries nothing readable", () => {
  const error = new AssetWorkspaceContextResolutionError({
    resource: workspaceFile,
    cause: undefined,
  });
  assert.equal(error.message, "Failed to resolve workspace context (workspace-file).");
});
