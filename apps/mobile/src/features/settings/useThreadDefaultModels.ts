import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { serverEnvironment } from "../../state/server";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";
import { threadDefaultCatalog } from "./thread-default-models";

export function useThreadDefaultModels(targets: readonly ScopedMobileSettingsTarget[]) {
  const models = useMemo(
    () =>
      Atom.make((get) => {
        const catalogs = targets.map((target) =>
          threadDefaultCatalog(
            target,
            get(serverEnvironment.configValueAtom(target.environment.environmentId)),
          ),
        );
        const first = catalogs[0]?.model;
        return {
          catalogs,
          model: catalogs.every(({ model }) => Equal.equals(model, first)) ? first : undefined,
          unavailable: catalogs
            .filter(({ unavailable }) => unavailable)
            .map(({ label }) => label)
            .join(", "),
        };
      }),
    [targets],
  );
  return useAtomValue(models);
}
