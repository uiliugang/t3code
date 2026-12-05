import { SymbolView } from "../../components/ui/AppSymbol";

export function QueuedMessageIcon({
  selected = false,
  size = 12,
}: {
  readonly selected?: boolean;
  readonly size?: number;
}) {
  return (
    <SymbolView
      name="tray.and.arrow.up"
      size={size}
      tintColorClassName={
        selected ? "accent-user-bubble-foreground-muted" : "accent-foreground-muted"
      }
      type="monochrome"
    />
  );
}
