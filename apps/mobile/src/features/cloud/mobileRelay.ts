import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import {
  parsePersonalRelaySession,
  loginPersonalRelay,
  readPersonalRelayToken,
  logoutPersonalRelay,
  type PersonalRelaySession,
} from "@t3tools/shared/personalRelay";

const SESSION_KEY = "t3code.personal-relay.session";

export interface MobileRelays {
  readonly primary: string | null;
  readonly sessions: ReadonlyArray<PersonalRelaySession>;
}

// Keep the issuer set immutable until reload, including for headless wake tasks.
let relays: MobileRelays = { primary: null, sessions: [] };
let unavailable = false;
let restored: Promise<void> | undefined;

export function parseMobileRelays(raw: string): MobileRelays | null {
  const legacy = parsePersonalRelaySession(raw);
  if (legacy) return { primary: legacy.relayUrl, sessions: [legacy] };
  try {
    const saved: unknown = JSON.parse(raw);
    if (
      !saved ||
      typeof saved !== "object" ||
      !("primary" in saved) ||
      !("sessions" in saved) ||
      !Array.isArray(saved.sessions)
    )
      return null;
    const sessions: PersonalRelaySession[] = [];
    const origins = new Set<string>();
    for (const value of saved.sessions) {
      const session = parsePersonalRelaySession(JSON.stringify(value));
      if (!session || origins.has(session.relayUrl)) return null;
      origins.add(session.relayUrl);
      sessions.push(session);
    }
    const { primary } = saved;
    if (primary !== null && (typeof primary !== "string" || !origins.has(primary))) return null;
    return { primary, sessions };
  } catch {
    return null;
  }
}

export function restoreMobileRelay() {
  restored ??= import("expo-secure-store")
    .then((store) => store.getItemAsync(SESSION_KEY))
    .then(
      (raw) => {
        if (raw === null) return;
        const saved = parseMobileRelays(raw);
        if (saved) relays = saved;
        else unavailable = true;
      },
      () => {
        unavailable = true;
      },
    );
  return restored;
}

export function personalRelaySessions() {
  return relays.sessions;
}

export function personalRelaySession() {
  return relays.sessions.find(({ relayUrl }) => relayUrl === relays.primary) ?? null;
}

export function personalRelayDraftOwner(session: PersonalRelaySession) {
  return JSON.stringify([session.relayUrl, session.accountId]);
}

// Noise has no stored access token, and dropping an unlisted route clears any DPoP token.
export function relaySourceKey(relayUrl: string, accountId: string, id: EnvironmentId) {
  const bytes = new TextEncoder().encode(JSON.stringify([relayUrl, accountId, id]));
  return "t3code.relay-source." + Base64Url.encode(bytes);
}

export function relayStorageUnavailable() {
  return unavailable;
}

export async function saveNextMobileRelay(next: MobileRelays) {
  const SecureStore = await import("expo-secure-store");
  if (next.sessions.length > 0) {
    await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(next), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } else {
    await SecureStore.deleteItemAsync(SESSION_KEY);
  }
}

export const personalRelayFetch: typeof fetch = (input, init) =>
  import("expo/fetch").then(({ fetch: expoFetch }) =>
    expoFetch(input, { ...init, credentials: "omit", redirect: "error" }),
  );

export const signInPersonalRelay = (url: string, key: string) =>
  loginPersonalRelay(url, key, personalRelayFetch);

class PersonalRelayTokenError extends Schema.TaggedError<PersonalRelayTokenError>()(
  "PersonalRelayTokenError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

export const resolvePersonalRelayToken = Effect.fn("mobile.resolvePersonalRelayToken")(function* (
  session: PersonalRelaySession,
) {
  const token = yield* Effect.tryPromise({
    try: () => readPersonalRelayToken(session, personalRelayFetch),
    catch: (cause) => new PersonalRelayTokenError({ cause }),
  });
  const claims = yield* decodeRelayJwt(token).pipe(
    Effect.mapError((cause) => new PersonalRelayTokenError({ cause })),
  );
  if (
    claims.sub !== session.accountId ||
    (claims.iss !== undefined && claims.iss !== session.relayUrl)
  ) {
    return yield* new PersonalRelayTokenError();
  }
  return token;
});

export const personalRelayToken = (session: PersonalRelaySession) =>
  Effect.runPromise(resolvePersonalRelayToken(session));

export const signOutPersonalRelay = (current: PersonalRelaySession) =>
  logoutPersonalRelay(current, personalRelayFetch);
