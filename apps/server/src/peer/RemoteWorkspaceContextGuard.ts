import {
  type DelegatedTaskAttachedLocalDiff,
  type OrchestrationV2AppThread,
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadHandoff from "./handoff/ThreadHandoff.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** Hard character limit enforced by `t3_thread_launch.message`. */
export const REMOTE_LAUNCH_MESSAGE_MAX_CHARS = 120_000;
const DIFF_BLOCK_MAX_CHARS = 48_000;
const DIFF_BLOCK_MAX_UTF8_BYTES = 64 * 1024;
const MAX_SAMPLE_FILES = 12;

export type WorkspaceContextMode = "auto" | "remote-repo-only" | "attach-local-diff";

interface DirtyCheckoutInfo {
  readonly cwd: string;
  readonly label: string;
  readonly trackedChanged: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
}

const textEncoder = new TextEncoder();

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).length;
}

function parsePorcelainV1Z(stdout: string): {
  readonly trackedChanged: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
} {
  const trackedChanged: Array<string> = [];
  const untracked: Array<string> = [];
  const tokens = stdout.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status === "??") {
      untracked.push(filePath);
    } else {
      trackedChanged.push(filePath);
      // Renames/copies (`R`/`C`) emit the source path as the next NUL-delimited token.
      if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
        index += 1;
      }
    }
  }
  return { trackedChanged, untracked };
}

function isNotGitRepoMessage(stderr: string): boolean {
  return /not a git repository/iu.test(stderr);
}

function isMissingWorkingDirectoryError(message: string): boolean {
  return /working directory does not exist|ENOENT/iu.test(message);
}

/** Collects the real checkout paths a task operates on (worktree, multi-root workspace, or project root). */
const resolveSourceCheckoutPaths = Effect.fn(
  "RemoteWorkspaceContextGuard.resolveSourceCheckoutPaths",
)(function* (input: {
  readonly parentThread?: Pick<
    OrchestrationV2AppThread,
    "projectId" | "worktreePath" | "workspace"
  >;
  readonly sourceProjectId: ProjectId;
}): Effect.fn.Return<
  ReadonlyArray<{ readonly cwd: string; readonly label: string }>,
  OrchestratorMcpFailure,
  ProjectService.ProjectService
> {
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getById(input.sourceProjectId).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Could not read project ${input.sourceProjectId} to check local uncommitted edits: ${error.message}`,
        }),
    ),
  );

  const sameProjectAsParent =
    input.parentThread !== undefined && input.parentThread.projectId === input.sourceProjectId;
  const fallbackTitle = project?.title ?? input.sourceProjectId;

  if (
    sameProjectAsParent &&
    input.parentThread?.workspace?.resources &&
    input.parentThread.workspace.resources.length > 0
  ) {
    return input.parentThread.workspace.resources.map((resource) => ({
      cwd: resource.checkoutRoot,
      label: resource.name || fallbackTitle,
    }));
  }

  if (sameProjectAsParent && input.parentThread?.worktreePath) {
    return [{ cwd: input.parentThread.worktreePath, label: fallbackTitle }];
  }

  if (project === undefined) return [];

  if (project.workspaceConfig?.roots && project.workspaceConfig.roots.length > 0) {
    return project.workspaceConfig.roots.map((root) => ({
      cwd: root.sourcePath,
      label: root.alias || project.title,
    }));
  }

  return [{ cwd: project.workspaceRoot, label: project.title }];
});

const inspectSingleCheckout = Effect.fn("RemoteWorkspaceContextGuard.inspectSingleCheckout")(
  function* (
    gitDriver: GitVcsDriver.GitVcsDriver["Service"],
    target: { readonly cwd: string; readonly label: string },
  ): Effect.fn.Return<
    | { readonly kind: "non-git" }
    | { readonly kind: "clean" }
    | { readonly kind: "dirty"; readonly info: DirtyCheckoutInfo },
    OrchestratorMcpFailure
  > {
    const inside = yield* gitDriver
      .execute({
        operation: "RemoteWorkspaceContextGuard.isInsideWorkTree",
        cwd: target.cwd,
        args: ["rev-parse", "--is-inside-work-tree"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.catch((error) =>
          isMissingWorkingDirectoryError(error.message)
            ? Effect.succeed({
                code: 128,
                exitCode: 128,
                stdout: "",
                stderr: "not a git repository",
                signal: null,
                timedOut: false,
              })
            : Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Could not inspect Git repository state in "${target.label}": ${error.message}`,
                }),
              ),
        ),
      );
    if (inside.exitCode !== 0) {
      // Only treat explicit non-Git directories as non-git; dubious ownership / corrupt metadata fail loudly.
      if (isNotGitRepoMessage(inside.stderr)) {
        return { kind: "non-git" };
      }
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Could not inspect Git repository state in "${target.label}": ${inside.stderr.trim() || `git exited with code ${inside.exitCode}`}. Fix the Git repository or pass workspaceContextMode: "remote-repo-only" to run without checking local edits.`,
      });
    }
    if (inside.stdout.trim() !== "true") {
      return { kind: "non-git" };
    }

    const status = yield* gitDriver
      .execute({
        operation: "RemoteWorkspaceContextGuard.status",
        cwd: target.cwd,
        args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `Failed to check uncommitted edits in "${target.label}": ${error.message}`,
            }),
        ),
      );
    if (status.exitCode !== 0) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Failed to check uncommitted edits in "${target.label}": ${status.stderr.trim() || `git status exited with code ${status.exitCode}`}`,
      });
    }

    const parsed = parsePorcelainV1Z(status.stdout);
    if (parsed.trackedChanged.length === 0 && parsed.untracked.length === 0) {
      return { kind: "clean" };
    }
    return {
      kind: "dirty",
      info: {
        cwd: target.cwd,
        label: target.label,
        trackedChanged: parsed.trackedChanged,
        untracked: parsed.untracked,
      },
    };
  },
);

