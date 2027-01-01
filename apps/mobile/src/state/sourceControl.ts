import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

import { serverEnvironment } from "./server";

export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(
  connectionAtomRuntime,
  (environmentId) => serverEnvironment.settingsValueAtom(environmentId),
);

const discoveriesByIds = Atom.family((key: string) => {
  const ids = JSON.parse(key) as EnvironmentId[];
  const queries = ids.map((environmentId) => ({
    environmentId,
    query: sourceControlEnvironment.discovery({ environmentId, input: {} }),
  }));
  return Atom.make(
    (get) =>
      new Map(
        queries.map(
          ({ environmentId, query }) => [environmentId, { query, result: get(query) }] as const,
        ),
      ),
  );
});

export const sourceControlDiscoveries = (ids: readonly EnvironmentId[]) =>
  discoveriesByIds(JSON.stringify(ids));
