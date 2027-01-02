import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
  SkillManagerError,
  type SkillSyncedState,
  TagId,
  type TagRegistrySnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import {
  evaluateManagedSkillsForSession,
  leaseManagedSkillsPlan,
} from "./EffectiveSkillResolver.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";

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

        assert.deepEqual(noConflict.previewPlan.codexExtraRoots, [realCommonV2Dir]);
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

  it.effect(
    "masks active legacy skill.bindings for both Claude skillOverrides and Codex disabled paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-legacy-bind-" });
        const stateDir = path.join(rootDir, "state");
        const fakeHome = path.join(rootDir, "home");
        const envLocal = EnvironmentId.make("env-local");
        const skillId = SkillId.make("legacy-review");
        const digest = "digest-legacy-v1";
        const versionDir = path.join(stateDir, "skills", "versions", skillId, digest);
        const workingDir = path.join(stateDir, "skills", "working", skillId, "work-1");
        const claudeSkillsDir = path.join(fakeHome, ".claude", "skills");
        const codexSkillsDir = path.join(fakeHome, ".agents", "skills");

        for (const dir of [versionDir, workingDir, claudeSkillsDir, codexSkillsDir]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        yield* fs.writeFileString(
          path.join(versionDir, "SKILL.md"),
          "---\nname: legacy-review\n---\n",
        );
        yield* fs.writeFileString(
          path.join(workingDir, "SKILL.md"),
          "---\nname: legacy-review\n---\n",
        );
        yield* fs.symlink(workingDir, path.join(claudeSkillsDir, "legacy-review"));
        yield* fs.symlink(workingDir, path.join(codexSkillsDir, "legacy-review"));

        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const syncedState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId,
          name: "legacy-review",
          digest,
          cliExports: [],
        });

        const claudeEval = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerKind: ProviderDriverKind.make("claudeAgent"),
          thread: makeThread(ThreadId.make("thread:legacy-claude"), now),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot: { tags: [], repositoryTags: [] },
          stateDir,
          isScratch: true,
          legacyBindings: [
            {
              skillId,
              targetId: "claude-user",
              directory: claudeSkillsDir,
              entryName: "legacy-review",
            },
          ],
          fileSystem: fs,
          path,
        });
        assert.deepEqual(claudeEval.previewPlan.claudeExportDedupeNames, ["legacy-review"]);

        const codexEval = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: makeThread(ThreadId.make("thread:legacy-codex"), now),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot: { tags: [], repositoryTags: [] },
          stateDir,
          isScratch: true,
          legacyBindings: [
            {
              skillId,
              targetId: "directory:shared",
              directory: codexSkillsDir,
              entryName: "legacy-review",
            },
          ],
          fileSystem: fs,
          path,
        });
        const realWorkingSkill = yield* fs.realPath(path.join(workingDir, "SKILL.md"));
        const realCodexSymlinkSkill = path.join(
          yield* fs.realPath(codexSkillsDir),
          "legacy-review",
          "SKILL.md",
        );
        assert.includeMembers(
          [...(codexEval.previewPlan.codexDisabledPaths ?? [])],
          [realWorkingSkill, realCodexSymlinkSkill],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates corrupted single entries in leaseManagedSkillsPlan and strips codexExtraRoots when lease fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-lease-m5-" });
        const envLocal = EnvironmentId.make("env-local");
        const healthyId = SkillId.make("healthy-skill");
        const corruptId = SkillId.make("corrupt-skill");
        const healthyDigest = "digest-healthy-1";
        const corruptDigest = "digest-corrupt-1";

        const healthyDir = path.join(baseDir, "skills", "versions", healthyId, healthyDigest);
        const corruptDir = path.join(baseDir, "skills", "versions", corruptId, corruptDigest);
        yield* fs.makeDirectory(healthyDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(healthyDir, "SKILL.md"),
          "---\nname: healthy-skill\n---\n",
        );
        // Corrupted entry: directory exists on disk but SKILL.md is missing.
        yield* fs.makeDirectory(corruptDir, { recursive: true });
        const realHealthyDir = yield* fs.realPath(healthyDir);

        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const stateHealthy = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: healthyId,
          name: "healthy-skill",
          digest: healthyDigest,
        });
        const stateCorrupt = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: corruptId,
          name: "corrupt-skill",
          digest: corruptDigest,
        });
        const syncedState: SkillSyncedState = {
          environmentId: envLocal,
          definitions: [...stateHealthy.definitions, ...stateCorrupt.definitions],
          installations: [...stateHealthy.installations, ...stateCorrupt.installations],
          releases: [...stateHealthy.releases, ...stateCorrupt.releases],
        };

        const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
          Effect.provide(
            SkillProjectionRegistry.layer.pipe(
              Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );

        // 1. Claude & Pi: corrupt entry is skipped and excluded from enabledManaged while healthy entry is leased.
        const claudeEvaluated = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerKind: ProviderDriverKind.make("claudeAgent"),
          thread: makeThread(ThreadId.make("thread:m5-claudeAgent"), now),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot: { tags: [], repositoryTags: [] },
          stateDir: baseDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        const claudePlan = yield* leaseManagedSkillsPlan(claudeEvaluated, projectionRegistry);
        assert.deepEqual(
          claudePlan.enabledManaged.map((entry) => entry.skillId),
          [healthyId],
        );
        assert.isDefined(claudePlan.claudePluginDir);
        assert.isTrue(
          yield* fs.exists(path.join(claudePlan.claudePluginDir!, "skills", "healthy-skill")),
        );
        assert.isFalse(
          yield* fs.exists(path.join(claudePlan.claudePluginDir!, "skills", "corrupt-skill")),
        );

        const piPlan = yield* leaseManagedSkillsPlan(
          { ...claudeEvaluated, providerKind: "pi" },
          projectionRegistry,
        );
        assert.deepEqual(
          piPlan.enabledManaged.map((entry) => entry.skillId),
          [healthyId],
        );
        assert.isDefined(piPlan.piProjectionDir);
        assert.isTrue(yield* fs.exists(path.join(piPlan.piProjectionDir!, "healthy-skill")));
        assert.isFalse(yield* fs.exists(path.join(piPlan.piProjectionDir!, "corrupt-skill")));

        // 2. Codex: healthy entry is leased into codexExtraRoots; corrupt entry is dropped.
        const codexEval = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: makeThread(ThreadId.make("thread:m5-codex"), now),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot: { tags: [], repositoryTags: [] },
          stateDir: baseDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        const codexPlan = yield* leaseManagedSkillsPlan(codexEval, projectionRegistry);
        assert.deepEqual(codexPlan.codexExtraRoots, [realHealthyDir]);
        assert.deepEqual(
          codexPlan.enabledManaged.map((entry) => entry.skillId),
          [healthyId],
        );

        // 3. Total lease failure for Codex MUST strip codexExtraRoots to [] (never mount unleased dirs).
        const failingRegistry: SkillProjectionRegistry.SkillProjectionRegistry["Service"] = {
          ...projectionRegistry,
          leaseCodexVersionRoots: () =>
            Effect.fail(new SkillManagerError({ operation: "projection", reason: "io" })),
        };
        const codexFallback = yield* leaseManagedSkillsPlan(codexEval, failingRegistry);
        assert.deepEqual(codexFallback.codexExtraRoots, []);
        assert.isUndefined(codexFallback.claudePluginDir);
        assert.isUndefined(codexFallback.piProjectionDir);
        assert.deepEqual(codexFallback.enabledManaged, []);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "skips installed-root probes for unchallenged disabled Codex skills and memoizes shared export probes per call",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-codex-probes-" });
        const exportDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-resolver-codex-exports-",
        });
        const envLocal = EnvironmentId.make("env-local");
        const disabledTagId = TagId.make("tag-disabled");
        const enabledAId = SkillId.make("enabled-a");
        const enabledBId = SkillId.make("enabled-b");
        const quietDisabledId = SkillId.make("quiet-disabled");
        const digest = "digest-v1";
        const sharedCodexExportDir = path.join(exportDir, ".agents", "skills");
        const enabledADir = path.join(stateDir, "skills", "versions", enabledAId, digest);
        const enabledBDir = path.join(stateDir, "skills", "versions", enabledBId, digest);
        const quietDisabledDir = path.join(stateDir, "skills", "versions", quietDisabledId, digest);

        for (const dir of [
          enabledADir,
          enabledBDir,
          quietDisabledDir,
          path.join(sharedCodexExportDir, "enabled-a"),
          path.join(sharedCodexExportDir, "enabled-b"),
        ]) {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(path.join(dir, "SKILL.md"), "---\nname: probe\n---\n");
        }

        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const enabledAState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: enabledAId,
          name: "enabled-a",
          digest,
          cliExports: [
            {
              targetId: "directory:shared",
              directory: sharedCodexExportDir,
              entryName: "enabled-a",
              exportedDigest: digest,
              status: "exported",
            },
          ],
        });
        const enabledBState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: enabledBId,
          name: "enabled-b",
          digest,
          cliExports: [
            {
              targetId: "directory:shared",
              directory: sharedCodexExportDir,
              entryName: "enabled-b",
              exportedDigest: digest,
              status: "exported",
            },
          ],
        });
        const quietDisabledState = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: quietDisabledId,
          name: "quiet-disabled",
          digest,
          tagIds: [disabledTagId],
        });
        const syncedState: SkillSyncedState = {
          environmentId: envLocal,
          definitions: [
            ...enabledAState.definitions,
            ...enabledBState.definitions,
            ...quietDisabledState.definitions,
          ],
          installations: [
            ...enabledAState.installations,
            ...enabledBState.installations,
            ...quietDisabledState.installations,
          ],
          releases: [
            ...enabledAState.releases,
            ...enabledBState.releases,
            ...quietDisabledState.releases,
          ],
        };
        const tagSnapshot: TagRegistrySnapshot = {
          tags: [
            {
              id: disabledTagId,
              name: "disabled",
              normalizedName: "disabled",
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

        const existsCalls = yield* Ref.make<Array<string>>([]);
        const realPathCalls = yield* Ref.make<Array<string>>([]);
        const countingFs: FileSystem.FileSystem = {
          ...fs,
          exists: (filePath) =>
            Ref.updateAndGet(existsCalls, (calls) => [...calls, filePath]).pipe(
              Effect.andThen(fs.exists(filePath)),
            ),
          realPath: (filePath) =>
            Ref.updateAndGet(realPathCalls, (calls) => [...calls, filePath]).pipe(
              Effect.andThen(fs.realPath(filePath)),
            ),
        };
        const evaluate = () =>
          evaluateManagedSkillsForSession({
            environmentId: envLocal,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerKind: ProviderDriverKind.make("codex"),
            thread: makeThread(ThreadId.make("thread:codex-probes"), now),
            settings: DEFAULT_SERVER_SETTINGS,
            syncedState,
            tagSnapshot,
            stateDir,
            isScratch: true,
            fileSystem: countingFs,
            path,
          });

        const evaluated = yield* evaluate();
        const realEnabledADir = yield* fs.realPath(enabledADir);
        const realEnabledBDir = yield* fs.realPath(enabledBDir);
        const realSharedExportDir = yield* fs.realPath(sharedCodexExportDir);
        assert.deepEqual(
          evaluated.previewPlan.codexExtraRoots,
          [realEnabledADir, realEnabledBDir].toSorted(),
        );
        assert.deepEqual(evaluated.previewPlan.codexDisabledNames, ["quiet-disabled"]);
        assert.deepEqual(
          evaluated.previewPlan.codexDisabledPaths,
          [
            path.join(realSharedExportDir, "enabled-a", "SKILL.md"),
            path.join(realSharedExportDir, "enabled-b", "SKILL.md"),
          ].toSorted(),
        );

        const existed = yield* Ref.get(existsCalls);
        const realPaths = yield* Ref.get(realPathCalls);
        assert.isFalse(
          existed.includes(path.join(quietDisabledDir, "SKILL.md")),
          "disabled skill without a name conflict must not probe its installed SKILL.md",
        );
        assert.isFalse(
          realPaths.includes(quietDisabledDir),
          "disabled skill without a name conflict must not resolve its installed version directory",
        );
        assert.equal(
          realPaths.filter((probe) => probe === sharedCodexExportDir).length,
          1,
          "shared cliExport directory must be realpath-resolved once per evaluation",
        );

        // The memoization is scoped to one evaluation: disk changes stay visible on the next call.
        yield* fs.remove(path.join(enabledADir, "SKILL.md"));
        yield* Ref.set(realPathCalls, []);
        const reevaluated = yield* evaluate();
        assert.deepEqual(reevaluated.previewPlan.codexExtraRoots, [realEnabledBDir]);
        assert.equal(
          (yield* Ref.get(realPathCalls)).filter((probe) => probe === sharedCodexExportDir).length,
          1,
        );

        // Agent allowlist: [] disables all managed skills and changes warmKey.
        const emptyAllowlistEval = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: {
            ...makeThread(ThreadId.make("thread:codex-agent-empty"), now),
            agent: {
              ref: { ownerEnvironmentId: envLocal, agentId: "empty-agent" as never },
              revision: "rev-empty",
              name: "Empty",
              skills: { mode: "allowlist", include: [] },
            },
          },
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        assert.deepEqual(emptyAllowlistEval.previewPlan.enabledManaged, []);
        assert.deepEqual(emptyAllowlistEval.previewPlan.codexExtraRoots ?? [], []);
        assert.notEqual(emptyAllowlistEval.warmKey, evaluated.warmKey);

        // Agent allowlist matching by skillId keeps only that skill enabled.
        const singleSkillEval = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: {
            ...makeThread(ThreadId.make("thread:codex-agent-single"), now),
            agent: {
              ref: { ownerEnvironmentId: envLocal, agentId: "single-agent" as never },
              revision: "rev-single",
              name: "Single",
              skills: { mode: "allowlist", include: ["enabled-a"] },
            },
          },
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        assert.deepEqual(
          singleSkillEval.previewPlan.enabledManaged.map((skill) => skill.declaredName),
          ["enabled-a"],
        );
        assert.notEqual(singleSkillEval.warmKey, emptyAllowlistEval.warmKey);

        // When thread.agent.skills is set, threadToolOverrides must NOT re-enable skills disabled
        // at environment or project level (strict threadResolved ∩ projectPermitted ∩ agentPermitted).
        const projectId = ProjectId.make("project:resolver-test");
        const lockedSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          disabledManagedSkillIds: [enabledAId],
          projectSettingsOverrides: {
            [projectId]: {
              disabledSkills: { "enabled-b": true },
            },
          },
        };
        const threadWithOverrides = makeThread(ThreadId.make("thread:locked-overrides"), now, {
          toolOverrides: {
            managedSkillIds: { [enabledAId]: true },
            skills: { "enabled-a": true, "enabled-b": true },
          },
        });
        const withoutAgent = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: threadWithOverrides,
          settings: lockedSettings,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        // Without agent scope, legacy threadToolOverrides precedence remains unchanged.
        assert.deepEqual(
          withoutAgent.previewPlan.enabledManaged.map((skill) => skill.declaredName).toSorted(),
          ["enabled-a", "enabled-b"],
        );

        const withAgentInherit = yield* evaluateManagedSkillsForSession({
          environmentId: envLocal,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: {
            ...threadWithOverrides,
            agent: {
              ref: { ownerEnvironmentId: envLocal, agentId: "inherit-agent" as never },
              revision: "rev-inherit",
              name: "Inherit",
              skills: { mode: "inherit" },
            },
          },
          settings: lockedSettings,
          syncedState,
          tagSnapshot,
          stateDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        assert.deepEqual(withAgentInherit.previewPlan.enabledManaged, []);
        const disabledA = withAgentInherit.previewPlan.skills.find(
          (skill) => skill.skillId === enabledAId,
        );
        const disabledB = withAgentInherit.previewPlan.skills.find(
          (skill) => skill.skillId === enabledBId,
        );
        assert.equal(disabledA?.disabledReason, "disabled-by-environment");
        assert.equal(disabledB?.disabledReason, "disabled-by-project");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "populates nativeIndexedSkillIds for Antigravity only when cliExports, private profile sync, and live provider snapshot all match",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resolver-ag-native-" });
        const exportRoot = path.join(baseDir, "home", ".gemini", "config", "skills");
        const profileRoot = path.join(baseDir, "profile", "config", "skills");
        const otherRoot = path.join(baseDir, "other", "skills");
        yield* fs.makeDirectory(path.join(exportRoot, "review"), { recursive: true });
        yield* fs.makeDirectory(path.join(profileRoot, "review"), { recursive: true });
        yield* fs.makeDirectory(path.join(otherRoot, "review"), { recursive: true });
        const profileSkillPath = path.join(profileRoot, "review", "SKILL.md");
        const otherSkillPath = path.join(otherRoot, "review", "SKILL.md");
        yield* fs.writeFileString(profileSkillPath, "---\nname: review\n---\n");
        yield* fs.writeFileString(otherSkillPath, "---\nname: review\n---\n");

        const envLocal = EnvironmentId.make("env:local");
        const agInstanceId = ProviderInstanceId.make("antigravity");
        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const syncedId = SkillId.make("sk-ag-synced");
        const unexportedId = SkillId.make("sk-ag-unexported");
        const digestV1 = "digest-ag-v1";
        const stateSynced = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: syncedId,
          name: "review",
          digest: digestV1,
          cliExports: [
            {
              targetId: "antigravity",
              directory: exportRoot,
              entryName: "review",
              exportedDigest: digestV1,
              status: "exported",
            },
          ],
        });
        const stateUnexported = makeSkillState({
          envId: envLocal,
          nowIso,
          skillId: unexportedId,
          name: "local-only",
          digest: "digest-local-only",
          cliExports: [],
        });
        const syncedState: SkillSyncedState = {
          environmentId: envLocal,
          definitions: [...stateSynced.definitions, ...stateUnexported.definitions],
          installations: [...stateSynced.installations, ...stateUnexported.installations],
          releases: [...stateSynced.releases, ...stateUnexported.releases],
        };
        const makeAgProvider = (
          skills: ServerProvider["skills"],
          workspaceSnapshots?: ServerProvider["workspaceSnapshots"],
        ): ReadonlyArray<ServerProvider> => [
          {
            instanceId: agInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            version: "1.5.30",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: nowIso,
            models: [],
            slashCommands: [],
            skills,
            ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
          },
        ];
        const validSyncedEntry = {
          entries: [
            {
              sourceRoot: exportRoot,
              destinationRoot: profileRoot,
              entryName: "review",
              packageDigest: digestV1,
            },
          ],
          userSkills: [{ name: "review", path: profileSkillPath, scope: "user", enabled: true }],
        };
        const threadCwd = path.join(baseDir, "bot-workspace");
        const evaluate = (input: {
          readonly providers?: ReadonlyArray<ServerProvider>;
          readonly providerSyncedSkills?: {
            readonly entries: ReadonlyArray<{
              readonly sourceRoot: string;
              readonly destinationRoot: string;
              readonly entryName: string;
              readonly packageDigest: string;
            }>;
            readonly userSkills: ServerProvider["skills"];
          };
        }) =>
          evaluateManagedSkillsForSession({
            environmentId: envLocal,
            providerInstanceId: agInstanceId,
            providerKind: ProviderDriverKind.make("antigravity"),
            thread: makeThread(ThreadId.make("thread:ag-native"), now, {
              worktreePath: threadCwd,
            }),
            settings: DEFAULT_SERVER_SETTINGS,
            syncedState,
            tagSnapshot: { tags: [], repositoryTags: [] },
            stateDir: baseDir,
            isScratch: true,
            providers: input.providers,
            providerSyncedSkills: input.providerSyncedSkills,
            fileSystem: fs,
            path,
          });

        // 1. All three proofs present -> synced skill omitted from index while mcpFallbackSkills stays full.
        const fullMatch = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: profileSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: validSyncedEntry,
        });
        assert.deepEqual(fullMatch.previewPlan.nativeIndexedSkillIds, [syncedId]);
        assert.deepEqual(
          fullMatch.previewPlan.mcpFallbackSkills.map((skill) => skill.skillId).toSorted(),
          [syncedId, unexportedId],
        );

        // 1b. Unscanned pending workspaceSnapshot placeholder (skills: [], slashCommandsPending: true) must fall back to top-level provider.skills.
        const pendingWorkspacePlaceholder = yield* evaluate({
          providers: makeAgProvider(
            [{ name: "review", path: profileSkillPath, scope: "user", enabled: true }],
            [
              {
                cwd: threadCwd,
                checkedAt: nowIso,
                slashCommands: [],
                skills: [],
                slashCommandsPending: true,
              },
            ],
          ),
          providerSyncedSkills: validSyncedEntry,
        });
        assert.deepEqual(pendingWorkspacePlaceholder.previewPlan.nativeIndexedSkillIds, [syncedId]);

        // 2. Cold-start empty native snapshot -> retain full index.
        const coldStart = yield* evaluate({
          providers: makeAgProvider([]),
          providerSyncedSkills: validSyncedEntry,
        });
        assert.isUndefined(coldStart.previewPlan.nativeIndexedSkillIds);

        // 3. Stale or missing private profile sync, or same-batch userInvocationOnly flip while provider snapshot lags -> retain full index.
        const staleSync = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: profileSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: {
            ...validSyncedEntry,
            entries: [{ ...validSyncedEntry.entries[0]!, packageDigest: "digest-older" }],
          },
        });
        assert.isUndefined(staleSync.previewPlan.nativeIndexedSkillIds);

        const missingSync = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: profileSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: { entries: [], userSkills: [] },
        });
        assert.isUndefined(missingSync.previewPlan.nativeIndexedSkillIds);

        const crossBatchUserOnly = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: profileSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: {
            ...validSyncedEntry,
            userSkills: [
              {
                name: "review",
                path: profileSkillPath,
                scope: "user",
                enabled: true,
                userInvocationOnly: true,
              },
            ],
          },
        });
        assert.isUndefined(crossBatchUserOnly.previewPlan.nativeIndexedSkillIds);

        // 4. Native snapshot skill from a different directory -> retain full index.
        const wrongPath = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: otherSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: validSyncedEntry,
        });
        assert.isUndefined(wrongPath.previewPlan.nativeIndexedSkillIds);

        // 5. Internal symlink inside the synced destination escaping to another directory -> raw path must NOT bypass canonical check.
        const escapedSymlink = yield* Effect.gen(function* () {
          yield* fs.remove(profileSkillPath);
          yield* fs.symlink(otherSkillPath, profileSkillPath);
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (escapedSymlink) {
          const symlinkBypass = yield* evaluate({
            providers: makeAgProvider([
              { name: "review", path: profileSkillPath, scope: "user", enabled: true },
            ]),
            providerSyncedSkills: validSyncedEntry,
          });
          assert.isUndefined(symlinkBypass.previewPlan.nativeIndexedSkillIds);

          // 6. Dangling symlink inside the synced destination -> strict realPath fails closed.
          yield* fs.remove(profileSkillPath);
          yield* fs.symlink(path.join(baseDir, "does-not-exist", "SKILL.md"), profileSkillPath);
          const danglingSymlink = yield* evaluate({
            providers: makeAgProvider([
              { name: "review", path: profileSkillPath, scope: "user", enabled: true },
            ]),
            providerSyncedSkills: validSyncedEntry,
          });
          assert.isUndefined(danglingSymlink.previewPlan.nativeIndexedSkillIds);
        }

        // 7. Deleted target SKILL.md after sync -> strict realPath fails closed instead of falling back to dirname+basename.
        yield* fs.remove(profileSkillPath, { force: true });
        const deletedSkillFile = yield* evaluate({
          providers: makeAgProvider([
            { name: "review", path: profileSkillPath, scope: "user", enabled: true },
          ]),
          providerSyncedSkills: validSyncedEntry,
        });
        assert.isUndefined(deletedSkillFile.previewPlan.nativeIndexedSkillIds);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
