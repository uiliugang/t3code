import {
  EnvironmentId,
  type HttpQuotaAccount,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const { mutate, ui } = vi.hoisted(() => ({
  mutate: vi.fn(),
  ui: { allowed: true, configs: new Map<unknown, unknown>() },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) => (atom === "env-configs" ? ui.configs : ui.allowed),
}));
vi.mock(
  import("../../state/server"),
  () =>
    ({
      environmentServerConfigsAtom: "env-configs",
      serverEnvironment: { usageLimitLogin: { permissionAtom: () => "permission" } },
    }) as never,
);
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: () => mutate }));
vi.mock(import("../../hooks/useUiTranslation"), () => ({
  useUiTranslation: () => (text: string) => text,
}));
vi.mock(
  import("../ui/button"),
  () =>
    ({
      Button: ({
        children,
        disabled,
        onClick,
      }: {
        children?: ReactNode;
        disabled?: boolean;
        onClick?: () => void;
      }) => (
        <button disabled={disabled} onClick={onClick}>
          {children}
        </button>
      ),
    }) as never,
);
vi.mock(
  import("../ui/dialog"),
  () =>
    ({
      Dialog: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      DialogPopup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    }) as never,
);
vi.mock(import("../../browser/ServerBrowserSurface"), () => ({
  ServerBrowserSurface: () => <div>browser</div>,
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

function setup() {
  mutate.mockReset();
  ui.allowed = true;
  ui.configs = new Map([
    [environment, { environment: { capabilities: { usageLimitBrowserLogin: true } } }],
    [otherEnvironment, { environment: { capabilities: { usageLimitBrowserLogin: true } } }],
  ]);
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

function loginView(overrides: { environmentId?: EnvironmentId; accountId?: string } = {}) {
  return (
    <UsageQuotaLogin
      environmentId={overrides.environmentId ?? environment}
      source={source}
      account={{ ...account, id: overrides.accountId ?? account.id }}
    />
  );
}

const success = (threadId: string) => AsyncResult.success({ threadId, tabId: `tab-${threadId}` });

it("cancels a sign-in that succeeds after the account view unmounted", async () => {
  setup();
  const finish = pendingStart();
  await using screen = await render(loginView());
  await act(async () => screen.container.querySelector("button")!.click());
  expect(mutate).toHaveBeenCalledTimes(1);

  await screen.unmount();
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
  const finish = pendingStart();
  await using screen = await render(loginView());
  await act(async () => screen.container.querySelector("button")!.click());

  await screen.rerender(loginView({ environmentId: otherEnvironment, accountId: "other-account" }));
  await act(async () => finish(success("thread-2")));
  await act(async () => {});

  expect(screen.container.textContent).not.toContain("Quota sign-in");
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "thread-2" },
  });
});

it("adopts a sign-in that succeeds while its account view is current, and cancels it on close", async () => {
  setup();
  const finish = pendingStart();
  await using screen = await render(loginView());
  await act(async () => screen.container.querySelector("button")!.click());

  await act(async () => finish(success("thread-3")));
  await act(async () => {});

  expect(mutate).toHaveBeenCalledTimes(1);
  expect(screen.container.textContent).toContain("Quota sign-in");

  const cancelButton = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  );
  expect(cancelButton).toBeDefined();
  await act(async () => cancelButton!.click());
  await act(async () => {});

  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: environment,
    input: { action: "cancel", threadId: "thread-3" },
  });
});
