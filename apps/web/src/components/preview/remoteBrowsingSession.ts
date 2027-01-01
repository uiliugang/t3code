import type { RemoteBrowsingAction, RemoteBrowsingState } from "@t3tools/contracts";

export type BrowsingProgress =
  | { phase: "requesting" }
  | { phase: "pending"; code: string }
  | { phase: "preparing" }
  | { phase: "active"; partition: string }
  | { phase: "ended"; reason: NonNullable<RemoteBrowsingState["error"]> | "connection" | "tunnel" };

export function startRemoteBrowsing({
  send,
  prepare,
  release,
  update,
}: {
  send: (action: RemoteBrowsingAction) => Promise<RemoteBrowsingState | null>;
  prepare: (id: string) => Promise<{ partition: string }>;
  release: (id: string) => Promise<void>;
  update: (progress: BrowsingProgress) => void;
}) {
  let sessionId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let activity = false;
  let active = false;
  let partition: string | undefined;

  function end(id: string) {
    void release(id).catch(() => undefined);
    void send({ action: "end", id });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (sessionId) end(sessionId);
  }

  function fail(reason: Extract<BrowsingProgress, { phase: "ended" }>["reason"]) {
    if (stopped) return;
    stop();
    update({ phase: "ended", reason });
  }

  async function poll() {
    if (stopped) return;
    const action: RemoteBrowsingAction = !sessionId
      ? { action: "request" }
      : activity
        ? { action: "activity", id: sessionId }
        : { action: "status" };
    activity = false;
    const state = await send(action);
    if (!state) return fail("connection");
    if (state.error) return fail(state.error);
    if (state.role !== "client") return fail("forbidden");
    const session = sessionId
      ? state.sessions.find((item) => item.id === sessionId)
      : state.sessions[0];
    if (!session) return fail("expired");
    // A close can race the initial request, before we know which grant to cancel.
    if (stopped) {
      if (!sessionId) end(session.id);
      return;
    }
    if (!sessionId) {
      sessionId = session.id;
      update({ phase: "pending", code: session.code });
    }
    if (session.phase === "active") {
      if (!partition) {
        update({ phase: "preparing" });
        const prepared = await prepare(session.id).catch(() => null);
        if (stopped) {
          if (prepared) void release(session.id).catch(() => undefined);
          return;
        }
        if (!prepared?.partition || prepared.partition.startsWith("persist:"))
          return fail("tunnel");
        partition = prepared.partition;
        // Recheck the grant after desktop setup, before mounting any guest.
        return void poll();
      }
      if (!active) {
        active = true;
        update({ phase: "active", partition });
      }
    } else if (partition) {
      return fail("expired");
    }
    timer = setTimeout(poll, partition ? 3000 : 1000);
  }

  // Strict Mode can immediately dispose the first mount.
  queueMicrotask(() => void poll());
  return {
    stop,
    markActivity() {
      if (partition) activity = true;
    },
  };
}
