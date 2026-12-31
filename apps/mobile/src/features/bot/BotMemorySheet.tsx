import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_DETAIL_MAX_CHARS,
  BOT_MEMORY_KINDS,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  resolveRepositoryKey,
  type BotMemoryDreamResult,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListResult,
  type BotMemoryMutateResult,
  type BotMemoryScopeKind,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useDeferredValue, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Sheet } from "../../components/ui/Sheet";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";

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

export function BotMemorySheet(props: {
  readonly environmentId: EnvironmentId;
  readonly botCustomInstructions: string;
  readonly onClose: () => void;
}) {
  return <BotMemorySheetContent key={props.environmentId} {...props} />;
}

function BotMemorySheetContent(props: {
  readonly environmentId: EnvironmentId;
  readonly botCustomInstructions: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearch = useDeferredValue(searchQuery.trim());
  const structuredQuery = useEnvironmentQuery(
    typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId: props.environmentId,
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
    serverEnvironment.botMemory({ environmentId: props.environmentId, input: {} }),
  );
  const canUpdateMemory = useAtomValue(
    serverEnvironment.botMemoryUpdate.permissionAtom(props.environmentId),
  );
  const canMutateMemory = useAtomValue(
    (serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate).permissionAtom(
      props.environmentId,
    ),
  );
  const canUpdateInstructions = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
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
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const allProjects = useProjects();
  const tagRegistry = useMergedTagRegistry();

  const [newSummary, setNewSummary] = useState("");
  const [newScopeValue, setNewScopeValue] = useState("global:global");
  const [newKind, setNewKind] = useState<BotMemoryKind>("preference");
  const [editingOriginal, setEditingOriginal] = useState<BotMemoryItem | null>(null);
  const [editSummary, setEditSummary] = useState("");
  const [editDetail, setEditDetail] = useState("");
  const [editScopeValue, setEditScopeValue] = useState("global:global");
  const [editKind, setEditKind] = useState<BotMemoryKind>("fact");
  const [scopePickerTarget, setScopePickerTarget] = useState<"new" | "edit" | null>(null);
  const [kindPickerTarget, setKindPickerTarget] = useState<"new" | "edit" | null>(null);
  const [dreamResult, setDreamResult] = useState<BotMemoryDreamResult | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  // Retain last valid structured snapshot while an uncached search/filter atom loads so the search
  // input stays mounted and the native keyboard stays open, without masking pending/failed queries.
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
  const structuredItems = queryResultData?.items ?? [];
  const filteredItems =
    scopeFilter === "all"
      ? structuredItems
      : structuredItems.filter((item) => item.scopeKind === scopeFilter);
  const visibleItems = expanded ? filteredItems : filteredItems.slice(0, 20);
  const hiddenItemCount = filteredItems.length - visibleItems.length;
  const editingItemId = editingOriginal?.id ?? null;
  const isEditingVisibleInList =
    editingItemId !== null && visibleItems.some((item) => item.id === editingItemId);

  const envProjects = Array.isArray(allProjects)
    ? allProjects.filter(
        (project) => project.environmentId === props.environmentId && !project.isScratch,
      )
    : [];
  const projectLabelByRepoKey = new Map<string, string>();
  const scopeOptions: Array<{
    readonly value: string;
    readonly label: string;
    readonly subtitle?: string;
  }> = [
    {
      value: "global:global",
      label: gt({ context: "bot memory scope" })`Global`,
      subtitle: gt`Shared across all projects`,
    },
    {
      value: "env:local",
      label: gt({ context: "bot memory scope" })`Local`,
      subtitle: gt`Stays on this environment only`,
    },
  ];
  for (const project of envProjects) {
    const repoKey = resolveRepositoryKey({
      environmentId: project.environmentId,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity,
    });
    if (projectLabelByRepoKey.has(repoKey)) continue;
    projectLabelByRepoKey.set(repoKey, project.title);
    scopeOptions.push({
      value: `repo:${repoKey}`,
      label: project.title,
      subtitle: gt({ context: "bot memory scope" })`Project`,
    });
  }
  const activeTags = Array.isArray(tagRegistry?.tags) ? tagRegistry.tags : [];
  const tagLabelById = new Map<string, string>();
  for (const tag of activeTags) {
    tagLabelById.set(String(tag.id), tag.name);
    scopeOptions.push({
      value: `tag:${String(tag.id)}`,
      label: tag.name,
      subtitle: gt({ context: "bot memory scope" })`Tag`,
    });
  }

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

  const resolveScopeOptionLabel = (scopeValue: string) => {
    const match = scopeOptions.find((option) => option.value === scopeValue);
    if (match !== undefined) return match.label;
    return formatScopeBadge(parseScopeValue(scopeValue));
  };

  const memory = memoryQuery.data;
  const memoryText = memoryDraft ?? memory?.content ?? "";
  const memoryDirty = memoryDraft !== null && memoryDraft !== (memory?.content ?? "");
  const instructionsText = instructionsDraft ?? props.botCustomInstructions;
  const instructionsDirty =
    instructionsDraft !== null && instructionsDraft !== props.botCustomInstructions;

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const addStructuredMemory = async () => {
    const trimmed = newSummary.trim();
    if (!hasStructured || !canMutateMemory || saving || trimmed.length === 0) return;
    setSaving(true);
    const { scopeKind, scopeKey } = parseScopeValue(newScopeValue);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: {
        action: "create",
        scopeKind,
        scopeKey,
        kind: newKind,
        summary: trimmed.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS),
        trust: "user_explicit",
      } as never,
    });
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        fail(gt`Could not save memory`, squashAtomCommandFailure(result));
      }
      return;
    }
    setNewSummary("");
  };

  const startEditingItem = (item: BotMemoryItem) => {
    if (saving) return;
    setEditingOriginal(item);
    setEditSummary(item.summary);
    setEditDetail(item.detail);
    setEditScopeValue(itemScopeValue(item));
    setEditKind(item.kind);
  };

  const saveEditingItem = async () => {
    const trimmed = editSummary.trim();
    if (
      !hasStructured ||
      !canMutateMemory ||
      saving ||
      editingOriginal === null ||
      trimmed.length === 0
    ) {
      return;
    }
    const targetId = editingOriginal.id;
    const trimmedDetail = editDetail.trim();
    const originalScopeValue = itemScopeValue(editingOriginal);
    const patch: Record<string, unknown> = {
      action: "update",
      id: targetId,
      expectedUpdatedAt: editingOriginal.updatedAt,
    };
    let hasChanges = false;
    if (trimmed !== editingOriginal.summary) {
      patch.summary = trimmed.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS);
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
      setEditingOriginal(null);
      return;
    }
    setSaving(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: patch as never,
    });
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        const reason =
          typeof failure === "object" &&
          failure !== null &&
          "_tag" in failure &&
          failure._tag === "BotMemoryError" &&
          "reason" in failure
            ? failure.reason
            : null;
        if (reason === "conflict") {
          structuredQuery.refresh();
          Dialog.alert(
            gt`Could not save memory`,
            gt`Memory changed elsewhere. Review the latest content and try again.`,
          );
          return;
        }
        if (reason === "not_found") {
          setEditingOriginal((current) => (current?.id === targetId ? null : current));
          structuredQuery.refresh();
        }
        fail(gt`Could not save memory`, failure);
      }
      return;
    }
    setEditingOriginal((current) => (current?.id === targetId ? null : current));
  };

  const togglePin = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "update", id: item.id, pinned: !item.pinned } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const togglePause = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: {
        action: "update",
        id: item.id,
        status: item.status === "paused" ? "active" : "paused",
      } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const deleteItem = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "delete", id: item.id } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const runDream = async () => {
    if (!hasStructured || !canMutateMemory || dreaming) return;
    setDreaming(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "dream", force: true } as never,
    });
    setDreaming(false);
    if (result._tag === "Success") {
      const dream = (result.value as BotMemoryMutateResult | undefined)?.dream;
      if (dream !== undefined) setDreamResult(dream);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not consolidate memory`, squashAtomCommandFailure(result));
    }
  };

  const runReindex = async () => {
    if (!hasStructured || !canMutateMemory || reindexing) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      structuredQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not reindex memory`, squashAtomCommandFailure(result));
    }
  };

  const save = async () => {
    if (saving) return;
    if (memoryDirty && !canUpdateMemory) return;
    if (instructionsDirty && !canUpdateInstructions) return;
    setSaving(true);
    if (memoryDirty) {
      const result = await updateMemory({
        environmentId: props.environmentId,
        input: {
          mode: "replace",
          content: memoryText,
          ...(memory?.revision === undefined ? {} : { expectedRevision: memory.revision }),
        },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save memory`, squashAtomCommandFailure(result));
        }
        return;
      }
      setMemoryDraft(null);
    }
    if (instructionsDirty) {
      const result = await updateSettings({
        environmentId: props.environmentId,
        input: { patch: { botCustomInstructions: instructionsText } },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save instructions`, squashAtomCommandFailure(result));
        }
        return;
      }
      setInstructionsDraft(null);
    }
    setSaving(false);
    if (memoryDirty || instructionsDirty) props.onClose();
  };

  const scopeFilters: ReadonlyArray<{ readonly id: ScopeFilter; readonly label: string }> = [
    { id: "all", label: gt({ context: "bot memory filter" })`All` },
    { id: "global", label: gt({ context: "bot memory scope" })`Global` },
    { id: "repo", label: gt({ context: "bot memory scope" })`Project` },
    { id: "tag", label: gt({ context: "bot memory scope" })`Tag` },
    { id: "env", label: gt({ context: "bot memory scope" })`Local` },
  ];

  const kindLabel = (kind: BotMemoryKind) => {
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

  const activePickerScope = scopePickerTarget === "edit" ? editScopeValue : newScopeValue;
  const activePickerKind = kindPickerTarget === "edit" ? editKind : newKind;
  const originalEditScopeValue =
    scopePickerTarget === "edit" && editingOriginal !== null
      ? itemScopeValue(editingOriginal)
      : null;
  const pickerScopeOptions =
    originalEditScopeValue !== null &&
    !scopeOptions.some((option) => option.value === originalEditScopeValue)
      ? [
          ...scopeOptions,
          {
            value: originalEditScopeValue,
            label: resolveScopeOptionLabel(originalEditScopeValue),
            subtitle:
              editingOriginal?.scopeKind === "repo"
                ? gt({ context: "bot memory scope" })`Project`
                : gt({ context: "bot memory scope" })`Tag`,
          },
        ]
      : scopeOptions;

  const pickerPage =
    scopePickerTarget !== null
      ? {
          title: gt`Memory scope`,
          onBack: () => setScopePickerTarget(null),
          children: (
            <ScrollView
              nestedScrollEnabled
              className="flex-1"
              contentInsetAdjustmentBehavior="automatic"
              contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32 }}
            >
              {pickerScopeOptions.map((option) => {
                const selected = activePickerScope === option.value;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      if (scopePickerTarget === "edit") {
                        setEditScopeValue(option.value);
                      } else {
                        setNewScopeValue(option.value);
                      }
                      setScopePickerTarget(null);
                    }}
                    className={
                      selected
                        ? "mb-1.5 rounded-xl bg-foreground/10 px-3 py-2.5"
                        : "mb-1.5 rounded-xl px-3 py-2.5"
                    }
                  >
                    <Text
                      className={
                        selected
                          ? "text-sm font-t3-semibold text-foreground"
                          : "text-sm text-foreground"
                      }
                    >
                      {option.label}
                    </Text>
                    {option.subtitle !== undefined ? (
                      <Text className="text-xs text-foreground-muted">{option.subtitle}</Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          ),
        }
      : kindPickerTarget !== null
        ? {
            title: gt`Memory kind`,
            onBack: () => setKindPickerTarget(null),
            children: (
              <ScrollView
                nestedScrollEnabled
                className="flex-1"
                contentInsetAdjustmentBehavior="automatic"
                contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32 }}
              >
                {BOT_MEMORY_KINDS.map((kind) => {
                  const selected = activePickerKind === kind;
                  return (
                    <Pressable
                      key={kind}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        if (kindPickerTarget === "edit") {
                          setEditKind(kind);
                        } else {
                          setNewKind(kind);
                        }
                        setKindPickerTarget(null);
                      }}
                      className={
                        selected
                          ? "mb-1.5 rounded-xl bg-foreground/10 px-3 py-2.5"
                          : "mb-1.5 rounded-xl px-3 py-2.5"
                      }
                    >
                      <Text
                        className={
                          selected
                            ? "text-sm font-t3-semibold text-foreground"
                            : "text-sm text-foreground"
                        }
                      >
                        {kindLabel(kind)}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ),
          }
        : undefined;

  return (
    <Sheet title={gt`Memory & instructions`} onClose={props.onClose} expanded page={pickerPage}>
      <KeyboardSheetBody
        toolbar={
          <>
            <Button
              label={gt`Close`}
              size="inline"
              tone="secondary"
              disabled={saving}
              onPress={props.onClose}
            />
            <Button
              label={gt`Save`}
              size="inline"
              tone="primary"
              loading={saving}
              disabled={
                saving ||
                (!memoryDirty && !instructionsDirty) ||
                (memoryDirty && !canUpdateMemory) ||
                (instructionsDirty && !canUpdateInstructions)
              }
              onPress={() => void save()}
            />
          </>
        }
      >
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingTop: 4, paddingBottom: 24, gap: 20 }}
        >
          {hasStructured ? (
            <View className="gap-3">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-t3-semibold text-foreground">
                  {gt`Scoped memories`}
                </Text>
                {canMutateMemory &&
                (structuredData.totalActive > 0 || structuredItems.length > 0) ? (
                  <Button
                    label={gt`Consolidate`}
                    size="inline"
                    tone="text"
                    loading={dreaming}
                    disabled={dreaming || saving}
                    onPress={() => void runDream()}
                  />
                ) : null}
              </View>

              {structuredData.totalActive > 0 ||
              structuredItems.length > 0 ||
              searchQuery.length > 0 ? (
                <AppTextInput
                  accessibilityLabel={gt`Search memories`}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  maxLength={200}
                  placeholder={gt`Search memories…`}
                  className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
                />
              ) : null}

              <View className="flex-row flex-wrap gap-1.5">
                {scopeFilters.map((filter) => {
                  const active = scopeFilter === filter.id;
                  return (
                    <Pressable
                      key={filter.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setScopeFilter(filter.id)}
                      className={
                        active
                          ? "rounded-lg bg-foreground/12 px-2.5 py-1"
                          : "rounded-lg px-2.5 py-1"
                      }
                    >
                      <Text
                        className={
                          active
                            ? "text-xs font-t3-medium text-foreground"
                            : "text-xs text-foreground-muted"
                        }
                      >
                        {filter.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {dreamResult !== null ? (
                <View className="gap-1.5 border-y border-border/60 py-2">
                  <View className="flex-row items-center justify-between gap-2">
                    <Text className="flex-1 text-xs text-foreground-muted">
                      {dreamResult.mergedCount +
                        dreamResult.promotedCount +
                        dreamResult.archivedCount >
                      0
                        ? gt`Merged ${{ merged: dreamResult.mergedCount }}, promoted ${{ promoted: dreamResult.promotedCount }}, archived ${{ archived: dreamResult.archivedCount }}.`
                        : gt`Memories are already clean.`}
                    </Text>
                    <Button
                      label={gt`Dismiss`}
                      size="inline"
                      tone="text"
                      onPress={() => setDreamResult(null)}
                    />
                  </View>
                  {dreamResult.suggestedSkills.length > 0 ? (
                    <View className="gap-1 pt-1">
                      <Text className="text-xs font-t3-medium text-foreground">
                        {gt`Suggested skills (${{ count: dreamResult.suggestedSkills.length }})`}
                      </Text>
                      {(() => {
                        const seen = new Map<string, number>();
                        return dreamResult.suggestedSkills.map((skill) => {
                          const baseKey = `${skill.title}\0${skill.sourceMemoryIds.join(",")}\0${skill.summary}`;
                          const count = (seen.get(baseKey) ?? 0) + 1;
                          seen.set(baseKey, count);
                          return (
                            <View key={`${baseKey}#${count}`} className="gap-0.5">
                              <Text className="text-xs font-t3-medium text-foreground">
                                {skill.title}
                              </Text>
                              <Text className="text-xs text-foreground-muted">{skill.summary}</Text>
                            </View>
                          );
                        });
                      })()}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {showEmbeddingStatus ? (
                <View className="flex-row items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface px-2.5 py-1.5">
                  <Text className="flex-1 text-xs text-foreground-muted">
                    {embeddingStatus.state === "downloading"
                      ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Downloading…`
                      : embeddingStatus.state === "indexing"
                        ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Indexing…`
                        : embeddingStatus.state === "ready"
                          ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Ready`
                          : embeddingStatus.state === "error"
                            ? embeddingStatus.lastError
                              ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error: ${{ error: embeddingStatus.lastError }}`
                              : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error`
                            : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
                  </Text>
                  <Button
                    label={gt`Reindex`}
                    size="inline"
                    tone="text"
                    loading={reindexing}
                    disabled={
                      reindexing ||
                      !canMutateMemory ||
                      embeddingStatus.state === "downloading" ||
                      embeddingStatus.state === "indexing"
                    }
                    onPress={() => void runReindex()}
                  />
                </View>
              ) : null}

              {canMutateMemory ? (
                <View className="gap-2">
                  <AppTextInput
                    accessibilityLabel={gt`New memory note`}
                    value={newSummary}
                    onChangeText={setNewSummary}
                    editable={!saving}
                    maxLength={BOT_MEMORY_SUMMARY_MAX_CHARS}
                    placeholder={gt`Remember a preference, convention, or constraint…`}
                    className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
                  />
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="flex-row flex-wrap gap-1.5">
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Memory scope`}
                        onPress={() => setScopePickerTarget("new")}
                        className="rounded-lg border border-border px-2.5 py-1"
                      >
                        <Text className="text-xs text-foreground-muted">
                          {resolveScopeOptionLabel(newScopeValue)}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Memory kind`}
                        onPress={() => setKindPickerTarget("new")}
                        className="rounded-lg border border-border px-2.5 py-1"
                      >
                        <Text className="text-xs text-foreground-muted">{kindLabel(newKind)}</Text>
                      </Pressable>
                    </View>
                    <Button
                      label={gt({ context: "verb, add a memory note" })`Add`}
                      size="inline"
                      tone="secondary"
                      disabled={saving || newSummary.trim().length === 0}
                      onPress={() => void addStructuredMemory()}
                    />
                  </View>
                </View>
              ) : null}

              {(() => {
                const inlineEditorCard =
                  editingOriginal !== null ? (
                    <View className="gap-2 rounded-xl border border-border p-3">
                      <AppTextInput
                        accessibilityLabel={gt`Edit memory summary`}
                        value={editSummary}
                        onChangeText={setEditSummary}
                        editable={!saving}
                        maxLength={BOT_MEMORY_SUMMARY_MAX_CHARS}
                        className="rounded-lg border border-border px-2.5 py-1.5 text-sm text-foreground"
                      />
                      <AppTextInput
                        accessibilityLabel={gt`Edit memory detail`}
                        value={editDetail}
                        onChangeText={setEditDetail}
                        editable={!saving}
                        multiline
                        numberOfLines={2}
                        maxLength={BOT_MEMORY_DETAIL_MAX_CHARS}
                        placeholder={gt`Optional details or search keywords…`}
                        className="rounded-lg border border-border px-2.5 py-1.5 text-xs text-foreground"
                      />
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="flex-row flex-wrap gap-1.5">
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => setScopePickerTarget("edit")}
                            className="rounded-lg border border-border px-2.5 py-1"
                          >
                            <Text className="text-xs text-foreground-muted">
                              {resolveScopeOptionLabel(editScopeValue)}
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => setKindPickerTarget("edit")}
                            className="rounded-lg border border-border px-2.5 py-1"
                          >
                            <Text className="text-xs text-foreground-muted">
                              {kindLabel(editKind)}
                            </Text>
                          </Pressable>
                        </View>
                        <View className="flex-row items-center gap-2">
                          <Button
                            label={gt`Cancel`}
                            size="inline"
                            tone="text"
                            disabled={saving}
                            onPress={() => setEditingOriginal(null)}
                          />
                          <Button
                            label={gt`Save`}
                            size="inline"
                            tone="primary"
                            disabled={saving || editSummary.trim().length === 0}
                            onPress={() => void saveEditingItem()}
                          />
                        </View>
                      </View>
                    </View>
                  ) : null;
                const showDetachedEditor =
                  inlineEditorCard !== null &&
                  (!isEditingVisibleInList ||
                    structuredQueryError !== null ||
                    structuredQueryPending);

                return (
                  <View className="gap-2">
                    {showDetachedEditor ? inlineEditorCard : null}
                    {structuredQueryError !== null ? (
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="flex-1 text-xs text-danger-foreground">
                          {structuredQueryError.trim() === ""
                            ? gt`Could not load memory.`
                            : structuredQueryError}
                        </Text>
                        <Button
                          label={gt`Retry`}
                          size="inline"
                          tone="text"
                          onPress={() => structuredQuery.refresh()}
                        />
                      </View>
                    ) : structuredQueryPending ? (
                      <View className="items-center py-3">
                        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
                      </View>
                    ) : visibleItems.length > 0 ? (
                      <>
                        {visibleItems.map((item) =>
                          editingItemId === item.id && inlineEditorCard !== null ? (
                            <View key={item.id}>{inlineEditorCard}</View>
                          ) : (
                            <View
                              key={item.id}
                              className="gap-1.5 border-b border-border/60 pb-2.5"
                            >
                              <Text
                                className={
                                  item.status === "paused"
                                    ? "text-sm text-foreground-muted line-through"
                                    : "text-sm text-foreground"
                                }
                              >
                                {item.summary}
                              </Text>
                              {item.detail.trim().length > 0 ? (
                                <Text numberOfLines={1} className="text-xs text-foreground-muted">
                                  {item.detail}
                                </Text>
                              ) : null}
                              <View className="flex-row items-center justify-between gap-2">
                                <Text className="flex-1 text-xs text-foreground-muted">
                                  {formatScopeBadge(item)}
                                  {" · "}
                                  {kindLabel(item.kind)}
                                  {item.pinned ? ` · ${gt`Pinned`}` : ""}
                                  {item.status === "paused" ? ` · ${gt`Paused`}` : ""}
                                </Text>
                                {canMutateMemory ? (
                                  <View className="flex-row items-center gap-3">
                                    <Pressable
                                      accessibilityRole="button"
                                      disabled={saving || editingItemId !== null}
                                      onPress={() => startEditingItem(item)}
                                    >
                                      <Text className="text-xs text-foreground-muted">{gt`Edit`}</Text>
                                    </Pressable>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() => void togglePin(item)}
                                    >
                                      <Text className="text-xs text-foreground-muted">
                                        {item.pinned ? gt`Unpin` : gt`Pin`}
                                      </Text>
                                    </Pressable>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() => void togglePause(item)}
                                    >
                                      <Text className="text-xs text-foreground-muted">
                                        {item.status === "paused" ? gt`Resume` : gt`Pause`}
                                      </Text>
                                    </Pressable>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() => void deleteItem(item)}
                                    >
                                      <Text className="text-xs text-danger-foreground">{gt`Delete`}</Text>
                                    </Pressable>
                                  </View>
                                ) : null}
                              </View>
                            </View>
                          ),
                        )}
                        {hiddenItemCount > 0 || expanded ? (
                          <View className="flex-row justify-start">
                            <Button
                              label={
                                expanded
                                  ? gt`Show less`
                                  : gt`Show ${{ count: hiddenItemCount }} more`
                              }
                              size="inline"
                              tone="text"
                              onPress={() => setExpanded((value) => !value)}
                            />
                          </View>
                        ) : null}
                      </>
                    ) : searchQuery.trim().length > 0 ? (
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="text-xs text-foreground-muted">{gt`No matching memories.`}</Text>
                        <Button
                          label={gt`Clear search`}
                          size="inline"
                          tone="text"
                          onPress={() => setSearchQuery("")}
                        />
                      </View>
                    ) : (
                      <Text className="text-xs text-foreground-muted">{gt`No memory notes yet.`}</Text>
                    )}
                  </View>
                );
              })()}
            </View>
          ) : null}

          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Durable notes the assistant keeps across conversations.`}
            </Text>
            {memoryQuery.error !== null ? (
              <Text className="text-xs text-danger-foreground">{memoryQuery.error}</Text>
            ) : null}
            {memory === null && memoryQuery.isPending ? (
              <View className="items-center py-4">
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              </View>
            ) : (
              <AppTextInput
                accessibilityLabel={gt`Bot memory`}
                value={memoryText}
                onChangeText={setMemoryDraft}
                editable={canUpdateMemory && !saving}
                multiline
                numberOfLines={8}
                textAlignVertical="top"
                className="min-h-40 rounded-xl border border-border px-3 py-2.5 font-mono text-sm text-foreground"
              />
            )}
            {memoryQuery.error !== null || (memory === null && memoryQuery.isPending) ? null : (
              <View className="flex-row justify-end">
                <Button
                  label={gt`Reload memory`}
                  size="inline"
                  tone="text"
                  loading={memoryQuery.isPending}
                  onPress={memoryQuery.refresh}
                />
              </View>
            )}
          </View>
          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt`Custom instructions`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Standing guidance synced into the assistant's AGENTS.md.`}
            </Text>
            <AppTextInput
              accessibilityLabel={gt`Custom instructions`}
              value={instructionsText}
              onChangeText={setInstructionsDraft}
              editable={canUpdateInstructions && !saving}
              multiline
              numberOfLines={5}
              textAlignVertical="top"
              placeholder={gt`Add personality, preferences, or standing instructions…`}
              className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-sm text-foreground"
            />
          </View>
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
