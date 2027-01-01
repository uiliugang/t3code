import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  RemoteBrowsingAction,
  RemoteBrowsingSession,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { isAppActive, useAppActive } from "../../lib/appState";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import {
  browsingAccess,
  browsingStatus,
  canApproveBrowsing,
  pendingBrowsingRequests,
  signBrowsingApproval,
} from "../../state/remoteBrowsing";
import { useAtomCommand } from "../../state/use-atom-command";

const noRequests = Atom.make([]);

// An approval can finish while the user is typing in another Android dialog.
function reportBrowsingError(message: string) {
  if (!isAppActive()) return;
  if (!Dialog.isPresenting()) {
    Dialog.alert(message);
    return;
  }
  const unsubscribe = Dialog.subscribe(() => {
    if (Dialog.isPresenting()) return;
    unsubscribe();
    // Let the dismissed dialog's action open its next prompt first.
    queueMicrotask(() => reportBrowsingError(message));
  });
}

function useBrowsingDecision() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const sign = useAtomCommand(signBrowsingApproval, { reportFailure: false });
  const send = useAtomCommand(previewEnvironment.remoteBrowsing, { reportFailure: false });
  const decide = async (
    environmentId: EnvironmentId,
    session: RemoteBrowsingSession,
    action: "approve" | "reject" | "end",
  ) => {
    if (!isAppActive()) return;
    const { id, code } = session;
    let input: RemoteBrowsingAction;
    if (action === "approve") {
      const signed = await sign(session);
      if (!isAppActive()) return;
      if (signed._tag === "Failure") {
        reportBrowsingError(
          gt`Could not confirm the change. Check the session in connection details.`,
        );
        return;
      }
      input = { action, id, code, proof: signed.value };
    } else {
      input = { action, id };
    }
    const access = registry.get(browsingAccess(environmentId));
    const query = browsingStatus(environmentId);
    const current = registry.get(query);
    if (
      !access ||
      access === "needs-dpop" ||
      (session.phase === "pending" && session.expiresAt <= Date.now()) ||
      current._tag !== "Success" ||
      !canApproveBrowsing(current.value, access.approver) ||
      !current.value.sessions.some(
        (item) =>
          item.id === session.id && item.phase === session.phase && item.code === session.code,
      )
    ) {
      reportBrowsingError(gt`This browsing session is no longer available.`);
      return;
    }
    const reply = await send({ environmentId, input });
    registry.refresh(query);
    if (!isAppActive()) return;
    if (reply._tag === "Failure") {
      reportBrowsingError(
        gt`Could not confirm the change. Check the session in connection details.`,
      );
    } else if (reply.value.error) {
      reportBrowsingError(gt`This browsing session is no longer available.`);
    }
  };
  return (
    environmentId: EnvironmentId,
    label: string,
    session: RemoteBrowsingSession,
    close?: () => void,
  ) => {
    const { device, code, expiresAt } = session;
    const time = new Date(expiresAt).toLocaleTimeString();
    const respond = (action: "approve" | "reject" | "end") => () =>
      void decide(environmentId, session, action).finally(() => close?.());
    if (session.phase === "active") {
      Dialog.confirm({
        title: gt`Revoke browsing access for ${{ device }}?`,
        message: gt`This disconnects all tabs in this session from the network on ${{ environment: label }}.`,
        confirmText: gt`Revoke`,
        destructive: true,
        onConfirm: respond("end"),
      });
      return;
    }
    return Dialog.verifyCode({
      title: gt`Remote browsing request`,
      code,
      message: gt`Match the code on ${{ device }} before ${{ time }}. All tabs in this session can use the network on ${{ environment: label }} to visit public and internal sites without further approval. Access ends when the last tab closes or the computers disconnect.`,
      later: { text: gt`Later`, style: "cancel", onPress: close },
      reject: { text: gt`Reject`, style: "destructive", onPress: respond("reject") },
      approve: { text: gt`Allow this session`, onPress: respond("approve") },
      onDismiss: close,
    });
  };
}

