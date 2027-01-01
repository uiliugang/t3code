import {
  allowsPreviewTunnel,
  AuthAccessWriteScope,
  type RemoteBrowsingAction,
  type RemoteBrowsingSession,
  type RemoteBrowsingState,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { verifyApproval } from "./ApprovalProof.ts";
import { NOISE_SESSION_SUBJECT } from "../auth/SessionStore.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export class RemoteBrowsingDenied extends Schema.TaggedError<RemoteBrowsingDenied>()(
  "RemoteBrowsingDenied",
  {},
) {}

export class RemoteBrowsing extends Context.Service<
  RemoteBrowsing,
  {
    readonly control: (
      session: AuthenticatedSession,
      connection: Scope.Scope,
      deviceLabel: Effect.Effect<string>,
      input: RemoteBrowsingAction,
    ) => Effect.Effect<RemoteBrowsingState>;
    readonly authorize: (
      session: AuthenticatedSession,
      token: string,
    ) => Effect.Effect<Effect.Effect<void>, RemoteBrowsingDenied, Scope.Scope>;
  }
>()("t3/preview/RemoteBrowsing") {}

interface Grant {
  readonly id: string;
  readonly connection: Scope.Scope;
  readonly owner: AuthenticatedSession;
  readonly approver: string;
  readonly code: string;
  readonly device: string;
  readonly revoked: Deferred.Deferred<void>;
  readonly idleMs: number;
  readonly maxMs: number;
  expiresAt: number;
  idleUntil: number;
  controlUntil: number;
  active: boolean;
  readonly tickets: Map<string, number>;
  streams: number;
}

