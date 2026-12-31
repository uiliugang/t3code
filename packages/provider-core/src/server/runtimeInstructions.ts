import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

export type RuntimeInstructionRole = "parent" | "child";

const isClaudeHarness = (harness?: string | undefined): boolean =>
  harness !== undefined && harness.toLowerCase().includes("claude");

const prWaitPollingGuard = (harness?: string | undefined): string =>
  isClaudeHarness(harness)
    ? "no sleep, loops, gh --watch, Monitor or ScheduleWakeup"
    : "no sleep, loops, or gh --watch";

const parentPullRequestLinking = (harness?: string | undefined): string => `<pull_request_linking>
No-link/keep-open after merge: unlink_pull_request opened PRs (even via CLI), never link; watch only if asked; t3_thread_organize unsettle before merge. Else link created/taken-over/pushed PRs via link_pull_request (full URL, every stack layer; pull_request_create auto-links); report failures; skip read/review/background PRs. watch_pull_request to monitor/babysit or wait on checks/reviews (even after unwatch): push, watch, end turn; else act/hand back; ${prWaitPollingGuard(harness)}; unwatch_pull_request before handback. Use listed pull_request_*, ci_logs, ci_rerun over forge CLIs unless asked. link_issue taken/filed issues; skip read-only.
</pull_request_linking>`;

const childPullRequestLinking = (harness?: string | undefined): string => `<pull_request_linking>
Link PRs you create, take over, or push to via link_pull_request (full URL, every stack layer; pull_request_create links for you); report failures; skip read/review/background PRs. Delegated children never watch or poll PRs, even if told to (no watch_pull_request, ${prWaitPollingGuard(harness)}). After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Use listed pull_request_*, ci_logs, ci_rerun over forge CLIs unless asked. link_issue taken/filed issues; skip read-only.
</pull_request_linking>`;

const sharedPullRequestLinking = (harness?: string | undefined): string => `<pull_request_linking>
No-link/keep-open after merge: unlink_pull_request opened PRs (even via CLI), never link; watch only if asked; t3_thread_organize unsettle before merge. Else link created/taken-over/pushed PRs via link_pull_request (full URL, every stack layer; pull_request_create auto-links); report failures; skip read/review/background PRs. watch_pull_request to monitor/babysit or wait on checks/reviews (even after unwatch): push, watch, end turn; else act/hand back; ${prWaitPollingGuard(harness)}; unwatch_pull_request before handback. Delegated children never watch, even if told to; after PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Use listed pull_request_*, ci_logs, ci_rerun over forge CLIs unless asked. link_issue taken/filed issues; skip read-only.
</pull_request_linking>`;

/**
 * Shared PR/issue linking instructions for callers that do not pass an explicit `role`
 * (includes compact child guardrails, without Claude-only polling tool names).
 */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = sharedPullRequestLinking();

/** Role- and harness-aware PR/issue linking instructions. */
export function buildPullRequestLinkingInstructions(options?: {
  readonly harness?: string | undefined;
  readonly role?: RuntimeInstructionRole | undefined;
}): string {
  if (options?.role === "child") return childPullRequestLinking(options.harness);
  if (options?.role === "parent") return parentPullRequestLinking(options.harness);
  return sharedPullRequestLinking(options?.harness);
}

export interface RuntimeInfoInput {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Formats the single-line `<runtime_info>` identity and link formatting block. */
export function buildRuntimeInfoBlock(runtime: RuntimeInfoInput): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  return `<runtime_info>If asked, you're running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. Otherwise don't mention it. Embed media with Markdown image syntax and absolute paths. Cite files with absolute Markdown links: [http.ts:42](/abs/path/http.ts:42). Inline code paths become clickable file links too; quote literal config/import paths in fenced code blocks, not inline code.</runtime_info>`;
}

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(
  runtime: RuntimeInfoInput & {
    /** False when the session's system prompt already carries the linking instructions. */
    readonly pullRequestLinking?: boolean;
    /** Adds the folder list of a multi-folder thread. */
    readonly runtimePolicy?:
      | Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspaceFolders">
      | undefined;
    readonly role?: RuntimeInstructionRole | undefined;
  },
): string {
  const runtimeInfo = buildRuntimeInfoBlock(runtime);
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  return [
    runtimeInfo,
    ...(runtime.pullRequestLinking === false
      ? []
      : [
          buildPullRequestLinkingInstructions({
            harness: runtime.harness,
            role: runtime.role,
          }),
        ]),
    ...(workspace === "" ? [] : [workspace]),
  ].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspaceFolders">,
): string {
  const workspace = runtimePolicy.workspaceFolders;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
