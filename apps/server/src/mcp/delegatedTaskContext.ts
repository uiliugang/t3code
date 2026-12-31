import {
  DELEGATED_FORK_DEFAULT_TOKEN_CAP,
  DELEGATED_FORK_MAX_TOKEN_CAP,
  DELEGATED_FORK_MIN_TOKEN_CAP,
  type DelegatedTaskContextMode,
  type DelegatedTaskContextSource,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  type DelegatedContextSnapshot,
  formatRemoteDelegatedContextBlock,
} from "../orchestration-v2/ContextHandoffService.ts";
import { REMOTE_LAUNCH_MESSAGE_MAX_CHARS } from "../peer/RemoteWorkspaceContextGuard.ts";
import { assertSameLink } from "./linkOrigin.ts";
import { isBotCaller, type McpInvocationScope } from "./McpInvocationContext.ts";

export type ValidatedDelegatedContext =
  | { readonly mode: "fresh" }
  | { readonly mode: "fork_parent"; readonly maxTokens: number }
  | { readonly mode: "fork_thread"; readonly sourceThreadId: ThreadId; readonly maxTokens: number };

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const resolveMaxTokens = (
  contextMaxTokens: number | undefined,
): Effect.Effect<number, OrchestratorMcpFailure> => {
  if (contextMaxTokens === undefined) return Effect.succeed(DELEGATED_FORK_DEFAULT_TOKEN_CAP);
  if (!Number.isInteger(contextMaxTokens) || contextMaxTokens < DELEGATED_FORK_MIN_TOKEN_CAP) {
    return Effect.fail(
      invalid(
        `contextMaxTokens (${contextMaxTokens}) must be at least ${DELEGATED_FORK_MIN_TOKEN_CAP} (default ${DELEGATED_FORK_DEFAULT_TOKEN_CAP}, max ${DELEGATED_FORK_MAX_TOKEN_CAP}).`,
      ),
    );
  }
  return Effect.succeed(Math.min(contextMaxTokens, DELEGATED_FORK_MAX_TOKEN_CAP));
};

/** Validates the mutual-exclusion and token-cap rules for delegated warm-start context inputs. */
export const validateDelegatedContextInput = Effect.fn(
  "mcp.delegatedTaskContext.validateDelegatedContextInput",
)(function* (
  input: Pick<
    OrchestratorMcpDelegateTaskInput,
    "contextMode" | "contextSourceThreadId" | "contextMaxTokens"
  >,
): Effect.fn.Return<ValidatedDelegatedContext, OrchestratorMcpFailure> {
  const mode: DelegatedTaskContextMode = input.contextMode ?? "fresh";
  if (mode === "fresh") {
    if (input.contextSourceThreadId !== undefined) {
      return yield* invalid(
        "contextSourceThreadId is allowed only when contextMode is 'fork_thread'.",
      );
    }
    if (input.contextMaxTokens !== undefined) {
      return yield* invalid(
        "contextMaxTokens is allowed only with contextMode 'fork_parent' or 'fork_thread'.",
      );
    }
    return { mode: "fresh" } as const;
  }
  const maxTokens = yield* resolveMaxTokens(input.contextMaxTokens);
  if (mode === "fork_parent") {
    if (input.contextSourceThreadId !== undefined) {
      return yield* invalid(
        "contextSourceThreadId is allowed only when contextMode is 'fork_thread'.",
      );
    }
    return { mode: "fork_parent", maxTokens } as const;
  }
  if (input.contextSourceThreadId === undefined) {
    return yield* invalid("contextMode 'fork_thread' requires contextSourceThreadId.");
  }
  return {
    mode: "fork_thread",
    sourceThreadId: input.contextSourceThreadId,
    maxTokens,
  } as const;
});

/** Checks that the caller may read `sourceShell` as delegated snapshot context. */
export const authorizeDelegatedContextSource = Effect.fn(
  "mcp.delegatedTaskContext.authorizeDelegatedContextSource",
)(function* (input: {
  readonly scope: McpInvocationScope;
  readonly parentThread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "projectId" | "lineage" | "linkOrigin"
  >;
  readonly targetProjectId: ProjectId;
  readonly sourceShell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "projectId" | "lineage" | "linkOrigin"
  >;
  readonly protectedBotThreadId?: ThreadId | null | undefined;
}): Effect.fn.Return<void, OrchestratorMcpFailure> {
  const { scope, parentThread, targetProjectId, sourceShell, protectedBotThreadId } = input;
  const isBotThread =
    isBotLaneThreadId(sourceShell.id) ||
    (scope.botThreadId != null && sourceShell.id === scope.botThreadId) ||
    (protectedBotThreadId != null && sourceShell.id === protectedBotThreadId);
  if (isBotThread && !isBotCaller(scope)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Cannot read delegated context from thread ${sourceShell.id}: it is a Bot thread.`,
    });
  }
  yield* assertSameLink({ scope, caller: parentThread }, sourceShell);
  const sameProject = sourceShell.projectId === parentThread.projectId;
  const sameThreadTree = sourceShell.lineage.rootThreadId === parentThread.lineage.rootThreadId;
  const allowed = isBotCaller(scope)
    ? sourceShell.projectId === targetProjectId || sameProject || sameThreadTree
    : sameProject || sameThreadTree;
  if (!allowed) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Cannot read delegated context from thread ${sourceShell.id}: it belongs to another project or thread tree.`,
    });
  }
});

/** Appends the bounded delegated context block to a remote task prompt. */
export const composeRemoteDelegatedPrompt = (input: {
  readonly basePrompt: string;
  readonly snapshot: DelegatedContextSnapshot;
}): { readonly prompt: string; readonly contextSource?: DelegatedTaskContextSource } => {
  const maxChars = Math.max(0, REMOTE_LAUNCH_MESSAGE_MAX_CHARS - input.basePrompt.length - 2);
  const { block, contextSource } = formatRemoteDelegatedContextBlock(input.snapshot, maxChars);
  if (block === "") return { prompt: input.basePrompt };
  return {
    prompt: `${input.basePrompt}\n\n${block}`,
    ...(contextSource === undefined ? {} : { contextSource }),
  };
};
