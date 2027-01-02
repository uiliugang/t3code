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
import { type EnvironmentId, type ThreadId, type MessageId } from "@t3tools/contracts";
import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { projectEnvironment } from "../../state/projects";
import { useProjects } from "../../state/entities";
import { Button } from "../../components/ui/Button";
import { useAtomCommand } from "../../state/use-atom-command";
import { environmentSession, useEnvironmentSessionId } from "../../state/session";
import { useStableCallback } from "../../lib/useStableCallback";
import { useGT } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { Pressable, View, type ViewInstance } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { messageBookmarksEnabledAtom } from "../../state/preferences";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import * as Clipboard from "expo-clipboard";
import * as SecureStore from "expo-secure-store";
import { bookmarkPassage } from "@t3tools/shared/bookmarkBlocks";
import { MobileBookmarkSelection } from "../../native/MobileBookmarkSelection";

const ShelfContext = createContext<BookmarkShelf | null>(null);
type HostProps = {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
  children?: ReactNode;
  quote?: BookmarkHost["quote"];
  standalone?: () => void;
};
export function BookmarkHostView(props: HostProps) {
  const enabled = useAtomValue(messageBookmarksEnabledAtom);
  if (!enabled) return props.children;
  return <Connected {...props} />;
}
function useBookmarkAccess(environmentId: EnvironmentId) {
  const allowed = useAtomValue(projectEnvironment.messageBookmarks.permissionAtom(environmentId));
  const live = useAtomValue(environmentSession.transportSessionAtom(environmentId), (r) =>
    Option.isSome(AsyncResult.getOrElse(r, () => Option.none())),
  );
  return { allowed, live };
}
type ActiveProps = HostProps & { sessionId: string; live: boolean; verifying: boolean };
function Connected(props: HostProps) {
  const { environmentId } = props;
  const sessionId = useEnvironmentSessionId(environmentId);
  const { allowed, live } = useBookmarkAccess(environmentId);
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
  const select = useSelectWorkspaceDetail();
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
      readProof: () => SecureStore.getItemAsync(key),
      writeProof: (value) =>
        value ? SecureStore.setItemAsync(key, value) : SecureStore.deleteItemAsync(key),
      copy: (text) => Clipboard.setStringAsync(text),
      quote,
      jump(item) {
        if (!item.source) return;
        standalone?.();
        const { threadId, messageId } = item.source;
        requestBookmarkJump(
          environmentId,
          item,
          requestThreadMessageJump(scopedThreadKey(environmentId, threadId), messageId),
          sessionId,
        );
        select({ name: "Thread", params: { environmentId, threadId } });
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
        <Sheet title={gt`My bookmarks`} onClose={close}>
          <SheetScrollView
            contentContainerClassName="gap-3 p-4"
            keyboardShouldPersistTaps="handled"
          >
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
                  <Pressable
                    key={id}
                    accessibilityRole="button"
                    className={
                      row.primary
                        ? "min-h-[48px] justify-center rounded-xl bg-accent px-3"
                        : "min-h-[48px] justify-center rounded-xl bg-fill px-3"
                    }
                    disabled={row.disabled}
                    onPress={() => void row.run()}
                  >
                    <Text className={row.primary ? "text-accent-foreground" : "text-foreground"}>
                      {row.text}
                    </Text>
                  </Pressable>
                );
              if (row.type === "text")
                return (
                  <Text
                    key={id}
                    selectable
                    className={
                      row.emphasis ? "font-semibold text-foreground" : "text-foreground-muted"
                    }
                  >
                    {row.text}
                  </Text>
                );
              return (
                <View key={id}>
                  <Text className="text-sm text-foreground-muted">{row.label}</Text>
                  <TextInput
                    className="min-h-[48px] rounded-xl bg-fill p-3 text-foreground"
                    accessibilityLabel={row.label}
                    autoCapitalize="none"
                    autoCorrect={false}
                    multiline={row.multiline === true}
                    maxLength={row.limit}
                    value={row.value}
                    onChangeText={row.update}
                  />
                </View>
              );
            })}
          </SheetScrollView>
        </Sheet>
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
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {ownerId ? (
        <View className="gap-1">
          <Text>{gt`Your bookmark ID`}</Text>
          <Text selectable className="text-xs">
            {ownerId}
          </Text>
          <Text className="text-xs text-foreground-muted">{gt`Share this ID with your administrator. Keep your bookmark key private.`}</Text>
        </View>
      ) : null}
      {canManage ? (
        <Button
          tone="secondary"
          label={gt`Manage bookmark access`}
          onPress={() => setExpanded(!expanded)}
        />
      ) : null}
      {canManage && expanded ? <ProjectAccess shelf={shelf} busy={busy} /> : null}
    </>
  );
}

