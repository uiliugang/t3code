import { normalizeTagName, type ProjectIconColor, type TagEntity } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { nextDefaultTagColor, TAG_COLOR_OPTIONS, tagDotClassName } from "./tagColors";

export function TagEditorSheet(props: {
  readonly mode: "create" | "edit";
  readonly initialTag?: TagEntity | null;
  readonly existingTags: ReadonlyArray<TagEntity>;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly color: ProjectIconColor;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const [name, setName] = useState(props.initialTag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(
    props.initialTag?.color ?? nextDefaultTagColor(props.existingTags.length),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
  const canSave = trimmed.length > 0 && trimmed.length <= 40 && !duplicate && !saving;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    const ok = await props.onSubmit({ name: trimmed, color });
    setSaving(false);
    if (ok) {
      props.onClose();
    } else {
      setError(gt`Could not save tag. Try again.`);
    }
  };

  return (
    <Sheet
      title={props.mode === "create" ? gt`New tag` : gt`Edit tag`}
      onClose={props.onClose}
      dismissDisabled={saving}
      halfHeight
    >
      <View className="gap-4 px-5 pb-6 pt-2">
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
