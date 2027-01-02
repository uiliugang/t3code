import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  mergeTagRegistries,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectIconColor,
  TagId,
  TagError,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
  WS_METHODS,
  type TagClientSyncApplyInput,
  type TagCreateInput,
  type TagDeleteInput,
  type TagEntity,
  type TagRegistrySnapshot,
  type TagReorderInput,
  type TagSetRepositoryTagsInput,
  type TagUpdateInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type * as RpcSession from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  buildTagEditorScopePatch,
  buildTagSelectionUpdate,
  createTagAtoms,
  createTagFanoutWriter,
  deriveMergedTagRegistry,
  generateTagUuidV4,
  getSelectionTags,
  getTagsForRepositoryKey,
  orderTagWriteTargets,
  partitionFilterTags,
  reconcileConnectedTags,
  resolveActiveCanonicalTagIds,
  type TagFanoutTransport,
} from "./tags.ts";

const envLocal = EnvironmentId.make("env-local");
const envRemoteA = EnvironmentId.make("env-remote-a");
const envRemoteB = EnvironmentId.make("env-remote-b");

function makeTag(
  overrides: Omit<Partial<TagEntity>, "id" | "name"> & { id: string; name: string },
): TagEntity {
  return {
    id: TagId.make(overrides.id),
    name: TagName.make(overrides.name),
    normalizedName: overrides.normalizedName ?? overrides.name.trim().toLowerCase(),
    color: overrides.color ?? ProjectIconColor.make("blue"),
    sortOrder: overrides.sortOrder ?? 0,
    pinnedAt: overrides.pinnedAt ?? null,
    ...(overrides.draftScopeDefault === undefined
      ? {}
      : { draftScopeDefault: overrides.draftScopeDefault }),
    createdAt: overrides.createdAt ?? IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedAt: overrides.updatedAt ?? IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedByEnvironmentId: overrides.updatedByEnvironmentId ?? envLocal,
    deletedAt: overrides.deletedAt ?? null,
    mergedIntoTagId: overrides.mergedIntoTagId ?? null,
  };
}

it("only remembers a common tag and restores its fixed preferences when disabled", () => {
  const fixed = { mode: "auto", preferredEnvironmentId: envLocal } as const;
  const a = makeTag({ id: "a", name: "A", draftScopeDefault: fixed });
  const b = makeTag({ id: "b", name: "B" });
  const registry = deriveMergedTagRegistry([{ tags: [a, b], repositoryTags: [] }]);
  const entries = [{ tagIds: [a.id, b.id] }, { tagIds: [a.id] }];
  expect(getSelectionTags(registry, null, entries)).toEqual([a]);
  expect(getSelectionTags(registry, b.id, entries)).toEqual([]);
  expect(getSelectionTags(registry, null, [])).toEqual([]);
  const update = buildTagSelectionUpdate(a, true, envRemoteA, ["one", "two"], registry);
  const lastSelection = { environmentId: envRemoteA, repositoryKeys: ["one", "two"] };
  expect(update?.draftScopeDefault).toEqual({
    ...fixed,
    rememberLastSelection: true,
    lastSelection,
  });
  const saved = { ...a, draftScopeDefault: update?.draftScopeDefault ?? null };
  const editor = {
    initial: fixed,
    ...fixed,
    rememberLastSelection: false,
    repositoryKeys: [],
    activeRepositoryKeys: [],
    lastSelection: saved.draftScopeDefault?.lastSelection,
    selectionCleared: false,
  };
  expect(buildTagEditorScopePatch(editor)).toEqual({});
  expect(buildTagEditorScopePatch({ ...editor, mode: "ask" })).toEqual({
    draftScopeDefault: { ...fixed, mode: "ask", lastSelection },
  });
  expect(buildTagEditorScopePatch({ ...editor, selectionCleared: true })).toEqual({
    draftScopeDefault: fixed,
  });
  const current = deriveMergedTagRegistry([{ tags: [saved], repositoryTags: [] }]);
  expect(buildTagSelectionUpdate(saved, true, envRemoteB, ["three"], registry)).toBeNull();
  expect(buildTagSelectionUpdate(saved, true, envRemoteA, ["two", "one"], current)).toBeNull();
  expect(buildTagSelectionUpdate(saved, false, envRemoteB, [], current)?.draftScopeDefault).toEqual(
    {
      ...fixed,
      lastSelection,
    },
  );
});

describe("deriveMergedTagRegistry", () => {
  it("merges multi-environment snapshots and resolves offline duplicate merges deterministically", () => {
    const winner = makeTag({
      id: "tag-beidou-win",
      name: "北斗",
      sortOrder: 1,
      createdAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      updatedByEnvironmentId: envLocal,
    });
    const loser = makeTag({
      id: "tag-beidou-lose",
      name: "北斗",
      sortOrder: 0,
      createdAt: IsoDateTime.make("2026-12-02T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-02T00:00:00.000Z"),
      updatedByEnvironmentId: envRemoteA,
    });
    const deleted = makeTag({
      id: "tag-deleted",
      name: "Deprecated",
      deletedAt: IsoDateTime.make("2026-12-03T00:00:00.000Z"),
      mergedIntoTagId: null,
    });

    const snapA: TagRegistrySnapshot = {
      tags: [winner, deleted],
      repositoryTags: [],
    };
    const snapB: TagRegistrySnapshot = {
      tags: [loser],
      repositoryTags: [
        {
          repositoryKey: "github.com/org/beidou",
          tagId: loser.id,
          updatedAt: IsoDateTime.make("2026-12-02T00:00:00.000Z"),
          updatedByEnvironmentId: envRemoteA,
          deletedAt: null,
        },
      ],
    };

    const merged = deriveMergedTagRegistry([snapA, snapB]);

    expect(merged.tags.map((tag) => tag.id)).toEqual([winner.id]);
    expect(merged.tagsById.get(loser.id)?.mergedIntoTagId).toBe(winner.id);
    expect(merged.tagsById.get(deleted.id)?.deletedAt).not.toBeNull();
    expect(resolveActiveCanonicalTagIds([loser.id, deleted.id], merged)).toEqual([winner.id]);
    expect(getTagsForRepositoryKey(merged, "github.com/org/beidou").map((t) => t.id)).toEqual([
      winner.id,
    ]);
  });

  it("orders active tags and per-repo tags by sortOrder, normalizedName, then id", () => {
    const tagC = makeTag({ id: "tag-c", name: "Gamma", sortOrder: 2 });
    const tagB = makeTag({ id: "tag-b", name: "Beta", sortOrder: 1 });
    const tagA = makeTag({ id: "tag-a", name: "Alpha", sortOrder: 1 });
    const registry = deriveMergedTagRegistry([
      {
        tags: [tagC, tagB, tagA],
        repositoryTags: [tagC, tagB, tagA].map((tag) => ({
          repositoryKey: "repo-1",
          tagId: tag.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envLocal,
          deletedAt: null,
        })),
      },
    ]);

    expect(registry.tags.map((tag) => tag.id)).toEqual([tagA.id, tagB.id, tagC.id]);
    expect(getTagsForRepositoryKey(registry, "repo-1").map((tag) => tag.id)).toEqual([
      tagA.id,
      tagB.id,
      tagC.id,
    ]);
  });
});

describe("orderTagWriteTargets", () => {
  it("puts the primary local environment first when connected", () => {
    expect(orderTagWriteTargets([envRemoteA, envLocal, envRemoteB], envLocal)).toEqual([
      envLocal,
      envRemoteA,
      envRemoteB,
    ]);
  });

  it("falls back to the first connected environment when no local environment exists (mobile)", () => {
    expect(orderTagWriteTargets([envRemoteA, envRemoteB], envLocal)).toEqual([
      envRemoteA,
      envRemoteB,
    ]);
    expect(orderTagWriteTargets([envRemoteA, envRemoteB, envRemoteA], null)).toEqual([
      envRemoteA,
      envRemoteB,
    ]);
  });
});

