import {
  IncidentCommit,
  type IncidentEvent,
  IncidentReport,
  IncidentTarget,
  type IncidentRound,
  type IncidentSite,
  incidentSites,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { sameTarget, type RepairConfig } from "./incidentPolicy.ts";

const decodeReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      environment: Schema.String,
      session: Schema.String,
      incident: Schema.String,
      target: IncidentTarget,
      report: IncidentReport,
    }),
  ),
);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
interface SessionRequest {
  readonly environment: string;
  readonly key: string;
  readonly round: IncidentRound;
  readonly action: "start" | "status" | "stop";
  readonly evidence?: {
    readonly event: IncidentEvent;
    readonly suspects: readonly string[];
    readonly references: readonly number[];
    readonly previous: readonly number[];
  };
}

export type IncidentPrepareResult =
  | "ready"
  | "executor-unavailable"
  | "repository-unapproved"
  | "base-mismatch"
  | "worktree-failed";
export interface IncidentInvocation {
  readonly report: IncidentReport | null;
  readonly unavailable: boolean;
}

export class IncidentRepair extends Context.Service<
  IncidentRepair,
  {
    readonly prepare: (config: RepairConfig, id: string) => Effect.Effect<IncidentPrepareResult>;
    readonly invoke: (
      config: RepairConfig,
      request: SessionRequest,
    ) => Effect.Effect<IncidentInvocation>;
    readonly contains: (
      config: RepairConfig,
      merge: string,
      build: string,
    ) => Effect.Effect<boolean | null>;
    readonly suspects: (
      config: RepairConfig,
      site: IncidentSite,
      build: string,
    ) => Effect.Effect<readonly string[] | null>;
  }
>()("t3/diagnostics/IncidentRepair") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = (id: string) => path.join(stateDir, "incident-worktrees", id);
  const branch = (id: string) => "incident/" + id;
  const env = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const git = Effect.fn("IncidentRepair.git")(function* (cwd: string, args: readonly string[]) {
    if (!path.isAbsolute(cwd)) return null;
    return yield* runner
      .run({
        command: "git",
        args: ["-c", "core.hooksPath=/dev/null", ...args],
        cwd,
        env,
        extendEnv: false,
        timeout: "15 seconds",
        maxOutputBytes: 4096,
      })
      .pipe(Effect.orElseSucceed(() => null));
  });
  const output = Effect.fn("IncidentRepair.output")(function* (
    cwd: string,
    args: readonly string[],
  ) {
    const result = yield* git(cwd, args);
    return result?.code === 0 ? result.stdout.trim() : null;
  });
  const approved = Effect.fn("IncidentRepair.approved")(function* ({
    checkout,
    target,
  }: RepairConfig) {
    const origin = yield* output(checkout, ["remote", "get-url", "origin"]);
    return origin?.replace(/\.git$/, "") === target.repository;
  });
  const contains = Effect.fn("IncidentRepair.contains")(function* (
    config: RepairConfig,
    merge: string,
    build: string,
  ) {
    if (!(yield* approved(config))) return null;
    const result = yield* git(config.checkout, ["merge-base", "--is-ancestor", merge, build]);
    return result?.code === 0 ? true : result?.code === 1 ? false : null;
  });
  const suspects = Effect.fn("IncidentRepair.suspects")(function* (
    config: RepairConfig,
    site: IncidentSite,
    build: string,
  ) {
    const file = incidentSites[site][0];
    if (!file || !config.goodBuild || !(yield* contains(config, config.goodBuild, build)))
      return null;
    const lines = yield* output(config.checkout, [
      "log",
      "-10",
      "--format=%H",
      config.goodBuild + ".." + build,
      "--",
      "apps/server/src/" + file,
    ]);
    return lines?.split("\n").filter(Schema.is(IncidentCommit)) ?? null;
  });
  const prepare = Effect.fn("IncidentRepair.prepare")(function* (config: RepairConfig, id: string) {
    if (!path.isAbsolute(config.runner)) return "executor-unavailable" as const;
    if (!(yield* approved(config))) return "repository-unapproved" as const;
    const { base, branch: ref } = config.target;
    if (
      (yield* output(config.checkout, [
        "rev-parse",
        "--verify",
        "refs/heads/" + ref + "^{commit}",
      ])) !== base
    )
      return "base-mismatch" as const;
    if (
      (yield* output(config.checkout, ["worktree", "add", "-b", branch(id), folder(id), base])) ===
      null
    )
      return "worktree-failed" as const;
    return (yield* output(folder(id), ["rev-parse", "HEAD"])) === base
      ? ("ready" as const)
      : ("worktree-failed" as const);
  });
  const invoke = Effect.fn("IncidentRepair.invoke")(
    function* (config: RepairConfig, request: SessionRequest) {
      const { round, action, evidence } = request;
      if (!path.isAbsolute(config.runner)) return { report: null, unavailable: true };
      // The host's private session broker owns model credentials and PR approval. Never
      // register these sessions with the environment-wide thread or Bot projections.
      const result = yield* runner
        .run({
          command: config.runner,
          args: [action],
          cwd: action === "start" ? folder(round.id) : stateDir,
          env,
          extendEnv: false,
          timeout: "15 seconds",
          maxOutputBytes: 8192,
          stdin:
            (yield* encodeRequest({
              environment: request.environment,
              incident: request.key,
              session: round.id,
              target: round.target,
              branch: branch(round.id),
              ...(evidence
                ? {
                    evidence,
                    location: incidentSites[evidence.event.site],
                    task: "Investigate this T3 failure in the isolated worktree. Record the cause, changes, tests and remaining gaps. Prepare a PR. Request human approval before pushing or opening it. Never merge, release or deploy.",
                    permissions: "workspace-write-with-approval",
                    allowMerge: false,
                    allowRelease: false,
                  }
                : {}),
            })) + "\n",
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result === null || result.code !== 0) return { report: null, unavailable: true };
      const receipt = decodeReceipt(result.stdout);
      if (receipt._tag === "None") return { report: null, unavailable: false };
      const value = receipt.value;
      return value.environment === request.environment &&
        value.incident === request.key &&
        value.session === round.id &&
        sameTarget(value.target, round.target)
        ? { report: value.report, unavailable: false }
        : { report: null, unavailable: false };
    },
    Effect.orElseSucceed(() => ({ report: null, unavailable: true })),
  );
  return IncidentRepair.of({ prepare, invoke, contains, suspects });
});
export const layer = Layer.effect(IncidentRepair, make);
