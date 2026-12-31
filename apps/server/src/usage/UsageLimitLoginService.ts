import {
  UsageLimitSourceError,
  type UsageLimitLoginInput,
  type UsageLimitLoginResult,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import { ServerBrowser } from "../preview/ServerBrowser.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitSources } from "./UsageLimitSources.ts";
import { usageLimitLoginProfile, usageLimitLoginUrls } from "./usageLimitLoginTargets.ts";

const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

export class UsageLimitLoginService extends Context.Service<
  UsageLimitLoginService,
  {
    readonly mutate: (
      input: UsageLimitLoginInput,
      sessionId: string,
    ) => Effect.Effect<UsageLimitLoginResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitLoginService") {}

export const make = Effect.gen(function* () {
  const browser = yield* ServerBrowser;
  const sources = yield* UsageLimitSources;
  const settings = yield* ServerSettingsService;
  const meituanOidc = yield* MeituanOidcService;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const sessions = new Map<
    string,
    {
      readonly sessionId: string;
      readonly threadId: string;
      readonly submitCode?: (code: string) => Effect.Effect<boolean>;
      readonly sourceId: UsageLimitSourceId;
      readonly profile: string;
      readonly done: Deferred.Deferred<void>;
    }
  >();
  const mutate = Effect.fn("UsageLimitLoginService.mutate")(
    function* (input: UsageLimitLoginInput, sessionId: string) {
      if (input.action !== "start") {
        const session = [...sessions.values()].find(
          (entry) => entry.threadId === input.threadId && entry.sessionId === sessionId,
        );
        if (input.action === "submitCode") {
          if (!session?.submitCode || (yield* Deferred.isDone(session.done))) {
            return yield* new UsageLimitSourceError({
              detail: "This sign-in is no longer available.",
            });
          }
          const current = (yield* settings.getSettings).usageLimitSources[session.sourceId];
          if (
            !current?.enabled ||
            current.format !== "meituanOidc" ||
            usageLimitLoginProfile(session.sourceId, current) !== session.profile
          ) {
            yield* Deferred.succeed(session.done, undefined);
            return yield* new UsageLimitSourceError({
              detail: "The quota source changed during sign-in.",
            });
          }
          if (!(yield* session.submitCode(input.code))) {
            return yield* new UsageLimitSourceError({
              detail: "Could not verify the authorization code.",
            });
          }
          yield* Deferred.succeed(session.done, undefined);
          yield* sources.refreshSource(session.sourceId);
          return null;
        }
        if (!session) return null;
        if (input.action === "finish" && !session.submitCode) {
          const current = (yield* settings.getSettings).usageLimitSources[session.sourceId];
          if (
            current?.enabled &&
            usageLimitLoginProfile(session.sourceId, current) === session.profile
          ) {
            yield* sources.refreshSource(session.sourceId).pipe(Effect.ignoreCause({ log: true }));
          }
        }
        yield* Deferred.succeed(session.done, undefined);
        return null;
      }
      const config = (yield* settings.getSettings).usageLimitSources[input.sourceId];
      if (!config?.enabled || !usageLimitLoginUrls(config).includes(input.url)) {
        return yield* new UsageLimitSourceError({
          detail: "This login website is not configured for the quota source.",
        });
      }
      const account = (yield* sources.current)
        .find((source) => source.id === input.sourceId)
        ?.quotaAccounts?.find((entry) => entry.id === input.accountId);
      if (!account)
        return yield* new UsageLimitSourceError({
          detail: "The quota account is no longer available.",
        });
      const existing = sessions.get(input.sourceId);
      if (existing)
        return yield* new UsageLimitSourceError({
          detail: "A sign-in for this quota source is already in progress.",
        });
      const profile = usageLimitLoginProfile(input.sourceId, config);
      const child = yield* Scope.fork(scope);
      const opened = yield* Effect.gen(function* () {
        const oidcSession =
          config.format === "meituanOidc" ? yield* meituanOidc.startLoginSession : null;
        const tab = yield* browser.openPrivateTab(
          oidcSession?.authorizeUrl ?? input.url,
          sessionId,
          profile,
        );
        return { threadId: tab.threadId, tabId: tab.tabId, oidcSession };
      }).pipe(
        Scope.provide(child),
        Effect.onError(() => Scope.close(child, Exit.void)),
        Effect.result,
      );
      const done = yield* Deferred.make<void>();
      const owner = { sourceId: input.sourceId, profile, sessionId, done };
      if (opened._tag === "Failure") {
        if (config.format !== "meituanOidc" || !input.supportsCode) return yield* opened.failure;
        const { state, codeUrl, submitCode } = yield* meituanOidc.startCodeLogin;
        const threadId = `oidc-code:${state}`;
        sessions.set(input.sourceId, { ...owner, threadId, submitCode });
        yield* Deferred.await(done).pipe(
          Effect.timeoutOption("10 minutes"),
          Effect.ensuring(Effect.sync(() => sessions.delete(input.sourceId))),
          Effect.forkIn(scope),
        );
        return { threadId, codeUrl };
      }
      const { threadId, tabId, oidcSession } = opened.success;
      sessions.set(input.sourceId, { ...owner, threadId });
      // A healthy account satisfies this check at once, so a deliberate re-login must not poll.
      const check = oidcSession
        ? oidcSession.waitForCompletion.pipe(
            Effect.tap(() => sources.refreshSource(input.sourceId)),
            Effect.asVoid,
          )
        : Effect.gen(function* () {
            while (true) {
              const current = (yield* settings.getSettings).usageLimitSources[input.sourceId];
              if (!current?.enabled || usageLimitLoginProfile(input.sourceId, current) !== profile)
                return;
              yield* sources.refreshSource(input.sourceId);
              const source = (yield* sources.current).find((entry) => entry.id === input.sourceId);
              const next = source?.quotaAccounts?.find((entry) => entry.id === input.accountId);
              if (
                !source?.error &&
                next &&
                !next.error &&
                (next.status === undefined || next.status === "ok") &&
                next.windows.length > 0
              )
                return;
              yield* Effect.sleep("5 seconds");
            }
          });
      const settle =
        input.manual === true
          ? Deferred.await(done)
          : check.pipe(Effect.raceFirst(Deferred.await(done)));
      yield* settle.pipe(
        Effect.timeoutOption("10 minutes"),
        Effect.ensuring(
          Effect.gen(function* () {
            sessions.delete(input.sourceId);
            yield* Scope.close(child, Exit.void);
          }),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
      );
      return { threadId, tabId };
    },
    lock.withPermits(1),
    Effect.mapError((error) =>
      isUsageLimitSourceError(error)
        ? error
        : new UsageLimitSourceError({
            detail:
              "Could not open or update the quota sign-in. Check the source settings and retry.",
          }),
    ),
  );
  return { mutate };
});

export const layer = Layer.effect(UsageLimitLoginService, make);
