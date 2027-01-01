import { buildTagEditorScopePatch } from "@t3tools/client-runtime/state/tags";
import {
  computeCompatibleEnvironmentIds,
  type TagBoundRepositoryOption,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  normalizeTagIconName,
  normalizeTagName,
  resolveTagDraftScopeDefault,
  resolveTagPreferredEnvironmentId,
  resolveTagPreferredRepositoryKeys,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
  type TagIconName,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { describeLastSelection } from "./describeLastSelection";
import {
  nextDefaultTagColor,
  TAG_COLOR_OPTIONS,
  TAG_ICON_OPTIONS,
  TagGlyph,
  tagColorBadgeBackgroundClassName,
  tagColorTintClassName,
} from "./TagGlyph";

type TagDraftDefaultMode = TagDraftScopeDefault["mode"];

function PreferenceOption(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-[48px] min-w-[48px] items-center justify-center rounded-full border px-3 py-1.5",
        props.selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
        props.disabled && "opacity-45",
      )}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          props.selected ? "text-primary-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function TagEditorSheet(props: {
  readonly mode: "create" | "edit";
  readonly initialTag?: TagEntity | null;
  readonly existingTags: ReadonlyArray<TagEntity>;
  readonly boundRepositories?: ReadonlyArray<TagBoundRepositoryOption>;
  readonly environments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly machineKind?: EnvironmentMachineKind;
  }>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly icon: TagIconName | null;
    readonly draftScopeDefault?: TagDraftScopeDefault | null;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const initialDefault = resolveTagDraftScopeDefault(props.initialTag);
  const [name, setName] = useState(props.initialTag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(
    props.initialTag?.color ??
      nextDefaultTagColor(props.existingTags.filter((tag) => tag.deletedAt === null).length),
  );
  const [icon, setIcon] = useState<TagIconName | null>(
    normalizeTagIconName(props.initialTag?.icon),
  );
  const [defaultMode, setDefaultMode] = useState<TagDraftDefaultMode>(initialDefault.mode);
  const [rememberLastSelection, setRememberLastSelection] = useState(
    initialDefault.rememberLastSelection ?? false,
  );
  const [selectionCleared, setSelectionCleared] = useState(false);
  const currentTag =
    props.existingTags.find((tag) => tag.id === props.initialTag?.id) ?? props.initialTag;
  const lastSelection = selectionCleared ? undefined : currentTag?.draftScopeDefault?.lastSelection;
  const [preferredEnvironmentId, setPreferredEnvironmentId] = useState<EnvironmentId | null>(
    resolveTagPreferredEnvironmentId(props.initialTag),
  );
  const [defaultRepoKeys, setDefaultRepoKeys] = useState<ReadonlyArray<string>>(() => [
    ...resolveTagPreferredRepositoryKeys(props.initialTag),
  ]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const boundRepositories = props.boundRepositories ?? [];
  const boundRepoKeySet = new Set(boundRepositories.map((repo) => repo.repositoryKey));
  const activeSelectedRepoKeys = defaultRepoKeys.filter((key) => boundRepoKeySet.has(key));
  const envOptions: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly machineKind: EnvironmentMachineKind;
  }> = (() => {
    const byId = new Map<
      EnvironmentId,
      { readonly label: string; readonly machineKind: EnvironmentMachineKind }
    >();
    for (const env of props.environments ?? []) {
      byId.set(env.environmentId, {
        label: env.label,
        machineKind: env.machineKind ?? "server",
      });
    }
    if (props.environmentLabelsById) {
      for (const [envId, label] of props.environmentLabelsById) {
        if (!byId.has(envId)) byId.set(envId, { label, machineKind: "server" });
      }
    }
    if (preferredEnvironmentId !== null && !byId.has(preferredEnvironmentId)) {
      byId.set(preferredEnvironmentId, {
        label: props.environmentLabelsById?.get(preferredEnvironmentId) ?? preferredEnvironmentId,
        machineKind: "server",
      });
    }
    return [...byId.entries()].map(([environmentId, info]) => ({
      environmentId,
      label: info.label,
      machineKind: info.machineKind,
    }));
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

  const trimmed = name.trim();
  const normalized = normalizeTagName(trimmed);
  const duplicate =
    normalized.length > 0 &&
    props.existingTags.some(
      (tag) =>
        tag.deletedAt === null &&
        tag.id !== props.initialTag?.id &&
        normalizeTagName(tag.normalizedName || tag.name) === normalized,
    );
  const requiresRepositories =
    !rememberLastSelection && defaultMode === "repositories" && activeSelectedRepoKeys.length === 0;
  const canSave =
    trimmed.length > 0 && trimmed.length <= 40 && !duplicate && !requiresRepositories && !saving;

  const handleSelectPreferredEnvironment = (nextEnvId: EnvironmentId | null) => {
    if (saving) return;
    setPreferredEnvironmentId(nextEnvId);
    if (
      nextEnvId !== null &&
      boundRepositories.some((repo) => repo.availableEnvironmentIds.includes(nextEnvId))
    ) {
      setDefaultRepoKeys((current) =>
        current.filter((key) => {
          const repo = boundRepositories.find((item) => item.repositoryKey === key);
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
    if (saving || (disabled && !activeSelectedRepoKeys.includes(repositoryKey))) return;
    setDefaultRepoKeys((current) => {
      const active = current.filter((key) => boundRepoKeySet.has(key));
      if (active.includes(repositoryKey)) {
        return active.filter((key) => key !== repositoryKey);
      }
      if (active.length >= MAX_TAG_DRAFT_SCOPE_REPOSITORIES) return active;
      return [...active, repositoryKey];
    });
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    const ok = await props.onSubmit({
      name: trimmed,
      color,
      icon,
      ...buildTagEditorScopePatch({
        initial: initialDefault,
        mode: defaultMode,
        preferredEnvironmentId,
        rememberLastSelection,
        repositoryKeys: defaultRepoKeys,
        activeRepositoryKeys: activeSelectedRepoKeys,
        lastSelection,
        selectionCleared,
      }),
    });
    setSaving(false);
    if (ok) {
      props.onClose();
    } else {
      setError(gt`Could not save tag. Try again.`);
    }
  };

  const modeOptions: ReadonlyArray<{
    readonly value: TagDraftDefaultMode;
    readonly label: string;
    readonly disabled?: boolean;
  }> = [
    { value: "auto", label: gt`Auto` },
    {
      value: "repositories",
      label: gt`Specific repositories`,
      disabled: !rememberLastSelection && boundRepositories.length === 0,
    },
    { value: "scratch", label: gt`No repository` },
    { value: "ask", label: gt`Always ask` },
  ];
  const showRepositoriesPicker =
    defaultMode !== "scratch" && (boundRepositories.length > 0 || defaultMode === "repositories");
  const selectedIconTint = tagColorTintClassName(color);

  return (
    <Sheet
      title={props.mode === "create" ? gt`New tag` : gt`Edit tag`}
      onClose={props.onClose}
      dismissDisabled={saving}
      expanded
    >
      <View className="flex-1 gap-2 px-3.5 pb-4 pt-2">
        <SheetScrollView className="flex-1" contentContainerClassName="gap-2 pb-2">
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Tag name`}</Text>
            <AppTextInput
              value={name}
              onChangeText={(text) => {
                setName(text);
                setError(null);
              }}
              placeholder={gt`For example: Backend`}
              accessibilityLabel={gt`Tag name`}
              autoFocus
              maxLength={40}
              returnKeyType="done"
              onSubmitEditing={() => void handleSave()}
              className="rounded-xl border border-border bg-grouped-card px-3.5 py-2.5 text-base text-foreground"
            />
            {duplicate ? (
              <Text className="text-xs text-danger-foreground">
                {gt`A tag with this name already exists.`}
              </Text>
            ) : null}
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Color`}</Text>
              <View
                className={cn(
                  "max-w-[180px] flex-row items-center gap-1.5 rounded-full border border-border px-2.5 py-0.5",
                  tagColorBadgeBackgroundClassName(color),
                )}
              >
                <TagGlyph
                  icon={icon}
                  color={color}
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text className="shrink text-xs font-t3-medium text-foreground" numberOfLines={1}>
                  {trimmed || gt`Tag`}
                </Text>
              </View>
            </View>
            <View className="flex-row flex-wrap">
              {TAG_COLOR_OPTIONS.map((option) => {
                const selected = option.value === color;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="radio"
                    accessibilityLabel={m(option.label)}
                    accessibilityState={{ checked: selected }}
                    onPress={() => setColor(option.value)}
                    className="size-[48px] items-center justify-center"
                  >
                    <View
                      className={cn(
                        "size-9 items-center justify-center rounded-full border-2",
                        selected ? "border-foreground" : "border-transparent",
                      )}
                    >
                      <View className={cn("size-6 rounded-full", option.swatchClassName)} />
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View className="gap-2">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Icon`}</Text>
            <View className="flex-row flex-wrap">
              {TAG_ICON_OPTIONS.map((option) => {
                const selected =
                  (option.value === null && icon === null) ||
                  (option.value !== null && icon === option.value);
                return (
                  <Pressable
                    key={option.value ?? "default-hash"}
                    accessibilityRole="radio"
                    accessibilityLabel={m(option.label)}
                    accessibilityState={{ checked: selected }}
                    onPress={() =>
                      setIcon(option.value === null ? null : normalizeTagIconName(option.value))
                    }
                    className="size-[48px] items-center justify-center"
                  >
                    <View
                      className={cn(
                        "size-10 items-center justify-center rounded-xl border",
                        selected
                          ? "border-foreground/40 bg-subtle"
                          : "border-transparent bg-grouped-card",
                      )}
                    >
                      <SymbolView
                        name={option.symbol}
                        size={16}
                        tintColorClassName={
                          selected ? (selectedIconTint ?? "accent-foreground") : "accent-icon-muted"
                        }
                        type="monochrome"
                      />
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View className="gap-2">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`New thread default`}
            </Text>
            <View className="flex-row flex-wrap gap-1.5">
              {modeOptions.map((option) => (
                <PreferenceOption
                  key={option.value}
                  label={option.label}
                  selected={defaultMode === option.value}
                  disabled={saving || option.disabled === true}
                  onPress={() => setDefaultMode(option.value)}
                />
              ))}
            </View>
          </View>

          <View className="gap-2">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`Preference selection`}
            </Text>
            <View className="flex-row flex-wrap gap-1.5">
              <PreferenceOption
                label={gt`Fixed preferences`}
                selected={!rememberLastSelection}
                disabled={saving}
                onPress={() => setRememberLastSelection(false)}
              />
              <PreferenceOption
                label={gt`Remember last selection`}
                selected={rememberLastSelection}
                disabled={saving}
                onPress={() => setRememberLastSelection(true)}
              />
            </View>
          </View>

          {rememberLastSelection ? (
            <View className="gap-1.5">
              <View className="min-h-[48px] flex-row items-center justify-between gap-2">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt`Last selection`}
                </Text>
                {lastSelection ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => setSelectionCleared(true)}
                    className="min-h-[48px] min-w-[48px] items-center justify-center px-1.5"
                  >
                    <Text className="text-xs font-t3-medium text-foreground">
                      {gt`Clear last selection`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Text className="text-sm text-foreground">
                {describeLastSelection(
                  gt,
                  defaultMode,
                  lastSelection,
                  (id) => envOptions.find((env) => env.environmentId === id)?.label,
                  (key) =>
                    boundRepositories.find((repo) => repo.repositoryKey === key)?.displayName,
                )}
              </Text>
            </View>
          ) : null}

          {!rememberLastSelection && envOptions.length > 0 ? (
            <View className="gap-2">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt`Preferred server`}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerClassName="flex-row gap-1.5"
              >
                <Pressable
                  accessibilityRole="radio"
                  accessibilityLabel={gt`Follow default`}
                  accessibilityState={{
                    checked: preferredEnvironmentId === null,
                    disabled: saving,
                  }}
                  disabled={saving}
                  onPress={() => handleSelectPreferredEnvironment(null)}
                  className={cn(
                    "min-h-[48px] min-w-[48px] items-center justify-center rounded-full border px-3 py-1.5",
                    preferredEnvironmentId === null
                      ? "border-primary bg-primary"
                      : "border-border bg-grouped-card",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      preferredEnvironmentId === null
                        ? "text-primary-foreground"
                        : "text-foreground",
                    )}
                  >
                    {gt`Follow default`}
                  </Text>
                </Pressable>
                {envOptions.map((env) => {
                  const selected = preferredEnvironmentId === env.environmentId;
                  return (
                    <Pressable
                      key={env.environmentId}
                      accessibilityRole="radio"
                      accessibilityLabel={env.label}
                      accessibilityState={{ checked: selected, disabled: saving }}
                      disabled={saving}
                      onPress={() => handleSelectPreferredEnvironment(env.environmentId)}
                      className={cn(
                        "min-h-[48px] min-w-[48px] flex-row items-center justify-center gap-1.5 rounded-full border px-3 py-1.5",
                        selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                      )}
                    >
                      <EnvironmentMachineSymbol
                        kind={env.machineKind}
                        size={12}
                        tintColorClassName={
                          selected ? "accent-primary-foreground" : "accent-icon-muted"
                        }
                      />
                      <Text
                        className={cn(
                          "text-xs font-t3-medium",
                          selected ? "text-primary-foreground" : "text-foreground",
                        )}
                      >
                        {env.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {!rememberLastSelection && showRepositoriesPicker ? (
            <View className="gap-2">
              <View className="min-h-[48px] flex-row items-center justify-between gap-2">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {defaultMode === "repositories"
                    ? gt`Default repositories`
                    : gt`Preferred repositories`}
                </Text>
                {activeSelectedRepoKeys.length > 0 && defaultMode !== "repositories" ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => setDefaultRepoKeys([])}
                    className="min-h-[48px] min-w-[48px] items-center justify-center px-1.5"
                  >
                    <Text className="text-xs font-t3-medium text-foreground-muted">
                      {gt`Clear`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {boundRepositories.length === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Bind repositories to this tag first.`}
                </Text>
              ) : (
                <View className="gap-1">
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
                        !repo.availableEnvironmentIds.some((envId) => compatibleEnvIds.has(envId)));
                    const envLabels = repo.availableEnvironmentIds
                      .map((envId) => props.environmentLabelsById?.get(envId) ?? envId)
                      .join(", ");
                    return (
                      <Pressable
                        key={repo.repositoryKey}
                        accessibilityRole="checkbox"
                        accessibilityLabel={repo.displayName}
                        accessibilityState={{
                          checked: selected,
                          disabled: saving || disabledByEnv,
                        }}
                        disabled={saving || disabledByEnv}
                        onPress={() => toggleDefaultRepo(repo.repositoryKey, disabledByEnv)}
                        className={cn(
                          "min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-2",
                          selected ? "bg-subtle" : "active:bg-subtle",
                          disabledByEnv && "opacity-45",
                        )}
                      >
                        <View className="min-w-0 flex-1">
                          <Text
                            className="text-sm font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {repo.displayName}
                          </Text>
                          {envLabels.length > 0 ? (
                            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                              {envLabels}
                            </Text>
                          ) : null}
                        </View>
                        <View
                          className={cn(
                            "size-5 items-center justify-center rounded-md border",
                            selected ? "border-primary bg-primary" : "border-foreground-muted",
                          )}
                        >
                          {selected ? (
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
                  })}
                </View>
              )}
            </View>
          ) : null}
        </SheetScrollView>

        {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}

        <View className="flex-row gap-2 pt-1">
          <View className="flex-1">
            <Button label={gt`Cancel`} fullWidth disabled={saving} onPress={props.onClose} />
          </View>
          <View className="flex-1">
            <Button
              label={props.mode === "create" ? gt`Create` : gt`Save`}
              tone="primary"
              fullWidth
              disabled={!canSave}
              loading={saving}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      </View>
    </Sheet>
  );
}
