import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  ProviderDraftGuard,
  useProviderDraftGuard,
  useRegisterProviderDraft,
} from "./ProviderDraftGuard";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("../../components/ui/Dialog", () => ({ confirm }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));

it("keeps instances independent, blocks pending, and cleans up registrations", () => {
  const discardA = vi.fn();
  const discardB = vi.fn();
  const action = vi.fn();
  let guard: ReturnType<typeof useProviderDraftGuard>;
  function Draft({
    environment,
    id,
    dirty,
    pending,
    discard,
  }: {
    environment: string;
    id: string;
    dirty: boolean;
    pending: boolean;
    discard: () => void;
  }) {
    useRegisterProviderDraft(environment, id, { dirty, pending, discard });
    return null;
  }
  function Reader() {
    guard = useProviderDraftGuard();
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (dirtyA: boolean, pendingB: boolean, includeB = true) =>
    root.render(
      <StrictMode>
        <ProviderDraftGuard>
          <Reader />
          <Draft environment="one" id="a" dirty={dirtyA} pending={false} discard={discardA} />
          {includeB && (
            <Draft environment="two" id="b" dirty pending={pendingB} discard={discardB} />
          )}
        </ProviderDraftGuard>
      </StrictMode>,
    );
  act(() => render(true, false));
  act(() => guard!.run(action, "one"));
  expect(action).not.toHaveBeenCalled();
  act(() => confirm.mock.lastCall![0].onCancel());
  expect(discardA).not.toHaveBeenCalled();
  act(() => guard!.run(action, "one"));
  act(() => {
    confirm.mock.lastCall![0].onConfirm();
    confirm.mock.lastCall![0].onConfirm();
  });
  expect(discardA).toHaveBeenCalledOnce();
  expect(discardB).not.toHaveBeenCalled();
  expect(action).toHaveBeenCalledOnce();
  act(() => render(false, true));
  confirm.mockClear();
  act(() => guard!.run(action, "two"));
  expect(confirm).not.toHaveBeenCalled();
  expect(action).toHaveBeenCalledOnce();
  act(() => render(false, false, false));
  act(() => guard!.run(action));
  expect(action).toHaveBeenCalledTimes(2);
  act(() => root.unmount());
});
