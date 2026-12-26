import { resolveRepositoryDisplayName } from "@t3tools/client-runtime/state/project-grouping";
import {
  deriveTagBoundRepositories,
  isMultiRootProject,
  isScratchLikeProject,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  resolveTagDraftScopeDefault,
  type EnvironmentId,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
  type TagId,
} from "@t3tools/contracts";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  FolderIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { filterNonBotProjects } from "../../lib/bot";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { projectIconSwatchClassName } from "../../projectIconColors";
import { useEnvironments } from "../../state/environments";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  nextDefaultTagColor,
  resolveProjectRepositoryKey,
  useMergedTagRegistry,
  useTagActions,
} from "../../state/tags";
import { TagEditDialog } from "../ScratchThreadTagDialog";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

interface SingleRepoRow {
  readonly repositoryKey: string;
  readonly displayName: string;
  readonly environmentLabels: ReadonlyArray<string>;
}

export interface TagsAndRepositoriesSettingsProps {
  readonly tagRegistry?: MergedTagRegistry;
  readonly actions?: ReturnType<typeof useTagActions>;
  readonly projects?: ReadonlyArray<EnvironmentProject>;
  readonly environments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly confirmDelete?: (message: string) => Promise<boolean>;
}

export function TagsAndRepositoriesSettings(props: TagsAndRepositoriesSettingsProps = {}) {
  const gt = useGT();
  const m = useMessages();
  const contextTagRegistry = useMergedTagRegistry();
  const contextActions = useTagActions();
  const contextProjects = useProjects();
  const contextThreads = useQuietThreadShells();
  const contextServerConfigs = useServerConfigs();
  const contextEnvironments = useEnvironments().environments;

  const tagRegistry = props.tagRegistry ?? contextTagRegistry;
  const { createTag, updateTag, deleteTag, setRepositoryTags, reorderTags } =
    props.actions ?? contextActions;
  const projects =
    props.projects ?? filterNonBotProjects(contextProjects, contextThreads, contextServerConfigs);
  const environments = props.environments ?? contextEnvironments;

  const [dialogState, setDialogState] = useState<{
    readonly open: boolean;
    readonly tag: TagEntity | null;
  }>({ open: false, tag: null });
  const [saving, setSaving] = useState(false);

  const envLabelById = new Map<EnvironmentId, string>(
    environments.map((env) => [env.environmentId, env.label]),
  );

  // Deduplicate single repositories by `repositoryKey`, hiding all multi-root combined projects.
  const repoRowsMap = new Map<
    string,
    { members: Array<(typeof projects)[number]>; envIds: Set<EnvironmentId> }
  >();
  for (const project of projects) {
    if (isScratchLikeProject(project) || project.archivedAt != null || isMultiRootProject(project))
      continue;
    const repositoryKey = resolveProjectRepositoryKey(project);
    if (repositoryKey === null) continue;
    const existing = repoRowsMap.get(repositoryKey);
    if (existing) {
      existing.members.push(project);
      existing.envIds.add(project.environmentId);
    } else {
      repoRowsMap.set(repositoryKey, {
        members: [project],
        envIds: new Set([project.environmentId]),
      });
    }
  }
  const singleRepos: SingleRepoRow[] = [...repoRowsMap.entries()]
    .map(([repositoryKey, info]) => ({
      repositoryKey,
      displayName: resolveRepositoryDisplayName(repositoryKey, info.members),
      environmentLabels: [...info.envIds].map((id) => envLabelById.get(id) ?? id),
    }))
    .sort((left, right) => left.displayName.localeCompare(right.displayName));

  const showError = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      }),
    );
  };

  const repoDisplayNameByKey = new Map<string, string>(
    singleRepos.map((repo) => [repo.repositoryKey, repo.displayName]),
  );

  const describeDraftScopeDefault = (tag: TagEntity): string | null => {
    const config = resolveTagDraftScopeDefault(tag);
    switch (config.mode) {
      case "auto":
        return null;
      case "ask":
        return gt`Default: Always ask`;
      case "scratch":
        return gt`Default: No repository`;
      case "repositories":
        if (config.repositoryKeys.length === 1) {
          const key = config.repositoryKeys[0]!;
          const name = repoDisplayNameByKey.get(key) ?? resolveRepositoryDisplayName(key, []);
          return gt`Default: ${{ repository: name }}`;
        }
        return gt`Default: ${{ count: config.repositoryKeys.length }} repositories`;
    }
  };

  const handleSaveTag = async (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly draftScopeDefault: TagDraftScopeDefault | null;
  }) => {
    setSaving(true);
    const editing = dialogState.tag;
    if (editing) {
      const result = await updateTag({
        id: editing.id,
        name: input.name,
        color: input.color,
        draftScopeDefault: input.draftScopeDefault,
      });
      setSaving(false);
      if (result._tag === "Success") {
        setDialogState({ open: false, tag: null });
      } else if (!isAtomCommandInterrupted(result)) {
        showError(gt`Failed to update tag`, squashAtomCommandFailure(result));
      }
      return;
    }
    const maxSort = tagRegistry.tags.reduce((max, tag) => Math.max(max, tag.sortOrder), -1);
    const result = await createTag({
      name: input.name,
      color: input.color,
      sortOrder: maxSort + 1,
      draftScopeDefault: input.draftScopeDefault,
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDialogState({ open: false, tag: null });
    } else if (!isAtomCommandInterrupted(result)) {
      showError(gt`Failed to create tag`, squashAtomCommandFailure(result));
    }
  };

  const handleTogglePin = async (tag: TagEntity) => {
    const result = await updateTag({
      id: tag.id,
      pinnedAt: tag.pinnedAt ? null : new Date().toISOString(),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      showError(gt`Failed to update tag`, squashAtomCommandFailure(result));
    }
  };

  const handleMoveTag = async (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= tagRegistry.tags.length) return;
    const orderedIds = tagRegistry.tags.map((tag) => tag.id);
    const [moved] = orderedIds.splice(index, 1);
    if (!moved) return;
    orderedIds.splice(targetIndex, 0, moved);
    const result = await reorderTags({ orderedTagIds: orderedIds });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      showError(gt`Failed to reorder tags`, squashAtomCommandFailure(result));
    }
  };

  const handleDeleteTag = async (tag: TagEntity) => {
    const boundRepoCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
    const message =
      boundRepoCount > 0
        ? gt`Delete #${{ name: tag.name }}? This will unbind ${{ count: boundRepoCount }} repositories. Threads and code will not be deleted.`
        : gt`Delete #${{ name: tag.name }}? Threads and code will not be deleted.`;
    if (props.confirmDelete) {
      const confirmed = await props.confirmDelete(message);
      if (!confirmed) return;
    } else {
      const api = readLocalApi() ?? ensureLocalApi();
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(message, { variant: "destructive" }),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    const result = await deleteTag({ id: tag.id });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      showError(gt`Failed to delete tag`, squashAtomCommandFailure(result));
    }
  };

  const handleToggleRepoTag = async (repositoryKey: string, tagId: TagId) => {
    const currentIds = tagRegistry.tagIdsByRepositoryKey.get(repositoryKey) ?? [];
    const nextIds = currentIds.includes(tagId)
      ? currentIds.filter((id) => id !== tagId)
      : [...currentIds, tagId];
    const result = await setRepositoryTags({
      repositoryKey,
      tagIds: nextIds,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      showError(gt`Failed to update repository tags`, squashAtomCommandFailure(result));
    }
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="tags-management"
        title={gt`Tags`}
        headerAction={
          <Button type="button" size="sm" onClick={() => setDialogState({ open: true, tag: null })}>
            <PlusIcon className="size-3.5" />
            <T>New tag</T>
          </Button>
        }
      >
        {tagRegistry.tags.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            <T>No tags yet. Create a tag to organize repositories and scratch threads.</T>
          </p>
        ) : (
          tagRegistry.tags.map((tag, index) => {
            const boundCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
            const defaultSummary = describeDraftScopeDefault(tag);
            const descriptionParts = [
              ...(tag.pinnedAt ? [gt`Pinned`] : []),
              gt`${{ count: boundCount }} bound repositories`,
              ...(defaultSummary ? [defaultSummary] : []),
            ];
            return (
              <SettingsRow
                key={tag.id}
                title={
                  <span className="inline-flex items-center gap-2">
                    <span
                      aria-hidden
                      className={cn(
                        "size-2.5 shrink-0 rounded-full",
                        projectIconSwatchClassName(tag.color),
                      )}
                    />
                    <span>#{tag.name}</span>
                  </span>
                }
                description={descriptionParts.join(" · ")}
                control={
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={index === 0}
                      aria-label={gt`Move #${{ name: tag.name }} up`}
                      onClick={() => void handleMoveTag(index, -1)}
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={index === tagRegistry.tags.length - 1}
                      aria-label={gt`Move #${{ name: tag.name }} down`}
                      onClick={() => void handleMoveTag(index, 1)}
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={
                        tag.pinnedAt
                          ? gt`Unpin #${{ name: tag.name }}`
                          : gt`Pin #${{ name: tag.name }}`
                      }
                      onClick={() => void handleTogglePin(tag)}
                    >
                      {tag.pinnedAt ? (
                        <PinOffIcon className="size-3.5" />
                      ) : (
                        <PinIcon className="size-3.5" />
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Edit #${{ name: tag.name }}`}
                      onClick={() => setDialogState({ open: true, tag })}
                    >
                      <PencilIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Delete #${{ name: tag.name }}`}
                      onClick={() => void handleDeleteTag(tag)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <SettingsSection id="repository-tag-bindings" title={gt`Repositories`}>
        {singleRepos.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            <T>No single repositories found.</T>
          </p>
        ) : tagRegistry.tags.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            <T>Create at least one tag above to assign repositories.</T>
          </p>
        ) : (
          singleRepos.map((repo) => {
            const boundIds = new Set(
              tagRegistry.tagIdsByRepositoryKey.get(repo.repositoryKey) ?? [],
            );
            return (
              <SettingsRow
                key={repo.repositoryKey}
                title={
                  <span className="inline-flex items-center gap-2">
                    <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span>{repo.displayName}</span>
                  </span>
                }
                description={repo.environmentLabels.join(", ")}
                control={
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {tagRegistry.tags.map((tag) => {
                      const active = boundIds.has(tag.id);
                      return (
                        <Button
                          key={tag.id}
                          type="button"
                          size="xs"
                          variant={active ? "selected-outline" : "outline"}
                          aria-pressed={active}
                          onClick={() => void handleToggleRepoTag(repo.repositoryKey, tag.id)}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              projectIconSwatchClassName(tag.color),
                            )}
                          />
                          <span>#{tag.name}</span>
                          {active ? <CheckIcon className="size-3 shrink-0" aria-hidden /> : null}
                        </Button>
                      );
                    })}
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <TagEditDialog
        open={dialogState.open}
        tag={dialogState.tag}
        defaultColor={nextDefaultTagColor(tagRegistry.tags.length)}
        boundRepositories={
          dialogState.tag
            ? deriveTagBoundRepositories({
                tagId: dialogState.tag.id,
                projects,
                tagRegistry,
                environmentLabelsById: envLabelById,
              })
            : []
        }
        environmentLabelsById={envLabelById}
        saving={saving}
        onOpenChange={(open) => setDialogState((current) => ({ ...current, open }))}
        onSave={(input) => {
          void handleSaveTag(input);
        }}
      />
    </SettingsPageContainer>
  );
}
