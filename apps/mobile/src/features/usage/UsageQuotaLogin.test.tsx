import {
  EnvironmentId,
  UsageLimitSourceId,
  type HttpQuotaAccount,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { mutate, openURL, ui } = vi.hoisted(() => ({
  mutate: vi.fn(),
  openURL: vi.fn(),
  ui: { allowed: true, configs: new Map<unknown, unknown>() },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) => (atom === "env-configs" ? ui.configs : ui.allowed),
}));
vi.mock("react-native", () => ({
  Linking: { openURL },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Modal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <div onClick={onPress}>{children}</div>
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppTextInput: ({
    value,
    onChangeText,
    editable,
    secureTextEntry,
  }: import("react-native").TextInputProps) => (
    <input
      type={secureTextEntry ? "password" : "text"}
      value={value}
      disabled={!editable}
      onInput={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: "env-configs",
  serverEnvironment: { usageLimitLogin: { permissionAtom: () => "permission" } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../browser/PreviewStreamWebView", () => ({
  PreviewStreamWebView: () => <div>browser</div>,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { UsageQuotaLogin } from "./UsageQuotaLogin";

const environment = EnvironmentId.make("environment");
const otherEnvironment = EnvironmentId.make("other-environment");

const account = {
  id: "account",
  label: "Plan",
  status: "needs_auth",
  windows: [],
} as HttpQuotaAccount;
const source = {
  id: "source",
  kind: "http",
  label: "Quota",
  checkedAt: "2026-12-03T00:00:00.000Z",
  accounts: [],
  loginUrls: ["https://login.test/"],
} as unknown as UsageLimitSourceSnapshot;

function setup(options: { browserLogin?: boolean } = {}) {
  mutate.mockReset();
  openURL.mockReset();
  ui.allowed = true;
  const capabilities = { usageLimitBrowserLogin: options.browserLogin ?? true };
  ui.configs = new Map([
    [environment, { environment: { capabilities } }],
    [otherEnvironment, { environment: { capabilities } }],
  ]);
}

async function render(element: ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  const rerender = (next: ReactNode) => act(async () => root.render(next));
  await rerender(element);
  return { container, rerender, unmount: () => act(async () => root.unmount()) };
}

function startSignIn(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>("button");
  expect(button).not.toBeNull();
  return act(async () => button!.click());
}

function pendingStart() {
  let finish!: (result: AsyncResult.AsyncResult<{ threadId: string; tabId: string }>) => void;
  mutate.mockImplementation(({ input }: { input: { action: string } }) =>
    input.action === "start"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(null),
  );
  return (result: AsyncResult.AsyncResult<{ threadId: string; tabId: string }>) => finish(result);
}

function loginView(
  overrides: {
    environmentId?: EnvironmentId;
    sourceId?: string;
    accountId?: string;
    loginUrls?: readonly string[];
    account?: Partial<HttpQuotaAccount>;
    manual?: boolean;
    onFinished?: () => void;
  } = {},
) {
  return (
    <UsageQuotaLogin
      environmentId={overrides.environmentId ?? environment}
      source={{
        ...source,
        id: UsageLimitSourceId.make(overrides.sourceId ?? source.id),
        loginUrls: overrides.loginUrls ?? source.loginUrls,
      }}
      account={{
        ...account,
        id: overrides.accountId ?? account.id,
        ...overrides.account,
      }}
      notice={null}
      manual={overrides.manual}
      onFinished={overrides.onFinished}
    />
  );
}

const success = (threadId: string) => AsyncResult.success({ threadId, tabId: `tab-${threadId}` });

it("shows a sign-in button when the environment supports browser login and has a URL", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const view = await render(loginView());

  const button = view.container.querySelector<HTMLButtonElement>("button");
  expect(button).not.toBeNull();
  expect(button?.textContent).toContain("Sign in to");
  expect(button?.disabled).toBe(false);
  await view.unmount();
});

it("shows no sign-in entry without a login URL", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const view = await render(loginView({ loginUrls: [] }));

  expect(view.container.querySelector("button")).toBeNull();
  await view.unmount();
});

it("shows no sign-in entry when the environment cannot open a browser login", async () => {
  setup({ browserLogin: false });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const view = await render(loginView());

  expect(view.container.querySelector("button")).toBeNull();
  await view.unmount();
});

it("disables the sign-in button without permission to start it", async () => {
  setup();
  ui.allowed = false;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const view = await render(loginView());

  const button = view.container.querySelector<HTMLButtonElement>("button");
  expect(button).not.toBeNull();
  expect(button?.disabled).toBe(true);
  await view.unmount();
});

it("cancels a sign-in that succeeds after the account view unmounted", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const finish = pendingStart();
  const view = await render(loginView());
  await startSignIn(view.container);
  expect(mutate).toHaveBeenCalledTimes(1);

  await view.unmount();
  await act(async () => finish(success("thread-1")));
  await act(async () => {});

  expect(mutate).toHaveBeenCalledTimes(2);
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "thread-1" },
  });
});

