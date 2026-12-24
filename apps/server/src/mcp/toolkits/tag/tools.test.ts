import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectIconColor,
  ProjectId,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as TagStore from "../../../tags/TagStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as TagHandlers from "./handlers.ts";
import { TagToolkit } from "./tools.ts";

const envId = EnvironmentId.make("env-tag-mcp-test");
const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/t3code");
const scratchThreadId = ThreadId.make("thread-scratch-1");
const repoThreadId = ThreadId.make("thread-repo-1");

const makeRandomLayer = () => {
  let n = 1;
  return Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => {
      const buf = new Uint8Array(size);
      buf.fill(n & 0xff);
      n += 1;
      return buf;
    }),
  );
};

const makeHarness = (options?: {
  readonly dispatchImpl?: ThreadManagementService.ThreadManagementService["Service"]["dispatch"];
  readonly getByIdImpl?: ProjectService.ProjectService["Service"]["getById"];
  readonly scratchProjectIds?: ReadonlySet<ProjectId>;
}) =>
  Effect.gen(function* () {
    const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getDescriptor: Effect.succeed({
        environmentId: envId,
        label: "test-env",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

    const layerInvocation = Layer.succeed(McpInvocationContext.McpInvocationContext, {
      requestNamespace: "client:session-1",
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
      client: {
        sessionId: "session-1",
        label: "test-client",
        access: "full-access",
        linked: false,
      },
    } as unknown as McpInvocationContext.McpInvocationContext["Service"]);

    const layerThreads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
      dispatch:
        options?.dispatchImpl ??
        ((cmd) => {
          if (cmd.type === "thread.setScratchTags" && cmd.threadId === repoThreadId) {
            return Effect.fail(
              new Error(
                "InvalidScratchTagTarget: repository-bound threads derive tags from their repositories.",
              ) as never,
            );
          }
          return Effect.succeed({} as never);
        }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

    const layerProjects = Layer.succeed(ProjectService.ProjectService, {
      getById: options?.getByIdImpl ?? (() => Effect.succeedNone),
    } as unknown as ProjectService.ProjectService["Service"]);

    const layerManagedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      isScratchProject: (projectId: ProjectId) =>
        Effect.succeed(options?.scratchProjectIds?.has(projectId) ?? false),
    } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

    const layerRandom = makeRandomLayer();

    const layerTags = TagService.layer.pipe(
      Layer.provide(TagStore.layer),
      Layer.provide(layerEnv),
      Layer.provide(layerRandom),
      Layer.provide(SqlitePersistence.layerMemory),
    );

    const layerDeps = Layer.mergeAll(
      layerInvocation,
      layerThreads,
      layerProjects,
      layerManagedFolders,
      layerTags,
      layerEnv,
      layerRandom,
      ThreadCommandExecutor.layer,
    );

    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(TagHandlers.layer).pipe(Layer.provideMerge(layerDeps)),
    );
    const toolkit = yield* TagToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof TagToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((items) => items[items.length - 1]!),
        Effect.provideContext(built),
      );
    const expectSuccess = <T>(outcome: {
      readonly isFailure: boolean;
      readonly result: unknown;
    }): T => {
      if (outcome.isFailure) {
        throw new Error(`Expected tool success, got failure: ${JSON.stringify(outcome.result)}`);
      }
      return outcome.result as T;
    };
    return { call, expectSuccess };
  });

