import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Modal, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type {
  EnvironmentId,
  HttpQuotaAccount,
  UsageLimitSourceSnapshot,
  UsageLimitLoginResult,
} from "@t3tools/contracts";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { PreviewStreamWebView } from "../browser/PreviewStreamWebView";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function UsageQuotaLogin({
  environmentId,
  source,
  account,
  notice,
}: {
  environmentId: EnvironmentId;
  source: UsageLimitSourceSnapshot;
  account: HttpQuotaAccount;
  notice: string | null;
}) {
  const t = useUiTranslation();
  const { themeVariables } = useAppearancePreferences();
  const allowed = useAtomValue(serverEnvironment.usageLimitLogin.permissionAtom(environmentId));
  const supported =
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      ?.usageLimitBrowserLogin === true;
  const mutate = useAtomCommand(serverEnvironment.usageLimitLogin);
  const [login, setLogin] = useState<UsageLimitLoginResult>(null);
  const [popups, setPopups] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const threadId = login?.threadId;
  const targetKey = `${environmentId}:${source.id}:${account.id}`;
  const viewRef = useRef({ targetKey, mounted: true });
  const cancelledThreadIds = useRef(new Set<string>());
  const cancelLogin = useEffectEvent((targetEnvironmentId: EnvironmentId, id: string) => {
    if (cancelledThreadIds.current.has(id)) return;
    cancelledThreadIds.current.add(id);
    void mutate({ environmentId: targetEnvironmentId, input: { action: "cancel", threadId: id } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track which account view still owns a server sign-in, and cancel it when that view or target closes.
  useEffect(() => {
    viewRef.current = { targetKey, mounted: true };
    return () => {
      viewRef.current = { targetKey, mounted: false };
      if (threadId) cancelLogin(environmentId, threadId);
    };
  }, [environmentId, targetKey, threadId]);
  const start = async (url: string) => {
    if (!allowed || busy) return;
    const request = { environmentId, targetKey };
    setBusy(true);
    setFailed(false);
    const result = await mutate({
      environmentId,
      input: { action: "start", sourceId: source.id, accountId: account.id, url },
    });
    const view = viewRef.current;
    if (!view.mounted) {
      // The view is gone, so its server session must not outlive it; a late result cannot be adopted.
      if (result._tag === "Success" && result.value)
        cancelLogin(request.environmentId, result.value.threadId);
      return;
    }
    setBusy(false);
    if (result._tag !== "Success") {
      if (view.targetKey === request.targetKey) setFailed(true);
      return;
    }
    if (view.targetKey !== request.targetKey) {
      // The view moved to another environment, source, or account while the start was pending.
      if (result.value) cancelLogin(request.environmentId, result.value.threadId);
      return;
    }
    setPopups([]);
    setLogin(result.value);
  };
  const tabId = popups.at(-1) ?? login?.tabId;
  const needsAuth = account.status === "needs_auth" || account.error?.code === "auth_required";
  const loginUrls = supported && needsAuth ? (source.loginUrls ?? []) : [];
  return (
    <>
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="min-w-0 shrink text-sm font-t3-medium text-foreground">
          {account.label}
        </Text>
        {loginUrls.length > 0 ? (
          <View className="ms-auto max-w-full flex-row flex-wrap justify-end gap-2">
            {loginUrls.map((url) => (
              <Button
                key={url}
                label={t("Sign in to {host}", { host: new URL(url).host })}
                tone="text"
                size="inline"
                icon="arrow.up.right"
                disabled={!allowed || busy}
                loading={busy}
                onPress={() => void start(url)}
              />
            ))}
          </View>
        ) : null}
      </View>
      {notice ? <Text className="text-sm text-foreground-muted">{notice}</Text> : null}
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {t("Could not start sign-in. Close any existing login window and try again.")}
        </Text>
      ) : null}
      {login && tabId ? (
        <Modal onRequestClose={() => setLogin(null)}>
          <SafeAreaView style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}>
            <View className="gap-1 px-4 py-3">
              <Text accessibilityRole="header" className="text-lg font-semibold">
                {t("Quota sign-in")}
              </Text>
              <Text className="text-sm text-foreground-muted">
                {t(
                  "Limits refresh automatically after sign-in. This window closes when usage is available.",
                )}
              </Text>
            </View>
            <PreviewStreamWebView
              key={tabId}
              environmentId={environmentId}
              threadId={login.threadId}
              tabId={tabId}
              interactive
              background={themeVariables["--color-sheet-solid"]}
              onPopup={(id) => setPopups((current) => [...current, id])}
              onGone={() => {
                if (popups.length) setPopups((current) => current.slice(0, -1));
                else setLogin(null);
              }}
            />
            <View className="px-4 py-3">
              <Button label={t("Cancel")} tone="secondary" onPress={() => setLogin(null)} />
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}