it("cancels a sign-in that succeeds after the view switched accounts", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const finish = pendingStart();
  const view = await render(loginView());
  await startSignIn(view.container);

  await view.rerender(loginView({ environmentId: otherEnvironment, accountId: "other-account" }));
  await act(async () => finish(success("thread-2")));
  await act(async () => {});

  expect(view.container.textContent).not.toContain("Quota sign-in");
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "thread-2" },
  });
});

it("offers no sign-in for a healthy account unless the caller asks for a deliberate one", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const view = await render(
    loginView({
      account: { status: "ok" },
      onFinished: () => undefined,
    }),
  );
  expect(view.container.querySelectorAll("button")).toHaveLength(0);
  await view.unmount();
});

it("keeps a deliberate sign-in open for a healthy account and closes it on Done", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const finished = vi.fn();
  mutate.mockImplementation(({ input }: { input: { action: string } }) =>
    Promise.resolve(
      input.action === "start" ? success("thread-manual") : AsyncResult.success(null),
    ),
  );
  const view = await render(
    loginView({ account: { status: "ok" }, manual: true, onFinished: finished }),
  );

  await startSignIn(view.container);
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: {
      action: "start",
      supportsCode: true,
      sourceId: source.id,
      accountId: account.id,
      url: "https://login.test/",
      manual: true,
    },
  });
  // A healthy account already reports usage; the window must still wait for the user.
  expect(view.container.textContent).toContain("Quota sign-in");
  await act(async () => {});
  expect(view.container.textContent).toContain("Quota sign-in");

  const done = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Done",
  );
  expect(done).toBeDefined();
  await act(async () => done!.click());
  await act(async () => {});

  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "finish", threadId: "thread-manual" },
  });
  expect(finished).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).not.toContain("Quota sign-in");
  await view.unmount();
});

it("adopts a sign-in that succeeds while its account view is current, and cancels it on close", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const finish = pendingStart();
  const view = await render(loginView());
  await startSignIn(view.container);

  await act(async () => finish(success("thread-3")));
  await act(async () => {});

  expect(mutate).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).toContain("Quota sign-in");

  const cancelButton = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  );
  expect(cancelButton).toBeDefined();
  await act(async () => cancelButton!.click());
  await act(async () => {});

  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "thread-3" },
  });
  await view.unmount();
});

const codeUrl = "https://ssosv.sankuai.com/sson/auth/oidc/v1/authorize?state=test";

function enterCode(container: HTMLElement, value: string) {
  return act(async () => {
    const input = container.querySelector("input")!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonNamed(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("button")].find((button) => button.textContent === label)!;
}

it("retries a rejected code in the original session without exposing it or cancelling on success", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const finished = vi.fn();
  mutate
    .mockResolvedValueOnce(AsyncResult.success({ threadId: "code-login", codeUrl }))
    .mockResolvedValueOnce(AsyncResult.fail(new Error("rejected private-code")))
    .mockResolvedValueOnce(AsyncResult.success(null));
  const view = await render(loginView({ onFinished: finished }));
  await startSignIn(view.container);
  expect(mutate).toHaveBeenCalledWith({
    environmentId: environment,
    input: {
      action: "start",
      supportsCode: true,
      sourceId: source.id,
      accountId: account.id,
      url: "https://login.test/",
    },
  });
  await act(async () => buttonNamed(view.container, "Open Meituan SSO").click());
  expect(openURL).toHaveBeenCalledWith(codeUrl);
  const submit = buttonNamed(view.container, "Complete sign-in");
  expect(submit.disabled).toBe(true);
  expect(view.container.querySelector("input")?.type).toBe("password");
  await enterCode(view.container, " private-code ");
  await act(async () => submit.click());
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "submitCode", threadId: "code-login", code: "private-code" },
  });
  expect(view.container.textContent).toContain("Could not verify the code");
  expect(view.container.textContent).not.toContain("private-code");
  expect(view.container.querySelector("input")?.value).toBe("");
  expect(finished).not.toHaveBeenCalled();

  await enterCode(view.container, "replacement");
  await act(async () => submit.click());
  expect(view.container.querySelector("input")).toBeNull();
  expect(finished).toHaveBeenCalledTimes(1);
  await view.unmount();
  expect(mutate).toHaveBeenCalledTimes(3);
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "submitCode", threadId: "code-login", code: "replacement" },
  });
});

it("discards the code and cancels the old session when switching sources", async () => {
  setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mutate
    .mockResolvedValueOnce(AsyncResult.success({ threadId: "old", codeUrl }))
    .mockResolvedValueOnce(AsyncResult.success(null))
    .mockResolvedValueOnce(AsyncResult.success({ threadId: "new", codeUrl }));
  const view = await render(loginView());
  await startSignIn(view.container);
  await enterCode(view.container, "first-source-code");
  await view.rerender(loginView({ sourceId: "other-source" }));
  expect(view.container.querySelector("input")).toBeNull();
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "old" },
  });
  await startSignIn(view.container);
  expect(view.container.querySelector("input")?.value).toBe("");
  await view.unmount();
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "new" },
  });
});