describe("createTagFanoutWriter", () => {
  function makeStubTransport(onCall?: (envId: EnvironmentId) => Effect.Effect<void>) {
    const calls: Array<{
      readonly op: string;
      readonly environmentId: EnvironmentId;
      readonly payload: unknown;
    }> = [];
    const errorsByEnv = new Map<EnvironmentId, TagError>();

    const makeEntity = (input: TagCreateInput): TagEntity =>
      makeTag({
        id: input.id ?? "generated",
        name: input.name,
        color: input.color,
        sortOrder: input.sortOrder ?? 0,
        pinnedAt: input.pinnedAt ?? null,
        updatedAt: input.updatedAt ?? IsoDateTime.make("2026-12-24T00:00:00.000Z"),
      });

    const record = <T, R>(op: string, envId: EnvironmentId, payload: T, result: R) =>
      Effect.suspend(() => {
        calls.push({ op, environmentId: envId, payload });
        const notify = onCall ? onCall(envId) : Effect.void;
        const err = errorsByEnv.get(envId);
        return notify.pipe(Effect.andThen(err ? Effect.fail(err) : Effect.succeed(result)));
      });

    const transport: TagFanoutTransport<TagError> = {
      create: (envId, input) => record("create", envId, input, makeEntity(input)),
      update: (envId, input: TagUpdateInput) =>
        record("update", envId, input, makeTag({ id: input.id, name: input.name ?? "Updated" })),
      delete: (envId, input: TagDeleteInput) =>
        record(
          "delete",
          envId,
          input,
          makeTag({
            id: input.id,
            name: "Deleted",
            deletedAt: input.updatedAt ?? IsoDateTime.make("2026-12-24T00:00:00.000Z"),
          }),
        ),
      setRepositoryTags: (envId, input: TagSetRepositoryTagsInput) =>
        record("setRepositoryTags", envId, input, { tags: [], repositoryTags: [] }),
      reorder: (envId, input: TagReorderInput) =>
        record("reorder", envId, input, { tags: [], repositoryTags: [] }),
      setScratchThreadTags: (input) =>
        record("setScratchThreadTags", input.environmentId, input, undefined),
    };

    return { calls, errorsByEnv, transport };
  }

  it.effect(
    "generates one tagId and updatedAt and fans out the exact same payload to all connected environments",
    () =>
      Effect.gen(function* () {
        const fanoutDone = yield* Deferred.make<void>();
        const completed = new Set<EnvironmentId>();
        const stub = makeStubTransport((envId) =>
          Effect.suspend(() => {
            completed.add(envId);
            return completed.size === 3 ? Deferred.succeed(fanoutDone, undefined) : Effect.void;
          }),
        );
        const writer = createTagFanoutWriter({
          transport: stub.transport,
          getConnectedEnvironmentIds: () => [envRemoteA, envLocal, envRemoteB],
          getPrimaryEnvironmentId: () => envLocal,
          generateId: () => TagId.make("uuid-shared-1"),
          now: () => IsoDateTime.make("2026-12-24T01:02:03.000Z"),
        });

        const result = yield* writer.createTag({
          name: TagName.make("T3code"),
          color: ProjectIconColor.make("blue"),
        });
        yield* Deferred.await(fanoutDone);

        assert.equal(result.primaryEnvironmentId, envLocal);
        assert.deepEqual(result.fanoutEnvironmentIds, [envRemoteA, envRemoteB]);
        assert.deepEqual(
          stub.calls.map((c) => c.environmentId),
          [envLocal, envRemoteA, envRemoteB],
        );
        const expectedPayload = {
          name: "T3code",
          color: "blue",
          id: "uuid-shared-1",
          updatedAt: "2026-12-24T01:02:03.000Z",
        };
        assert.deepEqual(stub.calls[0]?.payload, expectedPayload);
        assert.deepEqual(stub.calls[1]?.payload, expectedPayload);
        assert.deepEqual(stub.calls[2]?.payload, expectedPayload);
      }),
  );

  it.effect(
    "falls back to first connected environment on mobile and tolerates secondary fan-out failures",
    () =>
      Effect.gen(function* () {
        const errorRecorded = yield* Deferred.make<void>();
        const stub = makeStubTransport();
        stub.errorsByEnv.set(
          envRemoteB,
          new TagError({ reason: "storage", message: "offline peer" }),
        );
        const fanoutErrors: Array<{ environmentId: EnvironmentId; operation: string }> = [];

        const writer = createTagFanoutWriter({
          transport: stub.transport,
          getConnectedEnvironmentIds: () => [envRemoteA, envRemoteB],
          getPrimaryEnvironmentId: () => null,
          now: () => IsoDateTime.make("2026-12-24T02:00:00.000Z"),
          onFanoutError: (ctx) =>
            Effect.suspend(() => {
              fanoutErrors.push({ environmentId: ctx.environmentId, operation: ctx.operation });
              return Deferred.succeed(errorRecorded, undefined).pipe(Effect.asVoid);
            }),
        });

        const result = yield* writer.setRepositoryTags({
          repositoryKey: "github.com/org/app",
          tagIds: [TagId.make("tag-1")],
        });
        yield* Deferred.await(errorRecorded);

        assert.equal(result.primaryEnvironmentId, envRemoteA);
        assert.deepEqual(result.fanoutEnvironmentIds, [envRemoteB]);
        assert.deepEqual(fanoutErrors, [
          { environmentId: envRemoteB, operation: "setRepositoryTags" },
        ]);
      }),
  );

  it.effect("does not fan out when primary write fails", () =>
    Effect.gen(function* () {
      const stub = makeStubTransport();
      stub.errorsByEnv.set(
        envLocal,
        new TagError({ reason: "storage", message: "primary rejected" }),
      );
      const writer = createTagFanoutWriter({
        transport: stub.transport,
        getConnectedEnvironmentIds: () => [envLocal, envRemoteA],
        getPrimaryEnvironmentId: () => envLocal,
      });

      const exit = yield* Effect.exit(writer.deleteTag({ id: TagId.make("tag-1") }));
      yield* Effect.yieldNow;

      assert.isTrue(Exit.isFailure(exit));
      assert.equal(stub.calls.length, 1);
      assert.equal(stub.calls[0]?.environmentId, envLocal);
    }),
  );

  it.effect("routes setScratchThreadTags directly to the owning thread environment", () =>
    Effect.gen(function* () {
      const stub = makeStubTransport();
      const writer = createTagFanoutWriter({
        transport: stub.transport,
        getConnectedEnvironmentIds: () => [envLocal, envRemoteA],
        getPrimaryEnvironmentId: () => envLocal,
        generateCommandId: () => CommandId.make("cmd-scratch-1"),
      });

      yield* writer.setScratchThreadTags({
        environmentId: envRemoteA,
        threadId: ThreadId.make("thread-1"),
        tagIds: [TagId.make("tag-a")],
      });

      assert.deepEqual(stub.calls, [
        {
          op: "setScratchThreadTags",
          environmentId: envRemoteA,
          payload: {
            environmentId: envRemoteA,
            commandId: "cmd-scratch-1",
            threadId: "thread-1",
            tagIds: ["tag-a"],
            source: "manual",
          },
        },
      ]);
    }),
  );

  it.effect(
    "backfills missing tags once and retries when a star-topology host returns not_found",
    () =>
      Effect.gen(function* () {
        const missingTag = makeTag({
          id: "tag-remote-only",
          name: "GM3标签",
          color: ProjectIconColor.make("emerald"),
          updatedAt: IsoDateTime.make("2026-12-24T03:00:00.000Z"),
          updatedByEnvironmentId: envRemoteA,
        });
        const knownTagsByEnv = new Map<EnvironmentId, Set<TagId>>([
          [envLocal, new Set()],
          [envRemoteA, new Set([missingTag.id])],
        ]);
        const recordedOps: Array<{ op: string; env: EnvironmentId }> = [];
        const fanoutDone = yield* Deferred.make<void>();
        const transport: TagFanoutTransport<TagError> = {
          create: (env, payload) =>
            Effect.sync(() => {
              recordedOps.push({ op: "create", env });
              if (payload.id) {
                knownTagsByEnv.get(env)?.add(payload.id);
              }
              return { ...missingTag, id: payload.id ?? missingTag.id };
            }),
          update: (env, payload) =>
            Effect.suspend(() => {
              recordedOps.push({ op: "update", env });
              if (!knownTagsByEnv.get(env)?.has(payload.id)) {
                return Effect.fail(new TagError({ reason: "not_found", message: "missing tag" }));
              }
              if (env === envRemoteA) {
                return Deferred.succeed(fanoutDone, undefined).pipe(Effect.as(missingTag));
              }
              return Effect.succeed(missingTag);
            }),
          delete: () => Effect.succeed(missingTag),
          setRepositoryTags: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          reorder: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          setScratchThreadTags: () => Effect.void,
        };

        const writer = createTagFanoutWriter({
          transport,
          getConnectedEnvironmentIds: () => [envLocal, envRemoteA],
          getPrimaryEnvironmentId: () => envLocal,
          getMergedTagById: (id) => (id === missingTag.id ? missingTag : undefined),
          now: () => IsoDateTime.make("2026-12-24T04:00:00.000Z"),
        });

        yield* writer.updateTag({ id: missingTag.id, name: TagName.make("GM3标签-重命名") });
        yield* Deferred.await(fanoutDone);

        assert.deepEqual(recordedOps, [
          { op: "update", env: envLocal },
          { op: "create", env: envLocal },
          { op: "update", env: envLocal },
          { op: "update", env: envRemoteA },
        ]);
      }),
  );

  it.effect(
    "deletes same-name duplicate aliases across non-peered hosts and backfills cross-host scratch tags",
    () =>
      Effect.gen(function* () {
        const tagWin = makeTag({
          id: "tag-star-win",
          name: "北斗",
          createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedByEnvironmentId: envLocal,
        });
        const tagLose = makeTag({
          id: "tag-star-lose",
          name: "北斗",
          createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedByEnvironmentId: envRemoteA,
        });
        const tagOnlyLocal = makeTag({
          id: "tag-only-local",
          name: "仅本地",
          draftScopeDefault: {
            mode: "repositories",
            repositoryKeys: [
              TrimmedNonEmptyString.make("repo:fe"),
              TrimmedNonEmptyString.make("repo:api"),
            ],
          },
          createdAt: IsoDateTime.make("2026-12-24T00:03:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:03:00.000Z"),
          updatedByEnvironmentId: envLocal,
        });
        const snapLocal: TagRegistrySnapshot = { tags: [tagWin, tagOnlyLocal], repositoryTags: [] };
        const snapRemote: TagRegistrySnapshot = { tags: [tagLose], repositoryTags: [] };
        const merged = deriveMergedTagRegistry([snapLocal, snapRemote]);

        const deletedOnEnv: Array<{ env: EnvironmentId; id: TagId }> = [];
        const createdOnEnv: Array<{
          env: EnvironmentId;
          id: TagId | undefined;
          draftScopeDefault: TagCreateInput["draftScopeDefault"];
        }> = [];
        const scratchDispatches: Array<{ env: EnvironmentId; tagIds: ReadonlyArray<TagId> }> = [];
        const remoteDeleted = yield* Deferred.make<void>();

        const transport: TagFanoutTransport<TagError> = {
          create: (env, payload) =>
            Effect.sync(() => {
              createdOnEnv.push({
                env,
                id: payload.id,
                draftScopeDefault: payload.draftScopeDefault,
              });
              return makeTag({
                id: payload.id ?? "generated",
                name: payload.name,
                ...(payload.draftScopeDefault === undefined
                  ? {}
                  : { draftScopeDefault: payload.draftScopeDefault }),
                ...(payload.updatedAt === undefined ? {} : { updatedAt: payload.updatedAt }),
              });
            }),
          update: () => Effect.succeed(tagWin),
          delete: (env, payload) =>
            Effect.suspend(() => {
              deletedOnEnv.push({ env, id: payload.id });
              if (env === envRemoteA) {
                return Deferred.succeed(remoteDeleted, undefined).pipe(Effect.as(tagLose));
              }
              return Effect.succeed(tagWin);
            }),
          setRepositoryTags: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          reorder: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          setScratchThreadTags: (input) =>
            Effect.sync(() => {
              scratchDispatches.push({ env: input.environmentId, tagIds: input.tagIds });
            }),
        };

        const writer = createTagFanoutWriter({
          transport,
          getConnectedEnvironmentIds: () => [envLocal, envRemoteA],
          getPrimaryEnvironmentId: () => envLocal,
          getMergedRegistry: () => merged,
          getEnvironmentSnapshot: (env) => (env === envLocal ? snapLocal : snapRemote),
          now: () => IsoDateTime.make("2026-12-24T05:00:00.000Z"),
        });

        // Deleting canonical tagWin deletes tagWin on envLocal AND same-name alias tagLose on envRemoteA.
        yield* writer.deleteTag({ id: tagWin.id });
        yield* Deferred.await(remoteDeleted);
        assert.deepEqual(deletedOnEnv, [
          { env: envLocal, id: tagWin.id },
          { env: envRemoteA, id: tagLose.id },
        ]);

        // Tagging a scratch thread on envRemoteA with tagOnlyLocal backfills tagOnlyLocal onto envRemoteA first.
        yield* writer.setScratchThreadTags({
          environmentId: envRemoteA,
          threadId: ThreadId.make("thread-scratch-remote"),
          tagIds: [tagOnlyLocal.id],
        });
        assert.deepEqual(createdOnEnv, [
          {
            env: envRemoteA,
            id: tagOnlyLocal.id,
            draftScopeDefault: tagOnlyLocal.draftScopeDefault,
          },
        ]);
        assert.deepEqual(scratchDispatches, [{ env: envRemoteA, tagIds: [tagOnlyLocal.id] }]);
      }),
  );

  it.effect(
    "replicates primary updates via syncApply so older higher-id peers never clobber rememberLastSelection on reconcile",
    () =>
      Effect.gen(function* () {
        const primaryEnv = EnvironmentId.make("179e4ba0-c59b-4aa2-b5a4-c0e95396389d");
        const olderPeerEnv = EnvironmentId.make("7f43513c-b379-4ec9-bfd5-d5cee7d5eb1e");
        const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/t3code");
        const tagId = TagId.make("a29121c7-dd5b-4f48-bb63-a4a8479db81e");
        const updateTime = IsoDateTime.make("2027-01-02T14:12:23.257Z");
        const baseTag = makeTag({
          id: tagId,
          name: "T3code",
          updatedAt: IsoDateTime.make("2026-12-25T02:34:57.781Z"),
          updatedByEnvironmentId: olderPeerEnv,
          draftScopeDefault: {
            mode: "auto",
            preferredEnvironmentId: primaryEnv,
            repositoryKeys: [repoKey],
          },
        });

        let primarySnap: TagRegistrySnapshot = { tags: [baseTag], repositoryTags: [] };
        let olderPeerSnap: TagRegistrySnapshot = { tags: [baseTag], repositoryTags: [] };
        const secondaryUpdateCalls: Array<EnvironmentId> = [];
        const secondarySyncSources: Array<EnvironmentId | undefined> = [];
        const fanoutApplied = yield* Deferred.make<void>();

        const stripUnsupportedPeerFields = (tag: TagEntity): TagEntity => {
          const d = tag.draftScopeDefault;
          if (!d) return tag;
          const { rememberLastSelection: _r, lastSelection: _l, ...rest } = d;
          return {
            ...tag,
            draftScopeDefault: rest,
          };
        };

        const transport: TagFanoutTransport<TagError> = {
          create: () => Effect.succeed(baseTag),
          update: (env, payload) =>
            Effect.sync(() => {
              if (env !== primaryEnv) {
                secondaryUpdateCalls.push(env);
              }
              const updated: TagEntity = {
                ...baseTag,
                draftScopeDefault: payload.draftScopeDefault ?? baseTag.draftScopeDefault ?? null,
                updatedAt: payload.updatedAt ?? updateTime,
                updatedByEnvironmentId: env,
              };
              if (env === primaryEnv) {
                primarySnap = { tags: [updated], repositoryTags: [] };
              }
              return updated;
            }),
          delete: () => Effect.succeed(baseTag),
          setRepositoryTags: () => Effect.succeed(primarySnap),
          reorder: () => Effect.succeed(primarySnap),
          syncApply: (env, input) =>
            Effect.suspend(() => {
              secondarySyncSources.push(input.sourceEnvironmentId);
              if (env === olderPeerEnv) {
                const strippedPayload: TagRegistrySnapshot = {
                  tags: input.payload.tags.map(stripUnsupportedPeerFields),
                  repositoryTags: input.payload.repositoryTags,
                };
                const merged = mergeTagRegistries(olderPeerSnap, strippedPayload);
                olderPeerSnap = merged.merged;
                return Deferred.succeed(fanoutApplied, undefined).pipe(
                  Effect.as({ changed: merged.changed, snapshot: olderPeerSnap }),
                );
              }
              const merged = mergeTagRegistries(primarySnap, input.payload);
              primarySnap = merged.merged;
              return Effect.succeed({ changed: merged.changed, snapshot: primarySnap });
            }),
          setScratchThreadTags: () => Effect.void,
        };

        const writer = createTagFanoutWriter({
          transport,
          getConnectedEnvironmentIds: () => [olderPeerEnv, primaryEnv],
          getPrimaryEnvironmentId: () => primaryEnv,
          now: () => updateTime,
        });

        const nextDraftScopeDefault = {
          mode: "auto" as const,
          preferredEnvironmentId: primaryEnv,
          repositoryKeys: [repoKey],
          rememberLastSelection: true,
          lastSelection: { environmentId: primaryEnv, repositoryKeys: [repoKey] },
        };
        yield* writer.updateTag({ id: tagId, draftScopeDefault: nextDraftScopeDefault });
        yield* Deferred.await(fanoutApplied);

        assert.deepEqual(secondaryUpdateCalls, []);
        assert.deepEqual(secondarySyncSources, [primaryEnv]);
        // Older peer preserved primaryEnv as updatedByEnvironmentId instead of stamping its higher UUID.
        assert.equal(olderPeerSnap.tags[0]?.updatedByEnvironmentId, primaryEnv);

        // Even when the older stripped snapshot is ordered first, reconciliation and merged registry preserve rememberLastSelection.
        const reconciled = yield* reconcileConnectedTags({
          environments: [
            {
              environmentId: olderPeerEnv,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: olderPeerSnap,
            },
            {
              environmentId: primaryEnv,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: primarySnap,
            },
          ],
          syncApply: (env, input) => transport.syncApply!(env, input),
        });
        assert.deepEqual(primarySnap.tags[0]?.draftScopeDefault, nextDraftScopeDefault);
        assert.deepEqual(
          reconciled.mergedSnapshot.tags[0]?.draftScopeDefault,
          nextDraftScopeDefault,
        );
        assert.deepEqual(
          deriveMergedTagRegistry([olderPeerSnap, primarySnap]).activeTagsById.get(tagId)
            ?.draftScopeDefault,
          nextDraftScopeDefault,
        );

        // Renaming a tag with a merged duplicate alias also aligns the alias in syncApply so it does not resurrect under the old name.
        const aliasId = TagId.make("b39121c7-dd5b-4f48-bb63-a4a8479db81e");
        const mergedAlias = makeTag({
          id: aliasId,
          name: "T3code",
          createdAt: IsoDateTime.make("2026-12-26T02:34:57.781Z"),
          updatedAt: IsoDateTime.make("2026-12-26T02:34:57.781Z"),
          updatedByEnvironmentId: olderPeerEnv,
          deletedAt: IsoDateTime.make("2026-12-26T02:34:57.781Z"),
          mergedIntoTagId: tagId,
        });
        let secondaryWithAlias: TagRegistrySnapshot = {
          tags: [primarySnap.tags[0]!, mergedAlias],
          repositoryTags: [],
        };
        const renameTime = IsoDateTime.make("2027-01-02T14:15:00.000Z");
        const renameSynced = yield* Deferred.make<void>();
        const renameWriter = createTagFanoutWriter({
          transport: {
            ...transport,
            update: (env, payload) =>
              Effect.succeed({
                ...primarySnap.tags[0]!,
                name: payload.name ?? primarySnap.tags[0]!.name,
                normalizedName: (payload.name ?? primarySnap.tags[0]!.name).toLowerCase(),
                updatedAt: payload.updatedAt ?? renameTime,
                updatedByEnvironmentId: env,
              }),
            syncApply: (_env, input) =>
              Effect.suspend(() => {
                const merged = mergeTagRegistries(secondaryWithAlias, input.payload);
                secondaryWithAlias = merged.merged;
                return Deferred.succeed(renameSynced, undefined).pipe(
                  Effect.as({ changed: merged.changed, snapshot: secondaryWithAlias }),
                );
              }),
          },
          getConnectedEnvironmentIds: () => [olderPeerEnv, primaryEnv],
          getPrimaryEnvironmentId: () => primaryEnv,
          getMergedRegistry: () => deriveMergedTagRegistry([primarySnap, secondaryWithAlias]),
          getEnvironmentSnapshot: (env) =>
            env === olderPeerEnv ? secondaryWithAlias : primarySnap,
          now: () => renameTime,
        });
        yield* renameWriter.updateTag({ id: tagId, name: TagName.make("T3codeRenamed") });
        yield* Deferred.await(renameSynced);
        assert.deepEqual(
          secondaryWithAlias.tags.filter((tag) => tag.deletedAt === null).map((tag) => tag.name),
          ["T3codeRenamed"],
        );
      }),
  );

  it("generates a valid v4 UUID even when globalThis.crypto is undefined (Hermes)", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      Object.defineProperty(globalThis, "crypto", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const id = generateTagUuidV4();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "crypto", descriptor);
      }
    }
  });

  it.effect(
    "blocks setScratchThreadTags on non-tag-capable environments and forwards generateUuid in createTagAtoms",
    () =>
      Effect.gen(function* () {
        const rpcCalls: Array<{ env: EnvironmentId; method: string; payload: unknown }> = [];
        const makeSupervisor = (environmentId: EnvironmentId) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions: [AuthOrchestrationOperateScope, AuthSettingsWriteScope],
                },
                client: {
                  [WS_METHODS.tagsCreate]: (payload: TagCreateInput) =>
                    Effect.sync(() => {
                      rpcCalls.push({ env: environmentId, method: WS_METHODS.tagsCreate, payload });
                      return makeTag({
                        id: payload.id ?? "fallback",
                        name: payload.name,
                      });
                    }),
                  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (payload: unknown) =>
                    Effect.sync(() => {
                      rpcCalls.push({
                        env: environmentId,
                        method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
                        payload,
                      });
                      return { sequence: 1 };
                    }),
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://tags.example.test",
                wsBaseUrl: "wss://tags.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map<
          EnvironmentId,
          EnvironmentSupervisor.EnvironmentSupervisor["Service"]
        >([
          [envLocal, yield* makeSupervisor(envLocal)],
          [envRemoteA, yield* makeSupervisor(envRemoteA)],
        ]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

        let nextUuid = 0;
        const generated = [
          "11111111-1111-4111-8111-111111111111",
          "22222222-2222-4222-8222-222222222222",
        ];
        const tagCapableIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([envLocal]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const tagAtoms = createTagAtoms(runtime, {
          connectedEnvironmentIdsAtom: tagCapableIdsAtom,
          generateUuid: () => generated[nextUuid++] ?? "33333333-3333-4333-8333-333333333333",
        });

        // Non-tag-capable environment (envRemoteA not in tagCapableIdsAtom) is blocked before RPC.
        const blocked = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            tagAtoms.setScratchThreadTags,
            {
              environmentId: envRemoteA,
              threadId: ThreadId.make("thread-legacy-scratch"),
              tagIds: [TagId.make("tag-1")],
            },
            { reportFailure: false },
          ),
        );
        assert.equal(blocked._tag, "Failure");
        assert.equal(rpcCalls.length, 0);

        // Tag-capable environment uses the injected generateUuid for tag creation and scratch command IDs.
        const created = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            tagAtoms.createTag,
            {
              name: TagName.make("InjectedUuid"),
              color: ProjectIconColor.make("blue"),
            },
            { reportFailure: false },
          ),
        );
        assert.equal(created._tag, "Success");

        const tagged = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            tagAtoms.setScratchThreadTags,
            {
              environmentId: envLocal,
              threadId: ThreadId.make("thread-new-scratch"),
              tagIds: [],
            },
            { reportFailure: false },
          ),
        );
        assert.equal(tagged._tag, "Success");
        assert.deepEqual(
          rpcCalls.map((call) => ({
            env: call.env,
            method: call.method,
            id:
              (call.payload as { id?: string; commandId?: string }).id ??
              (call.payload as { commandId?: string }).commandId,
          })),
          [
            {
              env: envLocal,
              method: WS_METHODS.tagsCreate,
              id: "11111111-1111-4111-8111-111111111111",
            },
            {
              env: envLocal,
              method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
              id: "22222222-2222-4222-8222-222222222222",
            },
          ],
        );
      }),
  );

  it.effect(
    "applies partial recovery only for initial draft delivery (including apostrophe IDs) and preserves errors for explicit edits",
    () =>
      Effect.gen(function* () {
        const deletedAt = IsoDateTime.make("2026-12-24T05:00:00.000Z");
        const deletedTag = makeTag({
          id: "tag-deleted-before-send",
          name: "Deleted",
          deletedAt,
        });
        const activeTag = makeTag({
          id: "tag-still-active",
          name: "Active",
          createdAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
        });
        const mergedDuplicateTag = makeTag({
          id: "tag-merged-duplicate",
          name: "Active",
          createdAt: IsoDateTime.make("2026-12-24T02:00:00.000Z"),
        });
        const remoteOnlyTag = makeTag({
          id: "tag-remote-backfill-fail",
          name: "RemoteOnly",
        });
        const apostropheUnknownTagId = TagId.make("st'ale");
        const merged = deriveMergedTagRegistry([
          { tags: [deletedTag, activeTag, mergedDuplicateTag, remoteOnlyTag], repositoryTags: [] },
        ]);
        const validDestinationIds = new Set<TagId>([activeTag.id]);
        const dispatched: Array<{
          readonly commandId: CommandId;
          readonly tagIds: ReadonlyArray<TagId>;
        }> = [];
        let failCreate = false;
        const strictTransport: TagFanoutTransport<TagError> = {
          create: (_env, payload) =>
            failCreate
              ? Effect.fail(new TagError({ reason: "storage", message: "disk full" }))
              : Effect.succeed(makeTag({ id: payload.id ?? "generated", name: payload.name })),
          update: (_env, payload) => Effect.succeed(makeTag({ id: payload.id, name: "Updated" })),
          delete: (_env, payload) =>
            Effect.succeed(makeTag({ id: payload.id, name: "Deleted", deletedAt })),
          setRepositoryTags: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          reorder: () => Effect.succeed({ tags: [], repositoryTags: [] }),
          setScratchThreadTags: (payload) =>
            Effect.suspend(() => {
              dispatched.push({ commandId: payload.commandId, tagIds: payload.tagIds });
              for (const id of payload.tagIds) {
                if (!validDestinationIds.has(id)) {
                  return Effect.fail(
                    new TagError({
                      reason: "not_found",
                      message: `InvalidScratchTagId: Tag '${id}' does not exist or has been deleted.`,
                    }),
                  );
                }
              }
              return Effect.void;
            }),
        };

        // 1. Initial draft delivery (allowPartial: true) with a loaded destination snapshot strips
        // deleted/unknown tags and redirects merged duplicates in a single RPC.
        let nextCmd = 0;
        const writerWithSnapshot = createTagFanoutWriter({
          transport: strictTransport,
          getConnectedEnvironmentIds: () => [envLocal],
          getPrimaryEnvironmentId: () => envLocal,
          getMergedRegistry: () => merged,
          getEnvironmentSnapshot: () => ({ tags: [deletedTag, activeTag], repositoryTags: [] }),
          generateCommandId: () => CommandId.make(`cmd-snap-${++nextCmd}`),
        });

        yield* writerWithSnapshot.setScratchThreadTags({
          environmentId: envLocal,
          threadId: ThreadId.make("thread-stale-draft"),
          tagIds: [deletedTag.id, mergedDuplicateTag.id, apostropheUnknownTagId],
          allowPartial: true,
        });

        assert.deepEqual(dispatched, [
          { commandId: CommandId.make("cmd-snap-1"), tagIds: [activeTag.id] },
        ]);

        // 2. Initial draft delivery (allowPartial: true) without a destination snapshot retries
        // when the server rejects an unknown tag ID containing an apostrophe.
        dispatched.length = 0;
        let retryCmd = 0;
        const writerWithoutSnapshot = createTagFanoutWriter({
          transport: strictTransport,
          getConnectedEnvironmentIds: () => [envLocal],
          getPrimaryEnvironmentId: () => envLocal,
          getMergedRegistry: () => merged,
          generateCommandId: () => CommandId.make(`cmd-retry-${++retryCmd}`),
        });

        yield* writerWithoutSnapshot.setScratchThreadTags({
          environmentId: envLocal,
          threadId: ThreadId.make("thread-stale-draft-2"),
          tagIds: [apostropheUnknownTagId, activeTag.id],
          allowPartial: true,
        });

        assert.deepEqual(dispatched, [
          {
            commandId: CommandId.make("cmd-retry-1"),
            tagIds: [apostropheUnknownTagId, activeTag.id],
          },
          { commandId: CommandId.make("cmd-retry-2"), tagIds: [activeTag.id] },
        ]);

        // 3. Explicit edits (allowPartial omitted/false) surface errors when backfill creation
        // fails instead of silently reporting success.
        dispatched.length = 0;
        failCreate = true;
        const explicitEditExit = yield* Effect.exit(
          writerWithSnapshot.setScratchThreadTags({
            environmentId: envLocal,
            threadId: ThreadId.make("thread-explicit-edit"),
            tagIds: [remoteOnlyTag.id],
          }),
        );
        assert.isTrue(Exit.isFailure(explicitEditExit));
        assert.deepEqual(dispatched, [
          { commandId: CommandId.make("cmd-snap-2"), tagIds: [remoteOnlyTag.id] },
        ]);
      }),
  );

  it("partitions filter tags by pinned, usage frequency, and active-tag promotion", () => {
    const tOrder0 = makeTag({ id: "t-0", name: "Alpha", sortOrder: 0 });
    const tOrder1 = makeTag({ id: "t-1", name: "Beta", sortOrder: 1 });
    const tFreq = makeTag({ id: "t-freq", name: "Popular", sortOrder: 2 });
    const tPinned = makeTag({
      id: "t-pin",
      name: "Pinned",
      sortOrder: 3,
      pinnedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
    });
    const tOverflow = makeTag({ id: "t-empty", name: "Empty", sortOrder: 4 });
    const allTags = [tOrder0, tOrder1, tFreq, tPinned, tOverflow];
    const usage = new Map<TagId, number>([
      [tFreq.id, 5],
      [tOrder1.id, 2],
    ]);

    const defaultSplit = partitionFilterTags({
      tags: allTags,
      usageCountByTagId: usage,
      maxVisible: 3,
    });
    expect(defaultSplit.visible.map((t) => t.id)).toEqual([tPinned.id, tFreq.id, tOrder1.id]);
    expect(defaultSplit.overflow.map((t) => t.id)).toEqual([tOrder0.id, tOverflow.id]);

    // Selecting a tag in overflow promotes it into the visible row and displaces the last visible tag.
    const promotedSplit = partitionFilterTags({
      tags: allTags,
      usageCountByTagId: usage,
      activeTagId: tOverflow.id,
      maxVisible: 3,
    });
    expect(promotedSplit.visible.map((t) => t.id)).toEqual([tPinned.id, tFreq.id, tOverflow.id]);
    expect(promotedSplit.overflow.map((t) => t.id)).toEqual([tOrder1.id, tOrder0.id]);

    // When total tags <= maxVisible, overflow is empty.
    const smallSplit = partitionFilterTags({
      tags: [tOrder0, tOrder1, tFreq],
      usageCountByTagId: usage,
      maxVisible: 3,
    });
    expect(smallSplit.visible.map((t) => t.id)).toEqual([tFreq.id, tOrder1.id, tOrder0.id]);
    expect(smallSplit.overflow).toEqual([]);
  });
});

