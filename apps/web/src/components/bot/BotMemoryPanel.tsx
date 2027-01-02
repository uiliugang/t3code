import { useAtomValue } from "@effect/atom-react";
import { parseBotMemoryEntries } from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_DETAIL_MAX_CHARS,
  BOT_MEMORY_KINDS,
  BOT_MEMORY_MAX_CHARS,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListResult,
  type BotMemoryMutateResult,
  type BotMemoryScopeKind,
  type BotMemorySuggestedSkill,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  LayersIcon,
  PauseIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useDeferredValue, useState, type FormEvent } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { resolveProjectRepositoryKey, useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const INITIAL_VISIBLE_MEMORIES = 5;

type ScopeFilter = "all" | BotMemoryScopeKind;

function isStructuredMemoryList(value: unknown): value is BotMemoryListResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { readonly items?: unknown }).items) &&
    "scopeCounts" in value
  );
}

function isMemoryConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "BotMemoryError" &&
    "reason" in error &&
    error.reason === "conflict"
  );
}

function isBotMemoryKind(value: string | null): value is BotMemoryKind {
  return value !== null && (BOT_MEMORY_KINDS as readonly string[]).includes(value);
}

function itemScopeValue(item: Pick<BotMemoryItem, "scopeKind" | "scopeKey">): string {
  if (item.scopeKind === "global") return "global:global";
  if (item.scopeKind === "env") return "env:local";
  return `${item.scopeKind}:${item.scopeKey}`;
}

function parseScopeValue(value: string): {
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
} {
  const separator = value.indexOf(":");
  const scopeKind = (separator > 0 ? value.slice(0, separator) : "global") as BotMemoryScopeKind;
  const scopeKey = separator > 0 ? value.slice(separator + 1) : "global";
  return { scopeKind, scopeKey };
}

export function BotMemoryPanel({
  environmentId,
  variant = "panel",
}: {
  readonly environmentId: EnvironmentId;
  readonly variant?: "panel" | "settings" | undefined;
}) {
  return (
    <BotMemoryPanelContent key={environmentId} environmentId={environmentId} variant={variant} />
  );
}

