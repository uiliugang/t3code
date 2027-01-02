import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  type EnvironmentId,
  type MessageBookmark,
  type MessageBookmarkInput,
  type MessageBookmarkResult,
  type MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { bookmarkBlocks } from "@t3tools/shared/bookmarkBlocks";
import * as Redacted from "effect/Redacted";

type Target = { threadId: ThreadId; messageId: MessageId };
type Choice = Pick<MessageBookmark, "kind" | "index"> & { text: string };
type Fields = Pick<MessageBookmark, "title" | "note" | "tags">;
const empty = { title: "", note: "", tags: "" };
type Failure =
  | "failed"
  | "offline"
  | "unavailable"
  | "conflict"
  | "removed"
  | "selection"
  | "full"
  | "draft"
  | "copy"
  | "invalid";
interface Snapshot {
  status: "loading" | "locked" | "ready" | "offline";
  open: boolean;
  busy: boolean;
  key: string;
  ownerId: string;
  items: readonly MessageBookmark[];
  focus: string;
  error: Failure | null;
  preview: string;
  choices: readonly Choice[];
  choice: Choice | null;
  fields: Fields;
  editing: boolean;
  removing: boolean;
  project: string;
  search: string;
}
const initial: Snapshot = {
  status: "loading",
  open: false,
  busy: false,
  key: "",
  ownerId: "",
  items: [],
  focus: "",
  error: null,
  preview: "",
  choices: [],
  choice: null,
  fields: empty,
  editing: false,
  removing: false,
  project: "",
  search: "",
};
export function bookmarkMatches(state: Snapshot) {
  const keyword = state.search.trim().toLowerCase();
  return state.items.filter(
    (item) =>
      (!state.project || state.project === (item.source?.projectId ?? "-")) &&
      [item.title, item.tags, item.note].some((field) => field.toLowerCase().includes(keyword)),
  );
}
function bookmarkProjects(items: readonly MessageBookmark[]) {
  return new Map(items.map((item) => [item.source?.projectId ?? "-", item.source?.project ?? ""]));
}
export type BookmarkHost = {
  threadId?: ThreadId | undefined;
  environmentId: EnvironmentId;
  sessionId?: string | null | undefined;
  request: (
    input: MessageBookmarkInput,
    signal: AbortSignal,
  ) => Promise<MessageBookmarkResult | null>;
  copy: (text: string) => Promise<boolean>;
  quote: (citation: AssistantCitation, signal: AbortSignal) => Promise<boolean>;
  jump: (item: MessageBookmark) => void;
  readProof: () => Promise<string | null>;
  writeProof: (value: string | null) => Promise<void>;
};

const withoutSource = (item: MessageBookmark): MessageBookmark =>
  item.source === null ? item : { ...item, source: null };
const retainedProject = (items: readonly MessageBookmark[], project: string) =>
  project && items.some((item) => (item.source?.projectId ?? "-") === project) ? project : "";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const simplify = (value: string) => value.replace(/\s+/gu, " ").trim();
