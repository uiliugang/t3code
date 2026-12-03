import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type {
  EnvironmentId,
  HttpQuotaAccount,
  UsageLimitSourceSnapshot,
  UsageLimitLoginResult,
} from "@t3tools/contracts";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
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
  manual = false,
  onFinished,
  title,
  titleHint,
  onTitlePress,
}: {
  environmentId: EnvironmentId;
  source: UsageLimitSourceSnapshot;
  account: HttpQuotaAccount;
  notice: string | null;
  /** Offer a deliberate re-login even though the account is already healthy. */
  manual?: boolean;
  /** Called after a deliberate re-login closes its window. */
  onFinished?: () => void;
  /** Leading row title; `null` hides it when the caller already shows the account name. */
  title?: ReactNode;
  /** Accessibility hint for the account row when it opens the account details. */
  titleHint?: string;
  /** Opens the account details; placed beside the sign-in button, never around it. */
  onTitlePress?: () => void;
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
  const [failure, setFailure] = useState<"start" | "finish" | null>(null);
  const [manualLogin, setManualLogin] = useState(false);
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
  const start = async (url: string, deliberate: boolean) => {
    if (!allowed || busy) return;
    const request = { environmentId, targetKey };
    setBusy(true);
    setFailure(null);
    const result = await mutate({
      environmentId,
      input: {
        action: "start",
        sourceId: source.id,
        accountId: account.id,
        url,
        ...(deliberate ? { manual: true } : {}),
      },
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
      if (view.targetKey === request.targetKey) setFailure("start");
      return;
    }
    if (view.targetKey !== request.targetKey) {
      // The view moved to another environment, source, or account while the start was pending.
      if (result.value) cancelLogin(request.environmentId, result.value.threadId);
      return;
    }
    setPopups([]);
    setManualLogin(deliberate);
    setLogin(result.value);
  };
  const finish = async () => {
    if (!login || busy) return;
    setBusy(true);
    setFailure(null);
    const result = await mutate({
      environmentId,
      input: { action: "finish", threadId: login.threadId },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure("finish");
      return;
    }
    // The server already closed the session; the unmount cleanup must not cancel it again.
    cancelledThreadIds.current.add(login.threadId);
    setLogin(null);
    onFinished?.();
  };
  const tabId = popups.at(-1) ?? login?.tabId;
  const needsAuth = account.status === "needs_auth" || account.error?.code === "auth_required";
  const reLogin = manual && !needsAuth;
  const showLogin = needsAuth || (manual && (source.loginUrls?.length ?? 0) > 0);
  const loginUrls = supported && showLogin ? (source.loginUrls ?? []) : [];
  const leadingTitle =
    title === null ? null : onTitlePress ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={account.label}
        accessibilityHint={titleHint}
        onPress={onTitlePress}
        className="min-h-[48px] min-w-0 shrink flex-row items-center gap-1 active:opacity-60"
      >
        <Text className="min-w-0 shrink text-sm font-t3-medium text-foreground">
          {title ?? account.label}
        </Text>
        <SymbolView name="chevron.right" size={13} tintColorClassName="accent-chevron" />
      </Pressable>
    ) : (
      <Text className="min-w-0 shrink text-sm font-t3-medium text-foreground">
        {title ?? account.label}
      </Text>
    );
  return (
    <>
      <View className="flex-row flex-wrap items-center gap-2">
        {leadingTitle}
        {loginUrls.length > 0 ? (
          <View
            className={`max-w-full flex-row flex-wrap justify-end gap-2${leadingTitle === null ? "" : " ms-auto"}`}
          >
            {loginUrls.map((url) => (
              <Button
                key={url}
                label={
                  reLogin
                    ? t("Sign in again to {host}", { host: new URL(url).host })
                    : t("Sign in to {host}", { host: new URL(url).host })
                }
                tone="text"
                size="inline"
                icon="arrow.up.right"
                disabled={!allowed || busy}
                loading={busy}
                onPress={() => void start(url, reLogin)}
              />
            ))}
          </View>
        ) : null}
      </View>
      {notice ? <Text className="text-sm text-foreground-muted">{notice}</Text> : null}
      {failure === "start" ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {t("Could not start sign-in. Close any existing login window and try again.")}
        </Text>
      ) : null}
      {login && tabId ? (
        <Modal
          onRequestClose={() => {
            setLogin(null);
            setFailure(null);
          }}
        >
          <SafeAreaView style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}>
            <View className="gap-1 px-4 py-3">
              <Text accessibilityRole="header" className="text-lg font-semibold">
                {t("Quota sign-in")}
              </Text>
              <Text className="text-sm text-foreground-muted">
                {manualLogin
                  ? t(
                      "Complete sign-in in this window, then tap Done. Limits refresh when you finish.",
                    )
                  : t(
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
                else {
                  setLogin(null);
                  setFailure(null);
                }
              }}
            />
            {failure === "finish" ? (
              <Text accessibilityRole="alert" className="px-4 text-sm text-danger-foreground">
                {t("Could not finish sign-in. Try again.")}
              </Text>
            ) : null}
            <View className="flex-row gap-2 px-4 py-3">
              {manualLogin ? (
                <Button
                  label={t("Done")}
                  disabled={busy}
                  loading={busy}
                  onPress={() => void finish()}
                  stretch
                />
              ) : null}
              <Button
                label={t("Cancel")}
                tone="secondary"
                onPress={() => {
                  setLogin(null);
                  setFailure(null);
                }}
                stretch={manualLogin}
              />
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}
