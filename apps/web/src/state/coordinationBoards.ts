import { useAtomValue } from "@effect/atom-react";
import { createCoordinationBoardAtoms } from "@t3tools/client-runtime/state/coordination-boards";
import type { CoordinationBoard, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

/** Only subscribe/write boards against connected servers advertising `capabilities.coordinationBoards`. */
const boardCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .coordinationBoards === true,
  ),
).pipe(Atom.withLabel("web-coordination-board-capable-environment-ids"));

export const coordinationBoards = createCoordinationBoardAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: boardCapableEnvironmentIdsAtom,
});

const NO_BOARD_ATOM = Atom.make<CoordinationBoard | null>(null).pipe(
  Atom.withLabel("web-coordination-board:empty"),
);

/** The board hosted for `ref`, or null when it has none; safe for a null ref. */
export function useCoordinationBoard(ref: ScopedThreadRef | null): CoordinationBoard | null {
  const board = useAtomValue(ref === null ? NO_BOARD_ATOM : coordinationBoards.boardValueAtom(ref));
  return typeof board === "object" && board !== null ? board : null;
}