function appendLinesWithinBudget(
  prefix: string,
  prefixBytes: number,
  text: string,
  maxChars: number,
  maxUtf8Bytes: number,
): { readonly text: string; readonly bytes: number; readonly added: boolean } {
  let output = prefix;
  let outputBytes = prefixBytes;
  let added = false;
  const lines = text.split("\n");
  for (const line of lines) {
    const sep = output.length === 0 ? "" : "\n";
    const lineChars = sep.length + line.length;
    const lineBytes = sep.length + utf8Bytes(line);
    if (output.length + lineChars > maxChars || outputBytes + lineBytes > maxUtf8Bytes) {
      break;
    }
    output += `${sep}${line}`;
    outputBytes += lineBytes;
    added = true;
  }
  return { text: output, bytes: outputBytes, added };
}

/** Splits unified diff text by complete file/hunk boundaries so truncation never cuts mid-line or leaves orphan file headers. */
export function truncateDiffByBoundary(
  diffText: string,
  maxChars: number,
  maxUtf8Bytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxChars <= 0 || maxUtf8Bytes <= 0) {
    return { text: "", truncated: diffText.length > 0 };
  }
  if (diffText.length <= maxChars && utf8Bytes(diffText) <= maxUtf8Bytes) {
    return { text: diffText, truncated: false };
  }
  const fileSections = diffText.split(/(?=^diff --git )/mu).filter((section) => section.length > 0);
  let output = "";
  let outputBytes = 0;
  let keptDiffBody = false;

  for (const section of fileSections) {
    const sectionBytes = utf8Bytes(section);
    if (output.length + section.length <= maxChars && outputBytes + sectionBytes <= maxUtf8Bytes) {
      output += section;
      outputBytes += sectionBytes;
      if (section.startsWith("diff --git ")) keptDiffBody = true;
      continue;
    }
    // Pair the file header with its first hunk so truncation never leaves an orphan `diff --git` line.
    const hunks = section.split(/(?=^@@ )/mu);
    const units =
      hunks.length >= 2 && hunks[0]!.startsWith("diff --git ")
        ? [`${hunks[0]}${hunks[1]}`, ...hunks.slice(2)]
        : hunks;
    for (const unit of units) {
      const unitBytes = utf8Bytes(unit);
      if (output.length + unit.length > maxChars || outputBytes + unitBytes > maxUtf8Bytes) {
        if (!keptDiffBody && unit.includes("diff --git ")) {
          const fallback = appendLinesWithinBudget(
            output,
            outputBytes,
            unit,
            maxChars,
            maxUtf8Bytes,
          );
          output = fallback.text;
          outputBytes = fallback.bytes;
          if (fallback.added) keptDiffBody = true;
        }
        break;
      }
      output += unit;
      outputBytes += unitBytes;
      if (unit.startsWith("diff --git ") || unit.startsWith("@@ ")) keptDiffBody = true;
    }
    break;
  }
  if (output.length === 0 && diffText.length > 0) {
    output = appendLinesWithinBudget("", 0, diffText, maxChars, maxUtf8Bytes).text;
  }
  return { text: output.trimEnd(), truncated: true };
}

