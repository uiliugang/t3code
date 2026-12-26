import { getMessages, msg, plural, part } from "gt-react";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";

import { requestConfirmDialog } from "~/confirmDialog";

const pendingConfirmations = new Set<Window>();

/** Whether a terminal-close action is waiting on settings or user confirmation. */
export function isTerminalCloseConfirmPending(view: Window): boolean {
  return pendingConfirmations.has(view);
}

export async function confirmTerminalClose(
  labels: readonly [string, ...string[]],
  view: Window,
): Promise<boolean> {
  if (pendingConfirmations.has(view)) return false;
  pendingConfirmations.add(view);
  try {
    const m = await getMessages();
    let shouldConfirm = true;
    try {
      await ensureClientSettingsHydrated();
      shouldConfirm = getClientSettings().confirmTerminalClose;
    } catch {
      // If saved settings cannot be read, keep the destructive confirmation.
    }
    if (view.closed) return false;
    if (!shouldConfirm) return true;
    return (
      (await requestConfirmDialog(
        labels.length === 1
          ? [
              m(msg`Close terminal "${{ label: labels[0] }}"?`),
              m(msg("This stops the running process and clears its history.")),
            ].join("\n")
          : [
              m(
                msg`Close ${plural(
                  { count: labels.length },
                  {
                    one: part`${{ count: labels.length }} terminal`,
                    other: part`${{ count: labels.length }} terminals`,
                  },
                )}?`,
              ),
              m(
                msg`This stops their running processes and clears their histories: ${{ labels: labels.map((label) => `"${label}"`).join(", ") }}.`,
              ),
            ].join("\n"),
        { variant: "destructive" },
        view,
      )) ?? false
    );
  } catch {
    return false;
  } finally {
    pendingConfirmations.delete(view);
  }
}
