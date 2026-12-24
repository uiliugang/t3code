import type { ProjectIconColor, TagEntity, TagId } from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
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

export function TagEditDialog({
  open,
  tag,
  defaultColor = "blue",
  saving,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly tag: TagEntity | null;
  readonly defaultColor?: ProjectIconColor;
  readonly saving?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (input: { readonly name: string; readonly color: ProjectIconColor }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [name, setName] = useState(tag?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(tag?.color ?? defaultColor);
  const [lastKey, setLastKey] = useState<string | null>(null);
  const currentKey = open ? (tag?.id ?? "__new__") : null;
  if (currentKey !== lastKey) {
    setLastKey(currentKey);
    if (open) {
      setName(tag?.name ?? "");
      setColor(tag?.color ?? defaultColor);
    }
  }
  const trimmedName = name.trim();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tag ? gt`Edit tag` : gt`New tag`}</DialogTitle>
          <DialogDescription>
            {tag
              ? gt`Rename this tag or pick a different color.`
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
                  if (
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing &&
                    trimmedName.length > 0 &&
                    !saving
                  ) {
                    event.preventDefault();
                    onSave({ name: trimmedName, color });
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
            disabled={saving || trimmedName.length === 0}
            onClick={() => onSave({ name: trimmedName, color })}
          >
            {tag ? gt`Save` : gt`Create`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
