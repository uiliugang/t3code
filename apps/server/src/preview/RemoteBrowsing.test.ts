import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as Clock from "effect/Clock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  remoteBrowsingApprovalProof,
  type RemoteBrowsingAction,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { NOISE_SESSION_SUBJECT } from "../auth/SessionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteBrowsing from "./RemoteBrowsing.ts";

const peer = (name: string, digit: string): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(name),
  subject: "paired",
  scopes: ["access:write", "preview:operate"],
  proofKeyThumbprint: digit.repeat(43),
  method: "dpop-access-token",
});
const client = peer("client", "B");
const phoneKey = makeDpopKey();
const phone = { ...peer("phone", "C"), proofKeyThumbprint: phoneKey.thumbprint };
const layer = RemoteBrowsing.layer.pipe(
  Layer.provideMerge(
    ServerSettings.layerTest({
      remoteBrowsingApprover: phoneKey.thumbprint,
      remoteBrowsingIdleMinutes: 2,
      remoteBrowsingMaxMinutes: 3,
    }),
  ),
  Layer.provide(NodeCrypto.layer),
);

const setupFor = (owner: AuthenticatedSession) =>
  Effect.gen(function* () {
    const service = yield* RemoteBrowsing.RemoteBrowsing;
    const connection = yield* Scope.fork(yield* Effect.scope);
    const control =
      (session: AuthenticatedSession, socket: Scope.Scope) => (input: RemoteBrowsingAction) =>
        service.control(session, socket, Effect.succeed("Laptop"), input);
    const request = control(owner, connection);
    const review = control(phone, yield* Effect.scope);
    const pending = yield* request({ action: "request" });
    const { id, code } = pending.sessions[0]!;
    const proof = phoneKey.sign({
      ...remoteBrowsingApprovalProof(id, code),
      token: "",
      iat: Math.floor((yield* Clock.currentTimeMillis) / 1000),
    });
    const approve = { action: "approve", id, code, proof } as const;
    const grant = Effect.gen(function* () {
      const approved = yield* review(approve);
      expect(approved.sessions[0]?.token).toBeUndefined();
      const status = yield* request({ action: "connect", id });
      const token = status.sessions[0]?.token;
      if (!token) throw new Error("Missing browser grant");
      return { token, revoked: yield* service.authorize(owner, token) };
    });
    return { service, control, connection, request, review, approve, grant };
  });

const setup = setupFor(client);

it.effect(
  "only the chosen phone approves once and only the requesting connection receives the grant",
  () =>
    Effect.gen(function* () {
      const { service, control, connection, request, review, approve, grant } = yield* setup;
      expect((yield* request(approve)).error).toBe("forbidden");
      expect((yield* review({ ...approve, code: "invalid" })).error).toBe("forbidden");
      const { token, revoked } = yield* grant;
      expect((yield* review(approve)).error).toBe("expired");
      const other = control(client, yield* Effect.scope);
      expect((yield* other({ action: "status" })).sessions).toEqual([]);
      expect((yield* other({ action: "end", id: approve.id })).error).toBe("forbidden");
      expect(yield* Effect.isFailure(service.authorize(phone, token))).toBe(true);
      expect(yield* Effect.isFailure(service.authorize(client, ""))).toBe(true);
      expect(yield* Effect.isFailure(service.authorize(client, token))).toBe(true);
      const next = yield* request({ action: "connect", id: approve.id });
      const fresh = next.sessions[0]!.token!;
      expect(yield* Effect.isFailure(service.authorize(phone, fresh))).toBe(true);
      const second = yield* service.authorize(client, fresh);
      yield* Scope.close(connection, Exit.void);
      yield* revoked;
      yield* second;
      expect(yield* Effect.isFailure(service.authorize(client, token))).toBe(true);
      expect((yield* review(approve)).error).toBe("expired");
    }).pipe(Effect.provide(layer)),
);

it.effect("a late approval cannot revive a timed out request", () =>
  Effect.gen(function* () {
    const { review, approve, request } = yield* setup;
    for (let i = 0; i < 3; i++) {
      yield* TestClock.adjust("20 seconds");
      yield* request({ action: "status" });
    }
    expect((yield* review(approve)).error).toBe("expired");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "polling leaves idle time untouched and activity cannot extend the absolute timeout",
  () =>
    Effect.gen(function* () {
      const { request, approve, grant } = yield* setup;
      const { revoked } = yield* grant;
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust("18 seconds");
        yield* request({ action: "status" });
      }
      const before = yield* request({ action: "status" });
      const after = yield* request({ action: "activity", id: approve.id });
      expect(after.sessions[0]!.expiresAt - before.sessions[0]!.expiresAt).toBe(60_000);
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust("18 seconds");
        yield* request({ action: "status" });
      }
      yield* revoked;
      expect((yield* request({ action: "status" })).sessions).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect("mobile revocation and disabling the host switch terminate existing data streams", () =>
  Effect.gen(function* () {
    const { review, approve, grant } = yield* setup;
    const { revoked } = yield* grant;
    yield* review({ action: "end", id: approve.id });
    yield* revoked;
    const second = yield* (yield* setup).grant;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ remoteBrowsingApprover: "" });
    yield* second.revoked;
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "Noise media uses its own login, the same device key and a fresh ticket from the original RPC socket",
  () =>
    Effect.gen(function* () {
      const owner = { ...client, subject: NOISE_SESSION_SUBJECT };
      const { service, grant, connection, request, approve, control } = yield* setupFor(owner);
      yield* grant;
      const action = { action: "connect", id: approve.id } as const;
      expect((yield* control(owner, yield* Effect.scope)(action)).error).toBe("expired");
      const { sessions } = yield* request(action);
      const ticket = sessions[0]!.token!;
      const media = { ...owner, sessionId: AuthSessionId.make("noise-media") };
      expect(
        yield* Effect.isFailure(
          service.authorize({ ...media, proofKeyThumbprint: "D".repeat(43) }, ticket),
        ),
      ).toBe(true);
      const revoked = yield* service.authorize(media, ticket);
      expect(yield* Effect.isFailure(service.authorize(media, ticket))).toBe(true);
      yield* Scope.close(connection, Exit.void);
      yield* revoked;
    }).pipe(Effect.provide(layer)),
);

it.effect("only the original control connection keeps a grant alive", () =>
  Effect.gen(function* () {
    const { service, review, control, approve, grant, request } = yield* setup;
    const { revoked } = yield* grant;
    yield* TestClock.adjust("20 seconds");
    yield* review({ action: "status" });
    const other = control(client, yield* Effect.scope);
    yield* other({ action: "status" });
    const token = (yield* request({ action: "connect", id: approve.id })).sessions[0]!.token!;
    yield* TestClock.adjust("10 seconds");
    yield* revoked;
    expect(yield* Effect.isFailure(service.authorize(client, token))).toBe(true);
    expect((yield* other({ action: "request" })).error).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);
