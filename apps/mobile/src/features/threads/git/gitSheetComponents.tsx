import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import { SymbolView } from "../../../components/ui/AppSymbol";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { Button } from "../../../components/ui/Button";

export function SheetActionButton(props: {
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly label: string;
  readonly disabled?: boolean;
  readonly tone?: "primary" | "secondary" | "danger";
  readonly onPress: () => void;
}) {
  return (
    <View className="flex-1">
      <Button {...props} fullWidth />
    </View>
  );
}

export function menuItemIconName(
  icon: "commit" | "push" | "pr",
): ComponentProps<typeof SymbolView>["name"] {
  if (icon === "commit") return "checkmark.circle";
  if (icon === "push") return "arrow.up.circle";
  return "arrow.up.right.circle";
}

export function statusSummary(
  gitStatus: {
    readonly isRepo?: boolean;
    readonly hasWorkingTreeChanges?: boolean;
    readonly workingTree?: {
      readonly files: readonly { readonly path: string }[];
      readonly fileCount?: number | undefined;
    };
    readonly aheadCount?: number;
    readonly behindCount?: number;
    readonly pr?: { readonly state?: string; readonly number?: number } | null;
    readonly sourceControlProvider?: { readonly kind: string } | null;
  } | null,
  t: UiTranslator = (message, values) => translateUi("en", message, values),
): string {
  if (!gitStatus) {
    return t("Loading branch status\u2026");
  }

  if (!gitStatus.isRepo) {
    return t("Not a git repository");
  }

  const parts: string[] = [];
  if (gitStatus.hasWorkingTreeChanges) {
    const fileCount = gitStatus.workingTree?.fileCount ?? gitStatus.workingTree?.files.length ?? 0;
    parts.push(
      t(fileCount === 1 ? "{count} file changed" : "{count} files changed", { count: fileCount }),
    );
  } else {
    parts.push(t("Working tree clean"));
  }
  if ((gitStatus.aheadCount ?? 0) > 0) {
    parts.push(t("{count} ahead", { count: gitStatus.aheadCount ?? 0 }));
  }
  if ((gitStatus.behindCount ?? 0) > 0) {
    parts.push(t("{count} behind", { count: gitStatus.behindCount ?? 0 }));
  }
  if (gitStatus.pr?.state === "open") {
    const { shortLabel } = sourceControlClients.get(
      gitStatus.sourceControlProvider?.kind,
    ).changeRequest;
    parts.push(
      t("{term} #{number} open", { term: shortLabel, number: String(gitStatus.pr.number) }),
    );
  }

  return parts.join(" \u00b7 ");
}
