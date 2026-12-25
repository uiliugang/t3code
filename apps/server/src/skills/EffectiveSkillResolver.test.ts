import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  SkillId,
  type SkillSyncedState,
  TagId,
  type TagRegistrySnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { evaluateManagedSkillsForSession } from "./EffectiveSkillResolver.ts";

const makeThread = (
  id: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project:resolver-test"),
  title: "Resolver test thread",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  pullRequests: [],
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const makeSkillState = (input: {
  readonly envId: EnvironmentId;
  readonly nowIso: IsoDateTime;
  readonly skillId: SkillId;
  readonly name: string;
  readonly digest: string;
  readonly tagIds?: ReadonlyArray<TagId>;
  readonly cliExports?: SkillSyncedState["installations"][number]["cliExports"];
  readonly extraInstallations?: SkillSyncedState["installations"];
}): SkillSyncedState => {
  const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: input.envId };
  return {
    environmentId: input.envId,
    definitions: [
      {
        id: input.skillId,
        createdAt: input.nowIso,
        createdByEnvironmentId: input.envId,
        meta: {
          value: {
            name: input.name,
            description: `${input.name} description`,
            source: {
              kind: "local",
              sourceId: "local",
              locator: `/tmp/${input.name}`,
              requestedSkill: input.name,
            },
            policy: "manual",
          },
          clock,
        },
        desiredRelease: {
          value: {
            digest: input.digest,
            changeKind: "manual",
            updatedByEnvironmentId: input.envId,
          },
          clock,
        },
        propagation: { value: { mode: "local-only", originEnvironmentId: input.envId }, clock },
        scope: {
          value: {
            environments: { mode: "all" },
            tags:
              input.tagIds === undefined
                ? { mode: "all" }
                : { mode: "selected", ids: [...input.tagIds] },
          },
          clock,
        },
        deleted: { value: null, clock },
      },
    ],
    installations: [
      {
        skillId: input.skillId,
        environmentId: input.envId,
        installedDigest: input.digest,
        actualDigest: input.digest,
        availableUpstreamDigest: null,
        status: "installed",
        failureReason: null,
        failureDetail: null,
        localVersions: [input.digest],
        cliExports: input.cliExports ?? [],
        lastSyncedAt: input.nowIso,
      },
      ...(input.extraInstallations ?? []),
    ],
    releases: [
      {
        skillId: input.skillId,
        digest: input.digest,
        createdAt: input.nowIso,
        declaredName: input.name,
        description: `${input.name} description`,
        capabilities: {
          hasScripts: false,
          hasReferences: false,
          hasHooks: false,
          disableModelInvocation: false,
          userInvocable: true,
          nativeFeaturesRequired: [],
        },
        fileCount: 1,
        totalBytes: 64,
      },
    ],
  };
};

