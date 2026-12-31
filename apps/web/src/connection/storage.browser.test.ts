import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectIconColor,
  ProjectId,
  ProviderInstanceId,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type TagRegistrySnapshot,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-storage-browser");
const PROJECT_ID = ProjectId.make("project-storage-browser");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");

function threadSnapshot(
  snapshotSequence: number,
  text: string,
  itemCount = 1,
): OrchestrationV2ThreadDetailSnapshot {
  const turnItems = Array.from({ length: itemCount }, (_, index) => ({
    id: TurnItemId.make(`notice-${snapshotSequence}-${index}`),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: index,
    status: "completed" as const,
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "system_notice" as const,
    message: text,
  }));
  return {
    snapshotSequence,
    projection: {
      thread: {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        providerInstanceId: PROVIDER_INSTANCE_ID,
        modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          rootThreadId: THREAD_ID,
          parentThreadId: null,
          relationshipToParent: null,
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
        settledOverride: null,
        settledAt: NOW,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems,
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: turnItems.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: THREAD_ID,
        sourceItemId: item.id,
        item,
      })),
      updatedAt: NOW,
    },
  };
}

const EMPTY_VCS_REFS: VcsListRefsResult = {
  refs: [],
  isRepo: true,
  hasPrimaryRemote: false,
  nextCursor: null,
  totalCount: 0,
};

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const cache = yield* Persistence.EnvironmentCacheStore;
      const first = EnvironmentId.make("query-first");
      const second = EnvironmentId.make("query-second");
      const tagId = TagId.make("11111111-1111-4111-8111-111111111111");
      const timestamp = IsoDateTime.make("2026-12-24T00:00:00.000Z");
      const snapshot: TagRegistrySnapshot = {
        tags: [
          {
            id: tagId,
            name: TagName.make("T3code"),
            normalizedName: "t3code",
            color: ProjectIconColor.make("blue"),
            sortOrder: 0,
            pinnedAt: null,
            createdAt: timestamp,
            updatedAt: timestamp,
            updatedByEnvironmentId: first,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [
          {
            repositoryKey: TrimmedNonEmptyString.make("github.com/org/t3code"),
            tagId,
            updatedAt: timestamp,
            updatedByEnvironmentId: first,
            deletedAt: null,
          },
        ],
      };

      yield* store.save(first, "pr", "cached");
      yield* cache.saveTags(first, snapshot);
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(second, "pr")).toEqual(Option.none());
      expect(yield* cache.loadTags(first)).toEqual(Option.some(snapshot));
      expect(yield* cache.loadTags(second)).toEqual(Option.none());

      yield* cache.clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
      expect(yield* cache.loadTags(first)).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect(
    "removes batched vcs refs and round-trips a multi-chunk compressed thread snapshot",
    () =>
      Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("storage-browser");
        const otherEnvironmentId = EnvironmentId.make("storage-browser-other");
        yield* cache.saveVcsRefs(environmentId, "/repo-a", EMPTY_VCS_REFS);
        yield* cache.saveVcsRefs(environmentId, "/repo-b", EMPTY_VCS_REFS);
        yield* cache.saveVcsRefs(environmentId, "/repo-c", EMPTY_VCS_REFS);
        yield* cache.saveVcsRefs(otherEnvironmentId, "/repo-a", EMPTY_VCS_REFS);
        yield* cache.saveVcsRefs(otherEnvironmentId, "/repo-d", EMPTY_VCS_REFS);

        expect((yield* cache.listVcsRefsCwds!(environmentId)).toSorted()).toEqual([
          "/repo-a",
          "/repo-b",
          "/repo-c",
        ]);
        expect((yield* cache.listVcsRefsCwds!(otherEnvironmentId)).toSorted()).toEqual([
          "/repo-a",
          "/repo-d",
        ]);

        yield* cache.removeVcsRefsBatch!(environmentId, []);
        yield* cache.removeVcsRefsBatch!(environmentId, ["/repo-a", "/repo-b"]);
        expect(yield* cache.loadVcsRefs(environmentId, "/repo-a")).toEqual(Option.none());
        expect(yield* cache.loadVcsRefs(environmentId, "/repo-b")).toEqual(Option.none());
        expect(yield* cache.loadVcsRefs(environmentId, "/repo-c")).toEqual(
          Option.some(EMPTY_VCS_REFS),
        );
        expect(yield* cache.listVcsRefsCwds!(environmentId)).toEqual(["/repo-c"]);
        expect((yield* cache.listVcsRefsCwds!(otherEnvironmentId)).toSorted()).toEqual([
          "/repo-a",
          "/repo-d",
        ]);

        const snapshot = threadSnapshot(1, "payload ".repeat(400), 30);
        yield* cache.saveThread(environmentId, snapshot);
        expect(yield* cache.loadThread(environmentId, THREAD_ID)).toEqual(Option.some(snapshot));
      }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
