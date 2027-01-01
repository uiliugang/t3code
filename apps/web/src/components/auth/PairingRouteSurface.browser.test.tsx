import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  takeToken: vi.fn<() => string | null>(() => null),
  hasHostedRequest: vi.fn(() => false),
  request: { host: "backend.example.com", token: "one-time", label: "" },
  submitCredential: vi.fn((_credential: string) => Promise.resolve()),
}));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => null,
  takePairingTokenFromUrl: state.takeToken,
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: (credential: string) => state.submitCredential(credential),
}));
vi.mock("../../hostedPairing", () => ({
  hasHostedPairingRequest: state.hasHostedRequest,
  readHostedPairingRequest: () => state.request,
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";
import { navigateAfterPairing } from "./PairingRouteSurface.logic";

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.request = { host: "backend.example.com", token: "one-time", label: "Studio Mac" };
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByRole("main")).toBeVisible();
  await expect.element(screen.getByText("Studio Mac")).toBeVisible();
  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

it("requires fresh confirmation when a replacement link opens on the same backend", async () => {
  state.request = { host: "backend.example.com", token: "initial", label: "Studio Mac" };
  const result = AsyncResult.success(undefined);
  const pending = Promise.withResolvers<typeof result>();
  state.connect.mockReset();
  state.connect.mockReturnValueOnce(pending.promise).mockResolvedValue(result);
  await using screen = await render(<HostedPairingRouteSurface />);
  const add = screen.getByRole("button", { name: "Add backend" });
  await add.click();
  await expect.element(screen.getByRole("button", { name: "Pairing..." })).toBeDisabled();

  state.request = { ...state.request, token: "replacement" };
  state.hasHostedRequest.mockReturnValueOnce(true);
  await act(() => {
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await expect.element(screen.getByRole("button", { name: "Pairing..." })).toBeDisabled();
  await act(() => pending.resolve(result));
  await expect.element(add).toBeVisible();
  expect(state.connect).toHaveBeenCalledTimes(1);
  await add.click();
  expect(state.connect).toHaveBeenLastCalledWith({
    host: "backend.example.com",
    pairingCode: "replacement",
  });
});

it("navigates directly to the app root on browser history without reloading a router transition", () => {
  const replace = vi.fn();
  const reload = vi.fn();
  const replaceState = vi.fn();

  navigateAfterPairing(
    "/",
    {
      href: "http://127.0.0.1:7603/pair",
      replace,
      reload,
    },
    { replaceState },
  );

  expect(replace).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:7603/");
  expect(replaceState).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("replaces hash state and reloads on same-document hash history URLs", () => {
  const replace = vi.fn();
  const reload = vi.fn();
  const replaceState = vi.fn();

  navigateAfterPairing(
    "/app/index.html#/",
    {
      href: "file:///app/index.html#/pair",
      replace,
      reload,
    },
    { replaceState },
  );

  expect(replace).not.toHaveBeenCalled();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "file:///app/index.html#/");
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each(["before", "after"])("accepts a new link %s the previous token fails", async (timing) => {
  const pending = Promise.withResolvers<void>();
  state.submitCredential.mockReset();
  state.submitCredential.mockReturnValueOnce(pending.promise).mockResolvedValueOnce();
  const onAuthenticated = vi.fn();
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      }}
      onAuthenticated={onAuthenticated}
    />,
  );
  await screen.getByLabelText("Pairing token").fill("expired");
  await screen.getByRole("button", { name: "Continue" }).click();
  if (timing === "after") {
    await act(() => pending.reject("Invalid pairing token"));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    state.hasHostedRequest.mockReturnValueOnce(true);
    state.takeToken.mockClear();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(state.takeToken).not.toHaveBeenCalled();
  }
  state.takeToken.mockReturnValueOnce("replacement");
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  if (timing === "before") {
    expect(state.submitCredential).toHaveBeenCalledTimes(1);
    await act(() => pending.reject("Invalid pairing token"));
  }
  await vi.waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  expect(state.submitCredential.mock.calls).toEqual([["expired"], ["replacement"]]);
});

it("keeps pairing form locked after authentication succeeds and re-enables it on failure", async () => {
  state.submitCredential.mockReset();
  state.submitCredential.mockRejectedValueOnce("Invalid pairing token").mockResolvedValueOnce();
  const onAuthenticated = vi.fn();

  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      }}
      onAuthenticated={onAuthenticated}
    />,
  );

  const input = screen.getByLabelText("Pairing token");
  const submit = screen.getByRole("button", { name: "Continue" });
  await input.fill("bad-token");
  await submit.click();

  await expect.element(screen.getByRole("alert")).toHaveTextContent("Invalid pairing token");
  await expect.element(submit).toBeEnabled();
  expect(onAuthenticated).not.toHaveBeenCalled();

  await input.fill("good-token");
  await submit.click();

  await vi.waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  await expect.element(screen.getByRole("button", { name: "Pairing..." })).toBeDisabled();
  expect(state.submitCredential).toHaveBeenCalledTimes(2);
});