describe("TagToolkit MCP tools", () => {
  it.effect("supports list, upsert, set_repository_tags, delete, and scratch tag validation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, expectSuccess } = yield* makeHarness();

        const createdOutcome = yield* call("t3_tag_upsert", {
          environmentId: null,
          name: TagName.make("T3code"),
          color: ProjectIconColor.make("blue"),
          pinned: true,
        });
        const created = expectSuccess<{
          readonly id: TagId;
          readonly name: string;
          readonly pinnedAt: string | null;
          readonly deletedAt: string | null;
        }>(createdOutcome);
        assert.equal(created.name, "T3code");
        assert.isNotNull(created.pinnedAt);

        const boundOutcome = yield* call("t3_tag_set_repository_tags", {
          environmentId: null,
          repositoryKey: repoKey,
          tagIds: [created.id],
        });
        const bound = expectSuccess<{ readonly tagIds: ReadonlyArray<TagId> }>(boundOutcome);
        assert.deepEqual(bound.tagIds, [created.id]);

        const listedOutcome = yield* call("t3_tag_list", {
          environmentId: null,
          pinnedOnly: true,
        });
        const listed = expectSuccess<{
          readonly tags: ReadonlyArray<{ readonly repositoryKeys: ReadonlyArray<string> }>;
        }>(listedOutcome);
        assert.equal(listed.tags.length, 1);
        assert.deepEqual(listed.tags[0]?.repositoryKeys, [repoKey]);

        const scratchOkOutcome = yield* call("t3_tag_set_scratch_thread_tags", {
          environmentId: null,
          threadId: scratchThreadId,
          tagIds: [created.id],
        });
        const scratchOk = expectSuccess<{ readonly tagIds: ReadonlyArray<TagId> }>(
          scratchOkOutcome,
        );
        assert.deepEqual(scratchOk.tagIds, [created.id]);

        const scratchRejected = yield* call("t3_tag_set_scratch_thread_tags", {
          environmentId: null,
          threadId: repoThreadId,
          tagIds: [created.id],
        });
        assert.isTrue(scratchRejected.isFailure);
        assert.include(JSON.stringify(scratchRejected.result), "InvalidScratchTagTarget");

        const missingTarget = yield* call("t3_tag_set_repository_tags", {
          environmentId: null,
          tagIds: [created.id],
        });
        assert.isTrue(missingTarget.isFailure);

        const deletedOutcome = yield* call("t3_tag_delete", {
          environmentId: null,
          tagId: created.id,
        });
        const deleted = expectSuccess<{ readonly deletedAt: string | null }>(deletedOutcome);
        assert.isNotNull(deleted.deletedAt);

        const afterDeleteOutcome = yield* call("t3_tag_list", {
          environmentId: null,
        });
        const afterDelete = expectSuccess<{ readonly tags: ReadonlyArray<unknown> }>(
          afterDeleteOutcome,
        );
        assert.equal(afterDelete.tags.length, 0);
      }),
    ),
  );

  it.effect(
    "resolves single-repo projectId to fallback folder key and rejects multi-root projects",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { call, expectSuccess } = yield* makeHarness({
            getByIdImpl: (projectId) =>
              projectId === ProjectId.make("proj-single")
                ? Effect.succeedSome({
                    id: projectId,
                    title: "beidou",
                    workspaceRoot: "/repos/beidou",
                  } as never)
                : Effect.succeedSome({
                    id: projectId,
                    title: "combo",
                    workspaceRoot: "/repos/combo",
                    workspaceConfig: {
                      version: 1,
                      roots: [
                        { id: "r1", sourcePath: "/repos/a" },
                        { id: "r2", sourcePath: "/repos/b" },
                      ],
                    },
                  } as never),
          });

          const createdOutcome = yield* call("t3_tag_upsert", {
            environmentId: null,
            tagId: TagId.make("tag-single"),
            name: TagName.make("北斗"),
          });
          const created = expectSuccess<{ readonly id: TagId }>(createdOutcome);

          const singleOutcome = yield* call("t3_tag_set_repository_tags", {
            environmentId: null,
            projectId: ProjectId.make("proj-single"),
            tagIds: [created.id],
          });
          const single = expectSuccess<{ readonly repositoryKey: string }>(singleOutcome);
          assert.equal(single.repositoryKey, `folder:${envId}:/repos/beidou`);

          const multi = yield* call("t3_tag_set_repository_tags", {
            environmentId: null,
            projectId: ProjectId.make("proj-multi"),
            tagIds: [created.id],
          });
          assert.isTrue(multi.isFailure);
        }),
      ),
  );

  it.effect(
    "rejects unknown/deleted tagIds on scratch threads and rejects scratch projects for repository tags",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scratchProjId = ProjectId.make("proj-scratch");
          const { call, expectSuccess } = yield* makeHarness({
            scratchProjectIds: new Set([scratchProjId]),
            getByIdImpl: (projectId) =>
              Effect.succeedSome({
                id: projectId,
                title: "Scratch",
                workspaceRoot: "/tmp/scratch",
              } as never),
          });

          const created = expectSuccess<{ readonly id: TagId }>(
            yield* call("t3_tag_upsert", {
              environmentId: null,
              name: TagName.make("临时标签"),
            }),
          );

          const scratchProjRejected = yield* call("t3_tag_set_repository_tags", {
            environmentId: null,
            projectId: scratchProjId,
            tagIds: [created.id],
          });
          assert.isTrue(scratchProjRejected.isFailure);

          const unknownTagRejected = yield* call("t3_tag_set_scratch_thread_tags", {
            environmentId: null,
            threadId: scratchThreadId,
            tagIds: [TagId.make("tag-nonexistent")],
          });
          assert.isTrue(unknownTagRejected.isFailure);

          yield* call("t3_tag_delete", { environmentId: null, tagId: created.id });
          const deletedTagRejected = yield* call("t3_tag_set_scratch_thread_tags", {
            environmentId: null,
            threadId: scratchThreadId,
            tagIds: [created.id],
          });
          assert.isTrue(deletedTagRejected.isFailure);
        }),
      ),
  );
});