const buildDiffAttachment = Effect.fn("RemoteWorkspaceContextGuard.buildDiffAttachment")(function* (
  gitDriver: GitVcsDriver.GitVcsDriver["Service"],
  dirtyCheckouts: ReadonlyArray<DirtyCheckoutInfo>,
  basePromptLength: number,
  reserveChars: number,
): Effect.fn.Return<
  { readonly block: string; readonly meta: DelegatedTaskAttachedLocalDiff },
  OrchestratorMcpFailure
> {
  const sections: Array<string> = [];
  let totalFilesChanged = 0;
  let anyTruncated = false;

  for (const checkout of dirtyCheckouts) {
    totalFilesChanged += checkout.trackedChanged.length + checkout.untracked.length;
    const header = dirtyCheckouts.length > 1 ? `# Repository: ${checkout.label}\n` : "";
    const parts: Array<string> = [];

    if (checkout.untracked.length > 0) {
      parts.push(
        `Untracked files (names only, contents not uploaded):\n${checkout.untracked.map((file) => `- ${file}`).join("\n")}`,
      );
    }

    const readPatch = (args: ReadonlyArray<string>, op: string) =>
      gitDriver
        .execute({
          operation: op,
          cwd: checkout.cwd,
          args,
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Failed to collect local diff for "${checkout.label}": ${error.message}`,
              }),
          ),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.succeed(result.stdout.trim())
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Failed to collect local diff for "${checkout.label}": ${result.stderr.trim() || `git diff exited with code ${result.exitCode}`}`,
                  }),
                ),
          ),
        );

    if (checkout.trackedChanged.length > 0) {
      const staged = yield* readPatch(
        ["diff", "--cached", "--no-color", "--no-ext-diff"],
        "RemoteWorkspaceContextGuard.diffStaged",
      );
      const unstaged = yield* readPatch(
        ["diff", "--no-color", "--no-ext-diff"],
        "RemoteWorkspaceContextGuard.diffUnstaged",
      );
      if (staged.length > 0) parts.push(`## Staged diff\n${staged}`);
      if (unstaged.length > 0) parts.push(`## Unstaged diff\n${unstaged}`);
    }

    if (parts.length > 0) {
      sections.push(`${header}${parts.join("\n\n")}`);
    }
  }

  const combined = sections.join("\n\n");
  const openTagTrue = `<local_uncommitted_diff files_changed="${totalFilesChanged}" truncated="true" note="Read-only snapshot of uncommitted edits on the originating machine. Remote workspace files were not modified.">\n`;
  const closeTag = `\n</local_uncommitted_diff>`;
  const truncationNotice = `\n\n[Diff truncated to fit remote prompt budget; ${totalFilesChanged} modified/untracked file(s) total on the originating machine.]`;
  // Reserve exact separator + XML tags + truncation notice so final remotePrompt never exceeds 120,000 chars.
  const exactWrapperOverhead = 2 + openTagTrue.length + closeTag.length + truncationNotice.length;
  const remainingChars = REMOTE_LAUNCH_MESSAGE_MAX_CHARS - basePromptLength - exactWrapperOverhead;
  if (remainingChars <= 0) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        'Prompt leaves no room within the 120,000-character remote message limit to attach local edits. Shorten the prompt, retry with workspaceContextMode: "remote-repo-only", or move the thread with t3_thread_handoff.',
    });
  }
  const charBudget = Math.min(DIFF_BLOCK_MAX_CHARS, Math.max(0, remainingChars - reserveChars));
  if (charBudget <= 0) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        'Prompt leaves no room within the 120,000-character remote message limit to attach local edits. Shorten the prompt, retry with workspaceContextMode: "remote-repo-only", or move the thread with t3_thread_handoff.',
    });
  }
  const clipped = truncateDiffByBoundary(combined, charBudget, DIFF_BLOCK_MAX_UTF8_BYTES);
  if (clipped.truncated) anyTruncated = true;

  const body = anyTruncated
    ? clipped.text.length > 0
      ? `${clipped.text}${truncationNotice}`
      : truncationNotice.trim()
    : clipped.text;
  const openTag = `<local_uncommitted_diff files_changed="${totalFilesChanged}" truncated="${anyTruncated ? "true" : "false"}" note="Read-only snapshot of uncommitted edits on the originating machine. Remote workspace files were not modified.">\n`;
  const block = `${openTag}${body}${closeTag}`;
  return {
    block,
    meta: { filesChanged: totalFilesChanged, truncated: anyTruncated },
  };
});

