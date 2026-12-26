import {
  computeCompatibleEnvironmentIds,
  type TagBoundRepositoryOption,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  normalizeTagDraftScopeDefault,
  resolveTagDraftScopeDefault,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
  type TagId,
} from "@t3tools/contracts";
import { CheckIcon, FolderIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { PROJECT_ICON_COLORS, projectIconSwatchClassName } from "../projectIconColors";
import { useMergedTagRegistry } from "../state/tags";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

export function ScratchThreadTagDialog({
  open,
  initialTagIds,
  availableTags,
  saving,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly initialTagIds: ReadonlyArray<TagId>;
  readonly availableTags?: ReadonlyArray<TagEntity>;
  readonly saving?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (tagIds: TagId[]) => void;
}) {
  const gt = useGT();
  const contextRegistry = useMergedTagRegistry();
  const tags = availableTags ?? contextRegistry.tags;
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<TagId>>(() => new Set(initialTagIds));
  const [lastOpen, setLastOpen] = useState(open);
  if (open && !lastOpen) {
    setLastOpen(true);
    setSelectedIds(new Set(initialTagIds));
  } else if (!open && lastOpen) {
    setLastOpen(false);
  }

  const toggleTag = (tagId: TagId) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!next.delete(tagId)) next.add(tagId);
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Change tags</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose tags for this scratch thread. Clear all tags to move it back to No project.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {tags.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              <T>No tags yet. Create tags in Settings → Tags &amp; repositories.</T>
            </p>
          ) : (
            <ul className="flex flex-col gap-1" role="listbox" aria-multiselectable="true">
              {tags.map((tag) => {
                const selected = selectedIds.has(tag.id);
                return (
                  <li key={tag.id} role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => toggleTag(tag.id)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent",
                        selected && "bg-accent",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-2.5 shrink-0 rounded-full",
                          projectIconSwatchClassName(tag.color),
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">#{tag.name}</span>
                      {selected ? (
                        <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden />
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setSelectedIds(new Set())}
            disabled={saving || selectedIds.size === 0}
          >
            <T>Clear all</T>
          </Button>
          <div className="flex-1" />
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            onClick={() => onSave([...selectedIds])}
            disabled={saving}
            aria-label={gt`Save tags`}
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type TagDraftDefaultMode = TagDraftScopeDefault["mode"];

export function TagEditDialog({
  open,
  tag,
  defaultColor = "blue",
  boundRepositories = [],
  environmentLabelsById,
  saving,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly tag: TagEntity | null;
  readonly defaultColor?: ProjectIconColor;
  readonly boundRepositories?: ReadonlyArray<TagBoundRepositoryOption>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly saving?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly draftScopeDefault: TagDraftScopeDefault | null;
  }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const initialDefault = resolveTagDraftScopeDefault(tag);
  const [name, setName] = useState(tag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(tag?.color ?? defaultColor);
  const [defaultMode, setDefaultMode] = useState<TagDraftDefaultMode>(initialDefault.mode);
  const [defaultRepoKeys, setDefaultRepoKeys] = useState<ReadonlyArray<string>>(
    initialDefault.mode === "repositories" ? initialDefault.repositoryKeys : [],
  );
  const [lastKey, setLastKey] = useState<string | null>(null);
  const currentKey = open ? (tag?.id ?? "__new__") : null;
  if (currentKey !== lastKey) {
    setLastKey(currentKey);
    if (open) {
      const nextDefault = resolveTagDraftScopeDefault(tag);
      setName(tag?.name ?? "");
      setColor(tag?.color ?? defaultColor);
      setDefaultMode(nextDefault.mode);
      setDefaultRepoKeys(nextDefault.mode === "repositories" ? nextDefault.repositoryKeys : []);
    }
  }
  const trimmedName = name.trim();
  const boundRepoKeySet = new Set(boundRepositories.map((repo) => repo.repositoryKey));
  const activeSelectedRepoKeys = defaultRepoKeys.filter((key) => boundRepoKeySet.has(key));
  const compatibleEnvIds = computeCompatibleEnvironmentIds(
    boundRepositories
      .filter((repo) => repo.availableEnvironmentIds.length > 0)
      .map((repo) => ({
        key: repo.repositoryKey,
        availableEnvironmentIds: repo.availableEnvironmentIds,
      })),
    activeSelectedRepoKeys,
  );
  const buildDraftScopeDefault = (): TagDraftScopeDefault | null => {
    if (defaultMode === "auto") return null;
    if (defaultMode === "ask") return { mode: "ask" };
    if (defaultMode === "scratch") return { mode: "scratch" };
    return normalizeTagDraftScopeDefault({
      mode: "repositories",
      repositoryKeys: activeSelectedRepoKeys.map((key) => TrimmedNonEmptyString.make(key)),
    });
  };
  const requiresRepositories =
    defaultMode === "repositories" && activeSelectedRepoKeys.length === 0;
  const canSave = !saving && trimmedName.length > 0 && !requiresRepositories;

  const modeLabel = (mode: TagDraftDefaultMode): string => {
    switch (mode) {
      case "auto":
        return gt`Auto (direct when 1 repository)`;
      case "repositories":
        return gt`Specific repositories`;
      case "scratch":
        return gt`No repository`;
      case "ask":
        return gt`Always ask`;
    }
  };

  const toggleDefaultRepo = (repositoryKey: string, disabled: boolean) => {
    if (disabled && !activeSelectedRepoKeys.includes(repositoryKey)) return;
    setDefaultRepoKeys((current) => {
      const active = current.filter((key) => boundRepoKeySet.has(key));
      if (active.includes(repositoryKey)) {
        return active.filter((key) => key !== repositoryKey);
      }
      if (active.length >= MAX_TAG_DRAFT_SCOPE_REPOSITORIES) return active;
      return [...active, repositoryKey];
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tag ? gt`Edit tag` : gt`New tag`}</DialogTitle>
          <DialogDescription>
            {tag
              ? gt`Update this tag's name, color, and default new-thread scope.`
              : gt`Create a tag to group repositories and scratch threads.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="tag-edit-name" className="text-xs font-medium text-muted-foreground">
                <T>Tag name</T>
              </label>
              <Input
                id="tag-edit-name"
                value={name}
                maxLength={40}
                onChange={(event) => setName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && canSave) {
                    event.preventDefault();
                    onSave({
                      name: trimmedName,
                      color,
                      draftScopeDefault: buildDraftScopeDefault(),
                    });
                  }
                }}
                placeholder={gt`e.g. T3code`}
                aria-label={gt`Tag name`}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Color</T>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {PROJECT_ICON_COLORS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-label={m(option.label)}
                    aria-pressed={color === option.value}
                    onClick={() => setColor(option.value)}
                    className={cn(
                      "flex size-7 cursor-pointer items-center justify-center rounded-full outline-none transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      color === option.value && "ring-2 ring-inset ring-foreground",
                    )}
                  >
                    <span className={cn("size-5 rounded-full", option.swatchClassName)} />
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                <T>New thread default</T>
              </span>
              <Select<TagDraftDefaultMode>
                value={defaultMode}
                onValueChange={(value) => {
                  if (value === null) return;
                  setDefaultMode(value);
                }}
              >
                <SelectTrigger
                  className="w-full"
                  aria-label={gt`New thread default`}
                  data-testid="tag-edit-default-scope-trigger"
                >
                  <SelectValue>{modeLabel(defaultMode)}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
                  <SelectItem value="auto">{modeLabel("auto")}</SelectItem>
                  <SelectItem value="repositories" disabled={boundRepositories.length === 0}>
                    {modeLabel("repositories")}
                  </SelectItem>
                  <SelectItem value="scratch">{modeLabel("scratch")}</SelectItem>
                  <SelectItem value="ask">{modeLabel("ask")}</SelectItem>
                </SelectPopup>
              </Select>
              {defaultMode === "repositories" ? (
                boundRepositories.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Bind repositories to this tag in Settings first.</T>
                  </p>
                ) : (
                  <div
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={gt`Default repositories`}
                    data-testid="tag-edit-default-repos"
                    className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-border/75 bg-muted/20 p-1.5"
                  >
                    {boundRepositories.map((repo) => {
                      const selected = activeSelectedRepoKeys.includes(repo.repositoryKey);
                      const disabledByEnv =
                        !selected &&
                        compatibleEnvIds !== null &&
                        repo.availableEnvironmentIds.length > 0 &&
                        !repo.availableEnvironmentIds.some((envId) => compatibleEnvIds.has(envId));
                      const envLabels = repo.availableEnvironmentIds
                        .map((envId) => environmentLabelsById?.get(envId) ?? envId)
                        .join(", ");
                      return (
                        <button
                          key={repo.repositoryKey}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          aria-disabled={disabledByEnv}
                          disabled={disabledByEnv}
                          onClick={() => toggleDefaultRepo(repo.repositoryKey, disabledByEnv)}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            disabledByEnv
                              ? "cursor-not-allowed opacity-45"
                              : "cursor-pointer hover:bg-accent/80",
                            selected && "bg-accent",
                          )}
                        >
                          <FolderIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1">
                            <span
                              data-privacy="project"
                              className="block truncate font-medium text-foreground"
                            >
                              {repo.displayName}
                            </span>
                            {envLabels.length > 0 ? (
                              <span
                                data-privacy="project"
                                className="block truncate text-2xs text-muted-foreground"
                              >
                                {envLabels}
                              </span>
                            ) : null}
                          </span>
                          <span
                            aria-hidden
                            className={cn(
                              "flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors",
                              selected
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border/90 bg-background/70",
                            )}
                          >
                            {selected ? <CheckIcon className="size-3" /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )
              ) : null}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={!canSave}
            onClick={() =>
              onSave({
                name: trimmedName,
                color,
                draftScopeDefault: buildDraftScopeDefault(),
              })
            }
          >
            {tag ? gt`Save` : gt`Create`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
