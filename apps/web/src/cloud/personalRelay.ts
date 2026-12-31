import {
  loginPersonalRelay,
  logoutPersonalRelay,
  parsePersonalRelaySession,
  readPersonalRelayToken,
  type PersonalRelaySession,
} from "@t3tools/shared/personalRelay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

const SESSION_KEY = "t3code:personal-relay:session";
export const configuredOfficialRelayUrl = () =>
  normalizeSecureRelayUrl(import.meta.env.VITE_T3CODE_RELAY_URL ?? "");
export const officialRelayUrl = configuredOfficialRelayUrl();

function restoreSessions() {
  const sessions = new Map<string, PersonalRelaySession>();
  let officialAccountId: string | null = null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    const value: unknown = raw && JSON.parse(raw);
    // Older windows stored a single session directly.
    if (
      value &&
      typeof value === "object" &&
      "sessions" in value &&
      Array.isArray(value.sessions)
    ) {
      if ("officialAccountId" in value && typeof value.officialAccountId === "string") {
        officialAccountId = value.officialAccountId;
      }
      for (const entry of value.sessions) {
        const session = parsePersonalRelaySession(JSON.stringify(entry));
        if (session && session.relayUrl !== officialRelayUrl)
          sessions.set(session.relayUrl, session);
      }
    } else {
      const session = parsePersonalRelaySession(raw);
      if (session && session.relayUrl !== officialRelayUrl) sessions.set(session.relayUrl, session);
    }
  } catch {
    // Storage may be disabled in this window.
  }
  return { sessions: [...sessions.values()], officialAccountId };
}

class PersonalRelayTokenError extends Schema.TaggedError<PersonalRelayTokenError>()(
  "PersonalRelayTokenError",
  {},
) {}

// Credentials, HTTP clients and the catalog share one immutable snapshot until reload.
const { sessions, officialAccountId } = restoreSessions();
export const personalRelays = sessions.map((session) => {
  const resolveClerkToken = Effect.tryPromise({
    try: () => readPersonalRelayToken(session),
    catch: () => new PersonalRelayTokenError({}),
  }).pipe(
    Effect.tap((token) =>
      decodeRelayJwt(token).pipe(
        Effect.filterOrFail(
          (claims) => claims.sub === session.accountId && claims.iss === session.relayUrl,
          () => new PersonalRelayTokenError({}),
        ),
      ),
    ),
  );
  return {
    relayUrl: session.relayUrl,
    accountId: session.accountId,
    readClerkToken: () => Effect.runPromise(resolveClerkToken),
    resolveClerkToken,
  };
});

export const primaryPersonalRelay =
  officialAccountId && officialRelayUrl ? null : (personalRelays[0] ?? null);

export function relayStorageKey(key: string) {
  if (sessions.length === 0) return key;
  const namespace =
    sessions.length === 1 && !officialAccountId
      ? [sessions[0]!.relayUrl, sessions[0]!.accountId]
      : [officialAccountId, ...sessions.map(({ relayUrl }) => relayUrl)];
  return `t3code:personal-relay:${JSON.stringify(namespace)}:${key}`;
}

function saveSessions(next: readonly PersonalRelaySession[], accountId: string | null) {
  if (next.length) {
    window.sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ sessions: next, officialAccountId: accountId }),
    );
  } else {
    window.sessionStorage.removeItem(SESSION_KEY);
  }
  if (sessions.length) window.sessionStorage.removeItem(relayStorageKey("catalog"));
}

export function changeOfficialRelayAccount(accountId: string | null) {
  if (!sessions.length || officialAccountId === accountId) return false;
  saveSessions(sessions, accountId);
  window.location.reload();
  return true;
}

export async function signInPersonalRelay(
  relayUrl: string,
  masterKey: string,
  accountId: string | null,
) {
  const origin = normalizeSecureRelayUrl(relayUrl);
  if (
    !origin ||
    origin === officialRelayUrl ||
    sessions.some((session) => session.relayUrl === origin)
  ) {
    throw new Error("Invalid or duplicate personal relay.");
  }
  const next = await loginPersonalRelay(origin, masterKey);
  try {
    saveSessions([...sessions, next], accountId);
  } catch (error) {
    await logoutPersonalRelay(next).catch(() => undefined);
    throw error;
  }
}

export async function signOutPersonalRelay(relayUrl: string) {
  const session = sessions.find((entry) => entry.relayUrl === relayUrl);
  if (!session) return;
  saveSessions(
    sessions.filter((entry) => entry !== session),
    officialAccountId,
  );
  await logoutPersonalRelay(session).catch(() => undefined);
}