export class BookmarkShelf {
  private state = initial;
  private listeners = new Set<() => void>();
  private scope = new AbortController();
  private operation = new AbortController();
  private proof: Redacted.Redacted<string> | null = null;
  private connected = true;
  private cursor = "";
  private target: (Target & { version: string }) | null = null;
  private pendingChoice: Pick<Choice, "kind" | "index"> | null = null;
  private revision = 0;
  private generation = 0;
  private refreshing: Promise<void> | null = null;
  readonly host: BookmarkHost;
  constructor(host: BookmarkHost) {
    this.host = host;
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  snapshot = () => this.state;
  private set(patch: Partial<Snapshot>) {
    if (this.scope.signal.aborted) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  start = () => {
    this.scope = new AbortController();
    this.operation = new AbortController();
    const scope = this.scope;
    if (jump?.environmentId === this.host.environmentId && jump.sessionId !== this.host.sessionId)
      clearBookmarkJump();
    this.set(initial);
    void this.host
      .readProof()
      .then((value) => {
        if (scope.signal.aborted) return;
        if (!value) return this.set({ status: "locked" });
        this.proof = Redacted.make(value);
        if (this.connected) void this.refresh();
        else this.hideOffline();
      })
      .catch(() => {
        if (!scope.signal.aborted) this.set({ status: "locked", error: "offline" });
      });
    // oxlint-disable-next-line effecttsgo/global-timers -- React owns this synchronous subscription and disposes its browser or native timer.
    const timer = setInterval(() => {
      if (!this.state.busy && !this.refreshing) void this.refresh();
    }, 5000);
    return () => {
      clearInterval(timer);
      scope.abort();
      this.operation.abort();
      this.generation++;
      this.refreshing = null;
      this.proof = null;
      this.cursor = "";
      this.target = null;
      this.pendingChoice = null;
      this.state = initial;
    };
  };
  private reset(open: boolean) {
    this.operation.abort();
    this.operation = new AbortController();
    this.target = null;
    this.pendingChoice = null;
    const { items, status, ownerId } = this.state;
    this.set({ ...initial, open, items, status, ownerId });
  }
  close = () => this.reset(false);
  open = (id = "") => {
    if (this.scope.signal.aborted) return;
    this.reset(true);
    this.set({ focus: id });
    void this.refresh();
  };
  change = (
    patch: Partial<
      Pick<Snapshot, "project" | "search" | "removing" | "editing" | "choice" | "key">
    >,
  ) => this.set(patch);
  field = (field: keyof Fields, value: string) =>
    this.set({ fields: { ...this.state.fields, [field]: value } });
  edit = (item: MessageBookmark) => {
    this.revision = item.revision;
    const { title, note, tags } = item;
    this.set({ editing: true, fields: { title, note, tags }, error: null });
  };
  private async send(input: MessageBookmarkInput, signal: AbortSignal) {
    if (!this.connected || signal.aborted || this.scope.signal.aborted) return null;
    const gen = this.generation;
    const reply = await this.host.request(input, signal).catch(() => null);
    if (gen !== this.generation) return null;
    if (signal.aborted || this.scope.signal.aborted) return null;
    if (input.type === "list" && input.cursor !== this.cursor && reply?.type !== "locked")
      return null;
    if (reply === null) {
      this.hideOffline(input.type === "create" || input.type === "edit" ? "failed" : "offline");
    } else if (reply.type === "locked") {
      this.generation++;
      this.refreshing = null;
      this.proof = null;
      this.cursor = "";
      this.reset(this.state.open);
      this.set({
        status: "locked",
        ownerId: "",
        items: [],
        error: input.type === "unlock" ? "invalid" : null,
      });
      clearBookmarkJumpFor(this.host.environmentId);
      await this.host.writeProof(null).catch(() => undefined);
    }
    return reply;
  }
  private async validateChoice() {
    const target = this.target;
    if (!target || !this.proof) return;
    const signal = this.operation.signal;
    if (this.pendingChoice) {
      const { threadId, messageId } = target;
      const reply = await this.send(
        { type: "inspect", threadId, messageId, proof: this.proof },
        signal,
      );
      if (!reply || signal.aborted) return;
      const selected = this.pendingChoice;
      this.pendingChoice = null;
      if (reply.type === "content" && reply.version === target.version) {
        const choice =
          selected.kind === "message"
            ? { ...selected, text: reply.text }
            : bookmarkBlocks(reply.text).find(
                (block) => block.kind === selected.kind && block.index === selected.index,
              );
        if (choice) {
          this.set({ choices: [choice], choice });
          return;
        }
      }
    } else {
      const reply = await this.send({ type: "verify", proof: this.proof, ...target }, signal);
      if (!reply || signal.aborted || reply.type === "ok") return;
    }
    this.target = null;
    this.cursor = "";
    this.set({
      project: "",
      error: "unavailable",
      preview: "",
      choice: null,
      choices: [],
      items: this.state.items.map(withoutSource),
    });
  }
  refresh = async () => {
    const signal = this.operation.signal;
    // A read or mutation needs a list started after it, even when a poll is in flight.
    while (this.refreshing && !signal.aborted) await this.refreshing;
    if (!this.connected || signal.aborted || !this.proof || this.scope.signal.aborted) return;
    const pending = this.refreshOnce();
    this.refreshing = pending;
    try {
      await pending;
    } finally {
      if (this.refreshing === pending) this.refreshing = null;
    }
  };
  private async refreshOnce() {
    const gen = this.generation;
    if (this.target) await this.validateChoice();
    if (gen !== this.generation || this.scope.signal.aborted || !this.proof) return;
    const reply = await this.send(
      { type: "list", proof: this.proof, cursor: this.cursor },
      this.scope.signal,
    );
    if (gen !== this.generation || reply?.type !== "list") return;
    const pending = jump;
    if (
      pending?.environmentId === this.host.environmentId &&
      pending.sessionId === this.host.sessionId &&
      !reply.items.some(
        (item) => item.id === pending.id && item.source?.version === pending.version,
      )
    )
      clearBookmarkJump();
    const focused = reply.items.find((item) => item.id === this.state.focus);
    const previous = this.state.items.find((item) => item.id === this.state.focus);
    this.cursor = reply.cursor;
    const restored = Boolean(focused?.source) && !previous?.source;
    const error =
      this.state.error === "offline" || (this.state.error === "unavailable" && restored)
        ? null
        : this.state.error;
    this.set({
      items: reply.items,
      ownerId: reply.ownerId ?? this.state.ownerId,
      project: retainedProject(reply.items, this.state.project),
      status: "ready",
      ...(this.state.focus && !focused
        ? { error: "removed", editing: false, preview: "" }
        : {
            preview:
              focused?.source && focused.source.version === previous?.source?.version
                ? this.state.preview
                : "",
            error,
          }),
    });
  }
  setConnected(connected: boolean) {
    if (this.scope.signal.aborted || this.connected === connected) return;
    this.connected = connected;
    if (connected) {
      if (!this.proof) this.set({ error: null });
      void this.refresh();
      return;
    }
    this.hideOffline();
  }
  get canRequest() {
    return this.connected;
  }
  private hideOffline(error: Failure = "offline") {
    clearBookmarkJumpFor(this.host.environmentId);
    this.operation.abort();
    this.operation = new AbortController();
    this.generation++;
    this.refreshing = null;
    if (!this.proof) {
      this.set({ status: "locked", error: "offline", busy: false });
      return;
    }
    if (this.state.choice) {
      const { kind, index } = this.state.choice;
      this.pendingChoice = { kind, index };
    } else if (!this.pendingChoice) {
      this.target = null;
    }
    this.cursor = "";
    const items = this.state.items.map(withoutSource);
    this.set({
      status: "offline",
      items,
      preview: "",
      choices: [],
      choice: null,
      busy: false,
      project: retainedProject(items, this.state.project),
      error,
    });
  }
  private async act(input: MessageBookmarkInput) {
    if (!this.connected || this.state.busy || !this.state.open || this.scope.signal.aborted)
      return null;
    this.set({ busy: true, error: null });
    const signal = this.operation.signal;
    const reply = await this.send(input, signal);
    if (signal.aborted || !reply) return null;
    this.set({ busy: false });
    if (reply.type === "removed" || reply.type === "conflict" || reply.type === "unavailable") {
      if (reply.type !== "conflict") this.cursor = "";
      const hideSource =
        reply.type === "unavailable"
          ? this.state.items.map(withoutSource)
          : reply.type === "removed" && "id" in input
            ? this.state.items.map((item) => (item.id === input.id ? withoutSource(item) : item))
            : this.state.items;
      this.set({
        error: reply.type,
        preview: "",
        ...(reply.type === "unavailable" ? { choices: [], choice: null } : {}),
        items: hideSource,
        project: retainedProject(hideSource, this.state.project),
      });
      await this.refresh();
      return null;
    }
    return reply;
  }
  register = async () => {
    const reply = await this.act({ type: "register" });
    if (reply?.type === "registered") this.set({ key: Redacted.value(reply.key) });
  };
  unlock = async () => {
    const signal = this.operation.signal;
    const result = await this.act({ type: "unlock", key: Redacted.make(this.state.key.trim()) });
    if (signal.aborted || result?.type !== "unlocked") return;
    this.proof = result.proof;
    this.set({ key: "", ownerId: result.ownerId ?? "", status: "loading" });
    await this.host.writeProof(Redacted.value(result.proof)).catch(() => undefined);
    if (!signal.aborted) await this.refresh();
  };
  lock = async () => {
    if (this.proof) await this.act({ type: "lock", proof: this.proof });
  };
  setProjectAccess = async (ownerId: string, projectId: ProjectId, readable: boolean) => {
    if (!this.state.open || this.state.busy || !this.connected || this.scope.signal.aborted)
      return false;
    const signal = this.operation.signal;
    this.set({ busy: true, error: null });
    const reply = await this.send(
      { type: "setProjectAccess", ownerId, projectId, readable },
      signal,
    );
    if (signal.aborted) return false;
    this.set({ busy: false });
    if (reply?.type !== "ok") return false;
    if (this.state.ownerId === ownerId) this.accessChanged(projectId, readable);
    for (const shelf of visible) {
      if (
        shelf !== this &&
        shelf.host.environmentId === this.host.environmentId &&
        shelf.state.ownerId === ownerId
      )
        shelf.accessChanged(projectId, readable);
    }
    return true;
  };
  private accessChanged(projectId: ProjectId, readable: boolean) {
    if (!readable) {
      this.generation++;
      this.refreshing = null;
      this.operation.abort();
      this.operation = new AbortController();
      const items = this.state.items.map((item) =>
        item.source?.projectId === projectId ? withoutSource(item) : item,
      );
      if (this.state.choice) {
        const { kind, index } = this.state.choice;
        this.pendingChoice = { kind, index };
      }
      if (
        jump?.environmentId === this.host.environmentId &&
        items.some((item) => item.id === jump?.id && !item.source)
      )
        clearBookmarkJump();
      this.cursor = "";
      this.set({
        items,
        project: retainedProject(items, this.state.project),
        busy: false,
        preview: items.some((item) => item.id === this.state.focus && item.source)
          ? this.state.preview
          : "",
        choices: [],
        choice: null,
      });
    }
    void this.refresh();
  }
  prepare = async (
    target: Target,
    selection?: string,
    position?: Pick<Choice, "kind" | "index">,
  ) => {
    this.open();
    if (!this.proof) return;
    const signal = this.operation.signal;
    const reply = await this.act({ type: "inspect", proof: this.proof, ...target });
    if (signal.aborted || reply?.type !== "content") return;
    this.target = { ...target, version: reply.version };
    await this.validateChoice();
    if (signal.aborted || !this.target || this.state.status !== "ready") return;
    const selected = selection !== undefined;
    const choices: Choice[] = selected
      ? bookmarkBlocks(reply.text).filter(
          (block) => simplify(selection) && simplify(block.text).includes(simplify(selection)),
        )
      : [{ kind: "message", text: reply.text, index: 0 }];
    this.set({
      choices,
      choice:
        choices.find((block) => block.kind === position?.kind && block.index === position.index) ??
        (choices.length === 1 ? choices[0]! : null),
      error: choices.length ? null : "selection",
    });
  };
  save = async () => {
    const { choice, fields, focus } = this.state;
    if (!this.proof || (!focus && (!choice || !this.target))) return;
    const signal = this.operation.signal;
    const result = await this.act(
      focus
        ? { type: "edit", proof: this.proof, id: focus, revision: this.revision, ...fields }
        : {
            type: "create",
            proof: this.proof,
            ...this.target!,
            kind: choice!.kind,
            index: choice!.index,
            ...fields,
          },
    );
    if (signal.aborted || !result) {
      if (this.state.error === "conflict")
        this.revision =
          this.state.items.find((item) => item.id === focus)?.revision ?? this.revision;
      return;
    }
    if (result.type === "saved" || result.type === "ok") {
      this.open(result.type === "saved" ? result.id : focus);
    }
  };
  remove = async (item: MessageBookmark) => {
    if (!this.proof) return;
    const result = await this.act({
      type: "remove",
      proof: this.proof,
      id: item.id,
      revision: item.revision,
    });
    if (result?.type === "ok") this.open();
  };
  use = async (item: MessageBookmark, action: "preview" | "copy" | "quote" | "jump") => {
    if (!this.proof || !item.source || this.state.busy || this.state.focus !== item.id) return;
    if (this.state.status !== "ready") return;
    const signal = this.operation.signal;
    const reply = await this.act({ type: "read", proof: this.proof, id: item.id });
    if (signal.aborted || reply?.type !== "content") return;
    this.set({ busy: true });
    await this.refresh();
    if (signal.aborted) return;
    this.set({ busy: false });
    if (this.state.status !== "ready") return;
    const latest = this.state.items.find((entry) => entry.id === item.id);
    if (
      !latest?.source ||
      latest.kind !== reply.kind ||
      latest.index !== reply.index ||
      reply.version !== latest.source.version ||
      reply.version !== item.source.version
    ) {
      this.set({ preview: "", error: "unavailable" });
      return this.refresh();
    }
    if (action === "preview") return this.set({ preview: reply.text });
    if (action === "jump") {
      this.close();
      this.host.jump(item);
      return;
    }
    if (action === "copy") {
      const copied = await this.host.copy(reply.text).catch(() => false);
      if (!signal.aborted && !copied) this.set({ error: "copy" });
      return;
    }
    const text = reply.kind === "code" ? reply.text.trimEnd() : reply.text;
    if (text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return this.set({ error: "full" });
    this.set({ busy: true });
    const { messageId, threadId } = item.source;
    if (reply.kind !== "message" && reply.citationStart === undefined)
      return this.set({ busy: false, error: "unavailable" });
    const start = reply.citationStart ?? 0;
    const ok = await this.host
      .quote(
        {
          version: 1,
          environmentId: this.host.environmentId,
          threadId,
          messageId,
          start,
          end: start + text.replace(/\s+/gu, " ").length,
          text,
          prefix: "",
          suffix: "",
          ...(reply.bookmarkTextHash ? { bookmarkTextHash: reply.bookmarkTextHash } : {}),
        },
        signal,
      )
      .catch(() => false);
    if (signal.aborted) return;
    if (ok) this.close();
    else this.set({ busy: false, error: "draft" });
  };
}

const visible = new Set<BookmarkShelf>();
export function attachShelf(shelf: BookmarkShelf) {
  visible.add(shelf);
  const stop = shelf.start();
  return () => {
    visible.delete(shelf);
    stop();
  };
}
export function showBookmarks(environmentId: EnvironmentId, threadId?: ThreadId) {
  const shelf = [...visible]
    .reverse()
    .find(
      (item) =>
        item.host.environmentId === environmentId && (!threadId || item.host.threadId === threadId),
    );
  shelf?.open();
  return Boolean(shelf);
}

type Jump = Target &
  Pick<MessageBookmark, "kind" | "index"> & {
    environmentId: EnvironmentId;
    key: string;
    id: string;
    version: string;
    sessionId?: string | null;
    cancelJump: (() => void) | undefined;
  };
let jump: Jump | null = null;
const subscribers = new Set<() => void>();
let sequence = 0;
export function getBookmarkJump() {
  return jump;
}
export function subscribeBookmarkJump(listener: () => void) {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
export function clearBookmarkJump() {
  const previous = jump;
  jump = null;
  previous?.cancelJump?.();
  for (const listener of subscribers) listener();
}
function clearBookmarkJumpFor(environmentId: EnvironmentId) {
  if (jump?.environmentId === environmentId) clearBookmarkJump();
}
export function requestBookmarkJump(
  environmentId: EnvironmentId,
  item: MessageBookmark,
  cancelJump?: () => void,
  sessionId?: string | null,
) {
  if (!item.source) return;
  const { threadId, messageId } = item.source;
  const next: Jump = {
    environmentId,
    threadId,
    messageId,
    kind: item.kind,
    index: item.index,
    key: "bookmark-" + ++sequence,
    id: item.id,
    version: item.source.version,
    ...(sessionId === undefined ? {} : { sessionId }),
    cancelJump,
  };
  jump = next;
  for (const listener of subscribers) listener();
  // oxlint-disable-next-line effecttsgo/global-timers -- The transient navigation request outlives the source screen.
  setTimeout(() => {
    if (next === jump) clearBookmarkJump();
  }, 30000);
}

export type BookmarkLabels = Record<
  | Failure
  | "message"
  | "paragraph"
  | "code"
  | "lost"
  | "welcome"
  | "newKey"
  | "unlock"
  | "lock"
  | "title"
  | "note"
  | "tags"
  | "save"
  | "cancel"
  | "remove"
  | "confirm"
  | "preview"
  | "jump"
  | "copyText"
  | "quote"
  | "edit"
  | "back"
  | "retry"
  | "search"
  | "all"
  | "empty"
  | "noResults"
  | "loading"
  | "choose"
  | "key",
  string
>;
type Control =
  | { type: "action"; text: string; run: () => unknown; primary?: boolean; disabled?: boolean }
  | { type: "text"; text: string; emphasis?: boolean }
  | {
      type: "input";
      label: string;
      value: string;
      update: (text: string) => void;
      limit: number;
      multiline?: boolean;
    };
export function bookmarkControls(
  shelf: BookmarkShelf,
  state: Snapshot,
  labels: BookmarkLabels,
): Control[] {
  const rows: Control[] = [];
  const label = (item: Pick<MessageBookmark, "kind" | "index">) =>
    [labels[item.kind], item.index || ""].join(" ").trim();
  const action = (text: string, run: () => unknown, primary = false) =>
    rows.push({ type: "action", text, run, primary, disabled: state.busy });
  const text = (value: string, emphasis = false) => {
    if (value) rows.push({ type: "text", text: value, emphasis });
  };
  const cancel = () => action(labels.cancel, shelf.close);
  const fields = () => {
    for (const field of ["title", "note", "tags"] as const) {
      rows.push({
        type: "input",
        label: labels[field],
        value: state.fields[field],
        multiline: field === "note",
        limit: field === "note" ? 16384 : field === "title" ? 256 : 1024,
        update: (value) => shelf.field(field, value),
      });
    }
    if (state.status === "ready") action(labels.save, shelf.save, true);
  };
  if (state.error) text(labels[state.error], true);
  else if (state.status === "offline") text(labels.offline, true);
  if (!shelf.canRequest && state.status === "locked") return rows;
  if (state.status === "locked") {
    text(labels.welcome);
    rows.push({
      type: "input",
      label: labels.key,
      value: state.key,
      update: (key) => shelf.change({ key }),
      limit: 128,
    });
    action(labels.unlock, shelf.unlock, true);
    action(labels.newKey, shelf.register);
  } else if (state.status === "loading" && !state.items.length) {
    text(labels.loading);
  } else {
    if (state.status === "offline" && shelf.canRequest) action(labels.retry, shelf.refresh);
    if (state.choices.length) {
      if (state.choices.length > 1) {
        text(labels.choose);
        for (const choice of state.choices)
          action(label(choice), () => shelf.change({ choice }), state.choice === choice);
      }
      if (state.choice) {
        text(label(state.choice), true);
        text(state.choice.text);
        fields();
      }
      cancel();
    } else if (state.focus) {
      const item = state.items.find((value) => value.id === state.focus);
      if (item) {
        text([label(item), dateFormat.format(item.createdAt)].join(" · "), true);
        text(
          item.source
            ? [item.source.project, item.source.thread, item.source.messageId].join(" / ")
            : item.lost
              ? labels.lost
              : labels.unavailable,
        );
        text(item.title, true);
        text(item.note);
        text(item.tags);
        if (state.removing) {
          text(labels.confirm);
          if (state.status === "ready") action(labels.remove, () => shelf.remove(item), true);
          action(labels.cancel, () => shelf.change({ removing: false }));
        } else if (state.editing) {
          fields();
          action(labels.cancel, () => shelf.change({ editing: false }));
        } else {
          if (item.source && state.status === "ready") {
            text(state.preview);
            action(labels.preview, () => shelf.use(item, "preview"));
            action(labels.jump, () => shelf.use(item, "jump"));
            action(labels.copyText, () => shelf.use(item, "copy"));
            action(labels.quote, () => shelf.use(item, "quote"));
          }
          action(labels.edit, () => shelf.edit(item));
          if (state.status === "ready")
            action(labels.remove, () => shelf.change({ removing: true }));
        }
      }
      action(labels.back, () => shelf.open());
    } else if (state.status !== "offline" || state.items.length) {
      rows.push({
        type: "input",
        label: labels.search,
        value: state.search,
        update: (search) => shelf.change({ search }),
        limit: 1024,
      });
      action(labels.all, () => shelf.change({ project: "" }), !state.project);
      const projects = bookmarkProjects(state.items);
      const names = Array.from(projects.values());
      for (const [id, title] of projects) {
        action(
          title
            ? names.indexOf(title) === names.lastIndexOf(title)
              ? title
              : [title, id].join(" · ")
            : labels.unavailable,
          () => shelf.change({ project: id }),
          id === state.project,
        );
      }
      const items = bookmarkMatches(state);
      if (!items.length) {
        if (state.items.length) text(labels.noResults);
        else if (state.status !== "offline") text(labels.empty);
      }
      for (const item of items) {
        action(
          [
            item.title || label(item),
            ...(item.source ? [item.source.project, item.source.thread] : [labels.unavailable]),
            dateFormat.format(item.createdAt),
          ].join(" · "),
          () => shelf.open(item.id),
        );
      }
      if (state.status === "ready") action(labels.lock, shelf.lock);
    }
  }
  return rows;
}
