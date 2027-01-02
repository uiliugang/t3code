import {
  BoardId,
  BoardMemberHandle,
  CoordinationBoardCircuitState,
  CoordinationBoardGuardrails,
  CoordinationBoardMember,
  CoordinationBoardPostMessageResult,
  CoordinationBoardReadResult,
  CoordinationBoardStatus,
  EnvironmentId,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as CoordinationBoardService from "../../../orchestration-v2/board/CoordinationBoardService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Invocation from "../../McpInvocationContext.ts";

const dependencies = [
  Invocation.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CoordinationBoardService.CoordinationBoardService,
];

const guardrailField = (minimum: number, maximum: number) =>
  Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const BoardGuardrailPatch = Schema.Struct({
  maxPairConsecutiveWakes: guardrailField(1, 10),
  pairWindowMinutes: guardrailField(1, 60),
  maxBoardAutoWakes: guardrailField(1, 40),
  boardWindowMinutes: guardrailField(1, 120),
  maxMessages: guardrailField(10, 500),
  targetCooldownSeconds: guardrailField(0, 300),
  maxMentionsPerPost: guardrailField(1, 3),
  maxAutoWakesPerPost: guardrailField(1, 2),
});

const BoardSetupMember = Schema.Struct({
  handle: BoardMemberHandle,
  role: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
});

const BoardSetupResult = Schema.Struct({
  boardId: BoardId,
  hostEnvironmentId: EnvironmentId,
  ownerThreadId: ThreadId,
  status: CoordinationBoardStatus,
  members: Schema.Array(CoordinationBoardMember),
  guardrails: CoordinationBoardGuardrails,
  circuitState: CoordinationBoardCircuitState,
});

const BoardSetupTool = Tool.make("board_setup", {
  description:
    "Create or update this thread's Coordination Board and roster (local or linked-machine threads). Coordinator-only. Omit to auto-join via delegate_task.",
  parameters: Schema.Struct({
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    workItemId: Schema.optional(WorkItemId),
    guardrails: Schema.optional(BoardGuardrailPatch),
    members: Schema.optional(Schema.Array(BoardSetupMember).check(Schema.isMaxLength(32))),
    removeHandles: Schema.optional(Schema.Array(BoardMemberHandle).check(Schema.isMaxLength(32))),
  }),
  success: BoardSetupResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Set up a coordination board")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients);

export const BoardPostTool = Tool.make("board_post", {
  description:
    "Post a concise handoff message (#seq) to a Coordination Board and optionally @mention registered handles to wake idle peers (0-token sleep; no @all). End your turn after posting.",
  parameters: Schema.Struct({
    boardId: Schema.optional(BoardId),
    hostEnvironmentId: Schema.optional(EnvironmentId),
    body: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
    mentions: Schema.optional(Schema.Array(Schema.String)),
    replyToSeq: Schema.optional(PositiveInt),
    wake: Schema.optional(Schema.Boolean),
    clientRequestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  success: CoordinationBoardPostMessageResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Post to a coordination board")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const BoardReadTool = Tool.make("board_read", {
  description:
    "Read incremental Coordination Board messages since sinceSeq and live member states (working/waiting/completed). Registered members only; never poll in a loop.",
  parameters: Schema.Struct({
    boardId: Schema.optional(BoardId),
    hostEnvironmentId: Schema.optional(EnvironmentId),
    sinceSeq: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
  }),
  success: CoordinationBoardReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a coordination board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const BoardToolkit = Toolkit.make(BoardSetupTool, BoardPostTool, BoardReadTool);
