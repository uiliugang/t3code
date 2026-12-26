import {
  computeCompatibleEnvironmentIds,
  type TagBoundRepositoryOption,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  normalizeTagDraftScopeDefault,
  normalizeTagName,
  resolveTagDraftScopeDefault,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectIconColor,
  type TagDraftScopeDefault,
  type TagEntity,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { nextDefaultTagColor, TAG_COLOR_OPTIONS, tagDotClassName } from "./tagColors";

type TagDraftDefaultMode = TagDraftScopeDefault["mode"];

export function TagEditorSheet(props: {
  readonly mode: "create" | "edit";
  readonly initialTag?: TagEntity | null;
  readonly existingTags: ReadonlyArray<TagEntity>;
  readonly boundRepositories?: ReadonlyArray<TagBoundRepositoryOption>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
    readonly draftScopeDefault: TagDraftScopeDefault | null;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const initialDefault = resolveTagDraftScopeDefault(props.initialTag);
  const [name, setName] = useState(props.initialTag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(
    props.initialTag?.color ?? nextDefaultTagColor(props.existingTags.length),
  );
  const [defaultMode, setDefaultMode] = useState<TagDraftDefaultMode>(initialDefault.mode);
  const [defaultRepoKeys, setDefaultRepoKeys] = useState<ReadonlyArray<string>>(
    initialDefault.mode === "repositories" ? initialDefault.repositoryKeys : [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const boundRepositories = props.boundRepositories ?? [];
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
    defaultMode === "repositories" && activeSelectedRepoKeys.length === 0;
  const canSave =
    trimmed.length > 0 && trimmed.length <= 40 && !duplicate && !requiresRepositories && !saving;

  const buildDraftScopeDefault = (): TagDraftScopeDefault | null => {
    if (defaultMode === "auto") return null;
    if (defaultMode === "ask") return { mode: "ask" };
    if (defaultMode === "scratch") return { mode: "scratch" };
    return normalizeTagDraftScopeDefault({
      mode: "repositories",
      repositoryKeys: activeSelectedRepoKeys.map((key) => TrimmedNonEmptyString.make(key)),
    });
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
      draftScopeDefault: buildDraftScopeDefault(),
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
      disabled: boundRepositories.length === 0,
    },
    { value: "scratch", label: gt`No repository` },
    { value: "ask", label: gt`Always ask` },
  ];

  return (
    <Sheet
      title={props.mode === "create" ? gt`New tag` : gt`Edit tag`}
      onClose={props.onClose}
      dismissDisabled={saving}
      halfHeight={defaultMode !== "repositories"}
      expanded={defaultMode === "repositories"}
    >
      <View className="flex-1 gap-4 px-5 pb-6 pt-2">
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
          <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Color`}</Text>
          <View className="flex-row flex-wrap gap-2.5">
            {TAG_COLOR_OPTIONS.map((option) => {
              const selected = option === color;
              return (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityLabel={option}
                  accessibilityState={{ checked: selected }}
                  onPress={() => setColor(option)}
                  className={cn(
                    "size-9 items-center justify-center rounded-full border-2",
                    selected ? "border-foreground" : "border-transparent",
                  )}
                >
                  <View
                    className={cn(
                      "size-6 items-center justify-center rounded-full",
                      tagDotClassName(option),
                    )}
                  >
                    {selected ? (
                      <SymbolView
                        name="checkmark"
                        size={12}
                        tintColorClassName="accent-white"
                        type="monochrome"
                        weight="bold"
                      />
                    ) : null}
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
            {modeOptions.map((option) => {
              const selected = defaultMode === option.value;
              const isDisabled = saving || option.disabled === true;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityLabel={option.label}
                  accessibilityState={{ checked: selected, disabled: isDisabled }}
                  disabled={isDisabled}
                  onPress={() => setDefaultMode(option.value)}
                  className={cn(
                    "rounded-full border px-3 py-1.5",
                    selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                    isDisabled && "opacity-45",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      selected ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {defaultMode === "repositories" ? (
          boundRepositories.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              {gt`Bind repositories to this tag first.`}
            </Text>
          ) : (
            <SheetScrollView className="max-h-[240px]" contentContainerClassName="gap-1">
              {boundRepositories.map((repo) => {
                const selected = activeSelectedRepoKeys.includes(repo.repositoryKey);
                const disabledByEnv =
                  !selected &&
                  compatibleEnvIds !== null &&
                  repo.availableEnvironmentIds.length > 0 &&
                  !repo.availableEnvironmentIds.some((envId) => compatibleEnvIds.has(envId));
                const envLabels = repo.availableEnvironmentIds
                  .map((envId) => props.environmentLabelsById?.get(envId) ?? envId)
                  .join(", ");
                return (
                  <Pressable
                    key={repo.repositoryKey}
                    accessibilityRole="checkbox"
                    accessibilityLabel={repo.displayName}
                    accessibilityState={{ checked: selected, disabled: saving || disabledByEnv }}
                    disabled={saving || disabledByEnv}
                    onPress={() => toggleDefaultRepo(repo.repositoryKey, disabledByEnv)}
                    className={cn(
                      "min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-2",
                      selected ? "bg-subtle" : "active:bg-subtle",
                      disabledByEnv && "opacity-45",
                    )}
                  >
                    <View className="min-w-0 flex-1">
                      <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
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
            </SheetScrollView>
          )
        ) : null}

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