export function RemoteBrowsingCoordinator() {
  const active = useAppActive();
  const requests = useAtomValue(active ? pendingBrowsingRequests : noRequests);
  const busy = useSyncExternalStore(Dialog.subscribe, Dialog.isPresenting);
  const review = useBrowsingDecision();
  const showing = useRef(false);
  const shown = useRef(new Map<string, number>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one native alert at a time across hosts, including when a poll repeats a deferred request
  useEffect(() => {
    if (showing.current || !active || busy) return;
    const now = Date.now();
    for (const [id, expiresAt] of shown.current) {
      if (expiresAt <= now) shown.current.delete(id);
    }
    for (const { environmentId, label, session } of requests) {
      const key = JSON.stringify([environmentId, session.id]);
      if (session.expiresAt <= now || shown.current.has(key)) continue;
      const presented = review(environmentId, label, session, () => {
        showing.current = false;
      });
      if (!presented) return;
      shown.current.set(key, session.expiresAt);
      showing.current = true;
      break;
    }
  }, [active, busy, requests, review]);
  return null;
}

export function RemoteBrowsingDetails({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const active = useAppActive();
  const access = useAtomValue(browsingAccess(environmentId));
  const query = useEnvironmentQuery(
    active && access && access !== "needs-dpop" ? browsingStatus(environmentId) : null,
  );
  const review = useBrowsingDecision();
  const [copied, setCopied] = useState<string | null>(null);
  if (!access) return null;
  const state = query.data;
  const approver = access !== "needs-dpop" && state && canApproveBrowsing(state, access.approver);
  return (
    <View className="gap-3 border-t border-border pt-4">
      <Text className="text-sm font-t3-bold text-foreground">{gt`Remote browsing`}</Text>
      {access === "needs-dpop" || (state && (!state.key || state.role === "unavailable")) ? (
        <Text className="text-sm text-foreground-muted">{gt`Pair this phone again with a DPoP connection to approve browsing sessions.`}</Text>
      ) : query.error ? (
        <Button label={gt`Retry loading browsing sessions`} fullWidth onPress={query.refresh} />
      ) : state ? (
        <>
          <Text className="text-sm text-foreground-muted">
            {approver
              ? gt`This phone approves browsing requests. Keep T3 Code open to receive them.`
              : gt`To approve requests on this phone, paste its key into Settings → Labs on ${{ environment: access.label }}.`}
          </Text>
          {approver && state.sessions.length === 0 ? (
            <Text className="text-sm text-foreground-muted">{gt`No pending or active sessions.`}</Text>
          ) : null}
          {approver
            ? state.sessions.map((session) => (
                <View key={session.id} className="gap-2 border-t border-border pt-3">
                  <Text className="text-sm font-t3-bold text-foreground">{session.device}</Text>
                  <Text className="text-sm text-foreground-muted">
                    {session.phase === "pending"
                      ? gt`Code ${{ code: session.code }} · Respond by ${{ time: new Date(session.expiresAt).toLocaleTimeString() }}`
                      : gt`Active until ${{ time: new Date(session.expiresAt).toLocaleTimeString() }}`}
                  </Text>
                  <Button
                    fullWidth
                    tone={session.phase === "pending" ? "primary" : "danger"}
                    label={session.phase === "pending" ? gt`Review request` : gt`Revoke access`}
                    onPress={() => review(environmentId, access.label, session)}
                  />
                </View>
              ))
            : null}
          {!approver ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="middle"
              className="rounded-xl bg-secondary px-3 py-2.5 text-xs font-mono text-foreground"
            >
              {state.key}
            </Text>
          ) : null}
          <Button
            tone={approver ? "text" : "secondary"}
            icon={copied === state.key ? "checkmark" : "doc.on.doc"}
            label={copied === state.key ? gt`Key copied` : gt`Copy this phone’s key`}
            fullWidth
            onPress={() => {
              void tryCopyTextWithHaptic(state.key).then((ok) => {
                setCopied(ok ? state.key : null);
                if (!ok) reportBrowsingError(gt`Could not copy the key.`);
              });
            }}
          />
        </>
      ) : null}
    </View>
  );
}
