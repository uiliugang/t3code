import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveCanonicalTagIds, type TagId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { tagEnvironment, useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { tagDotClassName } from "./tagColors";

function TagMultiSelectSheet(props: {
  readonly initialTagIds: ReadonlyArray<TagId>;
  readonly saving?: boolean;
  readonly onSave: (tagIds: ReadonlyArray<TagId>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const registry = useMergedTagRegistry();
  const saving = props.saving === true;
  const registryReady = registry.tagsById.size > 0;
  const [selectedIds, setSelectedIds] = useState<ReadonlyArray<TagId>>(() =>
    registryReady
      ? resolveCanonicalTagIds(props.initialTagIds, registry.tagsById)
      : props.initialTagIds,
  );
  // Follow merge redirects and strip confirmed deletions while preserving unknown IDs from unloaded environments.
  const canonicalSelectedIds = registryReady
    ? resolveCanonicalTagIds(selectedIds, registry.tagsById)
    : selectedIds;
  const selectedSet = new Set(canonicalSelectedIds);

  const toggleTag = (tagId: TagId) => {
    if (saving || !registryReady) return;
    setSelectedIds((current) => {
      const normalized = resolveCanonicalTagIds(current, registry.tagsById);
      return normalized.includes(tagId)
        ? normalized.filter((id) => id !== tagId)
        : [...normalized, tagId];
    });
  };

  return (
    <Sheet title={gt`Change tags`} onClose={props.onClose} dismissDisabled={saving} halfHeight>
      <View className="flex-1 gap-3 px-5 pb-6 pt-2">
        <Text className="text-xs text-foreground-muted">
          {gt`Only threads without a project can have manual tags.`}
        </Text>
        <SheetScrollView className="max-h-[340px]" contentContainerClassName="gap-1">
          {registry.tags.length === 0 ? (
            <Text className="py-6 text-center text-sm text-foreground-muted">
              {gt`No tags yet. Create tags in Settings → Tags & Repositories.`}
            </Text>
          ) : (
            registry.tags.map((tag) => {
              const checked = selectedSet.has(tag.id);
              return (
                <Pressable
                  key={tag.id}
                  accessibilityRole="checkbox"
                  accessibilityLabel={tag.name}
                  accessibilityState={{ checked, disabled: saving }}
                  disabled={saving}
                  onPress={() => toggleTag(tag.id)}
                  className={cn(
                    "min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-2.5",
                    checked ? "bg-subtle" : "active:bg-subtle",
                  )}
                >
                  <View
                    className={cn("size-2.5 shrink-0 rounded-full", tagDotClassName(tag.color))}
                  />
                  <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                    {tag.name}
                  </Text>
                  {tag.pinnedAt !== null ? (
                    <SymbolView
                      name="pin"
                      size={12}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  ) : null}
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
        <View className="flex-row gap-2 pt-1">
          <View>
            <Button
              label={gt`Clear`}
              disabled={saving || !registryReady || canonicalSelectedIds.length === 0}
              onPress={() => setSelectedIds([])}
            />
          </View>
          <View className="flex-1">
            <Button
              label={gt`Save`}
              tone="primary"
              fullWidth
              loading={saving}
              disabled={saving || !registryReady}
              onPress={() => props.onSave(canonicalSelectedIds)}
            />
          </View>
        </View>
      </View>
    </Sheet>
  );
}

export function DraftScratchTagSheet(props: {
  readonly initialTagIds: ReadonlyArray<TagId>;
  readonly onSave: (tagIds: ReadonlyArray<TagId>) => void;
  readonly onClose: () => void;
}) {
  return (
    <TagMultiSelectSheet
      initialTagIds={props.initialTagIds}
      onSave={(nextTagIds) => {
        props.onSave(nextTagIds);
        props.onClose();
      }}
      onClose={props.onClose}
    />
  );
}

export function ScratchThreadTagSheet(props: {
  readonly thread: EnvironmentThreadShell;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setScratchThreadTags = useAtomCommand(tagEnvironment.setScratchThreadTags, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);

  const handleSave = async (nextTagIds: ReadonlyArray<TagId>) => {
    if (saving) return;
    setSaving(true);
    const result = await setScratchThreadTags({
      environmentId: props.thread.environmentId,
      threadId: props.thread.id,
      tagIds: [...nextTagIds],
      source: "manual",
    });
    setSaving(false);
    if (result._tag === "Success") {
      props.onClose();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not update tags`,
        errorDisplayMessage(error, m) ?? gt`The tags for this thread could not be updated.`,
      );
    }
  };

  return (
    <TagMultiSelectSheet
      initialTagIds={props.thread.scratchTags?.tagIds ?? []}
      saving={saving}
      onSave={(nextTagIds) => void handleSave(nextTagIds)}
      onClose={props.onClose}
    />
  );
}