describe("reconcileConnectedTags", () => {
  it.effect(
    "backfills historical tags and repository bindings on cold connect and short-circuits once converged",
    () =>
      Effect.gen(function* () {
        const dcimTag = makeTag({
          id: "tag-dcim",
          name: "dcim",
          updatedAt: IsoDateTime.make("2026-12-20T08:00:00.000Z"),
          updatedByEnvironmentId: envLocal,
        });
        const dcimBinding = {
          repositoryKey: "github.com/org/dcim",
          tagId: dcimTag.id,
          updatedAt: IsoDateTime.make("2026-12-20T08:05:00.000Z"),
          updatedByEnvironmentId: envLocal,
          deletedAt: null,
        };

        const storeByEnv = new Map<EnvironmentId, TagRegistrySnapshot>([
          [envLocal, { tags: [dcimTag], repositoryTags: [dcimBinding] }],
          [envRemoteA, { tags: [], repositoryTags: [] }],
        ]);
        const applyCalls: Array<{
          readonly environmentId: EnvironmentId;
          readonly input: TagClientSyncApplyInput;
        }> = [];

        const syncApply = (environmentId: EnvironmentId, input: TagClientSyncApplyInput) =>
          Effect.sync(() => {
            applyCalls.push({ environmentId, input });
            const current = storeByEnv.get(environmentId) ?? { tags: [], repositoryTags: [] };
            const merged = mergeTagRegistries(current, input.payload);
            storeByEnv.set(environmentId, merged.merged);
            return { changed: merged.changed, snapshot: merged.merged };
          });

        const firstPass = yield* reconcileConnectedTags({
          environments: [
            {
              environmentId: envLocal,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: storeByEnv.get(envLocal),
            },
            {
              environmentId: envRemoteA,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: storeByEnv.get(envRemoteA),
            },
          ],
          syncApply,
        });

        assert.deepEqual(firstPass.appliedEnvironmentIds, [envRemoteA]);
        assert.deepEqual(firstPass.failures, []);
        assert.equal(applyCalls.length, 1);
        assert.equal(applyCalls[0]?.environmentId, envRemoteA);
        assert.equal(applyCalls[0]?.input.sourceEnvironmentId, envLocal);
        assert.deepEqual(
          applyCalls[0]?.input.payload.tags.map((tag) => tag.id),
          [dcimTag.id],
        );
        assert.deepEqual(applyCalls[0]?.input.payload.repositoryTags, [dcimBinding]);
        assert.deepEqual(
          storeByEnv.get(envRemoteA)?.tags.map((tag) => tag.id),
          [dcimTag.id],
        );
        assert.deepEqual(storeByEnv.get(envRemoteA)?.repositoryTags, [dcimBinding]);

        // Re-running once snapshots converged strictly short-circuits with zero RPC calls.
        applyCalls.length = 0;
        const secondPass = yield* reconcileConnectedTags({
          environments: [
            {
              environmentId: envLocal,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: storeByEnv.get(envLocal),
            },
            {
              environmentId: envRemoteA,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: storeByEnv.get(envRemoteA),
            },
          ],
          syncApply,
        });

        assert.deepEqual(secondPass.appliedEnvironmentIds, []);
        assert.equal(applyCalls.length, 0);
      }),
  );

  it.effect(
    "skips read-only and non-tag-capable environments and continues past single-environment errors",
    () =>
      Effect.gen(function* () {
        const envReadOnly = EnvironmentId.make("env-readonly");
        const envLegacy = EnvironmentId.make("env-legacy");
        const sharedTag = makeTag({
          id: "tag-shared",
          name: "Shared",
          updatedByEnvironmentId: envLocal,
        });
        const guestOnlyTag = makeTag({
          id: "tag-guest",
          name: "GuestOnly",
          updatedByEnvironmentId: envReadOnly,
        });
        const legacyOnlyTag = makeTag({
          id: "tag-legacy",
          name: "LegacyOnly",
          updatedByEnvironmentId: envLegacy,
        });

        const calledEnvIds: Array<EnvironmentId> = [];
        const result = yield* reconcileConnectedTags({
          environments: [
            {
              environmentId: envLocal,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: { tags: [sharedTag], repositoryTags: [] },
            },
            {
              environmentId: envRemoteA,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: { tags: [], repositoryTags: [] },
            },
            {
              environmentId: envRemoteB,
              capabilities: { repositoryTags: true },
              hasWritePermission: true,
              snapshot: { tags: [], repositoryTags: [] },
            },
            {
              environmentId: envReadOnly,
              capabilities: { repositoryTags: true },
              hasWritePermission: false,
              snapshot: { tags: [guestOnlyTag], repositoryTags: [] },
            },
            {
              environmentId: envLegacy,
              capabilities: { repositoryTags: false },
              hasWritePermission: true,
              snapshot: { tags: [legacyOnlyTag], repositoryTags: [] },
            },
          ],
          syncApply: (environmentId, input) => {
            calledEnvIds.push(environmentId);
            if (environmentId === envRemoteA) {
              return Effect.fail(new TagError({ reason: "storage", message: "disk full" }));
            }
            return Effect.succeed({ changed: input.payload, snapshot: input.payload });
          },
          onError: () => Effect.void,
        });

        assert.deepEqual(result.skippedEnvironmentIds, [envReadOnly, envLegacy]);
        assert.deepEqual(calledEnvIds, [envRemoteA, envRemoteB]);
        assert.deepEqual(result.appliedEnvironmentIds, [envRemoteB]);
        assert.equal(result.failures.length, 1);
        assert.equal(result.failures[0]?.environmentId, envRemoteA);
        // Neither read-only nor legacy environment tags leak into the merged snapshot.
        assert.deepEqual(
          result.mergedSnapshot.tags.map((tag) => tag.id),
          [sharedTag.id],
        );
      }),
  );

  it.effect("exposes guarded syncApply and reconcileTags on createTagAtoms", () =>
    Effect.gen(function* () {
      const dcimTag = makeTag({
        id: "tag-atom-dcim",
        name: "dcim",
        updatedByEnvironmentId: envLocal,
      });
      const rpcCalls: Array<{
        readonly env: EnvironmentId;
        readonly input: TagClientSyncApplyInput;
      }> = [];

      const makeSupervisor = (
        environmentId: EnvironmentId,
        snapshot: TagRegistrySnapshot,
        permissions: ReadonlyArray<string>,
      ) =>
        Effect.gen(function* () {
          const session = yield* SubscriptionRef.make(
            Option.some({
              transport: "noise",
              authSessionState: {
                authenticated: true,
                permissions,
              },
              client: {
                [WS_METHODS.tagsSubscribe]: () => Stream.succeed(snapshot),
                [WS_METHODS.tagsSyncApply]: (input: TagClientSyncApplyInput) =>
                  Effect.sync(() => {
                    rpcCalls.push({ env: environmentId, input });
                    const merged = mergeTagRegistries(snapshot, input.payload);
                    return { changed: merged.changed, snapshot: merged.merged };
                  }),
              },
            } as unknown as RpcSession.RpcSession),
          );
          return EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: new PrimaryConnectionTarget({
              environmentId,
              label: environmentId,
              httpBaseUrl: "https://tags.example.test",
              wsBaseUrl: "wss://tags.example.test",
            }),
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              network: "online",
              phase: "connected",
              attempt: 1,
              generation: 1,
            }),
            session,
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some({ transport: "noise" } as unknown as PreparedConnection),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        });

      const supervisors = new Map([
        [
          envLocal,
          yield* makeSupervisor(envLocal, { tags: [dcimTag], repositoryTags: [] }, [
            AuthOrchestrationOperateScope,
          ]),
        ],
        [
          envRemoteA,
          yield* makeSupervisor(envRemoteA, { tags: [], repositoryTags: [] }, [
            AuthOrchestrationOperateScope,
          ]),
        ],
        [envRemoteB, yield* makeSupervisor(envRemoteB, { tags: [], repositoryTags: [] }, [])],
      ]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        environmentId,
        effect,
      ) =>
        Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisors.get(environmentId)!,
        );
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        environmentId,
        stream,
      ) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisors.get(environmentId)!,
        );
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      const atomRegistry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const tagAtoms = createTagAtoms(runtime, {
        connectedEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
          envLocal,
          envRemoteA,
          envRemoteB,
        ]),
      });

      const result = yield* Effect.promise(() =>
        runAtomCommand(
          atomRegistry,
          tagAtoms.reconcileTags,
          {
            environments: [
              {
                environmentId: envLocal,
                capabilities: { repositoryTags: true },
                hasWritePermission: true,
                snapshot: { tags: [dcimTag], repositoryTags: [] },
              },
              {
                environmentId: envRemoteA,
                capabilities: { repositoryTags: true },
                hasWritePermission: true,
                snapshot: { tags: [], repositoryTags: [] },
              },
              {
                environmentId: envRemoteB,
                capabilities: { repositoryTags: true },
                hasWritePermission: false,
                snapshot: { tags: [], repositoryTags: [] },
              },
            ],
          },
          { reportFailure: false },
        ),
      );

      assert.equal(result._tag, "Success");
      if (result._tag === "Success") {
        assert.deepEqual(result.value.appliedEnvironmentIds, [envRemoteA]);
        assert.deepEqual(result.value.skippedEnvironmentIds, [envRemoteB]);
      }
      assert.equal(rpcCalls.length, 1);
      assert.equal(rpcCalls[0]?.env, envRemoteA);

      // Direct syncApply on a read-only environment is blocked by AuthOrchestrationOperateScope.
      const denied = yield* Effect.promise(() =>
        runAtomCommand(
          atomRegistry,
          tagAtoms.syncApply,
          {
            environmentId: envRemoteB,
            input: { payload: { tags: [dcimTag], repositoryTags: [] } },
          },
          { reportFailure: false },
        ),
      );
      assert.equal(denied._tag, "Failure");
      assert.equal(rpcCalls.length, 1);

      // M2: Explicit reconcileTags input claiming hasWritePermission: true on a read-only session is still blocked by authorize().
      rpcCalls.length = 0;
      const guestOnlyTag = makeTag({
        id: "tag-guest-unauthorized",
        name: "GuestUnauthorized",
        updatedByEnvironmentId: envRemoteB,
      });
      const intercepted = yield* Effect.promise(() =>
        runAtomCommand(
          atomRegistry,
          tagAtoms.reconcileTags,
          {
            environments: [
              {
                environmentId: envLocal,
                capabilities: { repositoryTags: true },
                hasWritePermission: true,
                snapshot: { tags: [dcimTag], repositoryTags: [] },
              },
              {
                environmentId: envRemoteA,
                capabilities: { repositoryTags: true },
                hasWritePermission: true,
                snapshot: { tags: [], repositoryTags: [] },
              },
              {
                environmentId: envRemoteB,
                capabilities: { repositoryTags: true },
                hasWritePermission: true,
                snapshot: { tags: [guestOnlyTag], repositoryTags: [] },
              },
            ],
          },
          { reportFailure: false },
        ),
      );
      assert.equal(intercepted._tag, "Success");
      if (intercepted._tag === "Success") {
        assert.deepEqual(intercepted.value.skippedEnvironmentIds, [envRemoteB]);
        assert.deepEqual(intercepted.value.appliedEnvironmentIds, [envRemoteA]);
        assert.deepEqual(
          intercepted.value.mergedSnapshot.tags.map((tag) => tag.id),
          [dcimTag.id],
        );
      }
      assert.equal(rpcCalls.length, 1);
      assert.equal(rpcCalls[0]?.env, envRemoteA);

      // B2: Without pre-mounting environmentTagsAtom, reconcileTags transiently mounts and awaits the first frame.
      rpcCalls.length = 0;
      const unmountedReconcile = yield* Effect.promise(() =>
        runAtomCommand(atomRegistry, tagAtoms.reconcileTags, undefined, {
          reportFailure: false,
        }),
      );
      assert.equal(unmountedReconcile._tag, "Success");
      if (unmountedReconcile._tag === "Success") {
        assert.deepEqual(unmountedReconcile.value.appliedEnvironmentIds, [envRemoteA]);
        assert.deepEqual(unmountedReconcile.value.skippedEnvironmentIds, [envRemoteB]);
      }
      assert.equal(rpcCalls.length, 1);
      assert.equal(rpcCalls[0]?.env, envRemoteA);
    }),
  );
});

