import { useAtomValue } from "@effect/atom-react";
import {
  BookmarkShelf,
  type BookmarkHost,
  type BookmarkLabels,
  attachShelf,
  bookmarkControls,
  showBookmarks,
  requestBookmarkJump,
  getBookmarkJump,
  subscribeBookmarkJump,
  clearBookmarkJump,
} from "@t3tools/client-runtime/messageBookmarks";
import {
  type EnvironmentId,
  type ThreadId,
  type MessageId,
  type ProjectId,
} from "@t3tools/contracts";
import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { environmentSession, useEnvironmentSessionId } from "../../state/session";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useGT } from "gt-react";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BookmarkIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "../ui/dialog";
export function useMessageBookmarks() {
  const [enabled, set] = useLocalStorage("t3code:message-bookmarks", false, Schema.Boolean);
  return [
    enabled,
    (value: boolean) => {
      if (!value) clearBookmarkJump();
      set(value);
    },
  ] as const;
}

const ShelfContext = createContext<BookmarkShelf | null>(null);
type HostProps = {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
  children?: ReactNode;
  quote?: BookmarkHost["quote"];
  standalone?: () => void;
};
export function BookmarkHostView(props: HostProps) {
  const enabled = useMessageBookmarks()[0];
  if (!enabled) return props.children;
  return <Connected {...props} />;
}
type ActiveProps = HostProps & { sessionId: string; live: boolean; verifying: boolean };
function Connected(props: HostProps) {
  const { environmentId } = props;
  const sessionId = useEnvironmentSessionId(environmentId);
  const allowed = useAtomValue(projectEnvironment.messageBookmarks.permissionAtom(environmentId));
  const live = useAtomValue(environmentSession.transportSessionAtom(environmentId), (r) =>
    Option.isSome(AsyncResult.getOrElse(r, () => Option.none())),
  );
  const verifying = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    (r) => r.waiting || r._tag !== "Success",
  );
  if (!allowed || !sessionId) return props.children;
  return (
    <Active
      key={[environmentId, sessionId, props.threadId].join("/")}
      {...props}
      sessionId={sessionId}
      live={live && !verifying}
      verifying={live && verifying}
    />
  );
}
function Active(props: ActiveProps) {
  const { environmentId, sessionId, standalone } = props;
  const run = useAtomCommand(projectEnvironment.messageBookmarks, { reportFailure: false });
  const quote = useStableCallback(
    (citation: Parameters<BookmarkHost["quote"]>[0], signal: AbortSignal) =>
      props.quote?.(citation, signal) ?? Promise.resolve(false),
  );
  const navigate = useNavigate();
  const [shelf] = useState(() => {
    const key = "t3.bookmarks." + environmentId.replace(/[^a-zA-Z0-9.-]/gu, "_");
    return new BookmarkShelf({
      threadId: props.threadId,
      environmentId,
      sessionId,
      async request(input, signal) {
        const result = await run({ environmentId, input }, { signal });
        return result._tag === "Success" ? result.value : null;
      },
      readProof: async () => window.localStorage.getItem(key),
      writeProof: async (value) =>
        value ? window.localStorage.setItem(key, value) : window.localStorage.removeItem(key),
      copy: async (text) => {
        await navigator.clipboard.writeText(text);
        return true;
      },
      quote,
      jump(item) {
        if (!item.source) return;
        standalone?.();
        const { threadId, messageId } = item.source;
        requestBookmarkJump(environmentId, item, undefined, sessionId);
        if (messageId)
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams({ environmentId, threadId }),
          });
      },
    });
  });
  const state = useSyncExternalStore(shelf.subscribe, shelf.snapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind the RPC subscription to this authenticated client and route.
  useLayoutEffect(() => {
    const stop = attachShelf(shelf);
    if (standalone) shelf.open();
    return stop;
  }, [shelf, standalone]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs an external bookmark store with connection liveness.
  useLayoutEffect(() => {
    shelf.setConnected(props.live);
  }, [shelf, props.live]);
  const gt = useGT();
  const labels: BookmarkLabels = {
    failed: gt`Could not save your changes.`,
    offline: gt`Cannot verify access. Try again when connected.`,
    unavailable: gt`Source unavailable`,
    conflict: gt`Another device changed this bookmark. Review the latest version before saving again.`,
    removed: gt`This bookmark was removed.`,
    selection: gt`Select text in one paragraph or code block.`,
    full: gt`This passage exceeds the draft reference limit.`,
    draft: gt`The draft changed or cannot accept a reference.`,
    copy: gt`Could not copy to the clipboard.`,
    invalid: gt`Invalid bookmark key for this environment.`,
    message: gt`Whole message`,
    paragraph: gt`Paragraph`,
    code: gt`Code block`,
    lost: gt`The saved passage can no longer be identified.`,
    welcome: gt`Verify your identity with your private bookmark key. On first use, generate a key and keep it safe. Enter the same key on your other devices in this environment.`,
    newKey: gt`Generate a new private key`,
    key: gt`Bookmark key`,
    unlock: gt`Unlock bookmarks`,
    lock: gt`Sign out of bookmarks`,
    title: gt`Title`,
    note: gt`Note`,
    tags: gt`Tags`,
    save: gt`Save`,
    cancel: gt`Cancel`,
    remove: gt`Remove bookmark`,
    confirm: gt`Remove this bookmark and its private note?`,
    preview: gt`Preview source`,
    jump: gt`Jump to source`,
    copyText: gt`Copy`,
    quote: gt`Quote in current draft`,
    edit: gt`Edit`,
    back: gt`All bookmarks`,
    retry: gt`Retry`,
    search: gt`Search titles, notes and tags`,
    all: gt`All projects`,
    empty: gt`No bookmarks yet`,
    noResults: gt`No matching bookmarks`,
    loading: gt`Loading…`,
    choose: gt`Choose the exact occurrence to save.`,
  };
  const close = () => {
    shelf.close();
    standalone?.();
  };
  if (props.verifying) return props.children;
  const rows = state.open ? bookmarkControls(shelf, state, labels) : [];
  return (
    <ShelfContext value={shelf}>
      {props.children}
      {state.open ? (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) close();
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{gt`My bookmarks`}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-wrap gap-2 text-sm" data-privacy="message">
                {!state.focus &&
                !state.choices.length &&
                props.live &&
                (state.status === "ready" || state.status === "locked") ? (
                  <BookmarkAccess shelf={shelf} ownerId={state.ownerId} busy={state.busy} />
                ) : null}
                {rows.map((row, index) => {
                  const id = row.type + index;
                  if (row.type === "action")
                    return (
                      <Button
                        key={id}
                        size="sm"
                        variant={row.primary ? "default" : "outline"}
                        disabled={row.disabled}
                        onClick={() => void row.run()}
                      >
                        <span className="truncate">{row.text}</span>
                      </Button>
                    );
                  if (row.type === "text")
                    return (
                      <div
                        key={id}
                        className={
                          row.emphasis
                            ? "w-full break-all font-medium"
                            : "w-full whitespace-pre-wrap break-words text-muted-foreground"
                        }
                      >
                        {row.text}
                      </div>
                    );
                  const Field = row.multiline ? Textarea : Input;
                  return (
                    <label key={id} className="w-full space-y-1">
                      {row.label}
                      <Field
                        autoComplete="off"
                        maxLength={row.limit}
                        value={row.value}
                        onChange={(event) => row.update(event.target.value)}
                      />
                    </label>
                  );
                })}
              </div>
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
    </ShelfContext>
  );
}

function BookmarkAccess({
  shelf,
  ownerId,
  busy,
}: {
  shelf: BookmarkShelf;
  ownerId: string;
  busy: boolean;
}) {
  const gt = useGT();
  const canManage = useAtomValue(
    projectEnvironment.messageBookmarks.permissionAtom(shelf.host.environmentId, {
      type: "setProjectAccess",
    }),
  );
  const [managing, setManaging] = useState(false);
  return (
    <>
      {ownerId ? (
        <div className="w-full space-y-1">
          <div>{gt`Your bookmark ID`}</div>
          <code className="block select-all break-all text-xs">{ownerId}</code>
          <p className="text-xs text-muted-foreground">{gt`Share this ID with your administrator. Keep your bookmark key private.`}</p>
        </div>
      ) : null}
      {canManage ? (
        <div className="w-full space-y-2">
          <Button
            size="sm"
            variant="outline"
            aria-expanded={managing}
            onClick={() => setManaging(!managing)}
          >
            {gt`Manage bookmark access`}
          </Button>
          {managing ? <ProjectAccessForm shelf={shelf} busy={busy} /> : null}
        </div>
      ) : null}
    </>
  );
}

function ProjectAccessForm({ shelf, busy }: { shelf: BookmarkShelf; busy: boolean }) {
  const gt = useGT();
  const projects = useAtomValue(
    environmentProjects.environmentProjectsAtom(shelf.host.environmentId),
  );
  const [ownerId, setOwnerId] = useState("");
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [result, setResult] = useState<"revoked" | "restored" | "failed" | null>(null);
  const project = projects.find((entry) => entry.id === projectId);
  const valid = /^[a-f0-9]{64}$/u.test(ownerId);
  const changeAccess = async (readable: boolean) => {
    if (!project || !valid) return;
    setResult(null);
    const saved = await shelf.setProjectAccess(ownerId, project.id, readable);
    setResult(saved ? (readable ? "restored" : "revoked") : "failed");
  };
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{gt`This changes access to bookmarked sources in one project. Personal notes stay available.`}</p>
      <label className="block space-y-1">
        {gt`Bookmark owner's ID`}
        <Input
          autoComplete="off"
          disabled={busy}
          value={ownerId}
          onChange={(event) => {
            setOwnerId(event.target.value.trim());
            setResult(null);
          }}
        />
      </label>
      {ownerId && !valid ? <p role="alert">{gt`Enter a 64-character bookmark ID.`}</p> : null}
      <Select<ProjectId>
        disabled={busy}
        value={project?.id ?? null}
        onValueChange={(value) => {
          setProjectId(value);
          setResult(null);
        }}
      >
        <SelectTrigger aria-label={gt`Project`}>
          <SelectValue placeholder={gt`Select a project`}>{project?.title}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {projects.map(({ id, title }) => (
            <SelectItem key={id} value={id}>
              <span data-privacy="project">
                {title} · {id}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={busy || !valid || !project}
          onClick={() => void changeAccess(false)}
        >
          {gt`Revoke access`}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !valid || !project}
          onClick={() => void changeAccess(true)}
        >
          {gt`Restore access`}
        </Button>
      </div>
      <p role="status">
        {result === "revoked"
          ? gt`Access revoked.`
          : result === "restored"
            ? gt`Access restored.`
            : result === "failed"
              ? gt`Could not update bookmark access. Check the ID and project.`
              : null}
      </p>
    </div>
  );
}

export function BookmarkEntry({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId | null;
  threadId?: ThreadId | undefined;
}) {
  const enabled = useMessageBookmarks()[0];
  if (!enabled || !environmentId) return null;
  return <Entry key={environmentId} environmentId={environmentId} threadId={threadId} />;
}
function Entry({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId?: ThreadId | undefined;
}) {
  const [fallback, setFallback] = useState(false);
  const dismiss = useStableCallback(() => setFallback(false));
  const gt = useGT();

  const open = () => {
    if (!showBookmarks(environmentId, threadId)) setFallback(true);
  };
  return (
    <>
      <Button variant="ghost" size="sm" onClick={open}>
        <BookmarkIcon />
        {gt`My bookmarks`}
      </Button>
      {fallback ? <BookmarkHostView environmentId={environmentId} standalone={dismiss} /> : null}
    </>
  );
}
export function BookmarkActions({
  messageId,
  threadId,
}: {
  messageId: MessageId;
  threadId: ThreadId;
}) {
  const shelf = use(ShelfContext);
  if (!shelf || shelf.host.threadId !== threadId) return null;
  return <Actions shelf={shelf} messageId={messageId} threadId={threadId} />;
}
function Actions({
  shelf,
  messageId,
  threadId,
}: {
  shelf: BookmarkShelf;
  messageId: MessageId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const items = useSyncExternalStore(shelf.subscribe, () => shelf.snapshot().items);
  const matches = items.filter(
    (item) => item.source?.messageId === messageId && item.source.threadId === threadId,
  );
  const prepare = () => void shelf.prepare({ threadId, messageId });
  return (
    <>
      <Button variant="ghost" size="icon-sm" aria-label={gt`Bookmark`} onClick={prepare}>
        <BookmarkIcon />
      </Button>
      {matches.map((item) => (
        <Button key={item.id} variant="ghost" size="sm" onClick={() => shelf.open(item.id)}>
          <BookmarkIcon fill="currentColor" />
          {item.kind === "message"
            ? gt`Whole message`
            : item.kind === "code"
              ? gt`Code block`
              : gt`Paragraph`}{" "}
          {item.index || ""}
        </Button>
      ))}
    </>
  );
}
export function useBookmarkShelf() {
  return use(ShelfContext);
}
export function useBookmarkJump(environmentId: EnvironmentId, threadId: ThreadId) {
  const [enabled] = useMessageBookmarks();
  const sessionId = useEnvironmentSessionId(environmentId);
  const live = useAtomValue(environmentSession.transportSessionAtom(environmentId), (r) =>
    Option.isSome(AsyncResult.getOrElse(r, () => Option.none())),
  );
  const verified = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    (r) => !r.waiting && r._tag === "Success",
  );
  const jump = useSyncExternalStore(subscribeBookmarkJump, getBookmarkJump);
  if (
    !enabled ||
    !verified ||
    !sessionId ||
    !live ||
    !jump ||
    jump.environmentId !== environmentId ||
    jump.threadId !== threadId ||
    jump.sessionId !== sessionId
  )
    return null;
  return {
    key: jump.key,
    bookmark: jump,
    citation: {
      version: 1 as const,
      environmentId,
      threadId,
      messageId: jump.messageId,
      start: 0,
      end: 1,
      text: "",
      prefix: "",
      suffix: "",
    },
  };
}