/**
 * Checks whether the originating checkout has uncommitted edits before delegating to a remote peer.
 * Never silently syncs files; in `auto` mode stops for explicit three-way confirmation.
 */
export const prepareRemoteWorkspaceContext = Effect.fn(
  "RemoteWorkspaceContextGuard.prepareRemoteWorkspaceContext",
)(function* (input: {
  readonly parentThreadId?: ThreadId | undefined;
  readonly parentThread?:
    | Pick<OrchestrationV2AppThread, "projectId" | "worktreePath" | "workspace">
    | undefined;
  readonly sourceProjectId: ProjectId;
  readonly targetEnvironmentLabel: string;
  readonly basePrompt: string;
  readonly reserveChars?: number | undefined;
  readonly workspaceContextMode?: WorkspaceContextMode | undefined;
  readonly toolName?: "delegate_task" | "t3_thread_launch" | undefined;
}): Effect.fn.Return<
  {
    readonly remotePrompt: string;
    readonly attachedLocalDiff?: DelegatedTaskAttachedLocalDiff;
  },
  OrchestratorMcpFailure,
  ProjectService.ProjectService | GitVcsDriver.GitVcsDriver
> {
  const mode: WorkspaceContextMode = input.workspaceContextMode ?? "auto";
  if (mode === "remote-repo-only") {
    return { remotePrompt: input.basePrompt };
  }

  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const checkouts = yield* resolveSourceCheckoutPaths({
    ...(input.parentThread === undefined ? {} : { parentThread: input.parentThread }),
    sourceProjectId: input.sourceProjectId,
  });
  if (checkouts.length === 0) {
    return { remotePrompt: input.basePrompt };
  }

  const dirtyCheckouts: Array<DirtyCheckoutInfo> = [];
  for (const checkout of checkouts) {
    const inspected = yield* inspectSingleCheckout(gitDriver, checkout);
    if (inspected.kind === "dirty") {
      dirtyCheckouts.push(inspected.info);
    }
  }

  if (dirtyCheckouts.length === 0) {
    return { remotePrompt: input.basePrompt };
  }

  if (mode === "attach-local-diff") {
    const attachment = yield* buildDiffAttachment(
      gitDriver,
      dirtyCheckouts,
      input.basePrompt.length,
      input.reserveChars ?? 0,
    );
    return {
      remotePrompt: `${input.basePrompt}\n\n${attachment.block}`,
      attachedLocalDiff: attachment.meta,
    };
  }

  const toolName = input.toolName ?? "delegate_task";
  const allFiles = dirtyCheckouts.flatMap((checkout) => [
    ...checkout.trackedChanged,
    ...checkout.untracked.map((file) => `${file} (untracked)`),
  ]);
  const sample = allFiles.slice(0, MAX_SAMPLE_FILES).join(", ");
  const overflow =
    allFiles.length > MAX_SAMPLE_FILES ? ` (+${allFiles.length - MAX_SAMPLE_FILES} more)` : "";

  const handoffOption = yield* Effect.serviceOption(ThreadHandoff.ThreadHandoff);
  let handoffHint =
    "2) Move this thread and its edits via `t3_thread_handoff` (do not delegate in parallel).";
  if (Option.isSome(handoffOption) && input.parentThreadId !== undefined) {
    const preflight = yield* handoffOption.value
      .preflight(input.parentThreadId)
      .pipe(Effect.orElseSucceed(() => ({ blockedReason: undefined })));
    if (preflight.blockedReason !== undefined) {
      handoffHint = `2) Thread handoff is unavailable for this thread (${preflight.blockedReason}).`;
    }
  }

  return yield* new OrchestratorMcpFailure({
    code: "workspace_dirty_confirmation_required",
    message: `Cannot silently run this task on "${input.targetEnvironmentLabel}" because the local checkout has ${allFiles.length} uncommitted file(s): ${sample}${overflow}. Ask the user which option they prefer: 1) Retry \`${toolName}\` with \`workspaceContextMode: "attach-local-diff"\` to include a bounded read-only diff snapshot in the remote prompt; ${handoffHint} 3) Retry \`${toolName}\` with \`workspaceContextMode: "remote-repo-only"\` to run against "${input.targetEnvironmentLabel}"'s repository without local edits.`,
  });
});
