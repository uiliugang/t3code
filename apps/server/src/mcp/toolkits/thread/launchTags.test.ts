import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ProjectIconColor,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
  WorkspaceRootId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "../project/handlers.ts";
import { ProjectToolkit } from "../project/tools.ts";

const envId = EnvironmentId.make("env-launch-tags-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus",
};

const makeHarness = (options?: {
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly repoIdentities?: ReadonlyMap<string, string>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempBase = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-tags-" });
    const repoAPath = path.join(tempBase, "repos", "alpha");
    const repoBPath = path.join(tempBase, "repos", "beta");
    const repoDupAPath = path.join(tempBase, "repos", "dup-a");
    const repoDupBPath = path.join(tempBase, "repos", "dup-b");
    yield* Effect.forEach(
      [repoAPath, repoBPath, repoDupAPath, repoDupBPath],
      (dir) => fs.makeDirectory(dir, { recursive: true }),
      { discard: true },
    );

    const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-launch-tags-state-",
      name: "mcp-launch-tags",
      baseDir: path.join(tempBase, "data"),
      environmentDescriptor: {
        environmentId: envId,
        label: "Launch Tags Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      },
      settings: {
        defaultThreadEnvMode: "local",
      },
    });

    const identities =
      options?.repoIdentities ??
      new Map<string, string>([
        [repoAPath, "github.com/uiliugang/alpha"],
        [repoBPath, "github.com/uiliugang/beta"],
        [repoDupAPath, "github.com/uiliugang/service"],
        [repoDupBPath, "github.com/uiliugang/service"],
      ]);

    const layerResolver = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (cwd: string) => {
        const canonicalKey = identities.get(path.resolve(cwd));
        if (canonicalKey === undefined) return Effect.succeed(null);
        return Effect.succeed({
          provider: "github",
          canonicalKey,
          displayName: canonicalKey,
          remoteUrl: `https://${canonicalKey}.git`,
          origin: {
            canonicalKey,
            remoteUrl: `https://${canonicalKey}.git`,
          },
          hasLocalOrigin: true,
        });
      },
    } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]);

    const layerInvocation = Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: envId,
      requestNamespace: "client:launch-tags-session",
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
      thread:
        options?.callerThread === undefined
          ? undefined
          : {
              threadId: options.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: options.callerThread.modelSelection.instanceId,
            },
      client:
        options?.callerThread === undefined
          ? {
              sessionId: "launch-tags-session",
              label: "Test Client",
              access: "full-access",
              linked: false,
            }
          : undefined,
    } as unknown as McpInvocationContext.McpInvocationContext["Service"]);

    const layerWrappedThreads =
      options?.callerThread === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.map(ThreadManagement.ThreadManagementService, (real) =>
              ThreadManagement.ThreadManagementService.of({
                ...real,
                getThreadShell: (threadId) =>
                  threadId === options.callerThread!.id
                    ? Effect.succeed(options.callerThread!)
                    : real.getThreadShell(threadId),
              }),
            ),
          ).pipe(Layer.provide(layerBase));

    const layerDeps = Layer.mergeAll(layerInvocation, layerResolver, layerWrappedThreads).pipe(
      Layer.provideMerge(layerBase),
    );
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provideMerge(layerDeps)),
    );

    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const projects = yield* Project.ProjectService.pipe(Effect.provideContext(built));
    const threads = yield* ThreadManagement.ThreadManagementService.pipe(
      Effect.provideContext(built),
    );
    const tags = yield* TagService.TagService.pipe(Effect.provideContext(built));

    const projectA = yield* projects.create({
      commandId: CommandId.make("seed-proj-a"),
      projectId: ProjectId.make("proj-alpha"),
      title: TrimmedNonEmptyString.make("alpha"),
      workspaceRoot: repoAPath,
    });
    const projectB = yield* projects.create({
      commandId: CommandId.make("seed-proj-b"),
      projectId: ProjectId.make("proj-beta"),
      title: TrimmedNonEmptyString.make("beta"),
      workspaceRoot: repoBPath,
    });
    if (options?.callerThread !== undefined) {
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("seed-caller-thread"),
        threadId: options.callerThread.id,
        projectId: options.callerThread.projectId,
        title: "Caller repo thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    const callLaunch = (params: Parameters<typeof toolkit.handle<"t3_thread_launch">>[1]) =>
      toolkit.handle("t3_thread_launch", params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((items) => items[items.length - 1]!),
        Effect.provideContext(built),
      );

    return {
      projects,
      threads,
      tags,
      projectA,
      projectB,
      repoAPath,
      repoBPath,
      repoDupAPath,
      repoDupBPath,
      callLaunch,
    };
  });

