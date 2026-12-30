import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectIconColor,
  ProjectId,
  TagEntity,
  TagIconName,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    TagService.TagService,
  ],
};

const TagListTool = Tool.make("t3_tag_list", {
  ...shared,
  description: "List active Repo Tags & repository keys.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    includeEmpty: Schema.optional(Schema.Boolean),
    pinnedOnly: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    tags: Schema.Array(
      Schema.Struct({
        tag: TagEntity,
        repositoryKeys: Schema.Array(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const TagUpsertTool = Tool.make("t3_tag_upsert", {
  ...shared,
  description: "Create or update a Repo Tag.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    tagId: Schema.optional(TagId),
    name: TagName,
    color: Schema.optional(ProjectIconColor),
    icon: Schema.optional(Schema.NullOr(TagIconName)),
    sortOrder: Schema.optional(Schema.Number),
    pinned: Schema.optional(Schema.Boolean),
  }),
  success: TagEntity,
}).annotate(Tool.Destructive, true);

const TagDeleteTool = Tool.make("t3_tag_delete", {
  ...shared,
  description: "Soft-delete a Repo Tag and unbind it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    tagId: TagId,
  }),
  success: TagEntity,
}).annotate(Tool.Destructive, true);

const TagSetRepositoryTagsTool = Tool.make("t3_tag_set_repository_tags", {
  ...shared,
  description: "Replace tags for one repository (`repositoryKey` or `projectId`).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    repositoryKey: Schema.optional(TrimmedNonEmptyString),
    projectId: Schema.optional(ProjectId),
    tagIds: Schema.Array(TagId),
  }),
  success: Schema.Struct({
    repositoryKey: TrimmedNonEmptyString,
    tagIds: Schema.Array(TagId),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectService.ProjectService,
    ServerEnvironment.ServerEnvironment,
  ],
}).annotate(Tool.Destructive, true);

const TagSetScratchThreadTagsTool = Tool.make("t3_tag_set_scratch_thread_tags", {
  ...shared,
  description: "Set `scratchTags` on a scratch thread (0 repos).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: ThreadId,
    tagIds: Schema.Array(TagId),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    tagIds: Schema.Array(TagId),
  }),
  dependencies: [...shared.dependencies, SecureRandom.SecureRandom],
}).annotate(Tool.Destructive, true);

export const TagToolkit = Toolkit.make(
  TagListTool,
  TagUpsertTool,
  TagDeleteTool,
  TagSetRepositoryTagsTool,
  TagSetScratchThreadTagsTool,
);
