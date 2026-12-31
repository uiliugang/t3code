import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Dialog from "../../components/ui/Dialog";
import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { supportsRelayPush } from "../agent-awareness/capabilities";
import {
  personalRelaySession,
  personalRelaySessions,
  relayStorageUnavailable,
  signInPersonalRelay,
} from "./mobileRelay";
import { cloudClerk } from "./clerkInstance";
import { type MobileRelayChange, switchMobileRelay } from "./cloudAccountService";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
function ClerkAccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  // Fixed once Clerk loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // Clerk reports sign-in and sign-out only through its auth store (the native views and the
  // T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when Clerk's auth store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : shownSignedIn ? (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      ) : (
        <AuthView isDismissible={false} onHostBack={onClose} />
      )}
    </View>
  );
}

export function AccountView({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const personal = personalRelaySession();
  const sessions = personalRelaySessions();
  const official = resolveCloudPublicConfig();
  const [showPersonal, setShowPersonal] = useState(!hasCloudPublicConfig() || !!personal);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unavailable = relayStorageUnavailable();

  async function changeRelay(change: MobileRelayChange) {
    setBusy(true);
    setError(null);
    const result = await settlePromise(() => switchMobileRelay(cloudClerk, change));
    if (result._tag === "Failure") {
      setError(gt`Could not switch relays. Restart the app and try again.`);
      setBusy(false);
    }
  }

  async function submit() {
    const origin = normalizeSecureRelayUrl(url);
    if (
      origin &&
      (origin === official.relay.url || sessions.some((session) => session.relayUrl === origin))
    ) {
      setError(gt`This relay is already configured.`);
      return;
    }
    setBusy(true);
    setError(null);
    const login = await settlePromise(() => signInPersonalRelay(url, key));
    if (login._tag === "Failure") {
      setError(gt`Could not sign in. Check your HTTPS URL and access key.`);
      setBusy(false);
      return;
    }
    setKey("");
    await changeRelay({ action: "add", session: login.value });
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-2 px-4 py-2">
        <AppText className="flex-1 font-t3-bold text-base text-foreground">
          {showPersonal ? gt`Personal relays` : gt`Official T3 Connect`}
        </AppText>
        <Button
          tone="text"
          disabled={busy}
          label={showPersonal ? gt`Close` : gt`Personal relays`}
          onPress={showPersonal ? onClose : () => setShowPersonal(true)}
        />
      </View>
      {showPersonal ? (
        <ScreenScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-4 px-5 pt-4 pb-10"
          automaticallyAdjustKeyboardInsets
        >
          {sessions.map((session) => (
            <View key={session.relayUrl} className="gap-1 rounded-xl bg-grouped-card px-4 py-3">
              <AppText selectable className="text-base text-foreground">
                {session.relayUrl}
              </AppText>
              {personal === session ? (
                <AppText className="text-sm text-foreground-muted">{gt`Primary account on this phone`}</AppText>
              ) : null}
              <View className="flex-row flex-wrap justify-between">
                {personal !== session && !cloudClerk?.session ? (
                  <Button
                    size="inline"
                    tone="text"
                    label={gt`Use as primary`}
                    disabled={busy}
                    onPress={() => void changeRelay({ action: "select", session })}
                  />
                ) : null}
                <Button
                  size="inline"
                  tone="text"
                  label={gt`Remove`}
                  disabled={busy}
                  onPress={() =>
                    Dialog.confirm({
                      title: gt`Remove this account?`,
                      message: gt`This signs you out of ${{ url: session.relayUrl }} on this phone. Host relay settings stay the same.`,
                      confirmText: gt`Remove`,
                      destructive: true,
                      onConfirm: () => void changeRelay({ action: "remove", session }),
                    })
                  }
                />
              </View>
            </View>
          ))}
          {personal && !supportsRelayPush() ? (
            <AppText className="text-sm text-foreground-muted">
              {gt`Personal relay notifications require an Android build with a matching Firebase project.`}
            </AppText>
          ) : null}
          {unavailable ? (
            <AppText className="text-base text-foreground">
              {gt`Could not read the saved relay session. Restart to retry, or clear the session to return to T3 Connect.`}
            </AppText>
          ) : (
            <>
              <AppTextInput
                accessibilityLabel={gt`Relay HTTPS URL`}
                placeholder="https://relay.example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                editable={!busy}
                value={url}
                onChangeText={setUrl}
                className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
              />
              <AppTextInput
                accessibilityLabel={gt`Access key`}
                placeholder={gt`Access key`}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                secureTextEntry
                editable={!busy}
                value={key}
                onChangeText={setKey}
                className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
              />
            </>
          )}
          <AppText className="text-sm text-foreground-muted">
            {gt`Changing relay accounts restarts the app. Direct connections are kept.`}
          </AppText>
          {error ? (
            <AppText accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
              {error}
            </AppText>
          ) : null}
          <Button
            fullWidth
            tone="primary"
            loading={busy}
            disabled={!unavailable && (!url.trim() || !key.trim())}
            label={unavailable ? gt`Clear saved relay accounts` : gt`Add personal relay`}
            onPress={() => (unavailable ? void changeRelay({ action: "clear" }) : void submit())}
          />
          {!unavailable &&
          official.clerk.publishableKey &&
          official.clerk.jwtTemplate &&
          official.relay.url ? (
            <Button
              fullWidth
              tone="text"
              label={gt`Official T3 Connect`}
              disabled={busy}
              onPress={() =>
                personal
                  ? void changeRelay({ action: "select", session: null })
                  : setShowPersonal(false)
              }
            />
          ) : null}
        </ScreenScrollView>
      ) : (
        <ClerkAccountView onClose={onClose} />
      )}
    </View>
  );
}
