import {
  OrchestratorMcpFailure,
  PositiveInt,
  SkillId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SkillManager from "../../../skills/SkillManager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, SkillManager.SkillManager];

const SkillListItem = Schema.Struct({
  skillId: SkillId,
  name: Schema.String,
  description: Schema.String,
  hasScripts: Schema.Boolean,
  hasReferences: Schema.Boolean,
});

const SkillListTool = Tool.make("t3_skill_list", {
  description:
    "List managed skills available in this session. Optional query filters by name or description.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  success: Schema.Struct({
    skills: Schema.Array(SkillListItem),
    totalMatched: Schema.Int,
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List session managed skills")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SkillReadTool = Tool.make("t3_skill_read", {
  description:
    "Read SKILL.md or a package file from one of this session's managed skills. Supports line paging.",
  parameters: Schema.Struct({
    skill: TrimmedNonEmptyString,
    file: Schema.optional(TrimmedNonEmptyString),
    startLine: Schema.optional(PositiveInt),
    maxLines: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))),
  }),
  success: Schema.Struct({
    skillId: SkillId,
    name: Schema.String,
    file: Schema.String,
    skillDir: Schema.NullOr(Schema.String),
    localExecutionAvailable: Schema.Boolean,
    content: Schema.String,
    startLine: PositiveInt,
    truncated: Schema.Boolean,
    nextStartLine: Schema.NullOr(PositiveInt),
    files: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a session managed skill")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SkillsRuntimeToolkit = Toolkit.make(SkillListTool, SkillReadTool);
