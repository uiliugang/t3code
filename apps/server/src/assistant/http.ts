import { AuthOrchestrationReadScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { readBotDiagnostics } from "./botStatus.ts";

/** Thin read-only handler: authorization and redaction live in the service call. */
export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "bot", (handlers) =>
  handlers.handle(
    "diagnostics",
    Effect.fn("environment.bot.diagnostics")(function* (args) {
      yield* annotateEnvironmentRequest(args.endpoint.identifier);
      yield* requireEnvironmentScope(AuthOrchestrationReadScope);
      return yield* readBotDiagnostics().pipe(
        Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
      );
    }),
  ),
);
