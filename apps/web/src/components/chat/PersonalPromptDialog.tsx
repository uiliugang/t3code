import { createPersonalPromptBrowser } from "@t3tools/client-runtime/state/personal-prompts";
import {
  type EnvironmentId,
  type ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PencilIcon, StarIcon, Trash2Icon } from "lucide-react";
import { useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import {
  getClientSettings,
  subscribeClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export default function PersonalPromptDialog({
  target,
  onClose,
  onInsert,
}: {
  target: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    sessionId: string;
    draft: string;
    valid: () => boolean;
  };
  onClose: () => void;
  onInsert: (body: string) => boolean;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const timeFormat = useClientSettings((settings) => settings.timestampFormat);
  const [browser] = useState(() =>
    createPersonalPromptBrowser({
      ...target,
      registry: appAtomRegistry,
      commands: orchestrationEnvironment,
      presentations: environmentPresentations,
      sessions: environmentSession,
      shell: environmentShell.stateValueAtom,
      enabled: () => getClientSettings().personalPromptsEnabled,
      subscribeSettings: subscribeClientSettings,
    }),
  );
  const state = useSyncExternalStore(browser.subscribe, browser.snapshot);
  const { rows, selected, scope, query, status, editing, body, issue, busy, conflict } = state;
  const current = rows[selected];
  const insert = () => void browser.apply({ type: "insert" }, target.valid, onInsert);
  const handleKeys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || editing) return;
    const key = event.key;
    if (key !== "Enter" && key !== "ArrowDown" && key !== "ArrowUp") return;
    event.stopPropagation();
    event.preventDefault();
    if (busy || !current) return;
    if (key === "Enter") {
      if (!event.repeat) insert();
      return;
    }
    const index = Math.min(rows.length - 1, Math.max(0, selected + (key === "ArrowDown" ? 1 : -1)));
    void browser.preview(index);
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  };
  const scopes = [
    ["project", gt`Current project`],
    ["all", gt`All projects`],
    ["favorites", gt`Favorites`],
  ] as const;
  const notice =
    issue === "draft" || status === "expired"
      ? gt`Return to the composer and select a prompt again.`
      : issue === "length"
        ? gt`This prompt would exceed the message limit.`
        : issue === "save"
          ? gt`Changes not saved. Try again.`
          : issue === "preview" || status === "failed"
            ? gt`Could not load prompt history.`
            : status === "partial"
              ? gt`Some environments are unavailable.`
              : status === "loading"
                ? gt`Searching…`
                : rows.length
                  ? null
                  : query
                    ? gt`No matching prompts`
                    : scope === "favorites"
                      ? gt`No favorites yet`
                      : gt`No prompt history yet`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          browser.dismiss();
          onClose();
        }
      }}
    >
      <DialogPopup initialFocus={input} finalFocus={false} className="w-full sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{gt`Prompt history`}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3 px-5 pb-5">
          <Input
            ref={input}
            type="search"
            data-privacy="message"
            value={query}
            autoComplete="off"
            maxLength={500}
            placeholder={gt`Search prompts`}
            aria-label={gt`Search prompts`}
            disabled={!!editing || busy || status === "expired"}
            onKeyDown={handleKeys}
            onChange={(event) => browser.search(event.currentTarget.value, scope)}
          />
          <div className="flex flex-wrap gap-1">
            {scopes.map(([key, label]) => (
              <Button
                key={key}
                size="sm"
                variant={scope === key ? "secondary" : "ghost"}
                aria-pressed={scope === key}
                disabled={!!editing || busy || status === "expired"}
                onClick={() => {
                  browser.search(query, key);
                  input.current?.focus();
                }}
              >
                {label}
              </Button>
            ))}
          </div>
          {notice && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
            >
              {notice}
              {(status === "failed" || status === "partial" || issue === "preview") && !editing && (
                <Button size="sm" variant="outline" onClick={browser.retry}>{gt`Retry`}</Button>
              )}
            </div>
          )}
          {conflict && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>{gt`This favorite changed on another device. Your edits are not saved.`}</span>
              <Button size="sm" variant="outline" disabled={busy} onClick={browser.reloadFavorite}>
                {gt`Reload latest`}
              </Button>
            </div>
          )}
          {current && (
            <div className="grid h-[min(46dvh,24rem)] min-h-0 grid-rows-2 gap-3 sm:grid-cols-[2fr_3fr] sm:grid-rows-1">
              <div
                className="min-w-0 overflow-y-auto"
                ref={list}
                role="listbox"
                aria-label={gt`Prompt history`}
                onKeyDown={handleKeys}
              >
                {rows.map((row, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === selected}
                    tabIndex={index === selected ? 0 : -1}
                    key={row.digest}
                    disabled={!!editing || busy}
                    className="flex w-full flex-col gap-1 rounded-md p-2 text-left text-sm hover:bg-muted aria-selected:bg-accent aria-selected:text-accent-foreground"
                    onClick={() => void browser.preview(index)}
                  >
                    <span data-privacy="message" className="line-clamp-2 wrap-anywhere">
                      {row.favorite && (
                        <StarIcon
                          className="mr-1 inline size-3 fill-current"
                          aria-label={gt`Favorite`}
                        />
                      )}
                      {row.name && (
                        <strong>
                          {row.name}
                          <br />
                        </strong>
                      )}
                      {row.snippet}
                    </span>
                    <span
                      data-privacy="project"
                      className="w-full truncate text-xs text-muted-foreground"
                    >
                      {row.project} · {row.target.label}
                    </span>
                    <time className="text-xs text-muted-foreground">
                      {formatDateTimeTimestamp(row.time, timeFormat)}
                    </time>
                  </button>
                ))}
                {state.more && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy || !!editing}
                    onKeyDown={(e) => e.stopPropagation()}
                    onClick={browser.more}
                  >{gt`Load more`}</Button>
                )}
              </div>
              <div className="flex min-h-0 min-w-0 flex-col gap-2 overflow-y-auto border-t pt-3 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3">
                {editing ? (
                  <div data-privacy="message" className="flex flex-col gap-3">
                    {conflict && (
                      <div className="max-h-32 shrink-0 overflow-auto border-b pb-2 text-sm">
                        <strong>{gt`Latest saved version`}</strong>
                        <div className="wrap-anywhere">{conflict.name}</div>
                        <pre className="whitespace-pre-wrap wrap-anywhere">{conflict.body}</pre>
                      </div>
                    )}
                    <Input
                      aria-label={gt`Favorite name`}
                      placeholder={gt`Favorite name`}
                      maxLength={120}
                      value={editing.name}
                      disabled={busy}
                      onChange={(event) =>
                        browser.edit({ ...editing, name: event.currentTarget.value })
                      }
                    />
                    <Textarea
                      rows={7}
                      aria-label={gt`Prompt text`}
                      value={editing.body}
                      disabled={busy}
                      onChange={(event) =>
                        browser.edit({ ...editing, body: event.currentTarget.value })
                      }
                    />
                  </div>
                ) : (
                  <>
                    {current.omitted && (
                      <p className="text-xs text-muted-foreground">{gt`Previous attachments and references are omitted.`}</p>
                    )}
                    <pre
                      key={current.digest}
                      data-privacy="message"
                      className="min-h-0 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere"
                    >
                      {body ?? (issue ? "" : gt`Loading…`)}
                    </pre>
                  </>
                )}
              </div>
            </div>
          )}
          {current && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {editing ? (
                <>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => browser.edit(null)}
                  >{gt`Cancel`}</Button>
                  <Button
                    disabled={
                      busy ||
                      !editing.body.trim() ||
                      editing.body.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
                    }
                    onClick={() => void browser.apply({ type: "edit", ...editing }, target.valid)}
                  >
                    {conflict ? gt`Save my version` : gt`Save`}
                  </Button>
                </>
              ) : (
                <>
                  {scope === "favorites" ? (
                    <>
                      <Button
                        variant="ghost-destructive"
                        disabled={!body || busy || !current.target.writable}
                        onClick={() => void browser.apply({ type: "remove" }, target.valid)}
                      >
                        <Trash2Icon />
                        {gt`Remove favorite`}
                      </Button>
                      <Button
                        variant="outline"
                        disabled={!body || busy || !current.target.writable}
                        onClick={() => body && browser.edit({ name: current.name, body })}
                      >
                        <PencilIcon />
                        {gt`Edit`}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="outline"
                      disabled={!body || busy || current.favorite || !current.target.writable}
                      onClick={() => void browser.apply({ type: "add" }, target.valid)}
                    >
                      <StarIcon />
                      {current.favorite ? gt`Favorited` : gt`Add favorite`}
                    </Button>
                  )}
                  <Button
                    disabled={!body || busy || !current.target.writable}
                    onClick={insert}
                  >{gt`Insert`}</Button>
                </>
              )}
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
