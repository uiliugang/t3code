import { useRef, useState } from "react";
import { TextInput, View } from "react-native";
import type { ProviderOptionDescriptor, ServerProviderModel } from "@t3tools/contracts";
import { catalogModelCapabilities, modelParameterPresets } from "./model-parameters";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { Sheet } from "../../components/ui/Sheet";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ListRow } from "../../components/ui/ListRow";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { SettingsAddButton } from "./components/SettingsAddButton";
import { FormAction, FormActionRow } from "./components/FormActionRow";
import * as Dialog from "../../components/ui/Dialog";

export function ProviderModelsEditor({
  models,
  driver,
  builtInModels = [],
  onSync,
  syncing = false,
  syncError,
  disabled,
  onChange,
  onEditingChange,
  onTest,
  canTest = false,
}: {
  readonly models: ReadonlyArray<CustomModelDefinition>;
  readonly driver: "codex" | "claudeAgent";
  readonly builtInModels?: ReadonlyArray<ServerProviderModel>;
  readonly onSync?: () => void;
  readonly syncing?: boolean;
  readonly syncError?: string | null;
  readonly disabled: boolean;
  readonly onTest?: (slug: string) => void;
  readonly canTest?: boolean;
  readonly onChange: (models: CustomModelDefinition[]) => void;
  readonly onEditingChange: (editing: boolean) => void;
}) {
  const t = useUiTranslation();
  const [draft, setDraft] = useState<{
    original: CustomModelDefinition | null;
    slug: string;
    name: string;
    capabilities: CustomModelDefinition["capabilities"];
  } | null>(null);
  const editedChoices = useRef(new Set<string>());
  const [parametersOpen, setParametersOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [search, setSearch] = useState("");
  const descriptors = draft?.capabilities?.optionDescriptors ?? [];
  const presets = modelParameterPresets(driver);
  const displayLabel = (descriptor: ProviderOptionDescriptor) =>
    presets.some((preset) => preset.id === descriptor.id && preset.label === descriptor.label)
      ? t(descriptor.label)
      : descriptor.label;
  const setDescriptors = (next: ReadonlyArray<ProviderOptionDescriptor>) => {
    if (draft)
      setDraft({ ...draft, capabilities: { ...draft.capabilities, optionDescriptors: next } });
  };
  const slug = draft?.slug.trim() ?? "";
  const duplicate = models.some((model) => model.slug === slug && model !== draft?.original);
  const invalidChoices = descriptors.some(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.options.length === 0 ||
        descriptor.options.some((option) => !option.id.trim()) ||
        new Set(descriptor.options.map((option) => option.id.trim())).size !==
          descriptor.options.length),
  );
  const error = draft
    ? invalidChoices
      ? t("Enter unique choice values.")
      : !slug
        ? t("Enter a model ID.")
        : /[,，\n\r]/u.test(slug)
          ? t("Enter one model ID at a time.")
          : duplicate
            ? t("This model ID is already in use.")
            : null
    : null;
  const close = () => {
    editedChoices.current.clear();
    setDraft(null);
    setParametersOpen(false);
    setCatalogOpen(false);
    setSearch("");
    onEditingChange(false);
  };
  const requestClose = (dismiss = close) => {
    if (!draft || disabled) return;
    const dirty = draft.original
      ? draft.slug !== draft.original.slug ||
        draft.name !== draft.original.name ||
        JSON.stringify(draft.capabilities) !== JSON.stringify(draft.original.capabilities)
      : draft.slug !== "" || draft.name !== "" || draft.capabilities !== null;
    if (!dirty) return dismiss();
    Dialog.confirm({
      title: t("Discard unsaved changes?"),
      cancelText: t("Keep editing"),
      confirmText: t("Discard changes"),
      destructive: true,
      onConfirm: dismiss,
    });
  };
  return (
    <View className="gap-3">
      <View className="flex-row items-center justify-between">
        <Text className="text-sm text-foreground-muted">{t("Models")}</Text>
        <SettingsAddButton
          accessibilityLabel={t("Add model")}
          disabled={disabled || draft !== null}
          onPress={() => {
            setDraft({ original: null, slug: "", name: "", capabilities: null });
            onEditingChange(true);
          }}
        />
      </View>
      {models.map((model) => (
        <View key={model.slug} className="-ml-4 flex-row items-center">
          <View className="min-w-0 flex-1">
            <ListRow
              label={model.name}
              description={model.name !== model.slug ? model.slug : undefined}
              labelNumberOfLines={2}
              descriptionNumberOfLines={2}
              disabled={disabled || draft !== null}
              onPress={() => {
                setDraft({
                  original: model,
                  slug: model.slug,
                  name: model.name,
                  capabilities: model.capabilities,
                });
                onEditingChange(true);
              }}
            />
          </View>
          {onTest ? (
            <ControlPill
              icon="play"
              accessibilityLabel={t("{action}: {model}", {
                action: t("Test model & tools"),
                model: model.slug,
              })}
              disabled={disabled || draft !== null || !canTest}
              onPress={() => onTest(model.slug)}
            />
          ) : null}
          <ControlPill
            icon="minus"
            accessibilityLabel={t("Remove {name}", { name: model.name })}
            disabled={disabled || draft !== null}
            onPress={() => onChange(models.filter((entry) => entry !== model))}
          />
        </View>
      ))}
      {draft ? (
        <Sheet
          title={t(draft.original ? "Edit model" : "Add model")}
          onClose={close}
          onRequestClose={requestClose}
          dismissDisabled={disabled}
          expanded
        >
          <KeyboardSheetBody>
            <ScreenScrollView
              className="flex-1"
              contentContainerClassName="gap-3 py-4"
              keyboardShouldPersistTaps="handled"
              contentInsetAdjustmentBehavior="never"
            >
              <TextInput
                accessibilityLabel={t("Model ID")}
                placeholder={t("Model ID")}
                placeholderTextColorClassName="accent-foreground-muted"
                autoFocus
                value={draft.slug}
                onChangeText={(value) => setDraft({ ...draft, slug: value })}
                editable={!disabled}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={256}
                className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
              />
              <TextInput
                accessibilityLabel={t("Display name (optional)")}
                placeholder={t("Display name (optional)")}
                placeholderTextColorClassName="accent-foreground-muted"
                value={draft.name}
                onChangeText={(value) => setDraft({ ...draft, name: value })}
                editable={!disabled}
                className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
              />
              {!draft.original ? (
                <View className="gap-2">
                  <ControlPill
                    label={t("Choose from catalog")}
                    onPress={() => setCatalogOpen(!catalogOpen)}
                    disabled={disabled}
                  />
                  {catalogOpen ? (
                    <View className="gap-2">
                      <TextInput
                        accessibilityLabel={t("Search models")}
                        value={search}
                        onChangeText={setSearch}
                        placeholder={t("Search models")}
                        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                      />
                      {onSync ? (
                        <ControlPill
                          label={t(syncing ? "Syncing models…" : "Sync models")}
                          disabled={disabled || syncing}
                          onPress={onSync}
                        />
                      ) : null}
                      {syncError ? <Text accessibilityRole="alert">{syncError}</Text> : null}
                      {builtInModels.filter((model) =>
                        `${model.name} ${model.slug}`.toLowerCase().includes(search.toLowerCase()),
                      ).length === 0 ? (
                        <Text>{t("No models found")}</Text>
                      ) : null}
                      {builtInModels
                        .filter((model) =>
                          `${model.name} ${model.slug}`
                            .toLowerCase()
                            .includes(search.toLowerCase()),
                        )
                        .map((model) => (
                          <ListRow
                            key={model.slug}
                            label={model.name}
                            description={model.slug}
                            disabled={disabled || models.some((entry) => entry.slug === model.slug)}
                            onPress={() => {
                              setDraft({
                                ...draft,
                                slug: model.slug,
                                name: draft.name || model.name,
                                capabilities:
                                  draft.capabilities ??
                                  catalogModelCapabilities(model.capabilities, driver),
                              });
                              setCatalogOpen(false);
                            }}
                          />
                        ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
              <ControlPill
                label={t("Model parameters")}
                disabled={disabled}
                onPress={() => setParametersOpen(!parametersOpen)}
              />
              {parametersOpen ? (
                <View className="gap-2">
                  {descriptors.map((descriptor, index) => (
                    <View key={descriptor.id} className="gap-2">
                      <View className="flex-row items-center justify-between">
                        <Text className="flex-1 text-foreground">{displayLabel(descriptor)}</Text>
                        <ControlPill
                          icon="minus"
                          accessibilityLabel={t("Remove {name}", {
                            name: displayLabel(descriptor),
                          })}
                          disabled={disabled}
                          onPress={() => setDescriptors(descriptors.filter((_, i) => i !== index))}
                        />
                      </View>
                      {descriptor.type === "boolean" ? (
                        <ListToggleRow
                          label={t("Default")}
                          value={descriptor.currentValue ?? false}
                          disabled={disabled}
                          onValueChange={(value) =>
                            setDescriptors(
                              descriptors.map((item, i) =>
                                i === index ? { ...descriptor, currentValue: value } : item,
                              ),
                            )
                          }
                        />
                      ) : (
                        <View className="gap-2">
                          {descriptor.options.map((option, optionIndex) => (
                            // oxlint-disable-next-line react/no-array-index-key -- Choice values are editable.
                            <View key={optionIndex} className="flex-row items-center gap-2">
                              <TextInput
                                accessibilityLabel={t("Choice value")}
                                placeholder={t("Choice value")}
                                placeholderTextColorClassName="accent-foreground-muted"
                                value={option.id}
                                editable={!disabled}
                                onChangeText={(value) => {
                                  editedChoices.current.add(`${descriptor.id}:${optionIndex}`);
                                  setDescriptors(
                                    descriptors.map((item, i) =>
                                      i === index
                                        ? {
                                            ...descriptor,
                                            currentValue:
                                              descriptor.currentValue === option.id
                                                ? value
                                                : descriptor.currentValue,
                                            options: descriptor.options.map((entry, j) =>
                                              j === optionIndex
                                                ? {
                                                    ...entry,
                                                    id: value,
                                                    label:
                                                      entry.label === entry.id
                                                        ? value
                                                        : entry.label,
                                                  }
                                                : entry,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                }}
                                className="min-w-0 flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                              />
                              <ControlPill
                                label={t(
                                  option.id ===
                                    (descriptor.currentValue ??
                                      descriptor.options.find((item) => item.isDefault)?.id)
                                    ? "Default"
                                    : "Set default",
                                )}
                                disabled={disabled}
                                onPress={() =>
                                  setDescriptors(
                                    descriptors.map((item, i) =>
                                      i === index
                                        ? {
                                            ...descriptor,
                                            currentValue: option.id,
                                            options: descriptor.options.map((entry, j) => ({
                                              ...entry,
                                              isDefault: j === optionIndex,
                                            })),
                                          }
                                        : item,
                                    ),
                                  )
                                }
                              />
                            </View>
                          ))}
                        </View>
                      )}
                    </View>
                  ))}
                  <View className="flex-row flex-wrap gap-2">
                    {presets
                      .filter((preset) => !descriptors.some((item) => item.id === preset.id))
                      .map((preset) => (
                        <ControlPill
                          key={preset.id}
                          label={t(preset.label)}
                          disabled={disabled}
                          onPress={() => setDescriptors([...descriptors, preset])}
                        />
                      ))}
                  </View>
                </View>
              ) : null}
              {error ? (
                <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                  {error}
                </Text>
              ) : null}
              <View className="mt-3">
                <FormActionRow>
                  <FormAction>
                    <Button
                      fullWidth
                      stretch
                      tone="secondary"
                      label={t("Cancel")}
                      disabled={disabled}
                      onPress={() => requestClose()}
                    />
                  </FormAction>
                  <FormAction>
                    <Button
                      fullWidth
                      stretch
                      tone="primary"
                      label={t("Done")}
                      disabled={disabled || !!error}
                      onPress={() => {
                        if (disabled || error) return;
                        const next = {
                          ...draft.original,
                          slug,
                          name: draft.name.trim() || slug,
                          capabilities: draft.capabilities?.optionDescriptors
                            ? {
                                ...draft.capabilities,
                                optionDescriptors: draft.capabilities.optionDescriptors
                                  .filter(
                                    (descriptor) =>
                                      driver !== "claudeAgent" ||
                                      !draft.original ||
                                      slug === draft.original.slug ||
                                      descriptor.id !== "contextWindow",
                                  )
                                  .map((descriptor) => {
                                    if (descriptor.type !== "select") return descriptor;
                                    const options = descriptor.options.map((option, index) => {
                                      if (!editedChoices.current.has(`${descriptor.id}:${index}`))
                                        return option;
                                      const id = option.id.trim();
                                      return {
                                        ...option,
                                        id,
                                        label: option.label === option.id ? id : option.label,
                                      };
                                    });
                                    const selectedIndex = descriptor.options.findIndex(
                                      (option) => option.id === descriptor.currentValue,
                                    );
                                    return {
                                      ...descriptor,
                                      options,
                                      ...(selectedIndex >= 0
                                        ? { currentValue: options[selectedIndex]!.id }
                                        : {}),
                                    };
                                  }),
                              }
                            : draft.capabilities,
                        };
                        onChange(
                          draft.original
                            ? models.map((model) => (model === draft.original ? next : model))
                            : [...models, next],
                        );
                        close();
                      }}
                    />
                  </FormAction>
                </FormActionRow>
              </View>
            </ScreenScrollView>
          </KeyboardSheetBody>
        </Sheet>
      ) : models.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{t("No models found")}</Text>
      ) : null}
    </View>
  );
}
