import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { EyeOffIcon, LockIcon } from "lucide-react";

import type { CSSProperties } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { privacyAliasCode } from "../../privacy/privacyAliases";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { Button } from "../ui/button";

/**
 * Replaces `SidebarProvider`, so declare its titlebar inset here, taking the larger of the root
 * controls inset and the macOS traffic-light inset from preload; Windows overlay sets its own.
 */
const PRIVACY_TITLEBAR_CONTENT_LEFT =
  "calc(max(var(--workspace-controls-left), var(--desktop-window-controls-inset, 0px)) + var(--workspace-titlebar-control-size) + var(--workspace-titlebar-control-gap))";

interface PrivacyThreadGroup {
  readonly projectKey: string;
  readonly code: string;
  readonly threads: EnvironmentThreadShell[];
}

function groupThreads(threads: ReadonlyArray<EnvironmentThreadShell>): PrivacyThreadGroup[] {
  const groups: PrivacyThreadGroup[] = [];
  const byProjectKey = new Map<string, PrivacyThreadGroup>();
  for (const thread of threads) {
    const projectKey = scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    let group = byProjectKey.get(projectKey);
    if (group === undefined) {
      group = { projectKey, code: privacyAliasCode(projectKey), threads: [] };
      byProjectKey.set(projectKey, group);
      groups.push(group);
    }
    group.threads.push(thread);
  }
  return groups;
}

function PrivacyStatus({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const messages = useMessages();
  const pill = resolveThreadStatusPill({ thread }) ?? {
    label: msg("Ready"),
    colorClass: "text-muted-foreground",
    dotClass: "bg-muted-foreground",
  };
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-xs", pill.colorClass)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", pill.dotClass)} />
      <span className="truncate">{messages(pill.label)}</span>
    </span>
  );
}

function SessionAlias({ code }: { readonly code: string }) {
  return (
    <T>
      Session <Var>{code}</Var>
    </T>
  );
}

export interface PrivacyModeShellProps {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly currentThreadRef: ScopedThreadRef | null;
  readonly onSelectThread: (ref: ScopedThreadRef) => void;
  readonly onExit: () => void;
}

/**
 * A strict allowlist view: nothing from the normal app tree is mounted behind
 * it. Only opaque aliases, run status and a skeleton conversation are rendered.
 */
