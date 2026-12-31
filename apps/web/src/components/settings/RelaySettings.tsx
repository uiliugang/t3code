import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import {
  personalRelays,
  primaryPersonalRelay,
  signInPersonalRelay,
  signOutPersonalRelay,
} from "~/cloud/personalRelay";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { SignInButton } from "./AccessSettingsSection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function RelaySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const session = useAtomValue(managedRelaySessionAtom);
  const officialAccountId = primaryPersonalRelay ? null : (session?.accountId ?? null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const urlId = useId();
  const keyId = useId();

  const signIn = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const relayUrl = normalizeSecureRelayUrl(String(data.get("relayUrl") ?? ""));
    if (!relayUrl) {
      setError(gt`Enter an HTTPS relay URL without a path, query, or credentials.`);
      return;
    }
    if (personalRelays.some((entry) => entry.relayUrl === relayUrl)) {
      setError(gt`You are already signed in to this relay.`);
      return;
    }
    const key = String(data.get("masterKey") ?? "").trim();
    if (!key) {
      setError(gt`Enter your personal key.`);
      return;
    }
    setError(null);
    setBusy(true);
    const result = await settlePromise(() => signInPersonalRelay(relayUrl, key, officialAccountId));
    if (result._tag === "Success") {
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(gt`Could not sign in. Check your relay URL, personal key, and browser storage.`);
  };

  const signOut = async (relayUrl: string) => {
    setError(null);
    setBusy(true);
    const result = await settlePromise(() => signOutPersonalRelay(relayUrl));
    if (result._tag === "Success") {
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(gt`Could not clear the personal relay session. Check your browser storage.`);
  };

  return (
    <SettingsSection {...setting("relay-mode")}>
      <SettingsRow
        title={gt`Official relay`}
        description={
          hasCloudPublicConfig()
            ? officialAccountId
              ? gt`Signed in to T3 Connect`
              : gt`Use your T3 Connect account on this device.`
            : gt`Official sign-in is unavailable here. You can still use a personal relay.`
        }
        control={hasCloudPublicConfig() && !officialAccountId ? <SignInButton /> : null}
      />
      {personalRelays.map(({ relayUrl }) => (
        <SettingsRow
          key={relayUrl}
          title={
            <span data-privacy="project" className="break-all">
              {relayUrl}
            </span>
          }
          description={gt`Personal relay`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void signOut(relayUrl)}
            >
              <T>Sign out</T>
            </Button>
          }
        />
      ))}
      <SettingsRow
        title={gt`Personal relays`}
        description={gt`Signing in or out reloads this window. Signing out leaves host links and other devices unchanged.`}
        status={
          !editing && error ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : null
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-expanded={editing}
            onClick={() => {
              setEditing(!editing);
              setError(null);
            }}
          >
            {editing ? gt`Cancel` : gt`Add personal relay`}
          </Button>
        }
      >
        {editing ? (
          <form
            autoComplete="off"
            className="grid gap-3 pt-3 pb-3 sm:pt-1"
            onSubmit={(event) => {
              event.preventDefault();
              void signIn(event.currentTarget);
            }}
          >
            <p className="text-sm text-muted-foreground">
              <T>Only use a relay you trust. This window keeps the session until you close it.</T>
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={urlId}>
                  <T>Relay URL</T>
                </Label>
                <Input
                  id={urlId}
                  name="relayUrl"
                  type="url"
                  required
                  disabled={busy}
                  placeholder="https://relay.example.com"
                  spellCheck={false}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={keyId}>
                  <T>Personal key</T>
                </Label>
                <Input
                  id={keyId}
                  name="masterKey"
                  type="password"
                  autoComplete="new-password"
                  required
                  disabled={busy}
                />
              </div>
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button size="sm" type="submit" disabled={busy}>
                {busy ? gt`Signing in…` : gt`Sign in`}
              </Button>
            </div>
          </form>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
