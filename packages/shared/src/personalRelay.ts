import { normalizeSecureRelayUrl } from "./relayUrl.ts";

export interface PersonalRelaySession {
  readonly relayUrl: string;
  readonly accountId: string;
  readonly refreshToken: string;
  readonly fcmProjectId: string | null;
}

function personalOrigin(url: string) {
  const origin = normalizeSecureRelayUrl(url);
  if (!origin || /(^|\.)t3\.codes\.?$/iu.test(new URL(origin).hostname)) return null;
  return origin;
}

function sessionFrom(value: unknown): PersonalRelaySession | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("relayUrl" in value) ||
    typeof value.relayUrl !== "string" ||
    personalOrigin(value.relayUrl) !== value.relayUrl ||
    !("accountId" in value) ||
    value.accountId !== "personal" ||
    !("refreshToken" in value) ||
    typeof value.refreshToken !== "string" ||
    !/^pr_[a-f0-9]{64}$/u.test(value.refreshToken) ||
    !("fcmProjectId" in value) ||
    (value.fcmProjectId !== null && typeof value.fcmProjectId !== "string")
  )
    return null;
  return {
    relayUrl: value.relayUrl,
    accountId: value.accountId,
    refreshToken: value.refreshToken,
    fcmProjectId: value.fcmProjectId,
  };
}

export function parsePersonalRelaySession(raw: string | null): PersonalRelaySession | null {
  try {
    return raw ? sessionFrom(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

async function exchange(
  url: string,
  operation: "login" | "refresh" | "logout",
  credential: string,
  request: typeof fetch = globalThis.fetch,
) {
  const origin = personalOrigin(url);
  if (!origin || !credential.trim()) throw new Error("Invalid personal relay configuration.");
  const controller = new AbortController();
  // oxlint-disable-next-line effecttsgo/global-timers -- React Native lacks AbortSignal.timeout.
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await request(`${origin}/v1/personal/${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok || response.redirected) throw new Error("Personal relay request failed.");
    const result: unknown = await response.json();
    if (!result || typeof result !== "object") throw new Error("Invalid personal relay response.");
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

export async function loginPersonalRelay(
  relayUrl: string,
  masterKey: string,
  request?: typeof fetch,
): Promise<PersonalRelaySession> {
  const result = await exchange(relayUrl, "login", masterKey.trim(), request);
  const session = sessionFrom({ ...result, relayUrl: personalOrigin(relayUrl) });
  if (!session) throw new Error("Invalid personal relay session.");
  return session;
}

const tokens = new WeakMap<PersonalRelaySession, { until: number; token: Promise<string> }>();

export async function readPersonalRelayToken(
  session: PersonalRelaySession,
  request?: typeof fetch,
): Promise<string> {
  // oxlint-disable-next-line effecttsgo/global-date -- This cache is shared across clients before the Effect runtime is available.
  const now = Date.now();
  const cached = tokens.get(session);
  if (cached && now < cached.until) return cached.token;
  const token = exchange(session.relayUrl, "refresh", session.refreshToken, request).then(
    (result) => {
      if (
        !("accessToken" in result) ||
        typeof result.accessToken !== "string" ||
        !result.accessToken
      ) {
        throw new Error("Invalid personal relay access token.");
      }
      return result.accessToken;
    },
  );
  tokens.set(session, { until: now + 240_000, token });
  try {
    return await token;
  } catch (error) {
    if (tokens.get(session)?.token === token) tokens.delete(session);
    throw error;
  }
}

export async function logoutPersonalRelay(
  session: PersonalRelaySession,
  request?: typeof fetch,
): Promise<void> {
  tokens.delete(session);
  await exchange(session.relayUrl, "logout", session.refreshToken, request);
}
