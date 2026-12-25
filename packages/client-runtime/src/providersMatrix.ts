import type { ServerProvider } from "@t3tools/contracts";

import type { EnvironmentServerConfig } from "./connection/presentation.ts";
import type { MatrixEnvironment } from "./environmentMatrix.ts";

export interface ProvidersEnvironment extends MatrixEnvironment {
  /** Null while offline, or until its config arrives. */
  readonly config: EnvironmentServerConfig | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canManage: boolean;
  /** For settings that belong to no provider, such as how often they are checked. */
  readonly canWriteSettings: boolean;
}
