import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  createEnvironmentQueryAtomFamily,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  allowsPreviewTunnel,
  AuthAccessWriteScope,
  type EnvironmentId,
  remoteBrowsingApprovalProof,
  type RemoteBrowsingSession,
  type RemoteBrowsingState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { previewEnvironment } from "./preview";
import { environmentSession, sessionHasScope } from "./session";

export const browsingAccess = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const host = get(environmentPresentations.presentationAtom(environmentId));
    const config = host?.serverConfig;
    if (
      host?.connection.phase !== "connected" ||
      config?.environment.capabilities.remoteBrowsing !== true ||
      !get(previewEnvironment.remoteBrowsing.permissionAtom(environmentId))
    )
      return null;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (session._tag !== "Success" || !sessionHasScope(session, AuthAccessWriteScope)) return null;
    // Noise authenticates the device key in the handshake and omits sessionMethod.
    const method = session.value.sessionMethod;
    if (method !== "dpop-access-token") {
      const prepared = get(environmentSession.preparedConnectionValueAtom(environmentId));
      if (method !== undefined || prepared._tag !== "Some" || prepared.value.transport !== "noise")
        return "needs-dpop" as const;
    }
    return {
      label: host.entry.target.label,
      approver: allowsPreviewTunnel(config) ? config.settings.remoteBrowsingApprover : "",
    };
  }),
);

export const signBrowsingApproval = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:remote-browsing:approve",
  execute: ({ id, code }: RemoteBrowsingSession) =>
    Effect.flatMap(ManagedRelay.ManagedRelayDpopSigner, (signer) =>
      signer.createProof(remoteBrowsingApprovalProof(id, code)),
    ),
});

const status = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "mobile:remote-browsing",
  idleTtlMs: 0,
  staleTimeMs: 0,
  refreshIntervalMs: 3_000,
  shouldRefreshOnInterval: (result) =>
    !result.waiting &&
    (result._tag === "Failure" ||
      (result._tag === "Success" && result.value.role === "approver" && !result.value.error)),
  refreshTrigger: ({ environmentId }) =>
    Atom.make((get) => {
      const access = get(browsingAccess(environmentId));
      return access && access !== "needs-dpop" ? access.approver : null;
    }),
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
      previewEnvironment.remoteBrowsing.run(registry, {
        environmentId,
        input: { action: "status" },
      }),
    ),
});

export const browsingStatus = (environmentId: EnvironmentId) =>
  status({ environmentId, input: environmentId });

export function canApproveBrowsing(state: RemoteBrowsingState, approver: string) {
  return state.role === "approver" && !state.error && !!state.key && state.key === approver;
}

export const pendingBrowsingRequests = Atom.make((get) =>
  get(connectedEnvironmentIdsAtom).flatMap((environmentId) => {
    const access = get(browsingAccess(environmentId));
    if (!access || access === "needs-dpop" || !access.approver) return [];
    const result = get(browsingStatus(environmentId));
    if (
      !AsyncResult.isSuccess(result) ||
      result.waiting ||
      !canApproveBrowsing(result.value, access.approver)
    )
      return [];
    return result.value.sessions.flatMap((session) =>
      session.phase === "pending" ? [{ environmentId, label: access.label, session }] : [],
    );
  }),
);
