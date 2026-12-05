import { ArchiveRestoreIcon } from "lucide-react";
import { useEnvironments } from "../../state/environments";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { useState } from "react";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { usePrivacyDisplay } from "../../privacy/privacyDisplay";
import { useEnvironmentsWithScope, useEnvironmentScope } from "../../state/session";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { resolveProjectGroupKey } from "../../sidebarProjectGrouping";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const EMPTY_PROJECT_GROUP_KEYS: ReadonlyMap<string, string> = new Map();

export function SidebarArchivedThreads({
  environmentId: selectedEnvironmentId,
  projectKeys,
  projectGroupKeyByRefKey,
  query,
  defaultExpanded = false,
}: {
  readonly environmentId?: EnvironmentId | null;
  readonly projectKeys: ReadonlySet<string> | null;
  /** Logical group keys for project refs, so an archived row reads its group's alias. */
  readonly projectGroupKeyByRefKey?: ReadonlyMap<string, string>;
  readonly query: string;
  readonly defaultExpanded?: boolean;
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar:archived-expanded",
    defaultExpanded,
    Schema.Boolean,
  );
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const { snapshots, error, isLoading, refresh } = useArchivedThreadSnapshots(
    expanded
      ? environments
          .filter(
            ({ environmentId, connection }) =>
              (selectedEnvironmentId == null || environmentId === selectedEnvironmentId) &&
              readable.has(environmentId) &&
              connection.phase === "connected",
          )
          .map(({ environmentId }) => environmentId)
      : [],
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
          projectId: thread.projectId,
          projectTitle: snapshot.projects.find((project) => project.id === thread.projectId)?.title,
        })),
    )
    .sort(
      (a, b) =>
        DateTime.toEpochMillis(b.archivedAt ?? b.createdAt) -
        DateTime.toEpochMillis(a.archivedAt ?? a.createdAt),
    );
  return (
    <section aria-label={t("Archived")} className="mx-0.5">
      <CollapsibleSectionHeader
        showRule={false}
        expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        accessory={
          expanded && !isLoading && !error ? (
            <span className="font-normal tabular-nums">{threads.length}</span>
          ) : undefined
        }
      >
        {t("Archived")}
      </CollapsibleSectionHeader>
      {expanded ? (
        <>
          {error ? (
            <Button variant="ghost" size="sm" onClick={refresh}>
              {t("Could not load archived threads")}. {t("Retry")}
            </Button>
          ) : null}
          {threads.length === 0 && (isLoading || !error) ? (
            <p role="status" className="px-2 py-3 text-xs text-sidebar-muted-foreground">
              {isLoading ? t("Loading archived threads") : t("No archived threads")}
            </p>
          ) : null}
          <ul>
            {threads.slice(0, limit).map((thread) => (
              <ArchivedRow
                key={`${thread.environmentId}:${thread.id}`}
                projectId={thread.projectId}
                title={thread.title}
                projectTitle={thread.projectTitle}
                projectGroupKeyByRefKey={projectGroupKeyByRefKey ?? EMPTY_PROJECT_GROUP_KEYS}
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
        </>
      ) : null}
    </section>
  );
}

function ArchivedRow({
  projectId,
  title,
  projectTitle,
  projectGroupKeyByRefKey,
  target,
  onRestored,
}: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly projectTitle: string | undefined;
  readonly projectGroupKeyByRefKey: ReadonlyMap<string, string>;
  readonly target: ScopedThreadRef;
  readonly onRestored: () => void;
}) {
  const t = useUiTranslation();
  const privacy = usePrivacyDisplay();
  const displayTitle = privacy.threadTitle(
    { environmentId: target.environmentId, id: target.threadId },
    title,
  );
  const projectRefKey = scopedProjectKey({ environmentId: target.environmentId, projectId });
  const displayProjectTitle =
    projectTitle === undefined
      ? undefined
      : privacy.projectNameByKey(
          resolveProjectGroupKey(projectGroupKeyByRefKey, projectRefKey),
          projectTitle,
        );
  const canRestore = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const { unarchiveThread } = useThreadActions();
  const [pending, setPending] = useState(false);
  return (
    <li className="flex items-center gap-1">
      <div className="flex min-w-0 flex-1 flex-col px-2.5 py-2">
        <span className="truncate text-sm">{displayTitle}</span>
        <span className="truncate text-2xs text-muted-foreground">{displayProjectTitle}</span>
      </div>
      <SharedTooltipTrigger
        label={t("Unarchive")}
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t("Unarchive {title}", { title: displayTitle })}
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