function ProjectAccess({ shelf, busy }: { shelf: BookmarkShelf; busy: boolean }) {
  const gt = useGT();
  const projects = useProjects().filter(
    (entry) => entry.environmentId === shelf.host.environmentId,
  );
  const [owner, setOwner] = useState("");
  const [selected, setSelected] = useState("");
  const project = projects.find((entry) => entry.id === selected);
  const [result, setResult] = useState("");
  const valid = /^[a-f0-9]{64}$/u.test(owner);
  const change = async (readable: boolean) => {
    if (!project || !valid || busy) return;
    setResult("");
    const saved = await shelf.setProjectAccess(owner, project.id, readable);
    setResult(
      saved
        ? readable
          ? gt`Access restored.`
          : gt`Access revoked.`
        : gt`Could not update bookmark access. Check the ID and project.`,
    );
  };
  return (
    <View className="gap-2">
      <Text>{gt`This changes access to bookmarked sources in one project. Personal notes stay available.`}</Text>
      <TextInput
        className="min-h-[48px] rounded-xl bg-fill p-3 text-foreground"
        placeholder={gt`Bookmark owner's ID`}
        accessibilityLabel={gt`Bookmark owner's ID`}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={owner}
        onChangeText={(text) => {
          setOwner(text.trim());
          setResult("");
        }}
      />
      {owner && !valid ? <Text>{gt`Enter a 64-character bookmark ID.`}</Text> : null}
      <Text>{gt`Select a project`}</Text>
      {projects.map(({ id, title }) => (
        <Pressable
          key={id}
          accessibilityRole="radio"
          accessibilityState={{ checked: selected === id }}
          disabled={busy}
          className="min-h-[48px] justify-center rounded-xl bg-fill px-3"
          onPress={() => {
            setSelected(id);
            setResult("");
          }}
        >
          <Text>
            {selected === id ? "✓ " : ""}
            {title}
          </Text>
          <Text className="text-xs text-foreground-muted">{id}</Text>
        </Pressable>
      ))}
      <Button
        label={gt`Revoke access`}
        tone="secondary"
        disabled={!valid || !project || busy}
        onPress={() => void change(false)}
      />
      <Button
        label={gt`Restore access`}
        tone="secondary"
        disabled={!valid || !project || busy}
        onPress={() => void change(true)}
      />
      {result ? <Text accessibilityLiveRegion="polite">{result}</Text> : null}
    </View>
  );
}

export function BookmarkEntry({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId | null;
  threadId?: ThreadId | undefined;
}) {
  const enabled = useAtomValue(messageBookmarksEnabledAtom);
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
  const { allowed, live } = useBookmarkAccess(environmentId);
  if (!live) return <OfflineEntry />;
  if (!allowed) return null;
  return <AvailableEntry environmentId={environmentId} threadId={threadId} />;
}
function OfflineEntry() {
  const gt = useGT();
  return (
    <View className="min-h-[48px] justify-center px-5 py-1">
      <Text className="text-sm text-foreground-muted">
        {gt`My bookmarks`} · {gt`Cannot verify access. Try again when connected.`}
      </Text>
    </View>
  );
}
function AvailableEntry({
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
      <Pressable
        accessibilityRole="button"
        className="min-h-[48px] justify-center px-5"
        onPress={open}
      >
        <Text className="text-sm text-foreground">{gt`My bookmarks`}</Text>
      </Pressable>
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
      <Pressable accessibilityRole="button" hitSlop={6} onPress={prepare}>
        <Text className="text-sm text-foreground-muted">{gt`Bookmark`}</Text>
      </Pressable>
      {matches.map((item) => (
        <Pressable
          accessibilityRole="button"
          key={item.id}
          hitSlop={5}
          onPress={() => shelf.open(item.id)}
        >
          <Text className="text-sm text-accent">
            {item.kind === "message"
              ? gt`Whole message`
              : item.kind === "code"
                ? gt`Code block`
                : gt`Paragraph`}{" "}
            {item.index || ""}
          </Text>
        </Pressable>
      ))}
    </>
  );
}
export const BookmarkViewport = createContext<((view: ViewInstance) => void) | null>(null);

function BookmarkHighlight({ index, children }: { index: number; children: ReactNode }) {
  const reveal = use(BookmarkViewport);
  const ref = useRef<ViewInstance>(null);
  const align = () => {
    if (ref.current) reveal?.(ref.current);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The virtual list must finish its message jump before the passage can be measured.
  useLayoutEffect(() => {
    if (ref.current) reveal?.(ref.current);
  }, [reveal]);
  return (
    <View ref={ref} onLayout={align} className="rounded-xl border border-accent bg-fill p-2">
      <Pressable onPress={clearBookmarkJump}>
        <Text className="text-accent">★ {index || ""}</Text>
      </Pressable>
      {children}
    </View>
  );
}

const noopSubscribe = () => () => {};
export function MobileBookmarkSource({
  messageId,
  threadId,
  children,
  text,
}: {
  messageId: MessageId;
  threadId: ThreadId;
  children: (markdown: string, expanded: boolean) => ReactNode;
  text: string;
}) {
  const shelf = use(ShelfContext);
  const target = useSyncExternalStore(subscribeBookmarkJump, getBookmarkJump);
  const position =
    shelf &&
    target &&
    target.sessionId === shelf.host.sessionId &&
    target.environmentId === shelf.host.environmentId &&
    target.threadId === threadId &&
    target.messageId === messageId
      ? target
      : null;
  const verified = useSyncExternalStore(position && shelf ? shelf.subscribe : noopSubscribe, () =>
    Boolean(
      position &&
      shelf
        ?.snapshot()
        .items.some((item) => item.id === position.id && item.source?.version === position.version),
    ),
  );
  if (!shelf) return children(text, false);
  const passage = position && verified ? bookmarkPassage(text, position) : null;
  return (
    <MobileBookmarkSelection value={(value) => void shelf.prepare({ threadId, messageId }, value)}>
      {position && passage ? (
        <>
          {passage.before.trim() ? children(passage.before, true) : null}
          <BookmarkHighlight key={position.key} index={position.index}>
            {children(passage.selected, true)}
          </BookmarkHighlight>
          {passage.after.trim() ? children(passage.after, true) : null}
        </>
      ) : (
        children(text, false)
      )}
    </MobileBookmarkSelection>
  );
}
