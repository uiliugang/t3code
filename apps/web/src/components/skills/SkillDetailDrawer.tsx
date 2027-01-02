import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId, SkillDigest, SkillInstallation } from "@t3tools/contracts";
import { skillPolicies } from "@t3tools/shared/skillsUi";
import { Link } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpCircleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileTextIcon,
  LockIcon,
  Maximize2Icon,
  Minimize2Icon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ServerIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { isElectron } from "../../env";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { environmentIdsKey } from "../../state/environmentAtomList";
import {
  skillAtoms,
  skillReadPackageFilePermissionsAtom,
  skillUpdatePolicyPermissionsAtom,
  useSkillActions,
  useSkillSyncBridgeStatus,
} from "../../state/skills";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SkillTagQuickPicker } from "./SkillTagQuickPicker";
import {
  buildSkillSettingsHash,
  formatSkillBytes,
  isCliExportBlockedByTagScope,
  pickPreferredSkillEnvironmentId,
  stripSkillMarkdownFrontmatter,
  tagColorHex,
  type WorkbenchSkillEnvironmentEntry,
  type WorkbenchSkillGroup,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

export type { SkillWorkbenchEnvironment };

type DetailTab = "overview" | "files" | "environments" | "versions";

const NO_PERMISSION_ATOM = Atom.make(false);
const ALLOW_PERMISSION_ATOM = Atom.make(true);
const SKILL_SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return "-";
  return digest.slice(0, 8);
}

function moveHorizontalListboxFocus(event: KeyboardEvent<HTMLElement>): void {
  if (
    event.key !== "ArrowRight" &&
    event.key !== "ArrowLeft" &&
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not([disabled])'),
  );
  if (options.length === 0) return;
  const currentIndex = options.findIndex((element) => element === document.activeElement);
  let nextIndex = 0;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    nextIndex = currentIndex >= 0 ? (currentIndex + 1) % options.length : 0;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    nextIndex =
      currentIndex >= 0 ? (currentIndex - 1 + options.length) % options.length : options.length - 1;
  } else if (event.key === "End") {
    nextIndex = options.length - 1;
  }
  event.preventDefault();
  options[nextIndex]?.focus();
}

function buildDefaultCopySkillName(rawName: string): string {
  const sanitized = rawName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "");
  const base = sanitized.length > 0 ? sanitized.slice(0, 121) : "skill";
  return `${base}-local`;
}

function EnvironmentInstallationStatus({
  installation,
}: {
  readonly installation: SkillInstallation | undefined;
}) {
  const gt = useGT();
  if (installation === undefined) {
    return <span className="text-xs text-muted-foreground">{gt`Not materialized`}</span>;
  }
  switch (installation.status) {
    case "installed":
      return (
        <span className="inline-flex items-center gap-1 text-xs text-success-foreground">
          <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{gt`Installed`}</span>
        </span>
      );
    case "not-in-scope":
      return <span className="text-xs text-muted-foreground">{gt`Not in scope`}</span>;
    case "metadata-only":
      return <span className="text-xs text-muted-foreground">{gt`Metadata only`}</span>;
    case "version-conflict":
      return (
        <Badge variant="warning" size="sm">
          {gt`Version conflict`}
        </Badge>
      );
    case "local-modified":
      return (
        <Badge variant="warning" size="sm">
          {gt`Local modified`}
        </Badge>
      );
    case "pending-tags":
      return (
        <Badge variant="warning" size="sm">
          {gt`Pending tags`}
        </Badge>
      );
    case "waiting-transfer":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Waiting transfer`}
        </Badge>
      );
    case "downloading":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Syncing`}
        </Badge>
      );
    case "source-unreachable":
      return (
        <Badge variant="error" size="sm">
          {gt`Source unreachable`}
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          {gt`Failed`}
        </Badge>
      );
  }
}

