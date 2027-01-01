import type { PersonalRelaySession } from "@t3tools/shared/personalRelay";
import {
  personalRelayDraftOwner,
  personalRelaySession,
  personalRelaySessions,
  saveNextMobileRelay,
  personalRelayToken,
  signOutPersonalRelay,
} from "./mobileRelay";
import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  observeClerkRelayTokenRequests,
  setManagedRelaySession,
  type ClerkTokenFailureInfo,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  composerCloudDraftsAtom,
  ensureComposerDraftsLoaded,
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
  lastClerkTokenFailure?: () => ClerkTokenFailureInfo | null,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
    ...(lastClerkTokenFailure !== undefined ? { lastClerkTokenFailure } : {}),
  });
}

function safeResolveRelayClerkTokenTemplate(): string | undefined {
  try {
    return resolveRelayClerkTokenOptions()?.template;
  } catch {
    return undefined;
  }
}

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

const resetRelayCache = () =>
  runtime.runPromiseExit(
    ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
  );

const cleanUpCloudAccount = async (
  accountId: string | null,
  unregisterWith?: () => Promise<string | null>,
) => {
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const results = await Promise.all([
    settleAsyncResult(resetRelayCache),
    ...(unregisterWith
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(unregisterWith)),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: async ({ source, accountId, wasActive }) => {
    await cleanUpCloudAccount(
      accountId ?? (await getComposerCloudAccountId()),
      wasActive ? clerkTokenReader(source) : undefined,
    );
    const sessions = personalRelaySessions();
    // Only a confirmed sign-out should promote a personal account. A signed-out
    // cold start also happens when the user has just opened official sign-in.
    if (
      wasActive &&
      !switching &&
      sessions[0] &&
      cloudAccountService.getState()._tag === "SignedOut"
    ) {
      await saveNextMobileRelay({ primary: sessions[0].relayUrl, sessions });
      await reloadSavedRelays();
    }
  },
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount);
    }
    if (!isCurrent()) return;
    await restoreConnectedDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    const lastClerkTokenFailure = observeClerkRelayTokenRequests(
      source,
      safeResolveRelayClerkTokenTemplate(),
    );
    activateCloudRelayAccount(accountId, clerkTokenReader(source), lastClerkTokenFailure);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});

let detachClerk: (() => void) | undefined;
let switching: boolean | "retryReload" = false;
let activatingPersonal: Promise<void> | undefined;

// Early catalog hydration and the provider can both start the app. A second attach would
// briefly clear the first session, and a second personal restore could replay its outbox.
let started = false;
export function startMobileAccountOnce(clerk: ClerkInstance | null): void {
  if (started) return;
  started = true;
  if (clerk) ensureComposerDraftsLoaded();
  void startMobileAccount(clerk);
}

export function startMobileAccount(clerk: ClerkInstance | null) {
  const personal = personalRelaySession();
  if (personal) {
    activatingPersonal = restorePersonalAccount(personal);
    return activatingPersonal.catch(() => deactivateCloudRelayAccount());
  } else if (clerk) {
    detachClerk = cloudAccountService.attach(clerk);
  } else {
    deactivateCloudRelayAccount();
  }
}

async function restoreConnectedDrafts(owner: string) {
  const { signedOut } = appAtomRegistry.get(composerCloudDraftsAtom);
  // Cleanup also removed the environments of accounts that stayed connected.
  for (const session of personalRelaySessions()) {
    const other = personalRelayDraftOwner(session);
    if (other !== owner && signedOut[other]) await restoreCloudComposerDrafts(other);
  }
  await restoreCloudComposerDrafts(owner);
}

async function restorePersonalAccount(personal: PersonalRelaySession) {
  const owner = personalRelayDraftOwner(personal);
  const stored = await getComposerCloudAccountId();
  if (stored !== null && stored !== owner) await cleanUpCloudAccount(stored);
  await restoreConnectedDrafts(owner);
  if (!switching) activateCloudRelayAccount(personal.accountId, () => personalRelayToken(personal));
}

export type MobileRelayChange =
  | { readonly action: "add"; readonly session: PersonalRelaySession }
  | { readonly action: "remove"; readonly session: PersonalRelaySession }
  | { readonly action: "select"; readonly session: PersonalRelaySession | null }
  | { readonly action: "clear" };

export async function switchMobileRelay(clerk: ClerkInstance | null, change: MobileRelayChange) {
  if (switching === "retryReload") return reloadSavedRelays();
  if (switching) return;
  switching = true;
  const previous = personalRelaySession();
  const current = personalRelaySessions();
  let primary = previous?.relayUrl ?? null;
  let sessions = current;
  switch (change.action) {
    case "add":
      sessions = [...current, change.session];
      if (!previous && !clerk?.session) primary = change.session.relayUrl;
      break;
    case "remove":
      sessions = current.filter((session) => session !== change.session);
      if (previous === change.session) primary = sessions[0]?.relayUrl ?? null;
      break;
    case "select":
      primary = change.session?.relayUrl ?? null;
      break;
    case "clear":
      sessions = [];
      primary = null;
      break;
  }
  const accountChanged = primary !== (previous?.relayUrl ?? null) || change.action === "remove";
  try {
    if (accountChanged) {
      detachClerk?.();
      deactivateCloudRelayAccount();
      clearConnectOnboardingRequest();
      await activatingPersonal?.catch(() => undefined);
      await cleanUpCloudAccount(
        await getComposerCloudAccountId(),
        previous ? () => personalRelayToken(previous) : clerk ? clerkTokenReader(clerk) : undefined,
      );
    } else {
      await resetRelayCache();
    }
    await saveNextMobileRelay({ primary, sessions });
  } catch (error) {
    switching = false;
    if (accountChanged) await startMobileAccount(clerk);
    if (change.action === "add") await signOutPersonalRelay(change.session).catch(() => undefined);
    throw error;
  }
  if (change.action === "remove") await signOutPersonalRelay(change.session).catch(() => undefined);
  await reloadSavedRelays();
}

async function reloadSavedRelays() {
  switching = true;
  try {
    const { reloadAppAsync } = await import("expo");
    await reloadAppAsync();
  } catch (error) {
    // This runtime still holds the old sessions. Never save them over the committed change.
    switching = "retryReload";
    throw error;
  }
}
