import {
  BoardMemberHandle,
  type CoordinationBoardError,
  type EnvironmentId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tool from "effect/ai/Tool";

import * as CoordinationBoardService from "../../../orchestration-v2/board/CoordinationBoardService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { assertNotLinked, assertSameLink } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  type CallerLimits,
  assertTargetWithinLimits,
  readCaller,
  unavailable,
} from "../../threadAccess.ts";
import { BoardPostTool, BoardReadTool, BoardToolkit } from "./tools.ts";

const boardFailure = (error: CoordinationBoardError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "forbidden"
        ? "capability_denied"
        : error.code === "persistence" || error.code === "wake_failed"
          ? "orchestration_error"
          : "invalid_request",
    message: error.message,
  });

const threadRequired = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: `${operation} acts as the calling T3 thread, or a thread forwarded from a linked environment, so it needs an agent running inside T3 Code.`,
  });

type Scope = McpInvocationContext.McpInvocationScope;

const resolveActor = Effect.fnUntraced(function* (scope: Scope, limits: CallerLimits) {
  if (scope.thread !== undefined) {
    return {
      type: "agent" as const,
      environmentId: scope.environmentId,
      threadId: scope.thread.threadId,
      callerLimits: limits,
    } satisfies CoordinationBoardService.CoordinationBoardAgentCaller;
  }
  const client = scope.client;
  const sender =
    client?.linked === true && client.senderThread !== undefined ? client.senderThread : undefined;
  if (sender === undefined) return yield* threadRequired("This tool");
  if (
    client?.linked !== true ||
    client.peerEnvironmentId === undefined ||
    sender.environmentId === scope.environmentId ||
    sender.environmentId !== client.peerEnvironmentId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "The linked sender thread does not match this peer link's authenticated environment.",
    });
  }
  return {
    type: "agent" as const,
    environmentId: sender.environmentId,
    threadId: sender.threadId,
    callerLimits: limits,
    ...(client.label === undefined ? {} : { environmentLabel: client.label }),
  } satisfies CoordinationBoardService.CoordinationBoardAgentCaller;
});

const normalizeMentions = (mentions: ReadonlyArray<string> | undefined) =>
  mentions?.map((raw) => raw.trim().replace(/^@+/, "") as BoardMemberHandle);

const reversePeerLinkRequired = (environmentId: EnvironmentId, toolName: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `This environment is not linked to ${environmentId}, so ${toolName} cannot reach that board host (reverse_peer_link_required). Pair a reverse peer link to ${environmentId} (call t3_environment_link here with a pairing code from that machine), or report back in your normal turn output so the coordinator can relay it to the board.`,
  });

const forwardToBoardHost = Effect.fn("BoardMcp.forwardToBoardHost")(function* <T extends Tool.Any>(
  scope: Scope,
  tool: T,
  environmentId: EnvironmentId,
  params: Tool.Parameters<T>,
): Effect.fn.Return<Tool.Success<T>, OrchestratorMcpFailure> {
  if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  if (Option.isSome(links)) {
    const link = yield* links.value
      .get(environmentId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(link)) return yield* reversePeerLinkRequired(environmentId, tool.name);
  }
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  if (Option.isNone(forwarding)) return yield* reversePeerLinkRequired(environmentId, tool.name);
  return yield* forwarding.value.call(scope, tool, environmentId, params).pipe(
    Effect.catchIf(
      (error) => error.code === "invalid_request" && /not linked/i.test(error.message),
      () => Effect.fail(reversePeerLinkRequired(environmentId, tool.name)),
    ),
  );
});

