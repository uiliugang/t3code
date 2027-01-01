import { RegistryContext } from "@effect/atom-react";
import type { RemoteBrowsingSession } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Replay a native event that was dispatched against an older render.
const renderedClicks = vi.hoisted(() => new WeakMap<HTMLButtonElement, () => void>());
const native = vi.hoisted(() => ({ back: () => {} }));

vi.mock("@expo/ui/jetpack-compose", async () => {
  const { useRef } = await import("react");
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  const Button = (props: { readonly children?: ReactNode; readonly onClick?: () => void }) => {
    return (
      <button
        ref={(button) => {
          if (button && props.onClick) renderedClicks.set(button, props.onClick);
        }}
        onClick={props.onClick}
      >
        {props.children}
      </button>
    );
  };
  return {
    AlertDialog: Object.assign(
      (props: {
        readonly children?: ReactNode;
        readonly onDismissRequest: () => void;
        readonly properties: { readonly dismissOnBackPress: boolean };
      }) => {
        native.back = () => props.properties.dismissOnBackPress && props.onDismissRequest();
        return <Slot>{props.children}</Slot>;
      },
      { Title: Slot, Text: Slot, DismissButton: Slot, ConfirmButton: Slot },
    ),
    Button,
    OutlinedButton: Button,
    Column: Slot,
    Row: Slot,
    FlowRow: Slot,
    Icon: () => null,
    OutlinedTextField: Object.assign(
      ({ value }: { value: { get: () => string; set: (text: string) => void } }) => (
        <input
          defaultValue={value.get()}
          onInput={(event) => value.set(event.currentTarget.value)}
        />
      ),
      { Label: Slot, Placeholder: Slot },
    ),
    Text: Slot,
    useNativeState: (value: unknown) => {
      const state = useRef(value);
      return {
        get: () => state.current,
        set: (next: unknown) => {
          state.current = next;
        },
      };
    },
  };
});
vi.mock("./NativeThemeHost.android", () => ({
  NativeThemeHost: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("../../features/settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({}),
}));
vi.mock("../../lib/mobileTheme", () => ({ themeColorWithContrast: () => "#ffffff" }));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string) => message,
}));
vi.mock("react-native", () => ({ View: "div" }));
vi.mock("./AppText", () => ({ AppText: "span" }));
vi.mock("./Button", () => ({ Button: "button" }));
vi.mock("./Dialog", () => import("./Dialog.android"));
vi.mock("../../lib/appState", () => ({ useAppActive: () => true, isAppActive: () => true }));
vi.mock("../../lib/copyTextWithHaptic", () => ({}));
vi.mock("../../state/query", () => ({}));
vi.mock("../../state/preview", () => ({ previewEnvironment: { remoteBrowsing: {} } }));
const command = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => command }));
const pending = Atom.make<
  { environmentId: string; label: string; session: RemoteBrowsingSession }[]
>([]);
vi.mock("../../state/remoteBrowsing", () => ({
  get pendingBrowsingRequests() {
    return pending;
  },
  browsingAccess: () => Atom.make({ approver: "phone" }),
  browsingStatus: () =>
    Atom.make((get) => ({
      _tag: "Success",
      value: { sessions: get(pending).map(({ session }) => session) },
    })),
  canApproveBrowsing: () => true,
  signBrowsingApproval: {},
}));

import { RemoteBrowsingCoordinator } from "../../features/connection/RemoteBrowsing";
import * as Dialog from "./Dialog.android";

const roots: Root[] = [];

function mountHost() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<Dialog.Host />));
  return { root, container };
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("keeps presenting dialogs after an older root's Host unmounts", () => {
  // Android activity replacement mounts the new root before the old one stops.
  const previous = mountHost();
  const current = mountHost();
  roots.splice(roots.indexOf(previous.root), 1);
  act(() => previous.root.unmount());

  act(() => Dialog.alert("Saved", undefined, [{ text: "OK" }]));

  expect(current.container.textContent).toContain("Saved");
  act(() => current.container.querySelector("button")!.click());
});