export function PrivacyModeShell({
  threads,
  currentThreadRef,
  onSelectThread,
  onExit,
}: PrivacyModeShellProps) {
  const gt = useGT();
  const groups = groupThreads(threads);
  const currentKey = currentThreadRef === null ? null : scopedThreadKey(currentThreadRef);
  const currentThread =
    currentKey === null
      ? null
      : (threads.find((thread) => threadScopedKey(thread) === currentKey) ?? null);
  const skeletonRows = Math.min(9, Math.max(3, Math.ceil((currentThread?.itemCount ?? 0) / 6)));

  return (
    <div
      className="fixed inset-0 z-[100] flex min-h-0 flex-col bg-background text-foreground md:flex-row"
      data-privacy-mode="on"
      style={
        { "--workspace-titlebar-content-left": PRIVACY_TITLEBAR_CONTENT_LEFT } as CSSProperties
      }
    >
      <aside className="flex max-h-[45dvh] min-h-0 w-full shrink-0 flex-col border-b border-border/70 bg-sidebar text-sidebar-foreground md:max-h-none md:w-72 md:border-r md:border-b-0">
        <div
          className={cn(
            "flex items-center gap-2 border-b border-border/70 px-4 py-3",
            // Reuse the workspace titlebar: drag the frameless desktop window here and clear
            // macOS traffic lights, which sit over the top-left of the window.
            isElectron && "drag-region pl-(--workspace-titlebar-content-left)",
          )}
        >
          <EyeOffIcon aria-hidden className="size-4 shrink-0" />
          <span className="text-sm font-semibold">
            <T>Privacy mode</T>
          </span>
        </div>
        <p className="px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          <T>Session titles and messages are hidden in this window.</T>
        </p>
        <nav aria-label={gt`Sessions`} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {groups.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              <T>No sessions are available.</T>
            </p>
          ) : (
            groups.map((group) => (
              <section key={group.projectKey} className="mb-3">
                <h2 className="px-2 pb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                  <T>
                    Project <Var>{group.code}</Var>
                  </T>
                </h2>
                <ul className="flex flex-col gap-0.5">
                  {group.threads.map((thread) => {
                    const ref = scopeThreadRef(thread.environmentId, thread.id);
                    const isCurrent = currentKey !== null && threadScopedKey(thread) === currentKey;
                    return (
                      <li key={thread.id}>
                        <button
                          aria-current={isCurrent ? "true" : undefined}
                          className={cn(
                            "flex w-full min-w-0 flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left text-sm outline-none",
                            "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            isCurrent && "bg-accent",
                          )}
                          onClick={() => onSelectThread(ref)}
                          type="button"
                        >
                          <span className="w-full truncate font-medium">
                            <SessionAlias code={privacyAliasCode(threadScopedKey(thread))} />
                          </span>
                          <PrivacyStatus thread={thread} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </nav>
        <div className="border-t border-border/70 p-3">
          <Button className="w-full justify-start" onClick={onExit} variant="outline">
            <EyeOffIcon />
            <T>Exit privacy mode</T>
          </Button>
        </div>
      </aside>

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-3",
            // The rest of the titlebar strip is draggable too; its buttons reset to no-drag.
            isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
          )}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex items-center gap-2">
              <EyeOffIcon aria-hidden className="size-4 text-muted-foreground" />
              <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                <T>Private view</T>
              </span>
            </span>
            <h1 className="truncate text-base font-semibold">
              {currentThread === null ? (
                <T>Hidden session</T>
              ) : (
                <SessionAlias code={privacyAliasCode(threadScopedKey(currentThread))} />
              )}
            </h1>
            {currentThread === null ? null : <PrivacyStatus thread={currentThread} />}
          </div>
          <Button onClick={onExit} variant="default">
            <EyeOffIcon />
            <T>Exit privacy mode</T>
          </Button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 md:p-6">
          {currentThread === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
              <LockIcon aria-hidden className="size-8 text-muted-foreground/60" />
              <p className="text-sm font-medium">
                {currentThreadRef === null ? (
                  <T>Select a session from the list.</T>
                ) : (
                  <T>This session is hidden or no longer available.</T>
                )}
              </p>
              <p className="max-w-sm text-xs text-muted-foreground">
                <T>Its title and messages stay hidden while privacy mode is on.</T>
              </p>
            </div>
          ) : (
            <>
              <p className="sr-only">
                <T>Conversation content is hidden in privacy mode.</T>
              </p>
              <div aria-hidden className="flex flex-col gap-4">
                {Array.from({ length: skeletonRows }, (_, index) => (
                  <div
                    key={index}
                    className={cn("flex w-full", index % 2 === 0 ? "justify-start" : "justify-end")}
                  >
                    <div className="flex w-2/3 max-w-md flex-col gap-2 rounded-xl border border-border/60 bg-muted/40 p-3">
                      <span className="h-2 w-3/4 rounded-full bg-muted-foreground/25" />
                      <span className="h-2 w-1/2 rounded-full bg-muted-foreground/20" />
                      {index % 3 === 0 ? (
                        <span className="h-2 w-2/3 rounded-full bg-muted-foreground/20" />
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="border-t border-border/70 p-4">
          <div className="flex items-center gap-3 rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground">
            <LockIcon aria-hidden className="size-4 shrink-0" />
            <span>
              <T>The composer is hidden while privacy mode is on.</T>
            </span>
          </div>
        </div>
      </main>
      <span className="sr-only" role="status">
        <T>Privacy mode is on. Titles, messages and tool output are hidden.</T>
      </span>
    </div>
  );
}

/**
 * The safe variant for surfaces that must never touch cached session data: the root error
 * boundary, guest share links and pairing/connection routes in a tab that has privacy mode on.
 * It takes no thread, error or path data, so nothing can leak even if the surface failed.
 */
export function PrivacyModeFallback({ onExit }: { readonly onExit: () => void }) {
  return (
    <PrivacyModeShell
      currentThreadRef={null}
      onExit={onExit}
      onSelectThread={() => {}}
      threads={[]}
    />
  );
}

function threadScopedKey(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}