// A broken RPC connection may never send a close frame while media sockets still work.
const controlTimeoutMs = 30_000;
const deadline = (grant: Grant) => Math.min(grant.expiresAt, grant.idleUntil, grant.controlUntil);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const grants = new Map<string, Grant>();
  const stop = (grant: Grant) => {
    grants.delete(grant.id);
    Deferred.doneUnsafe(grant.revoked, Effect.void);
  };
  const enabled = (config: ServerSettings) =>
    !!config.remoteBrowsingApprover &&
    allowsPreviewTunnel({ settings: config, managedPolicy: settings.managedPolicy });
  const invalidate = (config: ServerSettings | undefined) => {
    for (const grant of grants.values()) {
      if (
        !config ||
        !enabled(config) ||
        config.remoteBrowsingApprover !== grant.approver ||
        config.remoteBrowsingIdleMinutes * 60_000 !== grant.idleMs ||
        config.remoteBrowsingMaxMinutes * 60_000 !== grant.maxMs
      )
        stop(grant);
    }
  };
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((config) => Effect.sync(() => invalidate(config))),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => invalidate(undefined)));

  const liveSettings = Effect.gen(function* () {
    const config = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    invalidate(config);
    const now = yield* Clock.currentTimeMillis;
    for (const grant of grants.values()) if (deadline(grant) <= now) stop(grant);
    return { config, now };
  });

  // User input can move the idle deadline. Network traffic never moves it.
  const expire = Effect.fnUntraced(function* (grant: Grant) {
    while (grants.has(grant.id)) {
      const remaining = deadline(grant) - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return stop(grant);
      yield* Deferred.await(grant.revoked).pipe(Effect.timeoutOption(remaining));
    }
  });

  const control: RemoteBrowsing["Service"]["control"] = Effect.fn("RemoteBrowsing.control")(
    function* (session, connection, deviceLabel, input) {
      const key = session.method === "dpop-access-token" ? (session.proofKeyThumbprint ?? "") : "";
      const manager = session.scopes.includes(AuthAccessWriteScope);
      const host = manager && session.subject === "desktop-bootstrap";
      const device = input.action === "request" ? yield* deviceLabel : "";
      const entropy =
        input.action === "request" || input.action === "connect"
          ? Buffer.from(yield* random.randomBytes(32))
          : undefined;
      const validApproval =
        input.action === "approve" && manager && key !== "" && (yield* verifyApproval(key, input));
      let ticket: string | undefined;
      const { config, now } = yield* liveSettings;
      const role: RemoteBrowsingState["role"] = host
        ? "host"
        : !key
          ? "unavailable"
          : key === config?.remoteBrowsingApprover
            ? manager
              ? "approver"
              : "unavailable"
            : "client";
      const denied = (error: NonNullable<RemoteBrowsingState["error"]>): RemoteBrowsingState => ({
        role,
        key,
        sessions: [],
        error,
      });
      if (!config || !enabled(config)) return denied("disabled");
      if (role === "unavailable") return denied("forbidden");
      const grant = "id" in input ? grants.get(input.id) : undefined;
      switch (input.action) {
        case "request": {
          if (role !== "client" || !entropy) return denied("forbidden");
          if (
            grants.size >= 16 ||
            Array.from(grants.values()).some((g) => g.owner.proofKeyThumbprint === key)
          )
            return denied("busy");
          const pending: Grant = {
            id: entropy.subarray(4).toString("base64url"),
            code: String(entropy.readUInt32BE(0) % 1_000_000).padStart(6, "0"),
            connection,
            owner: session,
            approver: config.remoteBrowsingApprover,
            device: device.slice(0, 100),
            revoked: Deferred.makeUnsafe(),
            idleMs: config.remoteBrowsingIdleMinutes * 60_000,
            maxMs: config.remoteBrowsingMaxMinutes * 60_000,
            expiresAt: now + 60_000,
            idleUntil: Infinity,
            controlUntil: now + controlTimeoutMs,
            active: false,
            tickets: new Map(),
            streams: 0,
          };
          grants.set(pending.id, pending);
          yield* expire(pending).pipe(
            Effect.ensuring(Effect.sync(() => stop(pending))),
            Effect.forkIn(connection, { startImmediately: true }),
          );
          break;
        }
        case "approve":
        case "reject":
          if (role !== "approver") return denied("forbidden");
          if (!grant || grant.active) return denied("expired");
          if (input.action === "reject") stop(grant);
          else {
            if (grant.code !== input.code || !validApproval) return denied("forbidden");
            grant.active = true;
            grant.expiresAt = now + grant.maxMs;
            grant.idleUntil = now + grant.idleMs;
          }
          break;
        case "connect":
          if (!grant?.active || grant.connection !== connection || !entropy)
            return denied("expired");
          for (const [value, expiresAt] of grant.tickets)
            if (expiresAt <= now) grant.tickets.delete(value);
          if (grant.streams + grant.tickets.size >= 64) return denied("busy");
          ticket = entropy.toString("base64url");
          grant.tickets.set(ticket, now + 15_000);
          break;
        case "activity":
          if (!grant?.active || grant.connection !== connection) return denied("expired");
          grant.idleUntil = now + grant.idleMs;
          break;
        case "end":
          if (!grant) return denied("expired");
          if (grant.connection !== connection && role !== "host" && role !== "approver")
            return denied("forbidden");
          stop(grant);
          break;
        case "status":
          break;
      }
      const sessions: RemoteBrowsingSession[] = [];
      for (const g of grants.values()) {
        const owner = g.connection === connection;
        if (role === "client" && !owner) continue;
        if (owner && (input.action === "status" || input.action === "activity"))
          g.controlUntil = now + controlTimeoutMs;
        sessions.push({
          id: g.id,
          device: g.device,
          code: g.code,
          phase: g.active ? "active" : "pending",
          expiresAt: Math.min(g.expiresAt, g.idleUntil),
          ...(g === grant && ticket ? { token: ticket } : {}),
        });
      }
      return { role, key, sessions };
    },
  );

  const authorize: RemoteBrowsing["Service"]["authorize"] = Effect.fn("RemoteBrowsing.authorize")(
    function* (session, token) {
      const { now } = yield* liveSettings;
      // Noise authenticates each media socket separately with the same device key.
      // Other media tickets identify the login but omit its proof key.
      const grant = Array.from(grants.values()).find(
        (g) =>
          (g.tickets.get(token) ?? 0) > now &&
          (g.owner.subject === NOISE_SESSION_SUBJECT
            ? session.subject === NOISE_SESSION_SUBJECT &&
              session.proofKeyThumbprint === g.owner.proofKeyThumbprint
            : g.owner.sessionId === session.sessionId),
      );
      if (!grant || grant.streams >= 64) return yield* new RemoteBrowsingDenied();
      grant.tickets.delete(token);
      grant.streams++;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          grant.streams--;
        }),
      );
      return Deferred.await(grant.revoked);
    },
  );
  return RemoteBrowsing.of({ control, authorize });
});

export const layer = Layer.effect(RemoteBrowsing, make);
