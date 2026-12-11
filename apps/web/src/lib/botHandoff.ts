import type { EnvironmentId } from "@t3tools/contracts";

/**
 * A hand-off clicked before the environment's Bot thread exists. The text is held here (not in the
 * composer, which needs a thread ref) until the Bot page finishes ensuring its thread.
 */
const pendingByEnvironment = new Map<string, string>();

// A Bot page already mounted on `view=router` keeps its environment and thread, so a queued
// hand-off would otherwise need a remount to be drained. The version lets it subscribe and react.
const listeners = new Set<() => void>();
let version = 0;

export function queueBotHandoff(environmentId: EnvironmentId, prompt: string): void {
  pendingByEnvironment.set(String(environmentId), prompt);
  version += 1;
  for (const listener of listeners) listener();
}

/** Subscribes to queued hand-offs so a mounted Bot page can drain one without remounting. */
export function subscribeBotHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBotHandoffVersion(): number {
  return version;
}

export function takeBotHandoff(environmentId: EnvironmentId): string | null {
  const key = String(environmentId);
  const prompt = pendingByEnvironment.get(key) ?? null;
  pendingByEnvironment.delete(key);
  return prompt;
}

/**
 * Appends a hand-off to an unsent draft instead of replacing what the reader already typed. A blank
 * draft (or a blank incoming prompt) keeps the other side verbatim.
 */
export function mergeBotHandoffPrompt(
  existing: string | null | undefined,
  incoming: string,
): string {
  if (incoming.trim() === "") return existing ?? "";
  const current = existing ?? "";
  return current.trim() === "" ? incoming : `${current}\n\n${incoming}`;
}

export type BotHandoffIntent = "research" | "implement";

/** A structured instruction so the Bot knows the work item and what is being asked of it. */
export function buildBotWorkItemPrompt(input: {
  readonly title: string;
  readonly workItemId: string;
  readonly projectTitle?: string | undefined;
  readonly intent: BotHandoffIntent;
}): string {
  return [
    input.intent === "research"
      ? "Research this work item and report the affected surface before changing code."
      : "Pick up this work item and drive it to delivery.",
    `Work item: ${input.title}`,
    `Work item id: ${input.workItemId}`,
    ...(input.projectTitle ? [`Project: ${input.projectTitle}`] : []),
  ].join("\n");
}

/** A structured instruction for an external issue link the reader wants Bot to take over. */
export function buildBotIssuePrompt(input: {
  readonly title?: string | undefined;
  readonly provider: string;
  readonly issueId: string;
  readonly url: string;
  readonly intent: BotHandoffIntent;
}): string {
  return [
    input.intent === "research"
      ? "Research this issue and report the affected surface before changing code."
      : "Pick up this issue and drive it through delivery.",
    `Issue: ${input.title?.trim() || `#${input.issueId}`}`,
    `Tracker: ${input.provider}`,
    `Issue id: ${input.issueId}`,
    `URL: ${input.url}`,
  ].join("\n");
}