function SkillConflictBanner({
  item,
  environment,
  installation,
}: {
  readonly item: WorkbenchSkillItem;
  readonly environment: SkillWorkbenchEnvironment;
  readonly installation: SkillInstallation;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copyFormOpen, setCopyFormOpen] = useState(false);
  const [copyName, setCopyName] = useState(() =>
    buildDefaultCopySkillName(item.definition.meta.value.name),
  );

  const canResolve = useAtomValue(
    overrides?.permissions?.canResolveConflict !== undefined
      ? overrides.permissions.canResolveConflict
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.resolveConflict.permissionAtom(environment.environmentId),
  );

  const trimmedCopyName = copyName.trim();
  const copyNameError =
    trimmedCopyName.length === 0
      ? gt`Enter a name for the local copy.`
      : !SKILL_SAFE_SEGMENT_PATTERN.test(trimmedCopyName)
        ? gt`Use 1–128 letters, digits, ".", "_", or "-", starting with a letter or digit.`
        : null;

  const handleResolveConflict = async (
    mode: "publish-local" | "accept-remote" | "save-as-copy",
    newName?: string,
  ) => {
    if (!canResolve || !environment.connected || busyAction !== null) return;
    if (mode === "save-as-copy") {
      const candidate = newName?.trim() ?? "";
      if (candidate.length === 0 || !SKILL_SAFE_SEGMENT_PATTERN.test(candidate)) return;
    }
    setBusyAction(mode);
    const result = await actions.resolveConflict({
      environmentId: environment.environmentId,
      input: {
        skillId: item.skillId,
        resolution:
          mode === "save-as-copy" ? { mode: "save-as-copy", newName: newName!.trim() } : { mode },
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      if (mode === "save-as-copy") {
        setCopyFormOpen(false);
      }
      toastManager.add({
        type: "success",
        title:
          mode === "publish-local"
            ? gt`Published local changes`
            : mode === "accept-remote"
              ? gt`Accepted remote version`
              : gt`Saved local copy`,
      });
      return;
    }
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not resolve conflict`,
      description: detail ?? undefined,
    });
  };

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-warning-foreground">
          <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            {installation.status === "local-modified" ? (
              <T>
                <span data-privacy="project" className="font-semibold">
                  <Var>{environment.label}</Var>
                </span>
                : Local edits differ from the synced release.
              </T>
            ) : (
              <T>
                <span data-privacy="project" className="font-semibold">
                  <Var>{environment.label}</Var>
                </span>
                : Concurrent releases diverged across environments.
              </T>
            )}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="default"
            disabled={!canResolve || !environment.connected || busyAction !== null}
            onClick={() => void handleResolveConflict("publish-local")}
          >
            {gt`Publish local`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canResolve || !environment.connected || busyAction !== null}
            onClick={() => void handleResolveConflict("accept-remote")}
          >
            {gt`Accept remote`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canResolve || !environment.connected || busyAction !== null}
            onClick={() => {
              setCopyName(buildDefaultCopySkillName(item.definition.meta.value.name));
              setCopyFormOpen((open) => !open);
            }}
          >
            {gt`Save as copy`}
          </Button>
        </div>
      </div>

      {copyFormOpen ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-44 flex-1">
              <Input
                size="sm"
                aria-label={gt`Local copy name`}
                placeholder={buildDefaultCopySkillName(item.definition.meta.value.name)}
                value={copyName}
                disabled={!canResolve || !environment.connected || busyAction !== null}
                onChange={(event) => setCopyName(event.target.value)}
              />
            </div>
            <Button
              size="xs"
              variant="default"
              disabled={
                !canResolve ||
                !environment.connected ||
                busyAction !== null ||
                copyNameError !== null
              }
              onClick={() => void handleResolveConflict("save-as-copy", trimmedCopyName)}
            >
              {gt`Create local copy`}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busyAction !== null}
              onClick={() => setCopyFormOpen(false)}
            >
              {gt`Cancel`}
            </Button>
          </div>
          {copyNameError !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {copyNameError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SkillEnvironmentSummaryRow({
  entry,
  environment,
  environmentLabel,
  showVariantDiscriminator,
}: {
  readonly entry: WorkbenchSkillEnvironmentEntry;
  readonly environment: SkillWorkbenchEnvironment | undefined;
  readonly environmentLabel: string;
  readonly showVariantDiscriminator: boolean;
}) {
  const gt = useGT();
  const installation = entry.installation;
  const hasConflict =
    installation?.status === "version-conflict" || installation?.status === "local-modified";
  const exportedTargets = (installation?.cliExports ?? []).filter(
    (target) => target.status === "exported" || target.status === "conflict",
  );
  const tagScoped = isCliExportBlockedByTagScope(entry.item.definition);
  const sourceLabel = entry.item.definition.meta.value.source.sourceId;

  return (
    <div
      data-sync-env={entry.environmentId}
      className="flex flex-col gap-2.5 border-b border-border/60 py-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span data-privacy="project" className="truncate text-sm font-medium text-foreground">
              {environmentLabel}
            </span>
            {entry.item.kind === "local-only" ? (
              <Badge variant="outline" size="sm">
                {gt`Local only`}
              </Badge>
            ) : showVariantDiscriminator && sourceLabel ? (
              <Badge variant="outline" size="sm">
                {sourceLabel}
              </Badge>
            ) : null}
            {exportedTargets.map((target) => (
              <Badge
                key={target.targetId}
                variant={target.status === "conflict" ? "warning" : "secondary"}
                size="sm"
              >
                {target.targetId === "directory:shared" ? gt`Shared skills` : target.targetId}
              </Badge>
            ))}
          </div>
          <span className="font-mono text-xs text-muted-foreground">
            {gt`Installed ${{ installed: shortDigest(entry.installedDigest) }} · Desired ${{ desired: shortDigest(entry.desiredDigest) }}`}
          </span>
          {tagScoped ? (
            <span className="text-xs text-muted-foreground">
              {gt`CLI export disabled for tag-scoped skills`}
            </span>
          ) : null}
        </div>
        <EnvironmentInstallationStatus installation={installation} />
      </div>

      {hasConflict && environment !== undefined && installation !== undefined ? (
        <SkillConflictBanner
          item={entry.item}
          environment={environment}
          installation={installation}
        />
      ) : null}
    </div>
  );
}

function SkillVersionsSection({
  entries,
  environmentLabels,
  connectedEnvMap,
}: {
  readonly entries: ReadonlyArray<WorkbenchSkillEnvironmentEntry>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly connectedEnvMap: ReadonlyMap<EnvironmentId, SkillWorkbenchEnvironment>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const [rollingBackKey, setRollingBackKey] = useState<string | null>(null);

  const entriesWithVersions = entries.filter(
    (entry) => (entry.installation?.localVersions.length ?? 0) > 0,
  );

  if (entriesWithVersions.length === 0) {
    return (
      <p className="py-4 text-xs text-muted-foreground">
        {gt`No local version history recorded yet.`}
      </p>
    );
  }

  const versionEnvCounts = new Map<EnvironmentId, number>();
  for (const entry of entriesWithVersions) {
    versionEnvCounts.set(entry.environmentId, (versionEnvCounts.get(entry.environmentId) ?? 0) + 1);
  }

  return (
    <div className="flex flex-col gap-5">
      {entriesWithVersions.map((entry) => {
        const env = connectedEnvMap.get(entry.environmentId);
        const envLabel = environmentLabels?.get(entry.environmentId) ?? entry.environmentId;
        const versions = entry.installation?.localVersions ?? [];
        const showVariantDiscriminator = (versionEnvCounts.get(entry.environmentId) ?? 0) > 1;
        return (
          <SkillEnvironmentVersionList
            key={entry.key}
            entry={entry}
            environment={env}
            environmentLabel={envLabel}
            showVariantDiscriminator={showVariantDiscriminator}
            versions={versions}
            rollingBackKey={rollingBackKey}
            onRollback={async (digest) => {
              if (!env?.connected || rollingBackKey !== null) return;
              const key = `${entry.key}:${digest}`;
              setRollingBackKey(key);
              const result = await actions.resolveConflict({
                environmentId: entry.environmentId,
                input: {
                  skillId: entry.item.skillId,
                  resolution: { mode: "rollback", digest },
                },
              });
              setRollingBackKey(null);
              if (result._tag === "Success") {
                toastManager.add({
                  type: "success",
                  title: gt`Rolled back to ${{ digest: shortDigest(digest) }}`,
                });
                return;
              }
              const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
              toastManager.add({
                type: "error",
                title: gt`Could not roll back skill version`,
                description: detail ?? undefined,
              });
            }}
          />
        );
      })}
    </div>
  );
}

function SkillEnvironmentVersionList({
  entry,
  environment,
  environmentLabel,
  showVariantDiscriminator,
  versions,
  rollingBackKey,
  onRollback,
}: {
  readonly entry: WorkbenchSkillEnvironmentEntry;
  readonly environment: SkillWorkbenchEnvironment | undefined;
  readonly environmentLabel: string;
  readonly showVariantDiscriminator: boolean;
  readonly versions: ReadonlyArray<SkillDigest>;
  readonly rollingBackKey: string | null;
  readonly onRollback: (digest: SkillDigest) => Promise<void>;
}) {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();
  const canRollback = useAtomValue(
    overrides?.permissions?.canResolveConflict !== undefined
      ? overrides.permissions.canResolveConflict
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.resolveConflict.permissionAtom(entry.environmentId),
  );

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 data-privacy="project" className="truncate text-xs font-medium text-muted-foreground">
            {environmentLabel}
          </h3>
          {showVariantDiscriminator ? (
            <Badge variant="outline" size="sm">
              {entry.item.kind === "local-only"
                ? gt`Local only`
                : entry.item.definition.meta.value.source.sourceId ||
                  shortDigest(entry.desiredDigest)}
            </Badge>
          ) : null}
        </div>
        <span className="font-mono text-2xs text-muted-foreground/75">
          {gt`${plural({ count: versions.length }, { one: part`${{ count: versions.length }} snapshot`, other: part`${{ count: versions.length }} snapshots` })}`}
        </span>
      </div>
      <div className="divide-y divide-border/60 border-t border-border/60">
        {versions.map((digest) => {
          const isCurrent = digest === entry.installation?.installedDigest;
          return (
            <div key={digest} className="flex items-center justify-between gap-3 py-2.5 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-mono text-foreground">{shortDigest(digest)}</span>
                {isCurrent ? (
                  <Badge variant="secondary" size="sm">
                    {gt`Current`}
                  </Badge>
                ) : null}
              </div>
              {!isCurrent ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canRollback || !environment?.connected || rollingBackKey !== null}
                  onClick={() => void onRollback(digest)}
                >
                  <RotateCcwIcon />
                  {gt`Roll back`}
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function DetailStatusLine({ group }: { readonly group: WorkbenchSkillGroup }) {
  const gt = useGT();
  const { badge } = group.status;
  switch (badge) {
    case "version-conflict":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Version conflict`}</span>
        </span>
      );
    case "local-modified":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Local modified`}</span>
        </span>
      );
    case "failed":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-destructive">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Failed`}</span>
        </span>
      );
    case "pending-tags":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Pending tags`}</span>
        </span>
      );
    case "waiting-transfer":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <RefreshCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Waiting transfer`}</span>
        </span>
      );
    case "downloading":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <RefreshCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Syncing`}</span>
        </span>
      );
    case "update-available":
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-info-foreground">
          <ArrowUpCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">{gt`Update available`}</span>
        </span>
      );
    case "local-only":
      return null;
    default: {
      const count = group.syncedEnvironmentCount;
      if (count === 0) {
        const hasMetadataOnly = group.environmentEntries.some(
          (entry) => entry.installation?.status === "metadata-only",
        );
        const hasNotInScope = group.environmentEntries.some(
          (entry) => entry.installation?.status === "not-in-scope",
        );
        return (
          <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="whitespace-nowrap">
              {hasMetadataOnly
                ? gt`Metadata only`
                : hasNotInScope
                  ? gt`Not in scope`
                  : gt`Not synced`}
            </span>
          </span>
        );
      }
      return (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-success-foreground">
          <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">
            {count > 1
              ? gt`${plural({ count }, { one: part`${{ count }} env synced`, other: part`${{ count }} envs synced` })}`
              : gt`Synced`}
          </span>
        </span>
      );
    }
  }
}

function PanelTabGlyph({ group }: { readonly group: WorkbenchSkillGroup }) {
  switch (group.status.badge) {
    case "version-conflict":
    case "local-modified":
    case "pending-tags":
      return (
        <AlertTriangleIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-warning-foreground"
        />
      );
    case "failed":
      return (
        <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
      );
    case "update-available":
      return <ArrowUpCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />;
    case "local-only":
      return <LockIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    default:
      return (
        <BookOpenIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            group.syncedEnvironmentCount > 0 ? "text-success-foreground" : "text-muted-foreground",
          )}
        />
      );
  }
}

function useSkillPackagePreview({
  actions,
  environmentId,
  skillId,
  digest,
  canRead,
}: {
  readonly actions: ReturnType<typeof useSkillActions>;
  readonly environmentId: EnvironmentId | null;
  readonly skillId: WorkbenchSkillItem["skillId"];
  readonly digest: SkillDigest;
  readonly canRead: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const scopeKey =
    environmentId !== null && canRead ? `${environmentId}\0${skillId}\0${digest}` : null;
  const [previewState, setPreviewState] = useState<{
    readonly scopeKey: string;
    readonly selectedFile: string;
    readonly loadedPreview: {
      readonly file: string;
      readonly files: ReadonlyArray<string>;
      readonly text: string;
      readonly truncated: boolean;
    } | null;
    readonly skillMdText: string | null;
    readonly loadingFile: string | null;
    readonly loadError: string | null;
  } | null>(null);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const activeState =
    scopeKey !== null && previewState?.scopeKey === scopeKey ? previewState : null;
  const selectedFile = activeState?.selectedFile ?? "SKILL.md";
  const loadedPreview = activeState?.loadedPreview ?? null;
  const skillMdText = activeState?.skillMdText ?? null;
  const loadError = activeState?.loadError ?? null;
  const loading =
    scopeKey !== null &&
    (activeState === null ||
      activeState.loadingFile !== null ||
      (activeState.loadedPreview === null && activeState.loadError === null));

  const fetchFile = async (fileName: string) => {
    if (environmentId === null || !canRead || scopeKey === null) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setPreviewState((current) => ({
      scopeKey,
      selectedFile: fileName,
      loadedPreview: current?.scopeKey === scopeKey ? current.loadedPreview : null,
      skillMdText: current?.scopeKey === scopeKey ? current.skillMdText : null,
      loadingFile: fileName,
      loadError: null,
    }));
    const result = await actions.readPackageFile(
      {
        environmentId,
        input: { skillId, digest, file: fileName },
      },
      { signal: controller.signal },
    );
    if (requestSeqRef.current !== seq || controller.signal.aborted) return;
    if (result._tag === "Success") {
      setPreviewState((current) => ({
        scopeKey,
        selectedFile: result.value.file,
        loadedPreview: {
          file: result.value.file,
          files: result.value.files,
          text: result.value.text,
          truncated: result.value.truncated,
        },
        skillMdText:
          result.value.file === "SKILL.md"
            ? result.value.text
            : current?.scopeKey === scopeKey
              ? current.skillMdText
              : null,
        loadingFile: null,
        loadError: null,
      }));
      return;
    }
    const errText =
      thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
      gt`Unable to read package file from this environment.`;
    setPreviewState((current) => ({
      scopeKey,
      selectedFile:
        current?.scopeKey === scopeKey ? (current.loadedPreview?.file ?? "SKILL.md") : "SKILL.md",
      loadedPreview: current?.scopeKey === scopeKey ? current.loadedPreview : null,
      skillMdText: current?.scopeKey === scopeKey ? current.skillMdText : null,
      loadingFile: null,
      loadError: errText,
    }));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial SKILL.md preview via skills.readPackageFile when target skill or environment changes, with abort and sequence guard
  useEffect(() => {
    if (environmentId === null || !canRead || scopeKey === null) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    void actions
      .readPackageFile(
        {
          environmentId,
          input: { skillId, digest, file: "SKILL.md" },
        },
        { signal: controller.signal },
      )
      .then((result) => {
        if (requestSeqRef.current !== seq || controller.signal.aborted) return;
        if (result._tag === "Success") {
          setPreviewState({
            scopeKey,
            selectedFile: result.value.file,
            loadedPreview: {
              file: result.value.file,
              files: result.value.files,
              text: result.value.text,
              truncated: result.value.truncated,
            },
            skillMdText: result.value.text,
            loadingFile: null,
            loadError: null,
          });
          return;
        }
        setPreviewState({
          scopeKey,
          selectedFile: "SKILL.md",
          loadedPreview: null,
          skillMdText: null,
          loadingFile: null,
          loadError:
            thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
            gt`Unable to read package file from this environment.`,
        });
      });

    return () => {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [actions, canRead, digest, environmentId, gt, resolve, scopeKey, skillId]);

  return { selectedFile, loadedPreview, skillMdText, loadError, loading, fetchFile };
}

export function SkillDetailDrawer({
  group,
  connectedEnvironments,
  environmentLabels,
  tagRegistry,
  hideTitle = false,
  maximized = false,
  onToggleMaximize,
  onClose,
}: {
  readonly group: WorkbenchSkillGroup;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly hideTitle?: boolean | undefined;
  readonly maximized?: boolean | undefined;
  readonly onToggleMaximize?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const liveBridgeStatus = useSkillSyncBridgeStatus();
  const actions = overrides?.actions ?? liveActions;
  const bridgeStatus = overrides?.bridgeStatus ?? liveBridgeStatus;

  const [activeTab, setActiveTab] = useState<DetailTab>("overview");
  const [descriptionOpen, setDescriptionOpen] = useState(true);
  const [selectedPreviewKey, setSelectedPreviewKey] = useState<string | null>(null);

  const connectedEnvIds = connectedEnvironments.map((env) => env.environmentId);
  const connectedEnvMap = new Map(
    connectedEnvironments.map((env) => [env.environmentId, env] as const),
  );
  const envIdsKey = environmentIdsKey(connectedEnvIds);
  const useLivePolicyPermissions =
    overrides?.permissions?.canUpdatePolicy === undefined &&
    overrides?.permissions?.canUpdatePolicyByEnvironment === undefined;
  const useLiveReadPermissions =
    overrides?.permissions?.canReadPackageFile === undefined &&
    overrides?.permissions?.canReadPackageFileByEnvironment === undefined;

  const livePolicyPermissions = useAtomValue(
    skillUpdatePolicyPermissionsAtom(useLivePolicyPermissions ? envIdsKey : ""),
  );
  const liveReadPermissions = useAtomValue(
    skillReadPackageFilePermissionsAtom(useLiveReadPermissions ? envIdsKey : ""),
  );

  const writablePolicyEnvIds = new Set<EnvironmentId>();
  const readableFileEnvIds = new Set<EnvironmentId>();
  for (let index = 0; index < connectedEnvironments.length; index += 1) {
    const env = connectedEnvironments[index]!;
    if (!env.connected) continue;
    const canWritePolicy =
      overrides?.permissions?.canUpdatePolicyByEnvironment?.get(env.environmentId) ??
      overrides?.permissions?.canUpdatePolicy ??
      livePolicyPermissions[index] === true;
    if (canWritePolicy) writablePolicyEnvIds.add(env.environmentId);
    const canRead =
      overrides?.permissions?.canReadPackageFileByEnvironment?.get(env.environmentId) ??
      overrides?.permissions?.canReadPackageFile ??
      liveReadPermissions[index] === true;
    if (canRead) readableFileEnvIds.add(env.environmentId);
  }

  const materializedEntries = group.environmentEntries.filter((entry) => {
    const inst = entry.installation;
    const env = connectedEnvMap.get(entry.environmentId);
    return (
      env?.connected === true &&
      inst !== undefined &&
      (inst.installedDigest !== null || inst.localVersions.length > 0)
    );
  });

  const defaultPreviewEntry =
    materializedEntries.find(
      (entry) =>
        readableFileEnvIds.has(entry.environmentId) && entry.installation?.installedDigest !== null,
    ) ??
    materializedEntries.find((entry) => readableFileEnvIds.has(entry.environmentId)) ??
    materializedEntries.find((entry) => entry.installation?.installedDigest !== null) ??
    materializedEntries[0] ??
    null;

  const effectivePreviewEntry =
    (selectedPreviewKey !== null
      ? (materializedEntries.find((entry) => entry.key === selectedPreviewKey) ?? null)
      : null) ?? defaultPreviewEntry;

  const previewVariant = effectivePreviewEntry?.item ?? group.primary;
  const previewEnvId = effectivePreviewEntry?.environmentId ?? null;
  const canReadPreviewFile = previewEnvId !== null && readableFileEnvIds.has(previewEnvId);
  const previewInstallation =
    effectivePreviewEntry?.installation ??
    (previewEnvId !== null ? previewVariant.installations.get(previewEnvId) : undefined);
  const previewDesiredDigest = previewVariant.definition.desiredRelease.value.digest;
  const previewLocalVersions = previewInstallation?.localVersions ?? [];
  const previewActiveDigest =
    previewInstallation?.installedDigest ??
    (previewLocalVersions.includes(previewDesiredDigest)
      ? previewDesiredDigest
      : previewLocalVersions.at(-1)) ??
    previewDesiredDigest;

  const {
    selectedFile,
    loadedPreview,
    skillMdText,
    loadError,
    loading: fileLoading,
    fetchFile,
  } = useSkillPackagePreview({
    actions,
    environmentId: previewEnvId,
    skillId: previewVariant.skillId,
    digest: previewActiveDigest,
    canRead: canReadPreviewFile,
  });

  const primaryDef = group.primary.definition;
  const source = primaryDef.meta.value.source;
  const desiredDigest = primaryDef.desiredRelease.value.digest;
  const release = group.primary.latestRelease;
  const capabilities = release?.capabilities;
  const settingsHash = buildSkillSettingsHash(group.name);
  const preferredWritablePolicyEnvId = (() => {
    for (const variant of group.variants) {
      const envId = pickPreferredSkillEnvironmentId(variant, connectedEnvIds, {
        writableEnvironmentIds: writablePolicyEnvIds,
        definitionEnvironmentIds: variant.definitionEnvironmentIds,
      });
      if (envId !== null && writablePolicyEnvIds.has(envId)) {
        return envId;
      }
    }
    return null;
  })();
  const settingsMachine =
    preferredWritablePolicyEnvId ??
    previewEnvId ??
    group.primary.originEnvironmentId ??
    group.environmentEntries[0]?.environmentId ??
    undefined;

  const propagationLabel = (() => {
    if (group.propagationSummary === "mixed") return gt`Mixed propagation`;
    if (group.propagationSummary === "local-only") return gt`Local only`;
    if (group.propagationSummary === "selected-environments") return gt`Selected environments`;
    return gt`All trusted`;
  })();
  const policyLabel =
    group.policySummary === "mixed"
      ? gt`Mixed update policies`
      : t(skillPolicies[group.policySummary]);

  const envEntryCounts = new Map<EnvironmentId, number>();
  for (const entry of group.environmentEntries) {
    envEntryCounts.set(entry.environmentId, (envEntryCounts.get(entry.environmentId) ?? 0) + 1);
  }
  const materializedEnvCounts = new Map<EnvironmentId, number>();
  for (const entry of materializedEntries) {
    materializedEnvCounts.set(
      entry.environmentId,
      (materializedEnvCounts.get(entry.environmentId) ?? 0) + 1,
    );
  }
  const formatPreviewEntryLabel = (entry: WorkbenchSkillEnvironmentEntry): string => {
    const baseLabel = environmentLabels?.get(entry.environmentId) ?? entry.environmentId;
    if ((materializedEnvCounts.get(entry.environmentId) ?? 0) <= 1) {
      return baseLabel;
    }
    const discriminator =
      entry.item.kind === "local-only"
        ? gt`Local only`
        : entry.item.definition.meta.value.source.sourceId || shortDigest(entry.desiredDigest);
    return `${baseLabel} · ${discriminator}`;
  };

  const conflictedEntries = group.environmentEntries.filter(
    (entry) =>
      entry.installation !== undefined &&
      (entry.installation.status === "version-conflict" ||
        entry.installation.status === "local-modified"),
  );

  const tabs: ReadonlyArray<{ readonly value: DetailTab; readonly label: string }> = [
    { value: "overview", label: gt`Overview` },
    { value: "files", label: gt`Files` },
    { value: "environments", label: gt`Environments` },
    { value: "versions", label: gt`Versions` },
  ];

  const capabilityBadges = (() => {
    const list: Array<{
      readonly key: string;
      readonly label: string;
      readonly variant: "warning" | "secondary" | "outline";
    }> = [];
    if (capabilities?.hasScripts)
      list.push({ key: "scripts", label: gt`Scripts`, variant: "warning" });
    if (capabilities?.hasReferences)
      list.push({ key: "refs", label: gt`References`, variant: "secondary" });
    if (capabilities?.hasHooks) list.push({ key: "hooks", label: gt`Hooks`, variant: "warning" });
    if (capabilities?.disableModelInvocation) {
      list.push({ key: "manual", label: gt`Manual invocation only`, variant: "outline" });
    }
    if (capabilities?.userInvocable === false) {
      list.push({ key: "agent", label: gt`Agent only`, variant: "outline" });
    }
    return list;
  })();

  const renderedMarkdown =
    skillMdText !== null ? stripSkillMarkdownFrontmatter(skillMdText).trim() : "";

  const handleCopyIdentifier = () => {
    void writeTextToClipboard(group.name).then(() => {
      toastManager.add({ type: "success", title: gt`Copied skill name` });
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {!hideTitle ? (
        <div
          className={cn(
            "flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b border-border px-3",
            isElectron && "drag-region",
            isElectron && "wco:pr-(--workspace-native-controls-inset)",
            maximized && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          )}
        >
          <div className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-xs font-medium text-foreground [-webkit-app-region:no-drag]">
            <PanelTabGlyph group={group} />
            <span className="truncate">{group.name}</span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
            {onToggleMaximize ? (
              <SharedTooltipTrigger
                side="bottom"
                label={maximized ? gt`Restore panel` : gt`Maximize panel`}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={maximized ? gt`Restore panel` : gt`Maximize panel`}
                    onClick={onToggleMaximize}
                  >
                    {maximized ? (
                      <Minimize2Icon className="size-3.5" />
                    ) : (
                      <Maximize2Icon className="size-3.5" />
                    )}
                  </Button>
                }
              />
            ) : null}
            {onClose ? (
              <SharedTooltipTrigger
                side="bottom"
                label={gt`Close details`}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`Close details`}
                    onClick={onClose}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            ) : null}
          </div>
        </div>
      ) : null}

      <header className="shrink-0 px-4 pt-3.5 pb-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {!hideTitle ? (
              <h2 className="text-base font-semibold tracking-tight text-foreground wrap-anywhere">
                {group.name}
              </h2>
            ) : null}
            <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              <span>{source.sourceId}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-muted-foreground/80">
                {shortDigest(desiredDigest)}
              </span>
              {group.latestUpdatedAt ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    <T context="followed by a relative time such as 5m ago or just now">
                      Updated{" "}
                      <Var>
                        <RelativeTime timestamp={group.latestUpdatedAt} />
                      </Var>
                    </T>
                  </span>
                </>
              ) : null}
              {release ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <FileTextIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span>
                      {gt`${plural({ count: release.fileCount }, { one: part`${{ count: release.fileCount }} file`, other: part`${{ count: release.fileCount }} files` })}`}{" "}
                      · {formatSkillBytes(release.totalBytes)}
                    </span>
                  </span>
                </>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {conflictedEntries.length > 0 ? (
              <Button size="xs" variant="default" onClick={() => setActiveTab("environments")}>
                {gt`Resolve conflict`}
              </Button>
            ) : null}
            {group.propagationSummary !== "local-only" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={bridgeStatus.running}
                onClick={() => void actions.reconcileNow(undefined)}
              >
                <RefreshIcon refreshing={bridgeStatus.running} />
                <span>{gt`Sync`}</span>
              </Button>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button size="icon-xs" variant="ghost-muted" aria-label={gt`More skill actions`}>
                    <MoreHorizontalIcon className="size-3.5" />
                  </Button>
                }
              />
              <MenuPopup align="end" side="bottom">
                <MenuItem
                  render={
                    <Link
                      to="/settings/skills"
                      search={settingsMachine ? { machine: settingsMachine } : {}}
                      hash={settingsHash}
                    />
                  }
                >
                  <SettingsIcon className="size-3.5" />
                  <span>{gt`Edit policy & settings`}</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={handleCopyIdentifier}>
                  <CopyIcon className="size-3.5" />
                  <span>{gt`Copy skill name`}</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>
      </header>

      <nav
        aria-label={gt`Skill detail tabs`}
        className="flex shrink-0 flex-wrap items-center gap-2 border-y border-border/60 px-4 py-2"
      >
        <ToggleGroup
          className="shrink-0"
          size="segmented"
          variant="segmented"
          value={[activeTab]}
          onValueChange={(next) => {
            const candidate = tabs.find((tab) => tab.value === next[0])?.value;
            if (candidate) setActiveTab(candidate);
          }}
        >
          {tabs.map((tab) => (
            <Toggle key={tab.value} value={tab.value}>
              {tab.label}
            </Toggle>
          ))}
        </ToggleGroup>
        <DetailStatusLine group={group} />
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {activeTab === "overview" ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2 border-b border-border/60 pb-4">
              <div className="grid min-h-6 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <ServerIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span>{gt`Environments`}</span>
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {group.showAllEnvironmentsChip ? (
                    <Badge variant="secondary" size="sm">
                      {gt`All environments`}
                    </Badge>
                  ) : group.displayEnvironmentIds.length > 0 ? (
                    group.displayEnvironmentIds.map((envId) => (
                      <Badge key={envId} variant="secondary" size="sm" data-privacy="project">
                        {environmentLabels?.get(envId) ?? envId}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-muted-foreground">{gt`None`}</span>
                  )}
                  {group.status.hasCliExport ? (
                    <Badge variant="outline" size="sm">
                      {gt`CLI`}
                    </Badge>
                  ) : null}
                </div>
              </div>

              <div className="grid min-h-6 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <TagIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span>{gt`Tags`}</span>
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {group.tagScopeSummary === "all" ? (
                    <span className="text-muted-foreground">{gt`All tags`}</span>
                  ) : group.tagScopeSummary === "selected" && group.canonicalTagIds.length === 0 ? (
                    <span className="text-warning-foreground">{gt`No tags (inactive)`}</span>
                  ) : (
                    <>
                      {group.canonicalTagIds.map((tagId) => {
                        const entity = tagRegistry.activeTagsById.get(tagId);
                        const label = `#${entity?.name ?? tagId}`;
                        const color = tagColorHex(entity?.color);
                        return (
                          <Badge
                            key={tagId}
                            variant={color ? "label" : "secondary"}
                            size="sm"
                            {...(color ? { style: { "--label": color } as CSSProperties } : {})}
                          >
                            {label}
                          </Badge>
                        );
                      })}
                      {group.hasMixedTagScopes ? (
                        <Badge variant="outline" size="sm">
                          {gt`Mixed across definitions`}
                        </Badge>
                      ) : null}
                    </>
                  )}
                  <SkillTagQuickPicker
                    group={group}
                    connectedEnvIds={connectedEnvIds}
                    writablePolicyEnvIds={writablePolicyEnvIds}
                    tagRegistry={tagRegistry}
                  />
                </div>
              </div>

              <div className="grid min-h-6 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <SlidersHorizontalIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span>{gt`Policy`}</span>
                </span>
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {propagationLabel} · {policyLabel}
                  </span>
                  <Link
                    to="/settings/skills"
                    search={settingsMachine ? { machine: settingsMachine } : {}}
                    hash={settingsHash}
                    className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
                  >
                    <span>{gt`Edit in Settings`}</span>
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </Link>
                </div>
              </div>
            </div>

            {conflictedEntries.length > 0 ? (
              <div className="flex flex-col gap-2">
                {conflictedEntries.map((entry) => {
                  const env = connectedEnvMap.get(entry.environmentId);
                  if (!env || !entry.installation) return null;
                  return (
                    <SkillConflictBanner
                      key={entry.key}
                      item={entry.item}
                      environment={env}
                      installation={entry.installation}
                    />
                  );
                })}
              </div>
            ) : null}

            <Collapsible open={descriptionOpen} onOpenChange={setDescriptionOpen}>
              <CollapsibleTrigger className="flex items-center gap-1.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground">
                <span>{gt`Description / SKILL.md`}</span>
                {descriptionOpen ? (
                  <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                ) : (
                  <ChevronRightIcon aria-hidden="true" className="size-3.5" />
                )}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="pt-2">
                  {renderedMarkdown.length > 0 ? (
                    <ChatMarkdown
                      text={renderedMarkdown}
                      cwd={undefined}
                      environmentId={previewEnvId ?? undefined}
                    />
                  ) : group.description ? (
                    <p className="text-sm leading-relaxed text-foreground">{group.description}</p>
                  ) : fileLoading ? (
                    <p role="status" className="text-xs text-muted-foreground">
                      {gt`Loading SKILL.md...`}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {gt`No description provided for this skill.`}
                    </p>
                  )}
                </div>
              </CollapsiblePanel>
            </Collapsible>

            <div className="mt-2 flex flex-col gap-2.5 border-t border-border/60 pt-3.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab("environments")}
                  className="inline-flex cursor-pointer items-center gap-1 font-medium text-foreground hover:underline"
                >
                  <span>
                    {gt`Environment sync (${{ count: group.environmentEntries.length }})`}
                  </span>
                  <ChevronRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                </button>
                <DetailStatusLine group={group} />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab("files")}
                  className="inline-flex cursor-pointer items-center gap-1 font-medium text-foreground hover:underline"
                >
                  <span>{gt`Capabilities & files`}</span>
                  <ChevronRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                </button>
                <div className="flex flex-wrap items-center gap-1.5">
                  {capabilityBadges.length > 0 ? (
                    capabilityBadges.map((cap) => (
                      <Badge key={cap.key} variant={cap.variant} size="sm">
                        {cap.label}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-muted-foreground">
                      {gt`Standard prompt instructions`}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {activeTab === "files" ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {materializedEntries.length > 1 &&
                (group.hasMultipleDigests || group.variants.length > 1) ? (
                  <div className="w-48">
                    <Select
                      value={effectivePreviewEntry?.key ?? ""}
                      onValueChange={(next) => {
                        if (next) setSelectedPreviewKey(next);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Inspect environment`} data-privacy="project">
                        <SelectValue>
                          {effectivePreviewEntry !== null
                            ? formatPreviewEntryLabel(effectivePreviewEntry)
                            : gt`Environment`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {materializedEntries.map((entry) => (
                          <SelectItem key={entry.key} value={entry.key} data-privacy="project">
                            {formatPreviewEntryLabel(entry)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
                {capabilityBadges.map((cap) => (
                  <Badge key={cap.key} variant={cap.variant} size="sm">
                    {cap.label}
                  </Badge>
                ))}
              </div>
              {previewEnvId !== null && canReadPreviewFile ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={fileLoading}
                  onClick={() => void fetchFile(selectedFile)}
                >
                  <RefreshCwIcon />
                  {gt`Reload`}
                </Button>
              ) : null}
            </div>

            {previewEnvId === null ? (
              <p className="text-xs text-muted-foreground">
                {gt`No online environment holds a materialized package for preview.`}
              </p>
            ) : !canReadPreviewFile ? (
              <p className="text-xs text-muted-foreground">
                {gt`Provider management permission is required to read package files.`}
              </p>
            ) : (
              <>
                {(loadedPreview?.files.length ?? 0) > 0 ? (
                  <div
                    role="listbox"
                    aria-label={gt`Package files`}
                    onKeyDown={moveHorizontalListboxFocus}
                    className="flex flex-wrap gap-1.5"
                  >
                    {loadedPreview!.files.map((fileName, index) => {
                      const active = fileName === selectedFile;
                      const focusable =
                        active || (!loadedPreview!.files.includes(selectedFile) && index === 0);
                      return (
                        <button
                          key={fileName}
                          type="button"
                          role="option"
                          aria-selected={active}
                          tabIndex={focusable ? 0 : -1}
                          onClick={() => void fetchFile(fileName)}
                          className={cn(
                            "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                            active
                              ? "border-foreground bg-foreground text-background"
                              : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                          )}
                        >
                          <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
                          <span>{fileName}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {fileLoading ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {gt`Loading package file...`}
                  </p>
                ) : loadError !== null ? (
                  <p role="alert" className="text-xs text-destructive">
                    {loadError}
                  </p>
                ) : loadedPreview !== null ? (
                  <div className="flex flex-col gap-2">
                    <pre className="overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
                      {loadedPreview.text}
                    </pre>
                    {loadedPreview.truncated ? (
                      <p className="text-xs text-muted-foreground">
                        {gt`Preview truncated for large file.`}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {activeTab === "environments" ? (
          <div className="flex flex-col">
            {group.environmentEntries.length === 0 ? (
              <p className="py-4 text-xs text-muted-foreground">
                {gt`No environments are currently associated with this skill.`}
              </p>
            ) : (
              group.environmentEntries.map((entry) => (
                <SkillEnvironmentSummaryRow
                  key={entry.key}
                  entry={entry}
                  environment={connectedEnvMap.get(entry.environmentId)}
                  environmentLabel={
                    environmentLabels?.get(entry.environmentId) ?? entry.environmentId
                  }
                  showVariantDiscriminator={(envEntryCounts.get(entry.environmentId) ?? 0) > 1}
                />
              ))
            )}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {gt`Propagation policy, CLI export toggles, and sync participation are managed in Settings.`}
              </span>
              <Button
                size="xs"
                variant="outline"
                render={
                  <Link
                    to="/settings/skills"
                    search={settingsMachine ? { machine: settingsMachine } : {}}
                    hash={settingsHash}
                  />
                }
              >
                <SettingsIcon />
                <span>{gt`Open Skill Settings`}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {activeTab === "versions" ? (
          <SkillVersionsSection
            entries={group.environmentEntries}
            environmentLabels={environmentLabels}
            connectedEnvMap={connectedEnvMap}
          />
        ) : null}
      </div>
    </div>
  );
}
