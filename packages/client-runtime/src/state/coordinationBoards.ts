import {
  type CoordinationBoard,
  type EnvironmentId,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export interface CreateCoordinationBoardAtomsOptions {
  /**
   * Connected environments that advertise `capabilities.coordinationBoards`. When supplied, an
   * environment outside this list renders no board and opens no board subscription.
   */
  readonly connectedEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
}

export function createCoordinationBoardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: CreateCoordinationBoardAtomsOptions = {},
) {
  const threadStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:coordination-boards:thread",
    tag: WS_METHODS.coordinationBoardsSubscribeThread,
    idleTtlMs: 0,
  });

  const boardAtomFamily = Atom.family((key: string) => {
    const ref = JSON.parse(key) as Pick<ScopedThreadRef, "environmentId" | "threadId">;
    return Atom.make((get): CoordinationBoard | null => {
      if (options.connectedEnvironmentIdsAtom !== undefined) {
        if (!get(options.connectedEnvironmentIdsAtom).includes(ref.environmentId)) return null;
      }
      const result = get(
        threadStream({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        }),
      );
      return AsyncResult.isSuccess(result) ? result.value.board : null;
    }).pipe(Atom.withLabel(`environment-data:coordination-boards:value:${key}`));
  });

  const boardValueAtom = (ref: ScopedThreadRef) =>
    boardAtomFamily(JSON.stringify({ environmentId: ref.environmentId, threadId: ref.threadId }));

  return {
    boardValueAtom,
    postMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:coordination-boards:post-message",
      tag: WS_METHODS.coordinationBoardsPostMessage,
    }),
    controlBoard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:coordination-boards:control",
      tag: WS_METHODS.coordinationBoardsControl,
    }),
    relayWake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:coordination-boards:relay-wake",
      tag: WS_METHODS.coordinationBoardsRelayWake,
    }),
  };
}
