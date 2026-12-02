import { cn } from "../../lib/cn";
import { AppText, type AppTextProps } from "./AppText";

const TONE_CLASS_NAMES = {
  muted: "text-foreground-muted",
  secondary: "text-foreground-secondary",
  danger: "text-danger-foreground",
  warning: "text-warning-foreground",
} as const;

export type EyebrowTone = keyof typeof TONE_CLASS_NAMES;

/**
 * The small uppercase label above a section, sheet title or field. Every screen uses this one
 * style so headings do not drift between 2xs/3xs sizes and tracking values.
 */
export function Eyebrow({
  tone = "muted",
  className,
  ...props
}: AppTextProps & { readonly tone?: EyebrowTone }) {
  return (
    <AppText
      accessibilityRole="header"
      {...props}
      className={cn(
        "text-2xs font-t3-bold tracking-[1px] uppercase",
        TONE_CLASS_NAMES[tone],
        className,
      )}
    />
  );
}
