import {
  CommandId,
  OrchestratorMcpFailure,
  resolveActiveRepositoryBindings,
  resolveCanonicalTagId,
  resolveRepositoryKey,
  TrimmedNonEmptyString,
  type TagError,
  type TagId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { TagToolkit } from "./tools.ts";

const mapTagError = (error: TagError): OrchestratorMcpFailure =>
  error.reason === "storage"
    ? unavailable()
    : new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });

const formatDispatchFailure = (error: unknown): OrchestratorMcpFailure => {
  const cause =
    typeof error === "object" && error !== null && "cause" in error
      ? (error as { readonly cause?: unknown }).cause
      : undefined;
  const causeMessage = cause instanceof Error ? cause.message : "";
  if (causeMessage.includes("InvalidScratchTagTarget")) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: causeMessage,
    });
  }
  return new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      error instanceof Error ? error.message : "Could not update scratch tags on this thread.",
  });
};

export const layer = McpToolAccess.toLayer(TagToolkit, {
  t3_tag_list: McpToolAccess.reads(({ includeEmpty, pinnedOnly }) =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      const entries = yield* tags
        .listActive({ includeEmpty, pinnedOnly })
        .pipe(Effect.mapError(mapTagError));
      return { tags: entries };
    }),
  ),
  t3_tag_upsert: McpToolAccess.writesEnvironment(({ tagId, name, color, sortOrder, pinned }) =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      return yield* tags
        .upsert({ id: tagId, name, color, sortOrder, pinned })
        .pipe(Effect.mapError(mapTagError));
    }),
  ),
  t3_tag_delete: McpToolAccess.writesEnvironment(({ tagId }) =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      return yield* tags.delete({ id: tagId }).pipe(Effect.mapError(mapTagError));
    }),
  ),
  t3_tag_set_repository_tags: McpToolAccess.writesEnvironment(
    ({ repositoryKey, projectId, tagIds }) =>
      Effect.gen(function* () {
        const tags = yield* TagService.TagService;
        let resolvedKey = repositoryKey;
        if (resolvedKey === undefined) {
          if (projectId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Provide either `repositoryKey` or a single-repository `projectId`.",
            });
          }
          const projects = yield* ProjectService.ProjectService;
          const environment = yield* ServerEnvironment.ServerEnvironment;
          const resolver = yield* Effect.serviceOption(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
          );
          const managedFolders = yield* Effect.serviceOption(
            ManagedProjectFolders.ManagedProjectFolders,
          );
          const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(project)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Project '${projectId}' was not found.`,
            });
          }
          const isScratch = Option.isSome(managedFolders)
            ? yield* managedFolders.value
                .isScratchProject(projectId)
                .pipe(Effect.orElseSucceed(() => false))
            : false;
          if (isScratch) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Scratch projects cannot carry repository tags. Use `t3_tag_set_scratch_thread_tags` on individual scratch threads instead.",
            });
          }
          if (
            project.value.workspaceConfig !== undefined &&
            project.value.workspaceConfig.roots.length > 1
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "This project contains multiple repositories. Pass a specific `repositoryKey` instead.",
            });
          }
          const workspaceRoot =
            project.value.workspaceConfig?.roots[0]?.sourcePath ?? project.value.workspaceRoot;
          const identity = Option.isSome(resolver)
            ? yield* resolver.value
                .resolve(workspaceRoot)
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          const descriptor = yield* environment.getDescriptor;
          resolvedKey = TrimmedNonEmptyString.make(
            resolveRepositoryKey({
              environmentId: descriptor.environmentId,
              workspaceRoot,
              repositoryIdentity: identity,
            }),
          );
        }
        const snapshot = yield* tags
          .setRepositoryTags({ repositoryKey: resolvedKey, tagIds })
          .pipe(Effect.mapError(mapTagError));
        const activeIds = resolveActiveRepositoryBindings(snapshot)
          .filter((binding) => binding.repositoryKey === resolvedKey)
          .map((binding) => binding.tagId);
        return { repositoryKey: resolvedKey, tagIds: activeIds };
      }),
  ),
  t3_tag_set_scratch_thread_tags: McpToolAccess.writesEnvironment(({ threadId, tagIds }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const tags = yield* TagService.TagService;
      const random = yield* SecureRandom.SecureRandom;
      const snapshot = yield* tags.snapshot.pipe(Effect.mapError(mapTagError));
      const tagsById = new Map(snapshot.tags.map((tag) => [tag.id, tag]));
      const canonical: Array<TagId> = [];
      const seen = new Set<TagId>();
      for (const requestedId of tagIds) {
        const resolved = resolveCanonicalTagId(requestedId, tagsById);
        const target = resolved === null ? undefined : tagsById.get(resolved);
        if (target === undefined || target.deletedAt !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Tag '${requestedId}' does not exist or has been deleted.`,
          });
        }
        if (!seen.has(target.id)) {
          seen.add(target.id);
          canonical.push(target.id);
        }
      }
      const uuid = yield* random.uuidV4().pipe(Effect.mapError(unavailable));
      yield* threads
        .dispatch({
          type: "thread.setScratchTags",
          commandId: CommandId.make(`mcp:tag:${threadId}:${uuid}`),
          threadId,
          tagIds: canonical,
          source: "manual",
        })
        .pipe(Effect.mapError(formatDispatchFailure));
      return { threadId, tagIds: canonical };
    }),
  ),
});