describe("EffectiveSkillResolver", () => {
  it.effect(
    "does not misclassify scope='user' skills under $HOME as project skills and filters symlinked skillsRoot entries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-home-" });
        const fakeHome = path.join(rootDir, "home");
        const realStateDir = path.join(rootDir, "real-state");
        const symlinkStateDir = path.join(rootDir, "link-state");
        const envId = EnvironmentId.make("env-local");
        const skillId = SkillId.make("review");
        const digest = "digest-review-v1";
        const versionDir = path.join(realStateDir, "skills", "versions", skillId, digest);
        const userExportDir = path.join(fakeHome, ".claude", "skills", "review");

        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.makeDirectory(userExportDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, "SKILL.md"), "---\nname: review\n---\n");
        yield* fs.writeFileString(path.join(userExportDir, "SKILL.md"), "---\nname: review\n---\n");
        yield* fs.symlink(realStateDir, symlinkStateDir);

        const realVersionSkillFile = yield* fs.realPath(path.join(versionDir, "SKILL.md"));
        const userExportSkillFile = path.join(userExportDir, "SKILL.md");

        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const syncedState = makeSkillState({
          envId,
          nowIso,
          skillId,
          name: "review",
          digest,
          cliExports: [
            {
              targetId: "claude-user",
              directory: path.join(fakeHome, ".claude", "skills"),
              entryName: "review",
              exportedDigest: digest,
              status: "exported",
            },
          ],
        });

        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: nowIso,
            models: [],
            slashCommands: [],
            skills: [
              // User-scoped export inside $HOME when threadCwd === $HOME must NOT shadow managed skill.
              {
                name: "review",
                path: userExportSkillFile,
                scope: "user",
                enabled: true,
              },
              // RealPath inside symlinked stateDir/skills must be filtered out as T3-managed, never project/native.
              {
                name: "mounted-managed-copy",
                path: realVersionSkillFile,
                scope: "project",
                enabled: true,
              },
            ],
          },
        ];

        const evaluated = yield* evaluateManagedSkillsForSession({
          environmentId: envId,
          providerInstanceId: claudeInstanceId,
          providerKind: ProviderDriverKind.make("claudeAgent"),
          thread: makeThread(ThreadId.make("thread:home-cwd"), now, {
            worktreePath: fakeHome,
          }),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot: { tags: [], repositoryTags: [] },
          stateDir: symlinkStateDir,
          isScratch: true,
          providers,
          fileSystem: fs,
          path,
        });

        assert.deepEqual(
          evaluated.previewPlan.enabledManaged.map((entry) => entry.skillId),
          [skillId],
        );
        assert.isFalse(
          evaluated.previewPlan.skills.some((entry) => entry.origin === "project"),
          "user-scoped $HOME skill and symlinked skillsRoot entry must not become project skills",
        );
        assert.isFalse(
          evaluated.previewPlan.skills.some(
            (entry) => entry.declaredName === "mounted-managed-copy",
          ),
        );
        assert.deepEqual(evaluated.previewPlan.claudeExportDedupeNames, ["review"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "filters installations by current environmentId, keeps activeLeasedVersions out of codexExtraRoots, and selects name vs exact-path Codex isolation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-codex-" });
        const exportDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-exports-" });
        const envLocal = EnvironmentId.make("env-local");
        const envRemote = EnvironmentId.make("env-remote");
        const dcimTagId = TagId.make("tag-dcim");
        const commonSkillId = SkillId.make("common-tool");
        const dcimSkillId = SkillId.make("dcim-ops");
        const v1 = "digest-v1";
        const v2 = "digest-v2";

        const commonV1Dir = path.join(stateDir, "skills", "versions", commonSkillId, v1);
        const commonV2Dir = path.join(stateDir, "skills", "versions", commonSkillId, v2);
        const dcimV1Dir = path.join(stateDir, "skills", "versions", dcimSkillId, v1);
        const localExportDir = path.join(exportDir, "local", ".agents", "skills", "common-tool");
        const remoteExportDir = path.join(exportDir, "remote", ".agents", "skills", "common-tool");

        for (const [dir, name] of [
          [commonV1Dir, "common-tool"],
          [commonV2Dir, "common-tool"],
          [dcimV1Dir, "dcim-ops"],
          [localExportDir, "common-tool"],
          [remoteExportDir, "common-tool"],
        ] as const) {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
        }

        const realCommonV1File = yield* fs.realPath(path.join(commonV1Dir, "SKILL.md"));
        const realCommonV2Dir = yield* fs.realPath(commonV2Dir);
        const realDcimV1Dir = yield* fs.realPath(dcimV1Dir);
        const realDcimV1File = yield* fs.realPath(path.join(dcimV1Dir, "SKILL.md"));
        const realLocalExportFile = yield* fs.realPath(path.join(localExportDir, "SKILL.md"));

        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const commonState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: commonSkillId,
          name: "common-tool",
          digest: v2,
          cliExports: [
            {
              targetId: "directory:shared",
              directory: path.join(exportDir, "local", ".agents", "skills"),
              entryName: "common-tool",
              exportedDigest: v2,
              status: "exported",
            },
          ],
          extraInstallations: [
            // Another environment's installation later in the array must NOT overwrite envLocal.
            {
              skillId: commonSkillId,
              environmentId: envRemote,
              installedDigest: v1,
              actualDigest: v1,
              availableUpstreamDigest: null,
              status: "installed",
              failureReason: null,
              failureDetail: null,
              localVersions: [v1],
              cliExports: [
                {
                  targetId: "directory:shared",
                  directory: path.join(exportDir, "remote", ".agents", "skills"),
                  entryName: "common-tool",
                  exportedDigest: v1,
                  status: "exported",
                },
              ],
              lastSyncedAt: nowIso,
            },
          ],
        });
        const dcimState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: dcimSkillId,
          name: "dcim-ops",
          digest: v1,
          tagIds: [dcimTagId],
        });
        const syncedState: SkillSyncedState = {
          environmentId: envLocal,
          definitions: [...commonState.definitions, ...dcimState.definitions],
          installations: [...commonState.installations, ...dcimState.installations],
          releases: [...commonState.releases, ...dcimState.releases],
        };
        const tagSnapshot: TagRegistrySnapshot = {
          tags: [
            {
              id: dcimTagId,
              name: "dcim",
              normalizedName: "dcim",
              color: "blue",
              sortOrder: 0,
              pinnedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              updatedByEnvironmentId: envLocal,
              deletedAt: null,
              mergedIntoTagId: null,
            },
          ],
          repositoryTags: [],
        };

        const codexInstanceId = ProviderInstanceId.make("codex");

        // 1. Untagged thread with no conflicting project skill:
        //    - Uses envLocal installation (v2) and only envLocal cliExport; ignores envRemote.
        //    - Does NOT copy activeLeasedVersions (`common-tool/digest-v1`) into codexExtraRoots.
        //    - Disables unenabled `dcim-ops` by name (`codexDisabledNames`) and masks old `common-tool/v1` + local export by path.
        const noConflict = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: codexInstanceId,
          providerKind: ProviderDriverKind.make("codex"),
          thread: makeThread(ThreadId.make("thread:no-conflict"), now),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: true,
          activeLeasedVersions: new Set([`${commonSkillId}/${v1}`]),
          fileSystem: fs,
          path,
        });

        assert.deepEqual(
          noConflict.previewPlan.codexExtraRoots,
          [realCommonV2Dir, realDcimV1Dir].toSorted(),
        );
        assert.deepEqual(noConflict.previewPlan.codexDisabledNames, ["dcim-ops"]);
        assert.deepEqual(
          noConflict.previewPlan.codexDisabledPaths,
          [realCommonV1File, realLocalExportFile].toSorted(),
        );

        // 2. Untagged thread WITH an enabled project skill named `dcim-ops`:
        //    - Cannot disable `dcim-ops` by name; must isolate managed `dcim-ops` via exact path in `codexDisabledPaths`.
        const withConflict = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: codexInstanceId,
          providerKind: ProviderDriverKind.make("codex"),
          thread: makeThread(ThreadId.make("thread:project-conflict"), now, {
            worktreePath: "/repo/dcim-project",
          }),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: false,
          providers: [
            {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: nowIso,
              models: [],
              slashCommands: [],
              skills: [
                {
                  name: "dcim-ops",
                  path: "/repo/dcim-project/.agents/skills/dcim-ops/SKILL.md",
                  scope: "project",
                  enabled: true,
                },
              ],
            },
          ],
          fileSystem: fs,
          path,
        });

        assert.isUndefined(withConflict.previewPlan.codexDisabledNames);
        assert.deepEqual(
          withConflict.previewPlan.codexDisabledPaths,
          [realDcimV1File, realLocalExportFile].toSorted(),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
