import { ArchiveIcon, ArchiveRestoreIcon } from "lucide-react";
import { useEnvironments } from "../../state/environments";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useEnvironmentsWithScope, useEnvironmentScope } from "../../state/session";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SidebarArchivedThreads({
  environmentId: selectedEnvironmentId,
  projectKeys,
  query,
}: {
  readonly environmentId?: EnvironmentId | null;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly query: string;
}) {
  const t = useUiTranslation();
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const { snapshots, error, isLoading, refresh } = useArchivedThreadSnapshots(
    environments
      .filter(
        ({ environmentId, connection }) =>
          (selectedEnvironmentId == null || environmentId === selectedEnvironmentId) &&
          readable.has(environmentId) &&
          connection.phase === "connected",
      )
      .map(({ environmentId }) => environmentId),
  );
  const [limit, setLimit] = useState(50);
  const threads = snapshots
    .flatMap(({ environmentId, snapshot }) =>
      snapshot.threads
        .filter(
          (thread) =>
            (projectKeys === null ||
              projectKeys.has(scopedProjectKey({ environmentId, projectId: thread.projectId }))) &&
            thread.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
        )
        .map((thread) => ({
          ...thread,
          environmentId,
          projectTitle: snapshot.projects.find((project) => project.id === thread.projectId)?.title,
        })),
    )
    .sort(
      (a, b) =>
        DateTime.toEpochMillis(b.archivedAt ?? b.createdAt) -
        DateTime.toEpochMillis(a.archivedAt ?? a.createdAt),
    );
  return (
    <section aria-label={t("Archived")} className="mt-3">
      <div className="flex items-center gap-2 px-2 py-2 text-xs text-sidebar-muted-foreground">
        <ArchiveIcon className="size-3.5" />
        {t("Archived")}
        <span className="ml-auto tabular-nums">{threads.length}</span>
      </div>
      {error ? (
        <Button variant="ghost" size="sm" onClick={refresh}>
          {t("Could not load archived threads")}. {t("Retry")}
        </Button>
      ) : null}
      {threads.length === 0 ? (
        <p role="status" className="px-2 py-3 text-xs text-sidebar-muted-foreground">
          {isLoading ? t("Loading archived threads") : t("No archived threads")}
        </p>
      ) : null}
      <ul>
        {threads.slice(0, limit).map((thread) => (
          <ArchivedRow
            key={`${thread.environmentId}:${thread.id}`}
            title={thread.title}
            projectTitle={thread.projectTitle}
            target={scopeThreadRef(thread.environmentId, thread.id)}
            onRestored={refresh}
          />
        ))}
      </ul>
      {threads.length > limit ? (
        <Button variant="ghost" size="sm" onClick={() => setLimit((current) => current + 50)}>
          {t("Load more")}
        </Button>
      ) : null}
    </section>
  );
}

function ArchivedRow({
  title,
  projectTitle,
  target,
  onRestored,
}: {
  readonly title: string;
  readonly projectTitle: string | undefined;
  readonly target: ScopedThreadRef;
  readonly onRestored: () => void;
}) {
  const t = useUiTranslation();
  const canRestore = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const { unarchiveThread } = useThreadActions();
  const [pending, setPending] = useState(false);
  return (
    <li className="flex items-center gap-1">
      <div className="flex min-w-0 flex-1 flex-col px-2.5 py-2">
        <span className="truncate text-sm">{title}</span>
        <span className="truncate text-2xs text-muted-foreground">{projectTitle}</span>
      </div>
      <SharedTooltipTrigger
        label={t("Unarchive")}
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t("Unarchive {title}", { title })}
            disabled={!canRestore || pending}
            onClick={async () => {
              setPending(true);
              const result = await unarchiveThread(target);
              setPending(false);
              if (result._tag === "Success") onRestored();
              else if (result._tag === "Failure")
                toastManager.add({ type: "error", title: t("Failed to unarchive thread") });
            }}
          />
        }
      >
        <ArchiveRestoreIcon />
      </SharedTooltipTrigger>
    </li>
  );
}
