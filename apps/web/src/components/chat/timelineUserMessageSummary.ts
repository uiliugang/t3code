/**
 * A scheduled automation shows its own task name. Only when that name is missing does the
 * prompt excerpt stand in, and privacy mode replaces just that excerpt with a neutral line.
 */
export function automationMessageSummary(
  taskTitle: string | undefined,
  text: string,
  privacyEnabled: boolean,
  hidden: string,
): string {
  if (taskTitle !== undefined) return taskTitle;
  return privacyEnabled ? hidden : (text.trim().split(/\r?\n/, 1)[0] ?? "");
}