describe("t3_thread_launch Repo Tag and peerless multi-repo extensions", () => {
  it.effect(
    "launches a scratch thread with tagId + scratch:true and persists manual scratchTags",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { tags, threads, callLaunch } = yield* makeHarness();
          const tag = yield* tags.create({
            name: TagName.make("T3code"),
            color: ProjectIconColor.make("blue"),
          });

          const outcome = yield* callLaunch({
            environmentId: null,
            scratch: true,
            tagId: tag.id,
            title: TrimmedNonEmptyString.make("Scratch research"),
            modelSelection,
          });
          assert.isFalse(outcome.isFailure, JSON.stringify(outcome.result));
          const launched = outcome.result as {
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
          };

          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.thread.scratchTags?.source, "manual");
          assert.deepEqual(projection.thread.scratchTags?.tagIds, [tag.id]);

          // Verify late auto-classification cannot overwrite manual tagId.
          yield* threads.dispatch({
            type: "thread.setScratchTags",
            commandId: CommandId.make("auto-attempt-after-launch"),
            threadId: launched.threadId,
            tagIds: [],
            source: "auto",
          });
          const afterAuto = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(afterAuto.thread.scratchTags?.source, "manual");
          assert.deepEqual(afterAuto.thread.scratchTags?.tagIds, [tag.id]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats tagId without any repository target as a scratch launch even inside a repo thread",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const caller: OrchestrationV2ThreadShell = {
            ...liveThreadShell(ThreadId.make("caller-repo-thread"), {
              activeRunId: RunId.make("run-caller-active"),
              runtimeMode: "full-access",
            }),
            projectId: ProjectId.make("proj-alpha"),
            modelSelection,
            providerInstanceId: modelSelection.instanceId,
          };
          const { tags, threads, projectA, callLaunch } = yield* makeHarness({
            callerThread: caller,
          });
          const tag = yield* tags.create({
            name: TagName.make("北斗"),
            color: ProjectIconColor.make("emerald"),
          });

          const outcome = yield* callLaunch({
            environmentId: null,
            tagId: tag.id,
            title: TrimmedNonEmptyString.make("Implicit scratch"),
            modelSelection,
          });
          assert.isFalse(outcome.isFailure, JSON.stringify(outcome.result));
          const launched = outcome.result as {
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
          };
          assert.notEqual(launched.projectId, projectA.id);

          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.thread.scratchTags?.source, "manual");
          assert.deepEqual(projection.thread.scratchTags?.tagIds, [tag.id]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects invalid and deleted tagId without launching a thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tags, threads, callLaunch } = yield* makeHarness();

        const missingOutcome = yield* callLaunch({
          environmentId: null,
          scratch: true,
          tagId: TagId.make("tag-does-not-exist"),
          title: TrimmedNonEmptyString.make("Should fail"),
          modelSelection,
          clientRequestId: TrimmedNonEmptyString.make("req-missing-tag"),
        });
        assert.isTrue(missingOutcome.isFailure);
        assert.include(JSON.stringify(missingOutcome.result), "invalid_request");

        const created = yield* tags.create({
          name: TagName.make("ToDelete"),
          color: ProjectIconColor.make("rose"),
        });
        yield* tags.delete({ id: created.id });

        const deletedOutcome = yield* callLaunch({
          environmentId: null,
          scratch: true,
          tagId: created.id,
          title: TrimmedNonEmptyString.make("Should fail deleted"),
          modelSelection,
          clientRequestId: TrimmedNonEmptyString.make("req-deleted-tag"),
        });
        assert.isTrue(deletedOutcome.isFailure);
        assert.include(JSON.stringify(deletedOutcome.result), "invalid_request");

        const shell = yield* threads.listActiveShellIndex();
        assert.equal(shell.length, 0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("redirects merged legacy tagId to the winning canonical tagId", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tags, threads, callLaunch } = yield* makeHarness();
        const winner = yield* tags.create({
          id: TagId.make("tag-winner"),
          name: TagName.make("Bank"),
          color: ProjectIconColor.make("amber"),
          updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        });
        const loserId = TagId.make("tag-loser");
        yield* tags.applyRemoteSync({
          tags: [
            {
              id: loserId,
              name: TagName.make("Bank"),
              normalizedName: "bank",
              color: ProjectIconColor.make("amber"),
              sortOrder: 1,
              pinnedAt: null,
              createdAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
              updatedByEnvironmentId: EnvironmentId.make("env-remote"),
              deletedAt: null,
              mergedIntoTagId: null,
            },
          ],
          repositoryTags: [],
        });

        const outcome = yield* callLaunch({
          environmentId: null,
          scratch: true,
          tagId: loserId,
          title: TrimmedNonEmptyString.make("Merged tag launch"),
          modelSelection,
        });
        assert.isFalse(outcome.isFailure, JSON.stringify(outcome.result));
        const launched = outcome.result as { readonly threadId: ThreadId };

        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.scratchTags?.source, "manual");
        assert.deepEqual(projection.thread.scratchTags?.tagIds, [winner.id]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "launches peerless multi-repo session from repositoryKeys, reuses on reversed order, and does not write scratchTags even when tagId is passed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { projects, threads, tags, callLaunch } = yield* makeHarness();
          const tag = yield* tags.create({
            name: TagName.make("IgnoredTag"),
            color: ProjectIconColor.make("cyan"),
          });

          const firstOutcome = yield* callLaunch({
            environmentId: null,
            repositoryKeys: [
              TrimmedNonEmptyString.make("github.com/uiliugang/beta"),
              TrimmedNonEmptyString.make("github.com/uiliugang/alpha"),
            ],
            tagId: tag.id,
            title: TrimmedNonEmptyString.make("Multi repo launch"),
            modelSelection,
          });
          assert.isFalse(firstOutcome.isFailure, JSON.stringify(firstOutcome.result));
          const first = firstOutcome.result as {
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
          };

          const createdProjectOpt = yield* projects.getById(first.projectId);
          assert.isTrue(Option.isSome(createdProjectOpt));
          const createdProject = Option.getOrThrow(createdProjectOpt);
          assert.equal(createdProject.workspaceConfig?.roots.length, 2);
          assert.isUndefined(createdProject.workspaceConfig?.primaryRootId);
          assert.isTrue(createdProject.workspaceConfig?.roots.every((r) => r.defaultSelected));

          const firstProjection = yield* threads.getThreadProjection(first.threadId);
          assert.isTrue(firstProjection.thread.scratchTags == null);

          const secondOutcome = yield* callLaunch({
            environmentId: null,
            repositoryKeys: [
              TrimmedNonEmptyString.make("github.com/uiliugang/alpha"),
              TrimmedNonEmptyString.make("github.com/uiliugang/beta"),
            ],
            title: TrimmedNonEmptyString.make("Multi repo launch 2"),
            modelSelection,
          });
          assert.isFalse(secondOutcome.isFailure, JSON.stringify(secondOutcome.result));
          const second = secondOutcome.result as { readonly projectId: ProjectId };
          assert.equal(second.projectId, first.projectId);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "launches peerless multi-repo session from projectIds with unique aliases and ignores tagId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { projects, threads, repoDupAPath, repoDupBPath, callLaunch } =
            yield* makeHarness();
          const dupA = yield* projects.create({
            commandId: CommandId.make("seed-dup-a"),
            projectId: ProjectId.make("proj-dup-a"),
            title: TrimmedNonEmptyString.make("service"),
            workspaceRoot: repoDupAPath,
          });
          const dupB = yield* projects.create({
            commandId: CommandId.make("seed-dup-b"),
            projectId: ProjectId.make("proj-dup-b"),
            title: TrimmedNonEmptyString.make("service"),
            workspaceRoot: repoDupBPath,
          });

          const outcome = yield* callLaunch({
            environmentId: null,
            projectIds: [dupA.id, dupB.id],
            tagId: TagId.make("nonexistent-ignored-for-repo-launch"),
            title: TrimmedNonEmptyString.make("ProjectIds multi repo"),
            modelSelection,
          });
          assert.isFalse(outcome.isFailure, JSON.stringify(outcome.result));
          const launched = outcome.result as {
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
          };

          const createdProject = Option.getOrThrow(yield* projects.getById(launched.projectId));
          assert.equal(createdProject.workspaceConfig?.roots.length, 2);
          assert.isUndefined(createdProject.workspaceConfig?.primaryRootId);
          assert.equal(new Set(createdProject.workspaceConfig?.roots.map((r) => r.alias)).size, 2);

          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.isTrue(projection.thread.scratchTags == null);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns invalid_request when a repositoryKey is missing and ignores tagId on single projectId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { projects, threads, projectA, callLaunch } = yield* makeHarness();

          const missingRepo = yield* callLaunch({
            environmentId: null,
            repositoryKeys: [TrimmedNonEmptyString.make("github.com/uiliugang/missing")],
            title: TrimmedNonEmptyString.make("Missing repo"),
            modelSelection,
          });
          assert.isTrue(missingRepo.isFailure);
          assert.include(JSON.stringify(missingRepo.result), "invalid_request");

          const conflictTarget = yield* callLaunch({
            environmentId: null,
            projectId: projectA.id,
            repositoryKeys: [TrimmedNonEmptyString.make("github.com/uiliugang/alpha")],
            title: TrimmedNonEmptyString.make("Conflict target"),
            modelSelection,
          });
          assert.isTrue(conflictTarget.isFailure);
          assert.include(JSON.stringify(conflictTarget.result), "invalid_request");

          const singleWithTag = yield* callLaunch({
            environmentId: null,
            projectId: projectA.id,
            tagId: TagId.make("ignored-for-single-repo"),
            title: TrimmedNonEmptyString.make("Single repo ignores tag"),
            modelSelection,
          });
          assert.isFalse(singleWithTag.isFailure, JSON.stringify(singleWithTag.result));
          const launched = singleWithTag.result as {
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
          };
          assert.equal(launched.projectId, projectA.id);
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.isTrue(projection.thread.scratchTags == null);
          assert.isTrue(Option.isSome(yield* projects.getById(projectA.id)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects read_only single-repo roots and ambiguous multi-clone repositoryKeys in multi-repo launches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { projects, projectA, repoDupAPath, repoDupBPath, callLaunch } =
            yield* makeHarness();

          // A single-repo project marked read_only cannot be promoted to write via projectIds.
          const readOnlyProj = yield* projects.create({
            commandId: CommandId.make("seed-ro-proj"),
            projectId: ProjectId.make("proj-readonly"),
            title: TrimmedNonEmptyString.make("readonly-repo"),
            workspaceRoot: repoDupAPath,
            workspaceConfig: {
              roots: [
                {
                  id: WorkspaceRootId.make("ro-1"),
                  alias: TrimmedNonEmptyString.make("readonly-repo"),
                  sourcePath: TrimmedNonEmptyString.make(repoDupAPath),
                  description: "",
                  defaultSelected: true,
                  accessIntent: "read_only",
                },
              ],
            },
          });

          const roOutcome = yield* callLaunch({
            environmentId: null,
            projectIds: [projectA.id, readOnlyProj.id],
            title: TrimmedNonEmptyString.make("Should fail on read_only"),
            modelSelection,
          });
          assert.isTrue(roOutcome.isFailure);
          assert.include(JSON.stringify(roOutcome.result), "invalid_request");

          // Two local clones with identical repositoryKey ("github.com/uiliugang/service") must fail ambiguously
          // (`proj-readonly` already owns `repoDupAPath`, so adding `repoDupBPath` creates two distinct clones).
          yield* projects.create({
            commandId: CommandId.make("seed-clone-2"),
            projectId: ProjectId.make("proj-clone-2"),
            title: TrimmedNonEmptyString.make("service"),
            workspaceRoot: repoDupBPath,
          });
          const ambiguousOutcome = yield* callLaunch({
            environmentId: null,
            repositoryKeys: [
              TrimmedNonEmptyString.make("github.com/uiliugang/alpha"),
              TrimmedNonEmptyString.make("github.com/uiliugang/service"),
            ],
            title: TrimmedNonEmptyString.make("Should fail ambiguously"),
            modelSelection,
          });
          assert.isTrue(ambiguousOutcome.isFailure);
          assert.include(JSON.stringify(ambiguousOutcome.result), "projectIds");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
