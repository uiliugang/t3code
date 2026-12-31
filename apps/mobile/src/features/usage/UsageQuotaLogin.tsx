import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type {
  EnvironmentId,
  HttpQuotaAccount,
  UsageLimitSourceSnapshot,
  UsageLimitLoginResult,
} from "@t3tools/contracts";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { PreviewStreamWebView } from "../browser/PreviewStreamWebView";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

interface UsageQuotaLoginProps {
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
}

export function UsageQuotaLogin(props: UsageQuotaLoginProps) {
  const key = JSON.stringify([props.environmentId, props.source.id, props.account.id]);
  return <AccountLogin key={key} {...props} />;
}

function AccountLogin({
  environmentId,
  source,
  account,
  notice,
  manual = false,
  onFinished,
  title,
  titleHint,
  onTitlePress,
}: UsageQuotaLoginProps) {
  const t = useUiTranslation();
  const { themeVariables } = useAppearancePreferences();
  const allowed = useAtomValue(serverEnvironment.usageLimitLogin.permissionAtom(environmentId));
  const supported =
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      ?.usageLimitBrowserLogin === true;
  const mutate = useAtomCommand(serverEnvironment.usageLimitLogin, {
    reportFailure: false,
    reportDefect: false,
  });
  const [login, setLogin] = useState<UsageLimitLoginResult>(null);
  const [popups, setPopups] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"start" | "finish" | null>(null);
  const [manualLogin, setManualLogin] = useState(false);
  const active = useRef<UsageLimitLoginResult | "starting">(null);
  const cancel = () => {
    const current = active.current;
    active.current = null;
    if (current && current !== "starting") {
      void mutate({ environmentId, input: { action: "cancel", threadId: current.threadId } });
    }
  };
  const cancelOnUnmount = useEffectEvent(cancel);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the server session when this account view closes or changes target.
  useEffect(() => () => cancelOnUnmount(), []);
  const close = () => {
    cancel();
    setLogin(null);
    setFailure(null);
    setBusy(false);
  };
  const start = async (url: string, deliberate: boolean) => {
    if (!allowed || active.current) return;
    active.current = "starting";
    setBusy(true);
    setFailure(null);
    const result = await mutate({
      environmentId,
      input: {
        action: "start",
        supportsCode: true,
        sourceId: source.id,
        accountId: account.id,
        url,
        ...(deliberate ? { manual: true } : {}),
      },
    });
    if (active.current !== "starting") {
      if (result._tag === "Success" && result.value) {
        void mutate({
          environmentId,
          input: { action: "cancel", threadId: result.value.threadId },
        });
      }
      return;
    }
    setBusy(false);
    if (result._tag !== "Success") {
      active.current = null;
      setFailure("start");
      return;
    }
    active.current = result.value;
    setPopups([]);
    setManualLogin(deliberate);
    setLogin(result.value);
  };
  const finish = async (code?: string) => {
    if (!allowed || !login || busy || active.current !== login) return;
    if ("codeUrl" in login && !code) return;
    setBusy(true);
    setFailure(null);
    const result = await mutate({
      environmentId,
      input: code
        ? { action: "submitCode", threadId: login.threadId, code }
        : { action: "finish", threadId: login.threadId },
    });
    if (active.current !== login) return;
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure("finish");
      return;
    }
    active.current = null;
    setLogin(null);
    onFinished?.();
  };
  const tabId = login && "tabId" in login ? (popups.at(-1) ?? login.tabId) : null;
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
          {t("Could not start sign-in. Please try again.")}
        </Text>
      ) : null}
      {login && "codeUrl" in login ? (
        <Modal
          onRequestClose={() => {
            if (!busy) close();
          }}
        >
          <SafeAreaView style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}>
            <CodeSignIn
              codeUrl={login.codeUrl}
              allowed={allowed}
              busy={busy}
              failed={failure === "finish"}
              onSubmit={finish}
              onCancel={close}
            />
          </SafeAreaView>
        </Modal>
      ) : login && tabId ? (
        <Modal onRequestClose={close}>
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
                else close();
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
                  disabled={!allowed || busy}
                  loading={busy}
                  onPress={() => void finish()}
                  stretch
                />
              ) : null}
              <Button label={t("Cancel")} tone="secondary" onPress={close} stretch={manualLogin} />
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}

function CodeSignIn({
  codeUrl,
  allowed,
  busy,
  failed,
  onSubmit,
  onCancel,
}: {
  codeUrl: string;
  allowed: boolean;
  busy: boolean;
  failed: boolean;
  onSubmit: (code: string) => void;
  onCancel: () => void;
}) {
  const t = useUiTranslation();
  const [code, setCode] = useState("");
  const [openFailed, setOpenFailed] = useState(false);
  const open = async () => {
    setOpenFailed(!(await tryOpenExternalUrl(codeUrl, "provider-auth")));
  };
  const submit = (value: string) => {
    if (!allowed || busy || !value.trim()) return;
    setOpenFailed(false);
    setCode("");
    onSubmit(value.trim());
  };
  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 p-4"
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("Quota sign-in")}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {t(
          "The server browser is unavailable. Sign in with Meituan SSO in your browser, then paste the authorization code here.",
        )}
      </Text>
      <Button
        label={t("Open Meituan SSO")}
        icon="arrow.up.right"
        disabled={!allowed || busy}
        onPress={() => void open()}
      />
      <SecretTextInput
        accessibilityLabel={t("Authorization code")}
        placeholder={t("Authorization code")}
        editable={allowed && !busy}
        maxLength={4096}
        value={code}
        onChangeText={setCode}
        onSubmitEditing={submit}
      />
      {openFailed || failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {openFailed
            ? t("Could not open the sign-in page.")
            : t("Could not verify the code. Try again or restart sign-in.")}
        </Text>
      ) : null}
      <Button
        label={t("Complete sign-in")}
        tone="primary"
        fullWidth
        disabled={!allowed || busy || !code.trim()}
        loading={busy}
        onPress={() => submit(code)}
      />
      <Button label={t("Cancel")} fullWidth disabled={busy} onPress={onCancel} />
    </ScrollView>
  );
}
