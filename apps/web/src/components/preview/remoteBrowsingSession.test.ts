import type { RemoteBrowsingState } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { startRemoteBrowsing } from "./remoteBrowsingSession";

const grant = { id: "session", device: "desktop", code: "012345", expiresAt: 60000 };
const pending: RemoteBrowsingState = {
  role: "client",
  key: "device",
  sessions: [{ ...grant, phase: "pending" }],
};
const active: RemoteBrowsingState = {
  ...pending,
  sessions: [{ ...grant, phase: "active" }],
};

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const send = vi
    .fn<Parameters<typeof startRemoteBrowsing>[0]["send"]>()
    .mockResolvedValueOnce(pending)
    .mockResolvedValue(active);
  const prepare = vi.fn(async () => ({ partition: "temporary" }));
  const release = vi.fn(async (_id: string) => {});
  const update = vi.fn();
  const session = startRemoteBrowsing({ send, prepare, release, update });
  return { send, prepare, release, update, session };
}

it("prepares one partition per grant, only extends idle on interaction and stops on revocation", async () => {
  const { send, prepare, release, update, session } = setup();
  await vi.advanceTimersByTimeAsync(0);
  expect(update).toHaveBeenLastCalledWith({ phase: "pending", code: "012345" });
  expect(prepare).not.toHaveBeenCalled();
  await vi.advanceTimersToNextTimerAsync();
  expect(update).toHaveBeenLastCalledWith({ phase: "active", partition: "temporary" });
  await vi.advanceTimersToNextTimerAsync();
  expect(send).toHaveBeenLastCalledWith({ action: "status" });
  session.markActivity();
  await vi.advanceTimersToNextTimerAsync();
  expect(send).toHaveBeenLastCalledWith({ action: "activity", id: grant.id });
  expect(prepare).toHaveBeenCalledTimes(1);
  send.mockResolvedValueOnce({ ...active, sessions: [] });
  await vi.advanceTimersToNextTimerAsync();
  expect(update).toHaveBeenLastCalledWith({ phase: "ended", reason: "expired" });
  expect(release).toHaveBeenCalledWith(grant.id);
  expect(send).toHaveBeenLastCalledWith({ action: "end", id: grant.id });
});

it("never exposes a guest when the grant is revoked during desktop setup", async () => {
  const { send, release, update } = setup();
  send.mockResolvedValueOnce(active).mockResolvedValueOnce({ ...active, sessions: [] });
  await vi.advanceTimersByTimeAsync(1000);
  expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "active" }));
  expect(release).toHaveBeenCalledWith(grant.id);
  expect(send).toHaveBeenLastCalledWith({ action: "end", id: grant.id });
});

it("cancels the host request even if it arrives after the dialog closes", async () => {
  const { session, send, prepare, update } = setup();
  await Promise.resolve();
  session.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenLastCalledWith({ action: "end", id: grant.id });
  expect(prepare).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