export const layer = McpToolAccess.toLayer(BoardToolkit, {
  board_setup: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const scope = context.scope;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "board_setup");
      const threadId = threadScope.thread.threadId;
      const boards = yield* CoordinationBoardService.CoordinationBoardService;
      const members: Array<CoordinationBoardService.CoordinationBoardSetupMemberInput> = [];
      for (const member of input.members ?? []) {
        const environmentId = member.environmentId ?? scope.environmentId;
        if (environmentId === scope.environmentId) {
          const shell = yield* context.threads
            .getThreadShell(member.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell === null || shell.deletedAt !== null) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Thread "${member.threadId}" for @${member.handle} was not found in this environment.`,
            });
          }
          yield* assertTargetWithinLimits(context.limits, shell, scope.client);
          yield* assertSameLink(context, shell);
          members.push({
            handle: member.handle,
            ...(member.role === undefined ? {} : { role: member.role }),
            environmentId,
            threadId: member.threadId,
            providerInstanceId: shell.providerInstanceId,
            model: shell.modelSelection.model,
          });
        } else {
          if (scope.linkedEnvironments === false) {
            return yield* PeerForwarding.linkedEnvironmentsOff;
          }
          yield* assertNotLinked(context, "use this environment's links");
          const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
          const link = Option.isSome(links)
            ? yield* links.value.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()))
            : Option.none();
          if (Option.isNone(link)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Environment "${environmentId}" is not linked here. Link it before adding its threads to a coordination board.`,
            });
          }
          members.push({
            handle: member.handle,
            ...(member.role === undefined ? {} : { role: member.role }),
            environmentId,
            threadId: member.threadId,
            environmentLabel: link.value.label,
          });
        }
      }
      const board = yield* boards
        .setupBoard({
          ownerThreadId: threadId,
          callerThreadId: threadId,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.workItemId === undefined ? {} : { workItemId: input.workItemId }),
          ...(input.guardrails === undefined ? {} : { guardrails: input.guardrails }),
          ...(input.removeHandles === undefined ? {} : { removeHandles: input.removeHandles }),
          members,
        })
        .pipe(Effect.mapError(boardFailure));
      return {
        boardId: board.boardId,
        hostEnvironmentId: board.hostEnvironmentId,
        ownerThreadId: board.ownerThreadId,
        status: board.status,
        members: board.members,
        guardrails: board.guardrails,
        circuitState: board.circuitState,
      };
    }),
  ),
  board_post: McpToolAccess.writesAsThreadOrLinkedCaller((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const scope = context.scope;
      const mentions = normalizeMentions(input.mentions);
      const hostEnvironmentId = input.hostEnvironmentId;
      if (hostEnvironmentId !== undefined && hostEnvironmentId !== scope.environmentId) {
        return yield* forwardToBoardHost(scope, BoardPostTool, hostEnvironmentId, {
          ...(input.boardId === undefined ? {} : { boardId: input.boardId }),
          hostEnvironmentId,
          body: input.body,
          ...(mentions === undefined ? {} : { mentions }),
          ...(input.replyToSeq === undefined ? {} : { replyToSeq: input.replyToSeq }),
          ...(input.wake === undefined ? {} : { wake: input.wake }),
          ...(input.clientRequestId === undefined
            ? {}
            : { clientRequestId: input.clientRequestId }),
        });
      }
      const actor = yield* resolveActor(scope, context.limits);
      const boards = yield* CoordinationBoardService.CoordinationBoardService;
      return yield* boards
        .postMessage(
          {
            ...(input.boardId === undefined ? {} : { boardId: input.boardId }),
            body: input.body,
            ...(mentions === undefined ? {} : { mentions }),
            ...(input.replyToSeq === undefined ? {} : { replyToSeq: input.replyToSeq }),
            ...(input.wake === undefined ? {} : { wake: input.wake }),
            ...(input.clientRequestId === undefined
              ? {}
              : { clientRequestId: input.clientRequestId }),
          },
          actor,
        )
        .pipe(Effect.mapError(boardFailure));
    }),
  ),
  board_read: McpToolAccess.readsAsThreadOrLinkedCaller((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const scope = context.scope;
      const hostEnvironmentId = input.hostEnvironmentId;
      if (hostEnvironmentId !== undefined && hostEnvironmentId !== scope.environmentId) {
        return yield* forwardToBoardHost(scope, BoardReadTool, hostEnvironmentId, {
          ...(input.boardId === undefined ? {} : { boardId: input.boardId }),
          hostEnvironmentId,
          ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        });
      }
      const actor = yield* resolveActor(scope, context.limits);
      const boards = yield* CoordinationBoardService.CoordinationBoardService;
      return yield* boards
        .readBoard(
          {
            ...(input.boardId === undefined ? {} : { boardId: input.boardId }),
            ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
          actor,
        )
        .pipe(Effect.mapError(boardFailure));
    }),
  ),
});
