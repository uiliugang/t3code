import {
  computeCompatibleEnvironmentIds,
  type TagBoundRepositoryOption,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  normalizeTagDraftScopeDefault,
  normalizeTagIconName,
  resolveTagDraftScopeDefault,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
  type TagIconName,
  type TagId,
} from "@t3tools/contracts";
import { CheckIcon, FolderIcon, LayersIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { useMergedTagRegistry } from "../state/tags";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import {
  TAG_COLOR_OPTIONS,
  TAG_ICON_OPTIONS,
  TagGlyph,
  tagColorChipClassName,
  tagColorIconClassName,
} from "./TagGlyph";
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
import { Toggle, ToggleGroup } from "./ui/toggle-group";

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
                      <TagGlyph
                        icon={tag.icon}
                        color={tag.color}
                        neutralClassName="text-muted-foreground"
                        className="size-3.5 shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{tag.name}</span>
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

const DEFAULT_ENV_VALUE = "__default__";

export function TagEditDialog({
  open,
  tag,
  defaultColor = "gray",
  boundRepositories = [],
  environments = [],
  environmentLabelsById,
  environmentMachinesById,
  saving,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly tag: TagEntity | null;
  readonly defaultColor?: ProjectIconColor;
  readonly boundRepositories?: ReadonlyArray<TagBoundRepositoryOption>;
  readonly environments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachinesById?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly saving?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly icon: TagIconName | null;
    readonly draftScopeDefault: TagDraftScopeDefault | null;
  }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const initialDefault = resolveTagDraftScopeDefault(tag);
  const initialRepoKeys =
    initialDefault.mode === "scratch" ? [] : (initialDefault.repositoryKeys ?? []);
  const [name, setName] = useState(tag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(tag?.color ?? defaultColor);
  const [icon, setIcon] = useState<TagIconName | null>(normalizeTagIconName(tag?.icon));
  const [defaultMode, setDefaultMode] = useState<TagDraftDefaultMode>(initialDefault.mode);
  const [rememberLastSelection, setRememberLastSelection] = useState(
    initialDefault.rememberLastSelection ?? false,
  );
  const [selectionCleared, setSelectionCleared] = useState(false);
  const lastSelection = selectionCleared ? undefined : initialDefault.lastSelection;
  const [preferredEnvironmentId, setPreferredEnvironmentId] = useState<EnvironmentId | null>(
    initialDefault.preferredEnvironmentId ?? null,
  );
  const [defaultRepoKeys, setDefaultRepoKeys] = useState<ReadonlyArray<string>>(initialRepoKeys);
  const [lastKey, setLastKey] = useState<string | null>(null);
  const currentKey = open ? (tag?.id ?? "__new__") : null;
  if (currentKey !== lastKey) {
    setLastKey(currentKey);
    if (open) {
      setName(tag?.name ?? "");
      setColor(tag?.color ?? defaultColor);
      setIcon(normalizeTagIconName(tag?.icon));
      setDefaultMode(initialDefault.mode);
      setRememberLastSelection(initialDefault.rememberLastSelection ?? false);
      setSelectionCleared(false);
      setPreferredEnvironmentId(initialDefault.preferredEnvironmentId ?? null);
      setDefaultRepoKeys(initialRepoKeys);
    }
  }
  const trimmedName = name.trim();
  const boundReposByKey = new Map(boundRepositories.map((repo) => [repo.repositoryKey, repo]));
  const activeSelectedRepoKeys = defaultRepoKeys.filter((key) => boundReposByKey.has(key));
  const envOptions: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }> = (() => {
    const byId = new Map<EnvironmentId, string>();
    for (const env of environments) {
      byId.set(env.environmentId, env.label);
    }
    if (environmentLabelsById) {
      for (const [envId, label] of environmentLabelsById) {
        if (!byId.has(envId)) byId.set(envId, label);
      }
    }
    if (preferredEnvironmentId !== null && !byId.has(preferredEnvironmentId)) {
      byId.set(
        preferredEnvironmentId,
        environmentLabelsById?.get(preferredEnvironmentId) ?? preferredEnvironmentId,
      );
    }
    return [...byId.entries()].map(([environmentId, label]) => ({ environmentId, label }));
  })();

  const preferredEnvHasBoundRepos =
    preferredEnvironmentId !== null &&
    boundRepositories.some((repo) => repo.availableEnvironmentIds.includes(preferredEnvironmentId));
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
    const preferences = {
      ...(preferredEnvironmentId === null ? {} : { preferredEnvironmentId }),
      ...(rememberLastSelection ? { rememberLastSelection } : {}),
      ...(lastSelection
        ? {
            lastSelection:
              defaultMode === "scratch" ? { ...lastSelection, repositoryKeys: [] } : lastSelection,
          }
        : {}),
    };
    if (defaultMode === "scratch") {
      return normalizeTagDraftScopeDefault({ mode: "scratch", ...preferences });
    }
    const repositoryKeys = (rememberLastSelection ? defaultRepoKeys : activeSelectedRepoKeys).map(
      (key) => TrimmedNonEmptyString.make(key),
    );
    if (defaultMode === "repositories") {
      return normalizeTagDraftScopeDefault({
        mode: "repositories",
        ...preferences,
        repositoryKeys,
      });
    }
    return normalizeTagDraftScopeDefault({
      mode: defaultMode,
      ...preferences,
      ...(repositoryKeys.length > 0 ? { repositoryKeys } : {}),
    });
  };
  const requiresRepositories =
    !rememberLastSelection && defaultMode === "repositories" && activeSelectedRepoKeys.length === 0;
  const canSave = !saving && trimmedName.length > 0 && !requiresRepositories;
  const selectedIconColorClass = tagColorIconClassName(color);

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

  const handlePreferredEnvironmentChange = (value: string | null) => {
    if (value === null) return;
    const nextEnvId = value === DEFAULT_ENV_VALUE ? null : (value as EnvironmentId);
    setPreferredEnvironmentId(nextEnvId);
    if (
      nextEnvId !== null &&
      boundRepositories.some((repo) => repo.availableEnvironmentIds.includes(nextEnvId))
    ) {
      setDefaultRepoKeys((current) =>
        current.filter((key) => {
          const repo = boundReposByKey.get(key);
          if (!repo) return false;
          return (
            repo.availableEnvironmentIds.length === 0 ||
            repo.availableEnvironmentIds.includes(nextEnvId)
          );
        }),
      );
    }
  };

  const toggleDefaultRepo = (repositoryKey: string, disabled: boolean) => {
    if (disabled && !activeSelectedRepoKeys.includes(repositoryKey)) return;
    setDefaultRepoKeys((current) => {
      const active = current.filter((key) => boundReposByKey.has(key));
      if (active.includes(repositoryKey)) {
        return active.filter((key) => key !== repositoryKey);
      }
      if (active.length >= MAX_TAG_DRAFT_SCOPE_REPOSITORIES) return active;
      return [...active, repositoryKey];
    });
  };

  const showRepositoriesPicker =
    defaultMode !== "scratch" && (boundRepositories.length > 0 || defaultMode === "repositories");
  const preferredEnvLabel =
    preferredEnvironmentId === null
      ? null
      : (envOptions.find((env) => env.environmentId === preferredEnvironmentId)?.label ??
        environmentLabelsById?.get(preferredEnvironmentId) ??
        preferredEnvironmentId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tag ? gt`Edit tag` : gt`New tag`}</DialogTitle>
          <DialogDescription>
            {tag
              ? gt`Update this tag's name, appearance, and creation preferences.`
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
                      icon,
                      draftScopeDefault: buildDraftScopeDefault(),
                    });
                  }
                }}
                placeholder={gt`e.g. T3code`}
                aria-label={gt`Tag name`}
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Color</T>
                </span>
                <span
                  data-testid="tag-edit-preview"
                  data-tag-color={color}
                  className={cn(
                    "inline-flex max-w-44 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
                    tagColorChipClassName(color),
                  )}
                >
                  <TagGlyph
                    icon={icon}
                    color={color}
                    neutralClassName="text-muted-foreground"
                    className="size-3"
                  />
                  <span className="truncate">{trimmedName || gt`Tag`}</span>
                </span>
              </div>
              <div
                className="grid grid-cols-9 gap-1"
                role="radiogroup"
                aria-label={gt`Color`}
                data-testid="tag-edit-color-picker"
              >
                {TAG_COLOR_OPTIONS.map((option) => {
                  const selected = option.value === color;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-label={m(option.label)}
                      aria-checked={selected}
                      data-tag-color-option={option.value}
                      onClick={() => setColor(option.value)}
                      className="flex h-7 w-full cursor-pointer items-center justify-center rounded-lg outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span
                        className={cn(
                          "size-4 rounded-full",
                          option.swatchClassName,
                          selected && "ring-2 ring-foreground/80 ring-offset-2 ring-offset-popover",
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Icon</T>
              </span>
              <div
                className="grid grid-cols-8 gap-1"
                role="radiogroup"
                aria-label={gt`Icon`}
                data-testid="tag-edit-icon-grid"
              >
                {TAG_ICON_OPTIONS.map((option) => {
                  const selected =
                    (option.value === null && icon === null) ||
                    (option.value !== null && icon === option.value);
                  const OptionIcon = option.Icon;
                  return (
                    <button
                      key={option.value ?? "default-hash"}
                      type="button"
                      role="radio"
                      aria-label={m(option.label)}
                      aria-checked={selected}
                      data-tag-icon-option={option.value ?? "hash"}
                      onClick={() =>
                        setIcon(option.value === null ? null : normalizeTagIconName(option.value))
                      }
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected
                          ? cn(
                              "border-foreground/30 bg-accent",
                              selectedIconColorClass ?? "text-foreground",
                            )
                          : "border-transparent text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                      )}
                    >
                      <OptionIcon aria-hidden="true" strokeWidth={1.8} className="size-4" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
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
                    <SelectItem
                      value="repositories"
                      disabled={!rememberLastSelection && boundRepositories.length === 0}
                    >
                      {modeLabel("repositories")}
                    </SelectItem>
                    <SelectItem value="scratch">{modeLabel("scratch")}</SelectItem>
                    <SelectItem value="ask">{modeLabel("ask")}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <span
                  id="tag-edit-preferences"
                  className="text-xs font-medium text-muted-foreground"
                >
                  <T>Preference selection</T>
                </span>
                <ToggleGroup
                  aria-labelledby="tag-edit-preferences"
                  disabled={saving}
                  value={[rememberLastSelection ? "remember" : "fixed"]}
                  onValueChange={([value]) => {
                    if (value) setRememberLastSelection(value === "remember");
                  }}
                >
                  <Toggle value="fixed">
                    <T>Fixed preferences</T>
                  </Toggle>
                  <Toggle value="remember">{gt`Remember last selection`}</Toggle>
                </ToggleGroup>
              </div>

              {rememberLastSelection ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>Last selection</T>
                    </span>
                    {lastSelection ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => setSelectionCleared(true)}
                      >
                        <T>Clear last selection</T>
                      </Button>
                    ) : null}
                  </div>
                  {lastSelection ? (
                    <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/20 px-3 py-2 text-sm">
                      <div className="flex items-center gap-2">
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={
                            environmentMachinesById?.get(lastSelection.environmentId) ?? "server"
                          }
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span data-privacy="project" className="min-w-0 wrap-anywhere">
                          {environments.find(
                            (env) => env.environmentId === lastSelection.environmentId,
                          )?.label ??
                            environmentLabelsById?.get(lastSelection.environmentId) ??
                            gt`Unavailable server`}
                        </span>
                      </div>
                      {defaultMode !== "scratch" ? (
                        <div className="flex items-start gap-2">
                          <FolderIcon
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span data-privacy="project" className="min-w-0 wrap-anywhere">
                            {lastSelection.repositoryKeys.length === 0
                              ? gt`No repository`
                              : lastSelection.repositoryKeys
                                  .map((key) => {
                                    const repo = boundReposByKey.get(key);
                                    return repo && repo.displayName !== key
                                      ? repo.displayName
                                      : gt`Unavailable repository`;
                                  })
                                  .join(", ")}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="text-sm">{gt`No selection yet`}</p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {defaultMode === "scratch" ? (
                      <T>New threads with this tag use the last server you chose.</T>
                    ) : (
                      <T>
                        New threads with this tag use the server and repositories you last chose.
                      </T>
                    )}
                  </p>
                </div>
              ) : null}

              {!rememberLastSelection && envOptions.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Preferred server</T>
                  </span>
                  <Select<string>
                    value={preferredEnvironmentId ?? DEFAULT_ENV_VALUE}
                    onValueChange={handlePreferredEnvironmentChange}
                  >
                    <SelectTrigger
                      className="w-full"
                      aria-label={gt`Preferred server`}
                      data-testid="tag-edit-preferred-env-trigger"
                    >
                      <SelectValue>
                        <span className="flex min-w-0 items-center gap-2">
                          {preferredEnvironmentId === null ? (
                            <LayersIcon
                              aria-hidden
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          ) : (
                            <EnvironmentMachineIcon
                              aria-hidden
                              kind={
                                environmentMachinesById?.get(preferredEnvironmentId) ?? "server"
                              }
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          )}
                          <span
                            data-privacy={preferredEnvironmentId === null ? undefined : "project"}
                            className="min-w-0 truncate"
                          >
                            {preferredEnvLabel ?? gt`Follow default`}
                          </span>
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
                      <SelectItem value={DEFAULT_ENV_VALUE}>
                        <span className="flex items-center gap-2">
                          <LayersIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span>{gt`Follow default`}</span>
                        </span>
                      </SelectItem>
                      {envOptions.map((env) => (
                        <SelectItem
                          key={env.environmentId}
                          value={env.environmentId}
                          data-testid="tag-edit-preferred-env-option"
                          data-environment-id={env.environmentId}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <EnvironmentMachineIcon
                              aria-hidden
                              kind={environmentMachinesById?.get(env.environmentId) ?? "server"}
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                            <span data-privacy="project" className="min-w-0 truncate">
                              {env.label}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              {!rememberLastSelection && showRepositoriesPicker ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {defaultMode === "repositories" ? (
                        <T>Default repositories</T>
                      ) : (
                        <T>Preferred repositories</T>
                      )}
                    </span>
                    {activeSelectedRepoKeys.length > 0 && defaultMode !== "repositories" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setDefaultRepoKeys([])}
                      >
                        <T>Clear</T>
                      </Button>
                    ) : null}
                  </div>
                  {boundRepositories.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>Bind repositories to this tag in Settings first.</T>
                    </p>
                  ) : (
                    <div
                      role="listbox"
                      aria-multiselectable="true"
                      aria-label={
                        defaultMode === "repositories"
                          ? gt`Default repositories`
                          : gt`Preferred repositories`
                      }
                      data-testid="tag-edit-default-repos"
                      className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-border/75 bg-muted/20 p-1.5"
                    >
                      {boundRepositories.map((repo) => {
                        const selected = activeSelectedRepoKeys.includes(repo.repositoryKey);
                        const disabledByPreferredEnv =
                          !selected &&
                          preferredEnvHasBoundRepos &&
                          preferredEnvironmentId !== null &&
                          repo.availableEnvironmentIds.length > 0 &&
                          !repo.availableEnvironmentIds.includes(preferredEnvironmentId);
                        const disabledByEnv =
                          disabledByPreferredEnv ||
                          (!selected &&
                            compatibleEnvIds !== null &&
                            repo.availableEnvironmentIds.length > 0 &&
                            !repo.availableEnvironmentIds.some((envId) =>
                              compatibleEnvIds.has(envId),
                            ));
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
                  )}
                </div>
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
                icon,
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
