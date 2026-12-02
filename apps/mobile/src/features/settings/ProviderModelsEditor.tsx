import { useState } from "react";
import { TextInput, View } from "react-native";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Sheet } from "../../components/ui/Sheet";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ListRow } from "../../components/ui/ListRow";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { SettingsAddButton } from "./components/SettingsAddButton";
import * as Dialog from "../../components/ui/Dialog";

export function ProviderModelsEditor({
  models,
  disabled,
  onChange,
  onEditingChange,
  onTest,
  canTest = false,
}: {
  readonly models: ReadonlyArray<CustomModelDefinition>;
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
  } | null>(null);
  const slug = draft?.slug.trim() ?? "";
  const duplicate = models.some((model) => model.slug === slug && model !== draft?.original);
  const error = draft
    ? !slug
      ? t("Enter a model ID.")
      : /[,，\n\r]/u.test(slug)
        ? t("Enter one model ID at a time.")
        : duplicate
          ? t("This model ID is already in use.")
          : null
    : null;
  const close = () => {
    setDraft(null);
    onEditingChange(false);
  };
  const requestClose = (dismiss = close) => {
    if (!draft || disabled) return;
    const dirty = draft.original
      ? draft.slug !== draft.original.slug || draft.name !== draft.original.name
      : draft.slug !== "" || draft.name !== "";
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
            setDraft({ original: null, slug: "", name: "" });
            onEditingChange(true);
          }}
        />
      </View>
      {models.map((model) => (
        <View key={model.slug} className="flex-row items-center">
          <View className="min-w-0 flex-1">
            <ListRow
              label={model.name}
              description={model.name !== model.slug ? model.slug : undefined}
              labelNumberOfLines={2}
              descriptionNumberOfLines={2}
              disabled={disabled || draft !== null}
              onPress={() => {
                setDraft({ original: model, slug: model.slug, name: model.name });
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
              contentContainerClassName="gap-3 p-4"
              keyboardShouldPersistTaps="handled"
              contentInsetAdjustmentBehavior="never"
            >
              <View className="gap-1">
                <Text className="text-sm text-foreground-muted">{t("Model ID")}</Text>
                <TextInput
                  accessibilityLabel={t("Model ID")}
                  autoFocus
                  value={draft.slug}
                  onChangeText={(value) => setDraft({ ...draft, slug: value })}
                  editable={!disabled}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={256}
                  className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                />
              </View>
              <View className="gap-1">
                <Text className="text-sm text-foreground-muted">
                  {t("Display name (optional)")}
                </Text>
                <TextInput
                  accessibilityLabel={t("Display name (optional)")}
                  placeholder={slug}
                  placeholderTextColorClassName="accent-foreground-muted"
                  value={draft.name}
                  onChangeText={(value) => setDraft({ ...draft, name: value })}
                  editable={!disabled}
                  className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                />
              </View>
              {error ? (
                <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                  {error}
                </Text>
              ) : null}
              <View className="flex-row gap-2">
                <ControlPill
                  label={t("Done")}
                  variant="primary"
                  disabled={disabled || !!error}
                  onPress={() => {
                    if (disabled || error) return;
                    const next = {
                      slug,
                      name: draft.name.trim() || slug,
                      capabilities: draft.original?.capabilities ?? null,
                    };
                    onChange(
                      draft.original
                        ? models.map((model) => (model === draft.original ? next : model))
                        : [...models, next],
                    );
                    close();
                  }}
                />
                <ControlPill
                  label={t("Cancel")}
                  disabled={disabled}
                  onPress={() => requestClose()}
                />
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
