import type { IncidentSite } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export class IncidentLog extends Context.Service<
  IncidentLog,
  {
    readonly append: (site: IncidentSite) => Effect.Effect<void>;
  }
>()("t3/diagnostics/IncidentLog") {}

// Only instrument primary T3 runtime log sites. Never classify forwarded text or exception payloads.
export const record = (site: IncidentSite) =>
  Effect.serviceOption(IncidentLog).pipe(
    Effect.flatMap((log) => (Option.isSome(log) ? log.value.append(site) : Effect.void)),
  );