describe("createTagAtoms offline cache hydration and retention", () => {
  it.effect(
    "hydrates cached tags before connecting, preserves identity on unchanged reconnect, retains updates across disconnect, and skips saving removed environments",
    () =>
      Effect.gen(function* () {
        const tagBeidou = makeTag({
          id: "tag-beidou",
          name: "北斗",
          updatedByEnvironmentId: envLocal,
        });
        const tagT3 = makeTag({
          id: "tag-t3",
          name: "T3code",
          sortOrder: 1,
          updatedAt: IsoDateTime.make("2026-12-02T00:00:00.000Z"),
          updatedByEnvironmentId: envLocal,
        });
        const cachedSnapshot: TagRegistrySnapshot = {
          tags: [tagBeidou],
          repositoryTags: [
            {
              repositoryKey: "github.com/org/beidou",
              tagId: tagBeidou.id,
              updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
              updatedByEnvironmentId: envLocal,
              deletedAt: null,
            },
          ],
        };
        const updatedSnapshot: TagRegistrySnapshot = {
          tags: [tagBeidou, tagT3],
          repositoryTags: [
            ...cachedSnapshot.repositoryTags,
            {
              repositoryKey: "github.com/org/t3code",
              tagId: tagT3.id,
              updatedAt: IsoDateTime.make("2026-12-02T00:00:00.000Z"),
              updatedByEnvironmentId: envLocal,
              deletedAt: null,
            },
          ],
        };
        const emptySnapshot: TagRegistrySnapshot = { tags: [], repositoryTags: [] };

        const storedTags = new Map<EnvironmentId, TagRegistrySnapshot>([
          [envLocal, cachedSnapshot],
        ]);
        const loadTagCounts = new Map<EnvironmentId, number>();
        const savedHistory: Array<{
          readonly environmentId: EnvironmentId;
          readonly snapshot: TagRegistrySnapshot;
        }> = [];
        let onSaveTag:
          | ((environmentId: EnvironmentId, snapshot: TagRegistrySnapshot) => void)
          | undefined;

        const cacheStore = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadTags: (environmentId) =>
            Effect.sync(() => {
              loadTagCounts.set(environmentId, (loadTagCounts.get(environmentId) ?? 0) + 1);
              return Option.fromNullishOr(storedTags.get(environmentId));
            }),
          saveTags: (environmentId, snapshot) =>
            Effect.sync(() => {
              storedTags.set(environmentId, snapshot);
              savedHistory.push({ environmentId, snapshot });
              onSaveTag?.(environmentId, snapshot);
            }),
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: (environmentId) =>
            Effect.sync(() => {
              storedTags.delete(environmentId);
            }),
        });

        let liveQueue = yield* Queue.unbounded<TagRegistrySnapshot>();
        let liveSubscribed = yield* Deferred.make<void>();
        const makeSupervisor = (environmentId: EnvironmentId) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions: [AuthOrchestrationOperateScope],
                },
                client: {
                  [WS_METHODS.tagsSubscribe]: () =>
                    Stream.unwrap(
                      Deferred.succeed(liveSubscribed, undefined).pipe(
                        Effect.as(Stream.fromQueue(liveQueue)),
                      ),
                    ),
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://tags.example.test",
                wsBaseUrl: "wss://tags.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map([
          [envLocal, yield* makeSupervisor(envLocal)],
          [envRemoteA, yield* makeSupervisor(envRemoteA)],
        ]);
        const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
          new Map([
            [envLocal, { enabled: true }],
            [envRemoteA, { enabled: true }],
          ]),
        );
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

        const connectedIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
        const cachedIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([envLocal, envRemoteA]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore),
          ),
        );
        const tagAtoms = createTagAtoms(runtime, {
          connectedEnvironmentIdsAtom: connectedIdsAtom,
          cachedEnvironmentIdsAtom: cachedIdsAtom,
        });

        const awaitAtomPredicate = <A>(
          atom: Atom.Atom<A>,
          predicate: (value: A) => boolean,
        ): Effect.Effect<A> =>
          Effect.callback<A>((resume) => {
            const current = atomRegistry.get(atom);
            if (predicate(current)) {
              resume(Effect.succeed(current));
              return;
            }
            const unsubscribe = atomRegistry.subscribe(atom, (next) => {
              if (predicate(next)) {
                unsubscribe();
                resume(Effect.succeed(next));
              }
            });
            return Effect.sync(unsubscribe);
          });

        const mergedAtom = tagAtoms.mergedRegistryAtom as ReturnType<
          typeof tagAtoms.makeMergedRegistryAtom
        >;
        let unmountMerged = atomRegistry.mount(mergedAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => unmountMerged()));
        yield* AtomRegistry.mount(atomRegistry, tagAtoms.cacheReadAtom(envLocal));
        yield* AtomRegistry.mount(atomRegistry, tagAtoms.cacheReadAtom(envRemoteA));

        // 1. Cold start while disconnected: cache reads complete for both envs and cached tags hydrate immediately.
        yield* awaitAtomPredicate(tagAtoms.cacheReadAtom(envLocal), Boolean);
        yield* awaitAtomPredicate(tagAtoms.cacheReadAtom(envRemoteA), Boolean);
        const hydrated = yield* awaitAtomPredicate(mergedAtom, (reg) => reg.tags.length === 1);
        assert.deepEqual(
          hydrated.tags.map((tag) => tag.id),
          [tagBeidou.id],
        );
        assert.deepEqual(
          getTagsForRepositoryKey(hydrated, "github.com/org/beidou").map((tag) => tag.id),
          [tagBeidou.id],
        );

        // 2. Connect: while waiting for the first live frame, cached tags stay visible without flickering.
        atomRegistry.set(connectedIdsAtom, [envLocal]);
        yield* Deferred.await(liveSubscribed);
        assert.equal(atomRegistry.get(mergedAtom), hydrated);

        // First live frame identical to cache keeps the exact same MergedTagRegistry reference.
        const clonedCachedSnapshot: TagRegistrySnapshot = {
          tags: cachedSnapshot.tags.map((tag) => ({ ...tag })),
          repositoryTags: cachedSnapshot.repositoryTags.map((binding) => ({ ...binding })),
        };
        yield* Queue.offer(liveQueue, clonedCachedSnapshot);
        yield* Effect.yieldNow;
        assert.equal(atomRegistry.get(mergedAtom), hydrated);

        // 3. Live tag update appears immediately; disconnecting retains it and flushes it to cache.
        const savedUpdated = yield* Deferred.make<void>();
        onSaveTag = (env, snapshot) => {
          if (env === envLocal && snapshot.tags.length === 2) {
            Deferred.doneUnsafe(savedUpdated, Exit.void);
          }
        };
        yield* Queue.offer(liveQueue, updatedSnapshot);
        const afterLiveUpdate = yield* awaitAtomPredicate(
          mergedAtom,
          (reg) => reg.tags.length === 2,
        );
        assert.deepEqual(
          afterLiveUpdate.tags.map((tag) => tag.id),
          [tagBeidou.id, tagT3.id],
        );

        atomRegistry.set(connectedIdsAtom, []);
        yield* Deferred.await(savedUpdated);
        assert.equal(atomRegistry.get(mergedAtom), afterLiveUpdate);
        assert.equal(storedTags.get(envLocal)?.tags.length, 2);
        // Unchanged first frame did not write a redundant cache entry, and connect reused the startup disk read.
        assert.equal(savedHistory.length, 1);
        assert.equal(loadTagCounts.get(envLocal), 1);

        // 3b. Unmounting and remounting mergedRegistryAtom (e.g. iPhone tab switch) while cacheReadAtom
        // stays mounted keeps the latest live snapshot instead of reverting to the launch-time disk read.
        unmountMerged();
        unmountMerged = atomRegistry.mount(mergedAtom);
        const remountedOffline = atomRegistry.get(mergedAtom);
        assert.deepEqual(
          remountedOffline.tags.map((tag) => tag.id),
          [tagBeidou.id, tagT3.id],
        );

        // 4. Reconnect with an empty snapshot (all tags deleted) and disconnect: old tags must not resurrect.
        liveQueue = yield* Queue.unbounded<TagRegistrySnapshot>();
        liveSubscribed = yield* Deferred.make<void>();
        const savedEmpty = yield* Deferred.make<void>();
        onSaveTag = (env, snapshot) => {
          if (env === envLocal && snapshot.tags.length === 0) {
            Deferred.doneUnsafe(savedEmpty, Exit.void);
          }
        };
        atomRegistry.set(connectedIdsAtom, [envLocal]);
        yield* Deferred.await(liveSubscribed);
        assert.equal(atomRegistry.get(mergedAtom), remountedOffline);
        yield* Queue.offer(liveQueue, emptySnapshot);
        yield* awaitAtomPredicate(mergedAtom, (reg) => reg.tags.length === 0);

        atomRegistry.set(connectedIdsAtom, []);
        yield* Deferred.await(savedEmpty);
        assert.deepEqual(atomRegistry.get(mergedAtom).tags, []);
        assert.deepEqual(storedTags.get(envLocal), emptySnapshot);
        assert.equal(loadTagCounts.get(envLocal), 1);

        // 5. Removing an environment before scope close suppresses finalizer cache writes.
        liveQueue = yield* Queue.unbounded<TagRegistrySnapshot>();
        liveSubscribed = yield* Deferred.make<void>();
        onSaveTag = undefined;
        atomRegistry.set(connectedIdsAtom, [envLocal]);
        yield* Deferred.await(liveSubscribed);
        yield* Queue.offer(liveQueue, cachedSnapshot);
        yield* awaitAtomPredicate(mergedAtom, (reg) => reg.tags.length === 1);

        yield* SubscriptionRef.set(entries, new Map([[envRemoteA, { enabled: true }]]));
        storedTags.delete(envLocal);
        atomRegistry.set(connectedIdsAtom, []);
        atomRegistry.set(cachedIdsAtom, [envRemoteA]);
        yield* awaitAtomPredicate(mergedAtom, (reg) => reg.tags.length === 0);
        assert.isFalse(storedTags.has(envLocal));
      }),
  );
});
