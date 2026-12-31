import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveRepositoryDisplayName } from "@t3tools/client-runtime/state/project-grouping";
import {
  compareRepositoryUsageStats,
  derivePickerRepositories,
  deriveTagBoundRepositories,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  IsoDateTime,
  resolveEnvironmentMachineKind,
  resolveTagDraftScopeDefault,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
  type TagIconName,
  type TagId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useRepositoryUsage } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { tagEnvironment, useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { describeLastSelection } from "../tags/describeLastSelection";
import { TagGlyph, tagColorBadgeBackgroundClassName } from "../tags/TagGlyph";
import { TagEditorSheet } from "../tags/TagEditorSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

function RepositoryTagBindingSheet(props: {
  readonly repositoryKey: string;
  readonly displayName: string;
  readonly allTags: ReadonlyArray<TagEntity>;
  readonly initialTagIds: ReadonlyArray<TagId>;
  readonly onClose: () => void;
  readonly onSave: (tagIds: ReadonlyArray<TagId>) => Promise<boolean>;
}) {
  const gt = useGT();
  const [selectedIds, setSelectedIds] = useState<ReadonlyArray<TagId>>(() => props.initialTagIds);
  const [saving, setSaving] = useState(false);
  const selectedSet = new Set(selectedIds);

  const toggle = (tagId: TagId) => {
    if (saving) return;
    setSelectedIds((current) =>
      current.includes(tagId) ? current.filter((id) => id !== tagId) : [...current, tagId],
    );
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    const ok = await props.onSave(selectedIds);
    setSaving(false);
    if (ok) props.onClose();
  };

  return (
    <Sheet
      title={gt`Tags for ${{ repository: props.displayName }}`}
      onClose={props.onClose}
      dismissDisabled={saving}
      halfHeight
    >
      <View className="flex-1 gap-3 px-5 pb-6 pt-2">
        <SheetScrollView className="max-h-[340px]" contentContainerClassName="gap-1">
          {props.allTags.length === 0 ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {gt`Create a tag first to bind this repository.`}
            </Text>
          ) : (
            props.allTags.map((tag) => {
              const checked = selectedSet.has(tag.id);
              return (
                <Pressable
                  key={tag.id}
                  accessibilityRole="checkbox"
                  accessibilityLabel={tag.name}
                  accessibilityState={{ checked, disabled: saving }}
                  disabled={saving}
                  onPress={() => toggle(tag.id)}
                  className={cn(
                    "min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-2.5",
                    checked ? "bg-subtle" : "active:bg-subtle",
                  )}
                >
                  <TagGlyph
                    icon={tag.icon}
                    color={tag.color}
                    size={15}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                    {tag.name}
                  </Text>
                  <View
                    className={cn(
                      "size-5 items-center justify-center rounded-md border",
                      checked ? "border-primary bg-primary" : "border-foreground-muted",
                    )}
                  >
                    {checked ? (
                      <SymbolView
                        name="checkmark"
                        size={12}
                        tintColorClassName="accent-primary-foreground"
                        type="monochrome"
                        weight="bold"
                      />
                    ) : null}
                  </View>
                </Pressable>
              );
            })
          )}
        </SheetScrollView>
        <View className="flex-row gap-2">
          <View>
            <Button
              label={gt`Clear`}
              disabled={saving || selectedIds.length === 0}
              onPress={() => setSelectedIds([])}
            />
          </View>
          <View className="flex-1">
            <Button
              label={gt`Save`}
              tone="primary"
              fullWidth
              loading={saving}
              disabled={saving}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      </View>
    </Sheet>
  );
}

export function SettingsTagsAndRepositoriesRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const projects = useProjects();
  const repositoryUsage = useRepositoryUsage();
  const environmentLabelsById = useSavedEnvironmentLabels();
  const tagRegistry = useMergedTagRegistry();

  const createTag = useAtomCommand(tagEnvironment.createTag, { reportFailure: false });
  const updateTag = useAtomCommand(tagEnvironment.updateTag, { reportFailure: false });
  const deleteTag = useAtomCommand(tagEnvironment.deleteTag, { reportFailure: false });
  const reorderTags = useAtomCommand(tagEnvironment.reorderTags, { reportFailure: false });
  const setRepositoryTags = useAtomCommand(tagEnvironment.setRepositoryTagsFanout, {
    reportFailure: false,
  });

  const [creatingTag, setCreatingTag] = useState(false);
  const [editingTag, setEditingTag] = useState<TagEntity | null>(null);
  const [bindingRepo, setBindingRepo] = useState<{
    readonly repositoryKey: string;
    readonly displayName: string;
    readonly tagIds: ReadonlyArray<TagId>;
  } | null>(null);

  const repositories = useMemo(() => {
    const entries = derivePickerRepositories({
      projects,
      tagRegistry,
      environmentLabelsById,
      environmentScope: "all",
      showAllRepositories: true,
      repositoryUsage,
      resolveMessage: m,
    });
    // Deduplicate same-machine multi-clones because tag bindings are keyed by repositoryKey.
    const byRepoKey = new Map<
      string,
      {
        readonly repositoryKey: string;
        readonly displayName: string;
        readonly tagIds: ReadonlyArray<TagId>;
        readonly envNames: Set<string>;
      }
    >();
    for (const entry of entries) {
      let existing = byRepoKey.get(entry.repositoryKey);
      if (!existing) {
        existing = {
          repositoryKey: entry.repositoryKey,
          displayName: entry.displayName,
          tagIds: entry.tagIds,
          envNames: new Set<string>(),
        };
        byRepoKey.set(entry.repositoryKey, existing);
      }
      for (const envId of entry.availableEnvironmentIds) {
        existing.envNames.add(environmentLabelsById.get(envId) ?? envId);
      }
    }
    return Array.from(byRepoKey.values())
      .map((repo) => ({
        ...repo,
        envLabel: Array.from(repo.envNames).sort().join(", "),
      }))
      .sort(
        (left, right) =>
          compareRepositoryUsageStats(
            repositoryUsage.byRepositoryKey.get(left.repositoryKey),
            repositoryUsage.byRepositoryKey.get(right.repositoryKey),
          ) ||
          left.displayName.toLowerCase().localeCompare(right.displayName.toLowerCase()) ||
          left.repositoryKey.localeCompare(right.repositoryKey),
      );
  }, [environmentLabelsById, m, projects, repositoryUsage, tagRegistry]);

  const reportCommandError = (title: string, cause: unknown) => {
    Dialog.alert(title, errorDisplayMessage(cause, m) ?? gt`Something went wrong.`);
  };

  const editorEnvironments = useMemo(
    () =>
      Array.from(environmentLabelsById.entries(), ([environmentId, label]) => ({
        environmentId,
        label,
        machineKind: resolveEnvironmentMachineKind(
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        ),
      })),
    [environmentLabelsById],
  );

  const repoDisplayNameByKey = useMemo(
    () => new Map(repositories.map((repo) => [repo.repositoryKey, repo.displayName] as const)),
    [repositories],
  );

  const describeDraftScopeDefaults = (tag: TagEntity): ReadonlyArray<string> => {
    const config = resolveTagDraftScopeDefault(tag);
    const parts: string[] = [];
    if (config.mode === "ask") parts.push(gt`Default: Always ask`);
    if (config.mode === "scratch") parts.push(gt`Default: No repository`);
    if (config.rememberLastSelection) {
      parts.push(
        gt`Remember last selection`,
        describeLastSelection(
          gt,
          config.mode,
          config.lastSelection,
          (id) => environmentLabelsById.get(id),
          (key) => repoDisplayNameByKey.get(key),
        ),
      );
      return parts;
    }
    const preferredEnvId = config.preferredEnvironmentId;
    if (preferredEnvId) {
      parts.unshift(
        gt`Server: ${{ environment: environmentLabelsById.get(preferredEnvId) ?? preferredEnvId }}`,
      );
    }
    const preferredRepoKeys = config.mode === "scratch" ? [] : (config.repositoryKeys ?? []);
    if (preferredRepoKeys.length === 1) {
      const key = preferredRepoKeys[0]!;
      const name = repoDisplayNameByKey.get(key) ?? resolveRepositoryDisplayName(key, []);
      parts.push(gt`Default: ${{ repository: name }}`);
    } else if (preferredRepoKeys.length > 1) {
      parts.push(gt`Default: ${{ count: preferredRepoKeys.length }} repositories`);
    }
    return parts;
  };

  const handleCreateTag = async (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly icon: TagIconName | null;
    readonly draftScopeDefault: TagDraftScopeDefault | null;
  }): Promise<boolean> => {
    const result = await createTag({
      name: input.name,
      color: input.color,
      icon: input.icon,
      sortOrder: tagRegistry.tags.length,
      draftScopeDefault: input.draftScopeDefault,
    });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      reportCommandError(gt`Could not create tag`, squashAtomCommandFailure(result));
    }
    return false;
  };

  const handleUpdateTag = async (
    tag: TagEntity,
    input: {
      readonly name?: string;
      readonly color?: ProjectIconColor;
      readonly icon?: TagIconName | null;
      readonly pinnedAt?: string | null;
      readonly draftScopeDefault?: TagDraftScopeDefault | null;
    },
  ): Promise<boolean> => {
    const result = await updateTag({
      id: tag.id,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.color === undefined ? {} : { color: input.color }),
      ...(input.icon === undefined ? {} : { icon: input.icon }),
      ...(input.pinnedAt === undefined
        ? {}
        : { pinnedAt: input.pinnedAt === null ? null : IsoDateTime.make(input.pinnedAt) }),
      ...(input.draftScopeDefault === undefined
        ? {}
        : { draftScopeDefault: input.draftScopeDefault }),
    });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      reportCommandError(gt`Could not update tag`, squashAtomCommandFailure(result));
    }
    return false;
  };

  const handleMoveTag = async (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= tagRegistry.tags.length) return;
    const ordered = [...tagRegistry.tags];
    const [moved] = ordered.splice(index, 1);
    if (!moved) return;
    ordered.splice(targetIndex, 0, moved);
    const result = await reorderTags({
      orderedTagIds: ordered.map((tag) => tag.id),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportCommandError(gt`Could not reorder tags`, squashAtomCommandFailure(result));
    }
  };

  const handleDeleteTag = (tag: TagEntity) => {
    const boundRepoCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
    Dialog.confirm({
      title: gt`Delete tag “${{ name: tag.name }}”?`,
      message:
        boundRepoCount > 0
          ? gt`This will unbind ${{ count: boundRepoCount }} repositories. Threads and code will not be deleted.`
          : gt`Threads and code will not be deleted.`,
      confirmText: gt`Delete`,
      cancelText: gt`Cancel`,
      destructive: true,
      onConfirm: () => {
        void deleteTag({ id: tag.id }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            reportCommandError(gt`Could not delete tag`, squashAtomCommandFailure(result));
          }
        });
      },
    });
  };

  return (
    <SettingsScreen
      title={gt`Tags & Repositories`}
      actions={[
        {
          accessibilityLabel: gt`New tag`,
          icon: "plus",
          onPress: () => setCreatingTag(true),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Tags`}>
          {tagRegistry.tags.length === 0 ? (
            <View className="items-center gap-3 px-4 py-6">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No tags yet. Group repositories across machines by business domain.`}
              </Text>
              <Button
                label={gt`New tag`}
                tone="primary"
                size="compact"
                onPress={() => setCreatingTag(true)}
              />
            </View>
          ) : (
            tagRegistry.tags.map((tag, index) => {
              const boundCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
              const isPinned = tag.pinnedAt !== null;
              const defaultSummaries = describeDraftScopeDefaults(tag);
              const subtitle = [
                gt`${{ count: boundCount }} repositories`,
                ...defaultSummaries,
              ].join(" · ");
              return (
                <View
                  key={tag.id}
                  className={cn(
                    "flex-row items-center gap-2.5 px-4 py-3",
                    index > 0 && "border-t border-border-subtle",
                  )}
                >
                  <View
                    className={cn(
                      "size-7 shrink-0 items-center justify-center rounded-lg",
                      tagColorBadgeBackgroundClassName(tag.color),
                    )}
                  >
                    <TagGlyph
                      icon={tag.icon}
                      color={tag.color}
                      size={15}
                      tintColorClassName="accent-icon-muted"
                    />
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Edit tag ${{ name: tag.name }}`}
                    onPress={() => setEditingTag(tag)}
                    className="min-w-0 flex-1"
                  >
                    <View className="flex-row items-center gap-1.5">
                      <Text
                        className="min-w-0 shrink text-base font-t3-medium text-foreground"
                        numberOfLines={1}
                      >
                        {tag.name}
                      </Text>
                      {isPinned ? (
                        <SymbolView
                          name="pin"
                          size={12}
                          tintColorClassName="accent-icon-muted"
                          type="monochrome"
                        />
                      ) : null}
                    </View>
                    <Text
                      className="text-xs text-foreground-muted"
                      numberOfLines={tag.draftScopeDefault?.rememberLastSelection ? 3 : 1}
                    >
                      {subtitle}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isPinned ? gt`Unpin tag` : gt`Pin tag`}
                    onPress={() =>
                      void handleUpdateTag(tag, {
                        pinnedAt: isPinned ? null : new Date().toISOString(),
                      })
                    }
                    className="size-8 items-center justify-center rounded-lg active:bg-subtle"
                  >
                    <SymbolView
                      name={isPinned ? "pin.slash" : "pin"}
                      size={15}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Move up`}
                    disabled={index === 0}
                    onPress={() => void handleMoveTag(index, -1)}
                    className={cn(
                      "size-8 items-center justify-center rounded-lg active:bg-subtle",
                      index === 0 && "opacity-30",
                    )}
                  >
                    <SymbolView
                      name="arrow.up"
                      size={14}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Move down`}
                    disabled={index === tagRegistry.tags.length - 1}
                    onPress={() => void handleMoveTag(index, 1)}
                    className={cn(
                      "size-8 items-center justify-center rounded-lg active:bg-subtle",
                      index === tagRegistry.tags.length - 1 && "opacity-30",
                    )}
                  >
                    <SymbolView
                      name="arrow.down"
                      size={14}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Delete tag`}
                    onPress={() => handleDeleteTag(tag)}
                    className="size-8 items-center justify-center rounded-lg active:bg-subtle"
                  >
                    <SymbolView
                      name="trash"
                      size={15}
                      tintColorClassName="accent-danger-foreground"
                      type="monochrome"
                    />
                  </Pressable>
                </View>
              );
            })
          )}
        </SettingsSection>

        <SettingsSection title={gt`Repositories`}>
          {repositories.length === 0 ? (
            <View className="px-4 py-6">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No single repositories found.`}
              </Text>
            </View>
          ) : (
            repositories.map((repo, index) => {
              const boundTags = repo.tagIds
                .map((id) => tagRegistry.activeTagsById.get(id))
                .filter((tag): tag is TagEntity => tag !== undefined);
              return (
                <Pressable
                  key={repo.repositoryKey}
                  accessibilityRole="button"
                  accessibilityLabel={gt`Bind tags for ${{ repository: repo.displayName }}`}
                  onPress={() =>
                    setBindingRepo({
                      repositoryKey: repo.repositoryKey,
                      displayName: repo.displayName,
                      tagIds: repo.tagIds,
                    })
                  }
                  className={cn(
                    "gap-1.5 px-4 py-3 active:bg-subtle",
                    index > 0 && "border-t border-border-subtle",
                  )}
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <Text
                      className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {repo.displayName}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  </View>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {repo.envLabel}
                  </Text>
                  <View className="flex-row flex-wrap gap-1.5 pt-0.5">
                    {boundTags.length === 0 ? (
                      <Text className="text-xs text-foreground-tertiary">{gt`Untagged`}</Text>
                    ) : (
                      boundTags.map((tag) => (
                        <View
                          key={tag.id}
                          className="flex-row items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5"
                        >
                          <TagGlyph
                            icon={tag.icon}
                            color={tag.color}
                            size={11}
                            tintColorClassName="accent-foreground-muted"
                          />
                          <Text className="text-xs text-foreground">{tag.name}</Text>
                        </View>
                      ))
                    )}
                  </View>
                </Pressable>
              );
            })
          )}
        </SettingsSection>
      </ScrollView>

      {creatingTag ? (
        <TagEditorSheet
          mode="create"
          existingTags={tagRegistry.allTags}
          environments={editorEnvironments}
          environmentLabelsById={environmentLabelsById}
          onClose={() => setCreatingTag(false)}
          onSubmit={handleCreateTag}
        />
      ) : null}
      {editingTag !== null ? (
        <TagEditorSheet
          mode="edit"
          initialTag={editingTag}
          existingTags={tagRegistry.allTags}
          boundRepositories={deriveTagBoundRepositories({
            tagId: editingTag.id,
            projects,
            tagRegistry,
            environmentLabelsById,
            repositoryUsage,
          })}
          environments={editorEnvironments}
          environmentLabelsById={environmentLabelsById}
          onClose={() => setEditingTag(null)}
          onSubmit={(input) => handleUpdateTag(editingTag, input)}
        />
      ) : null}
      {bindingRepo !== null ? (
        <RepositoryTagBindingSheet
          repositoryKey={bindingRepo.repositoryKey}
          displayName={bindingRepo.displayName}
          allTags={tagRegistry.tags}
          initialTagIds={bindingRepo.tagIds}
          onClose={() => setBindingRepo(null)}
          onSave={async (nextTagIds) => {
            const result = await setRepositoryTags({
              repositoryKey: bindingRepo.repositoryKey,
              tagIds: [...nextTagIds],
            });
            if (result._tag === "Success") return true;
            if (!isAtomCommandInterrupted(result)) {
              reportCommandError(
                gt`Could not update repository tags`,
                squashAtomCommandFailure(result),
              );
            }
            return false;
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}