it("answers Back like the Cancel button, unless the dialog must stay", () => {
  const { container } = mountHost();
  const cancel = vi.fn();
  const buttons = [{ text: "Cancel", style: "cancel" as const, onPress: cancel }, { text: "Go" }];

  act(() => Dialog.alert("Merge?", undefined, buttons));
  act(() => native.back());
  expect(container.textContent).toBe("");
  expect(cancel).toHaveBeenCalledTimes(1);

  act(() => Dialog.alert("Enter this code", undefined, buttons, { cancelable: false }));
  act(() => native.back());
  expect(container.textContent).toContain("Enter this code");
  expect(cancel).toHaveBeenCalledTimes(1);
  act(() => container.querySelector("button")!.click());
});

it("defers browsing approval and its errors during editing and skips expired or deferred requests", async () => {
  vi.useFakeTimers({ now: 0 });
  const registry = AtomRegistry.make();
  try {
    const { root, container } = mountHost();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const rename = () =>
      Dialog.prompt({
        title: "Rename",
        initialValue: "Old",
        confirmText: "Save",
        onCancel,
        onConfirm,
      });
    act(rename);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Dialog.Host />
          <RemoteBrowsingCoordinator />
        </RegistryContext.Provider>,
      ),
    );
    const input = container.querySelector("input")!;
    act(() => {
      input.value = "New title";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const request = (code: string, expiresAt: number) => ({
      environmentId: "host",
      label: "Host",
      session: { id: code, code, device: "Laptop", phase: "pending" as const, expiresAt },
    });
    const first = request("111111", 1_000);
    const second = request("222222", 60_000);
    act(() => registry.set(pending, [first]));
    act(() => registry.set(pending, [first, second]));
    expect(container.querySelector("input")).toBe(input);
    expect(onCancel).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_000));
    act(() => container.querySelectorAll("button")[1]!.click());
    expect(onConfirm).toHaveBeenCalledWith("New title");
    expect(container.textContent).toContain(second.session.code);
    act(() => native.back());
    act(() => registry.set(pending, [second]));
    expect(container.textContent).toBe("");
    act(rename);
    const third = request("333333", 61_000);
    act(() => registry.set(pending, [third]));
    act(() => native.back());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(third.session.code);
    expect(command).not.toHaveBeenCalled();

    const approval = Promise.withResolvers<{ _tag: "Failure" }>();
    command
      .mockResolvedValueOnce({ _tag: "Success", value: "proof" })
      .mockReturnValueOnce(approval.promise);
    await act(async () => container.querySelector("button")!.click());
    expect(command).toHaveBeenLastCalledWith({
      environmentId: "host",
      input: { action: "approve", id: third.session.id, code: third.session.code, proof: "proof" },
    });
    act(rename);
    const editing = container.querySelector("input")!;
    act(() => {
      editing.value = "Keep this title";
      editing.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => approval.resolve({ _tag: "Failure" }));
    expect(container.querySelector("input")).toBe(editing);
    expect(onCancel).toHaveBeenCalledOnce();
    await act(async () => container.querySelectorAll("button")[1]!.click());
    expect(onConfirm).toHaveBeenLastCalledWith("Keep this title");
    expect(container.textContent).toContain("Could not confirm the change");
    act(() => container.querySelector("button")!.click());
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
});

it("a late approval tap cannot approve a code after the user rejects it", () => {
  const { container } = mountHost();
  const approve = vi.fn();
  const reject = vi.fn();
  act(() =>
    Dialog.verifyCode({
      title: "Verify",
      code: "012345",
      message: "Match this code",
      later: { text: "Later", style: "cancel" },
      reject: { text: "Reject", style: "destructive", onPress: reject },
      approve: { text: "Allow", onPress: approve },
    }),
  );
  expect(container.textContent).toContain("012345");
  const buttons = Array.from(container.querySelectorAll("button"));
  const staleApproval = renderedClicks.get(
    buttons.find((button) => button.textContent === "Allow")!,
  )!;
  act(() => buttons.find((button) => button.textContent === "Reject")!.click());
  act(staleApproval);
  expect(reject).toHaveBeenCalledOnce();
  expect(approve).not.toHaveBeenCalled();
});