function BotMemoryPanelContent({
  environmentId,
  variant,
}: {
  readonly environmentId: EnvironmentId;
  readonly variant: "panel" | "settings";
}) {
  const gt = useGT();
  const m = useMessages();
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearch = useDeferredValue(searchQuery.trim());
  const structuredQuery = useEnvironmentQuery(
    typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId,
          input: {
            includeInactive: true,
            limit: 100,
            ...(scopeFilter !== "all" ? { scopeKind: scopeFilter } : {}),
            ...(deferredSearch.length > 0 ? { query: deferredSearch } : {}),
          },
        })
      : null,
  );
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.botMemoryUpdate.permissionAtom(environmentId));
  const canMutate = useAtomValue(
    (serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate).permissionAtom(
      environmentId,
    ),
  );
  const updateMemory = useAtomCommand(serverEnvironment.botMemoryUpdate, {
    reportFailure: false,
  });
  const mutateMemory = useAtomCommand(
    serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate,
    {
      reportFailure: false,
    },
  );
  const allProjects = useProjects();
  const tagRegistry = useMergedTagRegistry();

  const [adding, setAdding] = useState(false);
  const [quickEntry, setQuickEntry] = useState("");
  const [quickScopeValue, setQuickScopeValue] = useState("global:global");
  const [quickKind, setQuickKind] = useState<BotMemoryKind>("preference");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editorDraft, setEditorDraft] = useState("");
  const [baseRevision, setBaseRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [conflictBaseUpdatedAt, setConflictBaseUpdatedAt] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [suggestedSkills, setSuggestedSkills] = useState<ReadonlyArray<BotMemorySuggestedSkill>>(
    [],
  );
  const [editingOriginal, setEditingOriginal] = useState<BotMemoryItem | null>(null);
  const [editSummary, setEditSummary] = useState("");
  const [editDetail, setEditDetail] = useState("");
  const [editScopeValue, setEditScopeValue] = useState("global:global");
  const [editKind, setEditKind] = useState<BotMemoryKind>("fact");
  // Retain the last valid structured snapshot across uncached search/filter queries so the search
  // input and scope tabs stay mounted, while tracking queryKey so stale rows never mask pending or failed queries.
  const currentQueryKey = `${scopeFilter}\0${deferredSearch}`;
  const [lastStructuredEntry, setLastStructuredEntry] = useState<{
    readonly queryKey: string;
    readonly data: BotMemoryListResult;
  } | null>(null);
  const liveStructuredData = isStructuredMemoryList(structuredQuery.data)
    ? structuredQuery.data
    : null;
  if (
    liveStructuredData !== null &&
    (lastStructuredEntry === null ||
      lastStructuredEntry.queryKey !== currentQueryKey ||
      lastStructuredEntry.data !== liveStructuredData)
  ) {
    setLastStructuredEntry({ queryKey: currentQueryKey, data: liveStructuredData });
  }
  const structuredData = liveStructuredData ?? lastStructuredEntry?.data ?? null;
  const hasStructured = structuredData !== null && serverEnvironment.botMemoryMutate !== undefined;
  const structuredQueryError = structuredQuery.error ?? null;
  const queryResultData =
    liveStructuredData ??
    (lastStructuredEntry?.queryKey === currentQueryKey ? lastStructuredEntry.data : null);
  const structuredQueryPending =
    hasStructured && queryResultData === null && structuredQueryError === null;
  const embeddingStatus = structuredData?.embeddingStatus;
  const showEmbeddingStatus =
    hasStructured && embeddingStatus !== undefined && embeddingStatus.mode !== "off";
  const editingItemId = editingOriginal?.id ?? null;

  const envProjects = Array.isArray(allProjects)
    ? allProjects.filter((project) => project.environmentId === environmentId && !project.isScratch)
    : [];
  const projectLabelByRepoKey = new Map<string, string>();
  const projectScopeOptions: Array<{ readonly value: string; readonly label: string }> = [];
  for (const project of envProjects) {
    const repoKey = resolveProjectRepositoryKey(project);
    if (repoKey === null || projectLabelByRepoKey.has(repoKey)) continue;
    projectLabelByRepoKey.set(repoKey, project.title);
    projectScopeOptions.push({ value: `repo:${repoKey}`, label: project.title });
  }

  const activeTags = Array.isArray(tagRegistry?.tags) ? tagRegistry.tags : [];
  const tagLabelById = new Map<string, string>();
  const tagScopeOptions: Array<{ readonly value: string; readonly label: string }> = [];
  for (const tag of activeTags) {
    tagLabelById.set(String(tag.id), tag.name);
    tagScopeOptions.push({ value: `tag:${String(tag.id)}`, label: tag.name });
  }

  const snapshot = memoryQuery.data;
  const loading =
    structuredData === null &&
    snapshot === null &&
    (structuredQuery.isPending || memoryQuery.isPending);
  const errorMessage =
    structuredData === null && snapshot === null
      ? (memoryQuery.error ?? structuredQuery.error)
      : null;

  const structuredItems = queryResultData?.items ?? [];
  const filteredStructured =
    scopeFilter === "all"
      ? structuredItems
      : structuredItems.filter((item) => item.scopeKind === scopeFilter);
  const visibleStructured = expanded
    ? filteredStructured
    : filteredStructured.slice(0, INITIAL_VISIBLE_MEMORIES);
  const hiddenStructuredCount = filteredStructured.length - visibleStructured.length;
  const isEditingVisibleInList =
    editingItemId !== null && visibleStructured.some((item) => item.id === editingItemId);

  const content = snapshot?.content ?? "";
  const legacyEntries = parseBotMemoryEntries(content);
  const entryCounts = new Map<string, number>();
  const keyedLegacyEntries = legacyEntries.map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
  const visibleLegacy = expanded
    ? keyedLegacyEntries
    : keyedLegacyEntries.slice(0, INITIAL_VISIBLE_MEMORIES);
  const hiddenLegacyCount = keyedLegacyEntries.length - visibleLegacy.length;

  const formatScopeBadge = (item: Pick<BotMemoryItem, "scopeKind" | "scopeKey">) => {
    switch (item.scopeKind) {
      case "global":
        return gt({ context: "bot memory scope" })`Global`;
      case "env":
        return gt({ context: "bot memory scope" })`Local`;
      case "repo":
        return projectLabelByRepoKey.get(item.scopeKey) ?? item.scopeKey;
      case "tag":
        return tagLabelById.get(item.scopeKey) ?? item.scopeKey;
    }
  };

  const formatKindLabel = (kind: BotMemoryKind) => {
    switch (kind) {
      case "preference":
        return gt({ context: "bot memory kind" })`Preference`;
      case "fact":
        return gt({ context: "bot memory kind" })`Fact`;
      case "lesson":
        return gt({ context: "bot memory kind" })`Lesson`;
      case "episode":
        return gt({ context: "bot memory kind" })`Episode`;
    }
  };

  const resolveScopeOptionLabel = (scopeValue: string) => {
    if (scopeValue === "global:global") return gt({ context: "bot memory scope" })`Global`;
    if (scopeValue === "env:local") return gt({ context: "bot memory scope" })`Local`;
    const projectMatch = projectScopeOptions.find((o) => o.value === scopeValue);
    if (projectMatch !== undefined) return projectMatch.label;
    const tagMatch = tagScopeOptions.find((o) => o.value === scopeValue);
    if (tagMatch !== undefined) return tagMatch.label;
    const { scopeKind, scopeKey } = parseScopeValue(scopeValue);
    if (scopeKind === "repo") return projectLabelByRepoKey.get(scopeKey) ?? scopeKey;
    if (scopeKind === "tag") return tagLabelById.get(scopeKey) ?? scopeKey;
    return gt({ context: "bot memory scope" })`Global`;
  };

  const startInlineEdit = (item: BotMemoryItem) => {
    if (saving) return;
    setEditingOriginal(item);
    setEditSummary(item.summary);
    setEditDetail(item.detail);
    setEditScopeValue(itemScopeValue(item));
    setEditKind(item.kind);
  };

  const cancelInlineEdit = () => {
    setEditingOriginal(null);
    setEditSummary("");
    setEditDetail("");
  };

  const handleSaveInlineEdit = async (event: FormEvent) => {
    event.preventDefault();
    const summary = editSummary.trim();
    if (!canMutate || saving || editingOriginal === null || summary.length === 0) return;
    const targetId = editingOriginal.id;
    const trimmedDetail = editDetail.trim();
    const originalScopeValue = itemScopeValue(editingOriginal);
    const patch: Record<string, unknown> = {
      action: "update",
      id: targetId,
      expectedUpdatedAt: editingOriginal.updatedAt,
    };
    let hasChanges = false;
    if (summary !== editingOriginal.summary) {
      patch.summary = summary.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS);
      hasChanges = true;
    }
    if (trimmedDetail !== editingOriginal.detail) {
      patch.detail = trimmedDetail.slice(0, BOT_MEMORY_DETAIL_MAX_CHARS);
      hasChanges = true;
    }
    if (editScopeValue !== originalScopeValue) {
      const { scopeKind, scopeKey } = parseScopeValue(editScopeValue);
      patch.scopeKind = scopeKind;
      patch.scopeKey = scopeKey;
      hasChanges = true;
    }
    if (editKind !== editingOriginal.kind) {
      patch.kind = editKind;
      hasChanges = true;
    }
    if (!hasChanges) {
      cancelInlineEdit();
      return;
    }
    setSaving(true);
    const result = await mutateMemory({
      environmentId,
      input: patch as never,
    });
    setSaving(false);
    if (result._tag === "Success") {
      setEditingOriginal((current) => (current?.id === targetId ? null : current));
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isMemoryConflictError(failure)) {
        structuredQuery.refresh();
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update memory`,
            description: gt`Memory changed elsewhere. Review the latest content and try again.`,
          }),
        );
        return;
      }
      if (
        typeof failure === "object" &&
        failure !== null &&
        "_tag" in failure &&
        failure._tag === "BotMemoryError" &&
        "reason" in failure &&
        failure.reason === "not_found"
      ) {
        setEditingOriginal((current) => (current?.id === targetId ? null : current));
        structuredQuery.refresh();
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: thrownErrorMessage(failure, m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const openEditor = () => {
    if (snapshot === null) return;
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
    setDialogOpen(true);
  };

  const reloadLatestIntoEditor = () => {
    const staleAfterConflict =
      conflictBaseUpdatedAt !== null &&
      memoryQuery.dataUpdatedAt <= conflictBaseUpdatedAt &&
      snapshot?.revision === baseRevision;
    if (memoryQuery.error !== null || snapshot === null || staleAfterConflict) {
      memoryQuery.refresh();
      return;
    }
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
  };

  const handleQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    const entry = quickEntry.trim();
    if (!canUpdate || saving || entry.length === 0) return;
    setSaving(true);
    if (hasStructured && canMutate) {
      const { scopeKind, scopeKey } = parseScopeValue(quickScopeValue);
      const result = await mutateMemory({
        environmentId,
        input: {
          action: "create",
          scopeKind,
          scopeKey,
          kind: quickKind,
          summary: entry.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS),
          trust: "user_explicit",
        } as never,
      });
      setSaving(false);
      if (result._tag === "Success") {
        setQuickEntry("");
        setAdding(false);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save memory note`,
            description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
          }),
        );
      }
      return;
    }
    const result = await updateMemory({
      environmentId,
      input: { mode: "append", entry },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setQuickEntry("");
      setAdding(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save memory note`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleTogglePin = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const result = await mutateMemory({
      environmentId,
      input: { action: "update", id: item.id, pinned: !item.pinned } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleTogglePause = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const nextStatus = item.status === "paused" ? "active" : "paused";
    const result = await mutateMemory({
      environmentId,
      input: { action: "update", id: item.id, status: nextStatus } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleDeleteItem = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const result = await mutateMemory({
      environmentId,
      input: { action: "delete", id: item.id } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleConsolidate = async () => {
    if (!canMutate || dreaming) return;
    setDreaming(true);
    const result = await mutateMemory({
      environmentId,
      input: { action: "dream", force: true } as never,
    });
    setDreaming(false);
    if (result._tag === "Success") {
      const dream = (result.value as BotMemoryMutateResult | undefined)?.dream;
      if (dream !== undefined) {
        setSuggestedSkills(dream.suggestedSkills);
      }
      const totalChanges =
        (dream?.mergedCount ?? 0) + (dream?.promotedCount ?? 0) + (dream?.archivedCount ?? 0);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Memory consolidated`,
          description:
            dream === undefined
              ? undefined
              : totalChanges > 0
                ? gt`Merged ${{ merged: dream.mergedCount }}, promoted ${{ promoted: dream.promotedCount }}, archived ${{ archived: dream.archivedCount }}.`
                : gt`Memories are already clean.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not consolidate memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleReindex = async () => {
    if (!canMutate || reindexing || serverEnvironment.botMemoryMutate === undefined) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      structuredQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not reindex memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleSaveAll = async () => {
    if (!canUpdate || saving || conflict) return;
    setSaving(true);
    const result = await updateMemory({
      environmentId,
      input: {
        mode: "replace",
        content: editorDraft,
        ...(baseRevision !== null ? { expectedRevision: baseRevision } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setConflict(false);
      setConflictBaseUpdatedAt(null);
      setDialogOpen(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isMemoryConflictError(failure)) {
        setConflict(true);
        setConflictBaseUpdatedAt(memoryQuery.dataUpdatedAt);
        memoryQuery.refresh();
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot memory`,
          description: thrownErrorMessage(failure, m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const scopeFilters: ReadonlyArray<{
    readonly id: ScopeFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    {
      id: "all",
      label: gt({ context: "bot memory filter" })`All`,
      count: structuredData?.totalActive ?? structuredItems.length,
    },
    {
      id: "global",
      label: gt({ context: "bot memory scope" })`Global`,
      count: structuredData?.scopeCounts.global ?? 0,
    },
    {
      id: "repo",
      label: gt({ context: "bot memory scope" })`Project`,
      count: structuredData?.scopeCounts.repo ?? 0,
    },
    {
      id: "tag",
      label: gt({ context: "bot memory scope" })`Tag`,
      count: structuredData?.scopeCounts.tag ?? 0,
    },
    {
      id: "env",
      label: gt({ context: "bot memory scope" })`Local`,
      count: structuredData?.scopeCounts.env ?? 0,
    },
  ];

  const memoryBody = (
    <div
      className={
        variant === "settings" ? "flex flex-col gap-2.5" : "flex flex-col gap-2 px-2.5 pb-0.5"
      }
    >
      {adding ? (
        <form onSubmit={(event) => void handleQuickAdd(event)} className="flex flex-col gap-2">
          <Input
            size="sm"
            value={quickEntry}
            disabled={saving}
            maxLength={hasStructured ? BOT_MEMORY_SUMMARY_MAX_CHARS : 500}
            placeholder={gt`Remember a preference, convention, or constraint…`}
            aria-label={gt`New memory note`}
            onChange={(event) => setQuickEntry(event.target.value)}
          />
          {hasStructured ? (
            <div className="grid grid-cols-2 gap-1.5">
              <Select
                value={quickScopeValue}
                disabled={saving}
                onValueChange={(value) => {
                  if (value !== null) setQuickScopeValue(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Memory scope`}>
                  <SelectValue data-privacy="project">
                    {resolveScopeOptionLabel(quickScopeValue)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="global:global">
                    {gt({ context: "bot memory scope" })`Global`}
                  </SelectItem>
                  <SelectItem value="env:local">
                    {gt({ context: "bot memory scope" })`Local`}
                  </SelectItem>
                  {projectScopeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value} data-privacy="project">
                      {option.label}
                    </SelectItem>
                  ))}
                  {tagScopeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value} data-privacy="project">
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Select
                value={quickKind}
                disabled={saving}
                onValueChange={(value) => {
                  if (isBotMemoryKind(value)) setQuickKind(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Memory kind`}>
                  <SelectValue>{formatKindLabel(quickKind)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {BOT_MEMORY_KINDS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {formatKindLabel(kind)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => {
                setAdding(false);
                setQuickEntry("");
              }}
            >
              {gt`Cancel`}
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="default"
              disabled={saving || quickEntry.trim().length === 0}
            >
              {saving ? <Spinner size="xs" /> : null}
              {gt({ context: "verb, add a memory note" })`Add`}
            </Button>
          </div>
        </form>
      ) : null}

      {hasStructured &&
      ((structuredData?.totalActive ?? 0) > 0 ||
        structuredItems.length > 0 ||
        searchQuery.length > 0) ? (
        <InputGroup>
          <InputGroupAddon align="inline-start">
            <SearchIcon className="size-3.5 text-muted-foreground" aria-hidden strokeWidth={1.5} />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            data-privacy="message"
            value={searchQuery}
            maxLength={200}
            placeholder={gt`Search memories…`}
            aria-label={gt`Search memories`}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {searchQuery.length > 0 ? (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Clear search`}
                onClick={() => setSearchQuery("")}
              >
                <XIcon className="size-3" aria-hidden strokeWidth={1.5} />
              </Button>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      ) : null}

      {hasStructured && ((structuredData?.totalActive ?? 0) > 0 || structuredItems.length > 0) ? (
        <div
          className="flex flex-wrap items-center gap-1"
          role="tablist"
          aria-label={gt`Filter memories by scope`}
        >
          {scopeFilters.map((filter) => {
            if (filter.id !== "all" && filter.count === 0 && scopeFilter !== filter.id) {
              return null;
            }
            const active = scopeFilter === filter.id;
            return (
              <button
                key={filter.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setScopeFilter(filter.id)}
                className={
                  active
                    ? "rounded-md bg-foreground/10 px-2 py-0.5 text-2xs font-medium text-foreground"
                    : "rounded-md px-2 py-0.5 text-2xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                }
              >
                {filter.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {suggestedSkills.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-y border-border/60 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-foreground">
              {gt`Suggested skills (${{ count: suggestedSkills.length }})`}
            </span>
            <Button size="micro" variant="ghost-muted" onClick={() => setSuggestedSkills([])}>
              {gt`Dismiss`}
            </Button>
          </div>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {(() => {
              const seen = new Map<string, number>();
              return suggestedSkills.map((skill) => {
                const baseKey = `${skill.title}\0${skill.sourceMemoryIds.join(",")}\0${skill.summary}`;
                const count = (seen.get(baseKey) ?? 0) + 1;
                seen.set(baseKey, count);
                return (
                  <li key={`${baseKey}#${count}`} className="flex flex-col gap-0.5">
                    <span data-privacy="message" className="text-xs font-medium text-foreground">
                      {skill.title}
                    </span>
                    <span data-privacy="message" className="text-2xs text-muted-foreground">
                      {skill.summary}
                    </span>
                  </li>
                );
              });
            })()}
          </ul>
        </div>
      ) : null}

      {showEmbeddingStatus ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-2xs text-muted-foreground">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="tabular-nums">
              {gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
            </span>
            {embeddingStatus.state === "downloading" ? (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1">
                  <Spinner size="xs" />
                  {gt`Downloading…`}
                </span>
              </>
            ) : embeddingStatus.state === "indexing" ? (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1">
                  <Spinner size="xs" />
                  {gt`Indexing…`}
                </span>
              </>
            ) : embeddingStatus.state === "ready" ? (
              <>
                <span>·</span>
                <span>{gt`Ready`}</span>
              </>
            ) : embeddingStatus.state === "idle" ? (
              <>
                <span>·</span>
                <span>{gt`Idle`}</span>
              </>
            ) : embeddingStatus.state === "error" ? (
              <>
                <span>·</span>
                <span className="min-w-0 break-words text-destructive-foreground">
                  {embeddingStatus.lastError
                    ? gt`Error: ${{ error: embeddingStatus.lastError }}`
                    : gt`Error`}
                </span>
              </>
            ) : null}
          </div>
          <Button
            size="micro"
            variant="ghost-muted"
            disabled={
              reindexing ||
              !canMutate ||
              embeddingStatus.state === "downloading" ||
              embeddingStatus.state === "indexing"
            }
            onClick={() => void handleReindex()}
          >
            {reindexing ? <Spinner size="xs" /> : null}
            {gt`Reindex`}
          </Button>
        </div>
      ) : null}

      {loading ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Spinner size="xs" />
          {gt`Loading memory…`}
        </p>
      ) : errorMessage !== null ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="min-w-0 break-words text-destructive-foreground">
            {errorMessage.trim() === "" ? gt`Could not load memory.` : errorMessage}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              memoryQuery.refresh();
              structuredQuery.refresh();
            }}
          >
            {gt`Retry`}
          </Button>
        </div>
      ) : hasStructured ? (
        (() => {
          const originalScopeVal =
            editingOriginal !== null ? itemScopeValue(editingOriginal) : null;
          const needsFallbackScope =
            originalScopeVal !== null &&
            originalScopeVal !== "global:global" &&
            originalScopeVal !== "env:local" &&
            !projectScopeOptions.some((o) => o.value === originalScopeVal) &&
            !tagScopeOptions.some((o) => o.value === originalScopeVal);
          const inlineEditForm =
            editingOriginal !== null ? (
              <form
                onSubmit={(event) => void handleSaveInlineEdit(event)}
                className="flex flex-col gap-2"
              >
                <Input
                  size="sm"
                  data-privacy="message"
                  value={editSummary}
                  disabled={saving}
                  maxLength={BOT_MEMORY_SUMMARY_MAX_CHARS}
                  aria-label={gt`Edit memory summary`}
                  onChange={(event) => setEditSummary(event.target.value)}
                />
                <Textarea
                  rows={2}
                  data-privacy="message"
                  value={editDetail}
                  disabled={saving}
                  maxLength={BOT_MEMORY_DETAIL_MAX_CHARS}
                  placeholder={gt`Optional details or search keywords…`}
                  aria-label={gt`Edit memory detail`}
                  onChange={(event) => setEditDetail(event.target.value)}
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <Select
                    value={editScopeValue}
                    disabled={saving}
                    onValueChange={(value) => {
                      if (value !== null) setEditScopeValue(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory scope`}>
                      <SelectValue data-privacy="project">
                        {resolveScopeOptionLabel(editScopeValue)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="global:global">
                        {gt({ context: "bot memory scope" })`Global`}
                      </SelectItem>
                      <SelectItem value="env:local">
                        {gt({ context: "bot memory scope" })`Local`}
                      </SelectItem>
                      {needsFallbackScope && originalScopeVal !== null ? (
                        <SelectItem value={originalScopeVal} data-privacy="project">
                          {resolveScopeOptionLabel(originalScopeVal)}
                        </SelectItem>
                      ) : null}
                      {projectScopeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value} data-privacy="project">
                          {option.label}
                        </SelectItem>
                      ))}
                      {tagScopeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value} data-privacy="project">
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={editKind}
                    disabled={saving}
                    onValueChange={(value) => {
                      if (isBotMemoryKind(value)) setEditKind(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory kind`}>
                      <SelectValue>{formatKindLabel(editKind)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {BOT_MEMORY_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {formatKindLabel(kind)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={saving}
                    onClick={cancelInlineEdit}
                  >
                    {gt`Cancel`}
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    variant="default"
                    disabled={saving || editSummary.trim().length === 0}
                  >
                    {saving ? <Spinner size="xs" /> : null}
                    {gt`Save`}
                  </Button>
                </div>
              </form>
            ) : null;
          const showDetachedEditor =
            inlineEditForm !== null &&
            (!isEditingVisibleInList || structuredQueryError !== null || structuredQueryPending);

          return (
            <div className="flex flex-col gap-1.5">
              {showDetachedEditor ? (
                <div className="rounded-lg border border-border/60 p-2">{inlineEditForm}</div>
              ) : null}
              {structuredQueryError !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="min-w-0 break-words text-destructive-foreground">
                    {structuredQueryError.trim() === ""
                      ? gt`Could not load memory.`
                      : structuredQueryError}
                  </span>
                  <Button size="xs" variant="outline" onClick={() => structuredQuery.refresh()}>
                    {gt`Retry`}
                  </Button>
                </div>
              ) : structuredQueryPending ? (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  {gt`Loading memory…`}
                </p>
              ) : visibleStructured.length > 0 ? (
                <>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
                    {visibleStructured.map((item) =>
                      editingItemId === item.id && inlineEditForm !== null ? (
                        <li key={item.id} className="rounded-lg border border-border/60 p-2">
                          {inlineEditForm}
                        </li>
                      ) : (
                        <li
                          key={item.id}
                          className="group flex items-start justify-between gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/4"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span
                              data-privacy="message"
                              className={
                                item.status === "paused"
                                  ? "min-w-0 break-words text-muted-foreground line-through"
                                  : "min-w-0 break-words"
                              }
                            >
                              {item.summary}
                            </span>
                            {item.detail.trim().length > 0 ? (
                              <span
                                data-privacy="message"
                                className="line-clamp-1 min-w-0 break-words text-2xs text-muted-foreground"
                              >
                                {item.detail}
                              </span>
                            ) : null}
                            <span className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                              <span data-privacy="project">{formatScopeBadge(item)}</span>
                              <span>·</span>
                              <span>{formatKindLabel(item.kind)}</span>
                              {item.pinned ? (
                                <>
                                  <span>·</span>
                                  <span>{gt`Pinned`}</span>
                                </>
                              ) : null}
                              {item.status === "paused" ? (
                                <>
                                  <span>·</span>
                                  <span>{gt`Paused`}</span>
                                </>
                              ) : null}
                            </span>
                          </div>
                          {canMutate ? (
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                              <ThreadDetailsControl
                                size="icon-xs"
                                variant="ghost"
                                part="icon"
                                disabled={saving || editingItemId !== null}
                                aria-label={gt`Edit memory`}
                                onClick={() => startInlineEdit(item)}
                              >
                                <PencilIcon className="size-3" aria-hidden strokeWidth={1.5} />
                              </ThreadDetailsControl>
                              <ThreadDetailsControl
                                size="icon-xs"
                                variant="ghost"
                                part="icon"
                                aria-label={item.pinned ? gt`Unpin memory` : gt`Pin memory`}
                                onClick={() => void handleTogglePin(item)}
                              >
                                {item.pinned ? (
                                  <PinOffIcon className="size-3" aria-hidden strokeWidth={1.5} />
                                ) : (
                                  <PinIcon className="size-3" aria-hidden strokeWidth={1.5} />
                                )}
                              </ThreadDetailsControl>
                              <ThreadDetailsControl
                                size="icon-xs"
                                variant="ghost"
                                part="icon"
                                aria-label={
                                  item.status === "paused" ? gt`Resume memory` : gt`Pause memory`
                                }
                                onClick={() => void handleTogglePause(item)}
                              >
                                {item.status === "paused" ? (
                                  <PlayIcon className="size-3" aria-hidden strokeWidth={1.5} />
                                ) : (
                                  <PauseIcon className="size-3" aria-hidden strokeWidth={1.5} />
                                )}
                              </ThreadDetailsControl>
                              <ThreadDetailsControl
                                size="icon-xs"
                                variant="ghost"
                                part="icon"
                                aria-label={gt`Delete memory`}
                                onClick={() => void handleDeleteItem(item)}
                              >
                                <Trash2Icon className="size-3" aria-hidden strokeWidth={1.5} />
                              </ThreadDetailsControl>
                            </div>
                          ) : null}
                        </li>
                      ),
                    )}
                  </ul>
                  {hiddenStructuredCount > 0 || expanded ? (
                    <div className="flex justify-start">
                      <Button
                        size="micro"
                        variant="ghost-muted"
                        onClick={() => setExpanded((value) => !value)}
                      >
                        {expanded
                          ? gt`Show less`
                          : gt`Show ${{ count: hiddenStructuredCount }} more`}
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : searchQuery.trim().length > 0 ? (
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{gt`No matching memories.`}</span>
                  <Button size="micro" variant="ghost-muted" onClick={() => setSearchQuery("")}>
                    {gt`Clear search`}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
              )}
            </div>
          );
        })()
      ) : legacyEntries.length > 0 ? (
        <div className="flex flex-col gap-1">
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
            {visibleLegacy.map((entry) => (
              <li key={entry.key} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-1.5">
                <span className="text-2xs tabular-nums text-muted-foreground">{entry.number}</span>
                <span data-privacy="message" className="min-w-0 break-words">
                  {entry.text}
                </span>
              </li>
            ))}
          </ol>
          {hiddenLegacyCount > 0 || expanded ? (
            <div className="flex justify-start">
              <Button
                size="micro"
                variant="ghost-muted"
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? gt`Show less` : gt`Show ${{ count: hiddenLegacyCount }} more`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
      )}
    </div>
  );

  return (
    <>
      {variant === "settings" ? (
        <div data-bot-memory-panel className="mt-2 flex flex-col gap-2.5">
          {canUpdate ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="xs" variant="outline" onClick={() => setAdding((value) => !value)}>
                <PlusIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                {gt`Add memory note`}
              </Button>
              {hasStructured && canMutate && structuredItems.length > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={dreaming}
                  onClick={() => void handleConsolidate()}
                >
                  {dreaming ? (
                    <Spinner size="xs" />
                  ) : (
                    <LayersIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  )}
                  {gt`Consolidate memories`}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" disabled={snapshot === null} onClick={openEditor}>
                <PencilIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                {gt`Edit MEMORY.md`}
              </Button>
            </div>
          ) : null}
          {memoryBody}
        </div>
      ) : (
        <ThreadDetailsSection
          headingId="bot-details-memory-heading"
          title={gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
          data-bot-memory-panel
          actions={
            canUpdate ? (
              <div className="flex items-center gap-0.5">
                <SharedTooltipTrigger
                  label={gt`Add memory note`}
                  side="left"
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt`Add memory note`}
                      onClick={() => setAdding((value) => !value)}
                    >
                      <PlusIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                    </ThreadDetailsControl>
                  }
                />
                {hasStructured && canMutate && structuredItems.length > 0 ? (
                  <SharedTooltipTrigger
                    label={gt`Consolidate memories`}
                    side="left"
                    render={
                      <ThreadDetailsControl
                        size="icon-xs"
                        variant="ghost"
                        part="icon"
                        disabled={dreaming}
                        aria-label={gt`Consolidate memories`}
                        onClick={() => void handleConsolidate()}
                      >
                        {dreaming ? (
                          <Spinner size="xs" />
                        ) : (
                          <LayersIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                        )}
                      </ThreadDetailsControl>
                    }
                  />
                ) : null}
                <SharedTooltipTrigger
                  label={gt`Edit MEMORY.md`}
                  side="left"
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      disabled={snapshot === null}
                      aria-label={gt`Edit MEMORY.md`}
                      onClick={openEditor}
                    >
                      <PencilIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                    </ThreadDetailsControl>
                  }
                />
              </div>
            ) : null
          }
        >
          {memoryBody}
        </ThreadDetailsSection>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setConflict(false);
            setConflictBaseUpdatedAt(null);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Bot memory`}</DialogTitle>
            <DialogDescription>
              {gt`Persistent notes saved in MEMORY.md for Bot to recall across conversations.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              {conflict ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>
                      {gt`MEMORY.md changed while you were editing. Reload the latest version before saving.`}
                    </span>
                    {memoryQuery.error !== null ? (
                      <span className="text-destructive">{memoryQuery.error}</span>
                    ) : null}
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={saving || memoryQuery.isPending}
                    onClick={reloadLatestIntoEditor}
                  >
                    {memoryQuery.isPending ? <Spinner size="xs" /> : null}
                    {gt`Reload latest`}
                  </Button>
                </div>
              ) : null}
              <Textarea
                rows={12}
                value={editorDraft}
                disabled={saving}
                maxLength={BOT_MEMORY_MAX_CHARS}
                aria-label={gt`MEMORY.md contents`}
                onChange={(event) => setEditorDraft(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <span className="mr-auto text-2xs tabular-nums text-muted-foreground">
              {editorDraft.length}/{BOT_MEMORY_MAX_CHARS}
            </span>
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => {
                setConflict(false);
                setConflictBaseUpdatedAt(null);
                setDialogOpen(false);
              }}
            >
              {gt`Cancel`}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || conflict}
              onClick={() => void handleSaveAll()}
            >
              {saving ? <Spinner size="xs" /> : null}
              {gt`Save`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
