/**
 * Read-only pre-triage for newly opened or assigned tracker issues: a watermark snapshot that never
 * back-fills, plus three summary lines and four local actions. It writes no tracker, code, or PR.
 *
 * @module assistant/BotIssueTriageService
 */
import {
  CommandId,
  IsoDateTime,
  MessageId,
  type BotRouterActOnTriageResult,
  type BotRouterInboxItem,
  BotRouterInboxTriagePayload,
  type BotRouterTriageAction,
  type IssueListEntry,
  type IssueTrackerKind,
  ProjectId,
  type ServerSettings,
  type WorkItemId,
  TrimmedNonEmptyString,
  parseBranchIssueUrl,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as WorkItemService from "../work-items/WorkItemService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { resolveBotModelSelection, resolveRuntimeModeForProvider } from "./BotService.ts";
import { BOT_FOLDER } from "./botCharter.ts";

const STATE_VERSION = 1;
const MAX_SEEN_URLS = 500;
const MAX_IGNORED_URLS = 1_000;
const MAX_PENDING_PROPOSALS = 20;
const MAX_TRIAGE_PER_SWEEP = 3;
const LIST_LIMIT = 30;
const BASELINE_PAGE_LIMIT = 100;
const BASELINE_MAX_PAGES = 2;
const MAX_SCAN_PATHS = 60;
const MAX_SCAN_ENTRIES = 400;
const MAX_SCAN_DEPTH = 2;
const ISSUE_BODY_PROMPT_MAX_CHARS = 4_000;
const TRIAGE_TIMEOUT = "15 seconds";

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".t3",
  ".repos",
  "target",
]);

const PersistedTriageProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  projectId: Schema.String,
  projectTitle: TrimmedNonEmptyString,
  tracker: Schema.String,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  issueKey: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  issueUrl: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  problemSummary: Schema.String,
  suspectedFiles: Schema.Array(Schema.String),
  missingInfo: Schema.String,
  clarificationPrompt: Schema.String,
});
type PersistedTriageProposal = typeof PersistedTriageProposal.Type;

const TriageState = Schema.Struct({
  version: Schema.Literal(STATE_VERSION),
  watermarkIso: Schema.NullOr(Schema.String),
  baselineComplete: Schema.Boolean,
  seenUrls: Schema.Record(Schema.String, Schema.String),
  ignoredUrls: Schema.Record(Schema.String, Schema.String),
  pendingProposals: Schema.Array(PersistedTriageProposal),
});
type TriageState = typeof TriageState.Type;

const decodeTriageState = Schema.decodeUnknownOption(Schema.fromJsonString(TriageState));
const decodeInboxTriagePayload = Schema.decodeOption(BotRouterInboxTriagePayload);
const encodeTriageState = Schema.encodeSync(fromJsonStringPretty(TriageState));

const TriageReply = Schema.Struct({
  problemSummary: Schema.String,
  suspectedFiles: Schema.Array(Schema.String),
  missingInfo: Schema.String,
  clarificationPrompt: Schema.String,
});

export class BotIssueTriageService extends Context.Service<
  BotIssueTriageService,
  {
    /** Reset or start the watermark whenever the relevant settings change. */
    readonly syncSettings: (settings: ServerSettings) => Effect.Effect<void>;
    /** Analyze at most a few new issues and add three-line proposals to the Router inbox. */
    readonly sweepNewIssues: () => Effect.Effect<void>;
    /** Pending proposals, minus any issue an active work item already tracks. */
    readonly listPendingInboxItems: (
      trackedDeliveryUrls: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<BotRouterInboxItem>>;
    /** The `X` on a card is a permanent ignore, not a transient dismissal. */
    readonly ignoreProposal: (itemId: string) => Effect.Effect<{ readonly ok: boolean }>;
    readonly actOnProposal: (
      itemId: string,
      action: BotRouterTriageAction,
    ) => Effect.Effect<BotRouterActOnTriageResult>;
  }
>()("t3/assistant/BotIssueTriageService") {}

/** A URL that compares equal across trackers' spellings and local delivery records. */
export function canonicalizeIssueUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return trimmed;
  const parsed = parseBranchIssueUrl(trimmed);
  if (parsed !== null) return parsed.url;
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${pathname}${url.search}`;
  } catch {
    return trimmed.replace(/#.*$/u, "").replace(/\/+$/u, "");
  }
}

/** Only `http:` and `https:` links may become a clickable issue URL anywhere in the UI. */
function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const failure = (action: BotRouterTriageAction, message: string): BotRouterActOnTriageResult => ({
  ok: false,
  action,
  threadId: null,
  laneThreadId: null,
  workItemId: null,
  clarificationPrompt: null,
  message,
});

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

/** Caps a multi-line value without collapsing its line breaks. */
function capText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function firstMeaningfulLine(value: string): string {
  for (const line of value.split(/\r?\n/u)) {
    const stripped = line
      .replace(/^#{1,6}\s*/u, "")
      .replace(/^[-*+]\s+/u, "")
      .replace(/^>\s?/u, "")
      .trim();
    if (stripped.length > 0) return stripped;
  }
  return "";
}

const emptyState = (): TriageState => ({
  version: STATE_VERSION,
  watermarkIso: null,
  baselineComplete: false,
  seenUrls: {},
  ignoredUrls: {},
  pendingProposals: [],
});

/** Keeps the newest entries in an insertion-ordered URL record. */
function trimRecord(record: Record<string, string>, max: number): Record<string, string> {
  const keys = Object.keys(record);
  if (keys.length <= max) return record;
  const kept = keys.slice(keys.length - max);
  const next: Record<string, string> = {};
  for (const key of kept) next[key] = record[key]!;
  return next;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const projects = yield* ProjectService.ProjectService;
  const trackerIssues = yield* Effect.serviceOption(IssueService.IssueService);
  const workItems = yield* Effect.serviceOption(WorkItemService.WorkItemService);
  const threadLaunch = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const threadIssues = yield* Effect.serviceOption(ThreadIssueService.ThreadIssueService);
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const stateMutex = yield* Semaphore.make(1);
  const sweepLock = yield* Semaphore.make(1);
  /** Items whose one-click action is running, so a double click cannot launch twice. */
  const inFlightItems = new Set<string>();

  let state: TriageState | null = null;

  const nowIso = Effect.fnUntraced(function* () {
    return IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
  });

  const botWorkspaceDir = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  });

  const statePath = Effect.fnUntraced(function* () {
    return path.join(yield* botWorkspaceDir(), "triage-state.json");
  });

  const loadState = Effect.fnUntraced(function* () {
    if (state !== null) return state;
    const filePath = yield* statePath();
    const contents = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (contents === null) {
      state = emptyState();
      return state;
    }
    const decoded = Option.getOrElse(decodeTriageState(contents), emptyState);
    // A persisted card with a non-HTTP link must never reach the UI as a clickable target.
    state = {
      ...decoded,
      pendingProposals: decoded.pendingProposals.filter((proposal) =>
        isSafeHttpUrl(proposal.issueUrl),
      ),
    };
    return state;
  });

  const persist = Effect.fnUntraced(function* (next: TriageState) {
    const filePath = yield* statePath();
    yield* writeFileStringAtomically({
      filePath,
      contents: `${encodeTriageState(next)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot triage state write failed", { filePath, cause }),
      ),
    );
  });

  const botWorkspaceProjectIds = Effect.fnUntraced(function* () {
    const root = path.resolve(yield* botWorkspaceDir());
    const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    return new Set(
      shells.filter((shell) => path.resolve(shell.workspaceRoot) === root).map((shell) => shell.id),
    );
  });

  const seenKey = (entry: IssueListEntry) => canonicalizeIssueUrl(entry.url);

  /** Records a snapshot of the open assigned backlog without proposing anything. */
  const initializeWatermark = Effect.fnUntraced(function* () {
    if (Option.isNone(trackerIssues)) return;
    const started = yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const current = yield* loadState();
        if (current.watermarkIso !== null) return null;
        const watermarkIso = DateTime.formatIso(yield* DateTime.now);
        const next: TriageState = { ...current, watermarkIso, baselineComplete: false };
        state = next;
        yield* persist(next);
        return watermarkIso;
      }),
    );
    if (started === null) return;

    const excludeProjectIds = yield* botWorkspaceProjectIds();
    let cursors: Readonly<Record<string, string>> | undefined;
    let baselineComplete = true;
    const seen: Record<string, string> = {};

    for (let page = 0; page < BASELINE_MAX_PAGES; page += 1) {
      const result = yield* trackerIssues.value
        .list({
          state: "open",
          involvement: "assigned",
          sort: "updated",
          limit: BASELINE_PAGE_LIMIT,
          ...(excludeProjectIds.size > 0 ? { excludeProjectIds: [...excludeProjectIds] } : {}),
          ...(cursors === undefined ? {} : { cursors }),
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result === null) {
        baselineComplete = false;
        break;
      }
      for (const entry of result.entries) {
        const key = seenKey(entry);
        if (key.length > 0) seen[key] = entry.updatedAt;
      }
      if (result.errors.length > 0) baselineComplete = false;
      const next = result.nextCursors;
      if (Object.keys(next).length === 0) break;
      cursors = next;
      if (page === BASELINE_MAX_PAGES - 1) baselineComplete = false;
    }

    yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const current = yield* loadState();
        if (current.watermarkIso !== started) return;
        const mergedSeen = { ...current.seenUrls, ...seen };
        // Once the snapshot outgrows the cap, eviction can hide old issues from deduplication, so
        // "newly assigned" detection must fall back to the conservative created-at comparison.
        const evicted = Object.keys(mergedSeen).length > MAX_SEEN_URLS;
        const next: TriageState = {
          ...current,
          baselineComplete: baselineComplete && !evicted,
          seenUrls: trimRecord(mergedSeen, MAX_SEEN_URLS),
        };
        state = next;
        yield* persist(next);
      }),
    );
  });

  const syncSettings: BotIssueTriageService["Service"]["syncSettings"] = Effect.fnUntraced(
    function* (settings) {
      if (!settings.botAutoTriageNewIssues || !settings.botEnabled) {
        yield* stateMutex.withPermit(
          Effect.gen(function* () {
            const current = yield* loadState();
            if (current.watermarkIso === null && !current.baselineComplete) return;
            // Keep ignores and pending cards: only the watermark is invalidated, so turning the
            // switch back on starts from that moment instead of replaying the backlog. Turning the
            // whole Bot off runs the same reset, so a long pause cannot backfill those issues.
            const next: TriageState = {
              ...current,
              watermarkIso: null,
              baselineComplete: false,
            };
            state = next;
            yield* persist(next);
          }),
        );
        return;
      }
      yield* initializeWatermark();
    },
  );

  /** Reads only shallow directory names and file paths, never file contents. */
  const scanWorkspacePaths = Effect.fn("BotIssueTriageService.scanWorkspacePaths")(function* (
    root: string,
    text: string,
  ) {
    const tokens = new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_./-]+/u)
        .filter((token) => token.length >= 3),
    );
    const found: Array<{ readonly relative: string; readonly score: number }> = [];
    let visited = 0;

    const walk: (directory: string, depth: number) => Effect.Effect<void> = Effect.fn(
      "BotIssueTriageService.scanWorkspacePaths.walk",
    )(function* (directory: string, depth: number) {
      if (depth > MAX_SCAN_DEPTH || found.length >= MAX_SCAN_PATHS || visited >= MAX_SCAN_ENTRIES)
        return;
      const names = yield* fileSystem
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of names) {
        if (found.length >= MAX_SCAN_PATHS || visited >= MAX_SCAN_ENTRIES) return;
        if (name.startsWith(".") && name !== ".github") continue;
        if (SKIPPED_DIRECTORIES.has(name)) continue;
        const absolute = path.join(directory, name);
        // `lstat` never follows a link, so a symlink cannot pull paths from outside the workspace
        // into a proposal.
        const info = yield* fileSystem.lstat(absolute).pipe(Effect.orElseSucceed(() => null));
        if (info === null) continue;
        visited += 1;
        if (info.type === "SymbolicLink") continue;
        if (info.type === "Directory") {
          yield* walk(absolute, depth + 1);
          continue;
        }
        if (info.type !== "File") continue;
        const relative = path.relative(root, absolute);
        const base = name.toLowerCase().replace(/\.[^.]+$/u, "");
        let score = 0;
        if (tokens.has(base)) score += 3;
        for (const token of tokens) {
          if (token.length >= 4 && base.includes(token)) score += 1;
        }
        if (score > 0) found.push({ relative, score });
      }
    });

    yield* walk(root, 1);
    return found
      .toSorted(
        (left, right) => right.score - left.score || left.relative.localeCompare(right.relative),
      )
      .slice(0, 5)
      .map((entry) => entry.relative);
  });

  const fallbackSummary = (
    entry: IssueListEntry,
    body: string,
    files: ReadonlyArray<string>,
  ): BotRouterInboxTriagePayload => {
    const problem = firstMeaningfulLine(body);
    const hasDetail = body.trim().length >= 120;
    // Trackers occasionally return a blank title; the display key is a stable, useful fallback.
    const title = entry.title.trim().length > 0 ? entry.title : entry.displayKey;
    return {
      projectId: entry.projectId,
      projectTitle: entry.projectTitle,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      issueKey: entry.key,
      displayKey: entry.displayKey,
      issueUrl: entry.url,
      title: truncate(title, 300),
      problemSummary: truncate(problem.length > 0 ? problem : title, 320),
      suspectedFiles: files
        .map((file) => truncate(file, 200))
        .filter((file) => file.length > 0)
        .slice(0, 8),
      missingInfo: truncate(
        hasDetail
          ? "Confirm which surfaces are in scope and how the fix should be verified."
          : "The issue has little or no detail, so reproduction, expected behavior, and scope are unclear.",
        320,
      ),
      clarificationPrompt: capText(
        [
          `Before starting on ${entry.displayKey} "${truncate(title, 200)}" (${entry.url}), please clarify:`,
          hasDetail
            ? "- Which surfaces are in scope, and how should the fix be verified?"
            : "- What is the reproduction, expected behavior, and scope?",
        ].join("\n"),
        1_200,
      ),
    };
  };

  const analyzeEntry = Effect.fnUntraced(function* (
    entry: IssueListEntry,
    settings: ServerSettings,
    workspaceRoot: string,
  ) {
    const detail = Option.isSome(trackerIssues)
      ? yield* trackerIssues.value
          .detail({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
          })
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const body = detail?.body ?? "";
    const files = yield* scanWorkspacePaths(workspaceRoot, `${entry.title}\n${body}`).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    const fallback = fallbackSummary(entry, body, files);

    const selection = settings.textGenerationModelSelection;
    const generator = textGeneratorForSelection(settings, selection.instanceId);
    if (generator === undefined || !generator.enabled || Option.isNone(textGenerators))
      return fallback;
    const runner = yield* textGenerators.value
      .runner(selection.instanceId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (runner === undefined) return fallback;

    const prompt = [
      "You pre-triage one newly assigned tracker issue in read-only mode.",
      "Never change code, run repository commands, comment on the tracker, or open a pull request.",
      "",
      `Issue: ${entry.displayKey}: ${entry.title}`,
      `Project: ${entry.projectTitle}`,
      `URL: ${entry.url}`,
      "",
      "Issue body:",
      body.length === 0
        ? "(no body)"
        : Array.from(body).slice(0, ISSUE_BODY_PROMPT_MAX_CHARS).join(""),
      "",
      "Shallow workspace file hints (only use these paths; never invent files):",
      files.length === 0 ? "(none inferred)" : files.map((file) => `- ${file}`).join("\n"),
      "",
      "Return only JSON with these exact fields:",
      '{"problemSummary":string,"suspectedFiles":string[],"missingInfo":string,"clarificationPrompt":string}',
      "",
      "Rules:",
      "- problemSummary: one concise line describing the problem and its impact.",
      "- suspectedFiles: at most 5 paths from the hints above; an empty array when nothing fits.",
      "- missingInfo: one concise line naming what is missing or must be clarified.",
      "- clarificationPrompt: a short question the user can send to the coding agent, naming the issue.",
    ].join("\n");

    const request: TextGenerationOperations.Request<typeof TriageReply> = {
      operation: "generateReviewGuide",
      cwd: config.baseDir,
      prompt,
      outputSchema: TriageReply,
      modelSelection: selection,
      responseTimeout: TRIAGE_TIMEOUT,
    };

    const reply = yield* runner(request).pipe(
      Effect.timeoutOption(TRIAGE_TIMEOUT),
      Effect.map(Option.getOrElse(() => null)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot issue triage generation failed", {
              issueUrl: entry.url,
              cause,
            }).pipe(Effect.as(null)),
      ),
    );
    if (reply === null) return fallback;

    // A blank model field is a failed generation, not a valid empty answer; keep the useful
    // deterministic line instead of overwriting it with an empty string.
    const preferable = (candidate: string, fallbackValue: string) =>
      candidate.trim().length > 0 ? candidate : fallbackValue;
    return {
      ...fallback,
      problemSummary: truncate(preferable(reply.problemSummary, fallback.problemSummary), 320),
      suspectedFiles: reply.suspectedFiles
        .map((file) => truncate(file, 200))
        .filter((file) => file.length > 0)
        .slice(0, 8),
      missingInfo: truncate(preferable(reply.missingInfo, fallback.missingInfo), 320),
      clarificationPrompt: capText(
        preferable(reply.clarificationPrompt, fallback.clarificationPrompt),
        1_200,
      ),
    } satisfies BotRouterInboxTriagePayload;
  });

  const trackedDeliveryUrls = Effect.fnUntraced(function* () {
    if (Option.isNone(workItems)) return new Set<string>();
    const items = yield* workItems.value.listActiveFull(200).pipe(Effect.orElseSucceed(() => []));
    const urls = new Set<string>();
    for (const item of items) {
      const url = item.delivery?.issue.url;
      if (url !== undefined) urls.add(canonicalizeIssueUrl(url));
    }
    return urls;
  });

  /**
   * Re-reads the live switch and watermark before analyzing one candidate, so a settings change
   * during a slow sweep never produces a card from the previous snapshot.
   */
  const sweepCandidateStillCurrent = Effect.fnUntraced(function* (
    snapshot: TriageState,
    key: string,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || !settings.botAutoTriageNewIssues) return false;
    return yield* stateMutex.withPermit(
      Effect.gen(function* () {
        const live = yield* loadState();
        return (
          live.watermarkIso === snapshot.watermarkIso &&
          live.ignoredUrls[key] === undefined &&
          live.seenUrls[key] === undefined
        );
      }),
    );
  });

  const sweepNewIssues: BotIssueTriageService["Service"]["sweepNewIssues"] = Effect.fnUntraced(
    function* () {
      if (Option.isNone(trackerIssues)) return;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null) return;
      if (!settings.botEnabled || !settings.botAutoTriageNewIssues || settings.botThreadId === null)
        return;
      const shouldRun = yield* backgroundPolicy.shouldRunHostWork.pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!shouldRun) return;

      yield* sweepLock.withPermit(
        Effect.gen(function* () {
          const current = yield* stateMutex.withPermit(loadState());
          if (current.watermarkIso === null) {
            yield* initializeWatermark();
            return;
          }
          if (current.pendingProposals.length >= MAX_PENDING_PROPOSALS) return;
          const watermarkMs = Date.parse(current.watermarkIso);
          if (Number.isNaN(watermarkMs)) return;

          const excludeProjectIds = yield* botWorkspaceProjectIds();
          const result = yield* trackerIssues.value
            .list({
              state: "open",
              involvement: "assigned",
              sort: "updated",
              limit: LIST_LIMIT,
              ...(excludeProjectIds.size > 0 ? { excludeProjectIds: [...excludeProjectIds] } : {}),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (result === null) return;

          const tracked = yield* trackedDeliveryUrls();
          const excludedProposalKeys = new Set(
            current.pendingProposals.map((proposal) => canonicalizeIssueUrl(proposal.issueUrl)),
          );
          const candidatesInBatch = new Set<string>();
          const candidates = result.entries
            .filter((entry) => !excludeProjectIds.has(entry.projectId))
            .filter((entry) => {
              const key = seenKey(entry);
              if (key.length === 0) return false;
              if (!isSafeHttpUrl(entry.url)) return false;
              if (candidatesInBatch.has(key)) return false;
              if (current.seenUrls[key] !== undefined) return false;
              if (current.ignoredUrls[key] !== undefined) return false;
              if (excludedProposalKeys.has(key)) return false;
              if (tracked.has(key)) return false;
              const createdMs = Date.parse(entry.createdAt);
              const updatedMs = Date.parse(entry.updatedAt);
              const newlyCreated = !Number.isNaN(createdMs) && createdMs >= watermarkMs;
              const newlyAssigned =
                current.baselineComplete && !Number.isNaN(updatedMs) && updatedMs >= watermarkMs;
              if (!newlyCreated && !newlyAssigned) return false;
              candidatesInBatch.add(key);
              return true;
            })
            .toSorted(
              (left, right) =>
                Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
                left.key.localeCompare(right.key),
            )
            .slice(0, MAX_TRIAGE_PER_SWEEP);

          if (candidates.length === 0) return;

          const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
          const shellById = new Map(shells.map((shell) => [String(shell.id), shell]));

          yield* Effect.forEach(
            candidates,
            (entry) =>
              Effect.gen(function* () {
                const shell = shellById.get(String(entry.projectId));
                if (shell === undefined) return;
                const key = seenKey(entry);
                // Generating a summary can take seconds. If the switch flipped off or the
                // watermark moved while it ran, this card would belong to a stale snapshot.
                const stillCurrent = yield* sweepCandidateStillCurrent(current, key);
                if (!stillCurrent) return;
                const payload = yield* analyzeEntry(entry, settings, shell.workspaceRoot);
                const id = `triage:${yield* random
                  .uuidV4()
                  .pipe(Effect.orElseSucceed(() => `${entry.key}-${candidatesInBatch.size}`))}`;
                yield* stateMutex.withPermit(
                  Effect.gen(function* () {
                    const liveSettings = yield* serverSettings.getSettings.pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (
                      liveSettings === null ||
                      !liveSettings.botEnabled ||
                      !liveSettings.botAutoTriageNewIssues
                    )
                      return;
                    const live = yield* loadState();
                    if (live.watermarkIso !== current.watermarkIso) return;
                    if (live.ignoredUrls[key] !== undefined) return;
                    if (live.seenUrls[key] !== undefined) return;
                    if (live.pendingProposals.length >= MAX_PENDING_PROPOSALS) return;
                    if (
                      live.pendingProposals.some(
                        (proposal) => canonicalizeIssueUrl(proposal.issueUrl) === key,
                      )
                    )
                      return;
                    const proposal: PersistedTriageProposal = {
                      id,
                      createdAt: yield* nowIso(),
                      ...payload,
                    };
                    const pendingProposals = [...live.pendingProposals, proposal].slice(
                      -MAX_PENDING_PROPOSALS,
                    );
                    const mergedSeen = { ...live.seenUrls, [key]: entry.updatedAt };
                    // Evicting a seen URL makes an old issue look new; drop "newly assigned"
                    // detection so the trimmed snapshot can never re-propose the backlog.
                    const evicted = Object.keys(mergedSeen).length > MAX_SEEN_URLS;
                    const next: TriageState = {
                      ...live,
                      baselineComplete: live.baselineComplete && !evicted,
                      seenUrls: trimRecord(mergedSeen, MAX_SEEN_URLS),
                      pendingProposals,
                    };
                    state = next;
                    yield* persist(next);
                  }),
                );
              }),
            { concurrency: 1, discard: true },
          );
        }),
      );
    },
  );

  const listPendingInboxItems: BotIssueTriageService["Service"]["listPendingInboxItems"] =
    Effect.fnUntraced(function* (trackedDeliveryUrls) {
      const current = yield* stateMutex.withPermit(loadState());
      const items: Array<BotRouterInboxItem> = [];
      for (const proposal of current.pendingProposals) {
        if (trackedDeliveryUrls.has(canonicalizeIssueUrl(proposal.issueUrl))) continue;
        // Validate every persisted card against the wire contract: one malformed legacy entry must
        // be skipped, never fail the whole `bot.router.getOverview` RPC.
        const decoded = decodeInboxTriagePayload({
          projectId: ProjectId.make(proposal.projectId),
          projectTitle: proposal.projectTitle,
          tracker: proposal.tracker as IssueTrackerKind,
          host: proposal.host,
          scope: proposal.scope,
          issueKey: proposal.issueKey,
          displayKey: proposal.displayKey,
          issueUrl: proposal.issueUrl,
          title: proposal.title,
          problemSummary: proposal.problemSummary,
          suspectedFiles: proposal.suspectedFiles,
          missingInfo: proposal.missingInfo,
          clarificationPrompt: proposal.clarificationPrompt,
        });
        if (Option.isNone(decoded)) continue;
        const triage = decoded.value;
        if (!isSafeHttpUrl(triage.issueUrl)) continue;
        items.push({
          id: proposal.id,
          kind: "triage_proposal",
          targetThreadId: null,
          targetTitle: triage.title,
          laneThreadId: null,
          summary: `${triage.displayKey} · ${triage.title}`,
          detail: null,
          requestId: null,
          createdAt: proposal.createdAt,
          resolvedAt: null,
          triage,
        });
      }
      return items;
    });

  const ignoreProposal: BotIssueTriageService["Service"]["ignoreProposal"] = Effect.fnUntraced(
    function* (itemId) {
      return yield* stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const proposal = current.pendingProposals.find((entry) => entry.id === itemId);
          if (proposal === undefined) return { ok: false };
          const key = canonicalizeIssueUrl(proposal.issueUrl);
          const next: TriageState = {
            ...current,
            ignoredUrls: trimRecord(
              { ...current.ignoredUrls, [key]: DateTime.formatIso(yield* DateTime.now) },
              MAX_IGNORED_URLS,
            ),
            pendingProposals: current.pendingProposals.filter((entry) => entry.id !== itemId),
          };
          state = next;
          yield* persist(next);
          return { ok: true };
        }),
      );
    },
  );

  /** Removing a card and saving must finish even if the caller is interrupted. */
  const removeProposalUninterruptibly = (itemId: string) =>
    Effect.uninterruptible(
      stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const pendingProposals = current.pendingProposals.filter((entry) => entry.id !== itemId);
          if (pendingProposals.length === current.pendingProposals.length) return;
          const next: TriageState = { ...current, pendingProposals };
          state = next;
          yield* persist(next);
        }),
      ),
    );

  const triageText = (proposal: PersistedTriageProposal) =>
    [
      `Work on tracker issue ${proposal.displayKey}: ${proposal.title}`,
      `Issue URL: ${proposal.issueUrl}`,
      `Project: ${proposal.projectTitle}`,
      "",
      "Read-only pre-triage:",
      `- Problem: ${proposal.problemSummary}`,
      `- Suspected files: ${
        proposal.suspectedFiles.length === 0
          ? "no files inferred yet"
          : proposal.suspectedFiles.join(", ")
      }`,
      `- Missing info: ${proposal.missingInfo}`,
      "",
      "This triage is a starting point only. Confirm the real scope before editing.",
    ].join("\n");

  const actOnProposal: BotIssueTriageService["Service"]["actOnProposal"] = Effect.fnUntraced(
    function* (itemId, action) {
      const claimed = yield* stateMutex.withPermit(
        Effect.gen(function* () {
          const current = yield* loadState();
          const proposal = current.pendingProposals.find((entry) => entry.id === itemId);
          if (proposal === undefined) return { tag: "missing" as const };
          if (inFlightItems.has(itemId)) return { tag: "busy" as const };
          inFlightItems.add(itemId);
          return { tag: "claimed" as const, proposal };
        }),
      );
      if (claimed.tag !== "claimed")
        return failure(
          action,
          claimed.tag === "busy"
            ? "This proposal is already being handled."
            : "This proposal is no longer pending.",
        );

      return yield* Effect.gen(function* () {
        const proposal = claimed.proposal;

        if (action === "ignore") {
          const result = yield* ignoreProposal(itemId);
          return result.ok
            ? ({
                ok: true,
                action,
                threadId: null,
                laneThreadId: null,
                workItemId: null,
                clarificationPrompt: null,
                message: "Ignored. This issue will not be proposed again.",
              } satisfies BotRouterActOnTriageResult)
            : failure(action, "This proposal is no longer pending.");
        }

        if (action === "clarify") {
          yield* removeProposalUninterruptibly(itemId);
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          return {
            ok: true,
            action,
            threadId: settings?.botThreadId ?? null,
            laneThreadId: null,
            workItemId: null,
            clarificationPrompt: proposal.clarificationPrompt,
            message: null,
          } satisfies BotRouterActOnTriageResult;
        }

        if (action === "add_todo") {
          if (Option.isNone(workItems))
            return failure(action, "Work items are unavailable in this environment.");
          const created = yield* workItems.value
            .mutate({
              type: "create",
              commandId: CommandId.make(`bot-triage-todo:${itemId}`),
              projectId: ProjectId.make(proposal.projectId),
              title: TrimmedNonEmptyString.make(proposal.title),
              description: triageText(proposal),
              constraints: [],
              acceptanceCriteria: [],
              priority: "P3",
              sources: [],
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot triage Todo creation failed", {
                      itemId,
                      cause,
                    }).pipe(Effect.as(null)),
              ),
            );
          if (created === null)
            return failure(action, "Could not add this issue to the Todo list.");
          yield* removeProposalUninterruptibly(itemId);
          return {
            ok: true,
            action,
            threadId: null,
            laneThreadId: null,
            workItemId: created.item.id,
            clarificationPrompt: null,
            message: "Added to the Todo list.",
          } satisfies BotRouterActOnTriageResult;
        }

        // start_lane: launch one visible top-level thread and let the caller bind its lane.
        if (Option.isNone(threadLaunch) || Option.isNone(providerRegistry))
          return failure(action, "Thread launching is unavailable in this environment.");
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings === null) return failure(action, "Server settings are unavailable.");
        const shell = yield* projects
          .getShell(ProjectId.make(proposal.projectId))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(shell)) return failure(action, "The project no longer exists.");
        const projectShell = shell.value;
        const botRoot = path.resolve(yield* botWorkspaceDir());
        if (path.resolve(projectShell.workspaceRoot) === botRoot)
          return failure(action, "The Bot coordination workspace is not a development target.");

        const providers = yield* providerRegistry.value.getProviders.pipe(
          Effect.orElseSucceed(() => []),
        );
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const modelSelection = resolveBotModelSelection({
          settings,
          providers,
          projectId: projectShell.id,
          now,
        });
        if (modelSelection === null)
          return failure(action, "No enabled provider or model is available for a new thread.");
        const { settings: projectSettings } = resolveProjectSettings(settings, projectShell.id);
        const runtimeMode = resolveRuntimeModeForProvider(
          projectSettings.defaultRuntimeMode,
          providers,
          modelSelection,
        );

        const nonGit = yield* threadLaunch.value
          .isNonGitProject(projectShell.id)
          .pipe(Effect.orElseSucceed(() => true));
        let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy = {
          type: "root",
        };
        if (!nonGit) {
          const branch =
            git !== undefined && Option.isSome(git)
              ? yield* git.value
                  .readCurrentBranch(projectShell.workspaceRoot)
                  .pipe(Effect.orElseSucceed(() => null))
              : null;
          if (branch !== null && branch.length > 0) {
            workspaceStrategy = {
              type: "worktree",
              baseRef: branch,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            };
          }
        }

        const commandId = CommandId.make(`bot-triage-launch:${itemId}`);
        const launched = yield* threadLaunch.value
          .launch({
            commandId,
            projectId: projectShell.id,
            title: proposal.title,
            titleRenamed: true,
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            workspaceStrategy,
            initialMessage: {
              messageId: MessageId.make(`bot-triage-init:${itemId}`),
              text: triageText(proposal),
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot triage thread launch failed", {
                    itemId,
                    issueUrl: proposal.issueUrl,
                    cause,
                  }).pipe(Effect.as(null)),
            ),
          );
        if (launched === null) return failure(action, "Could not start a thread for this issue.");

        // The thread exists now, so removing the card must survive an interrupt; otherwise a retry
        // would launch a second thread for the same proposal.
        yield* removeProposalUninterruptibly(itemId);

        let workItemId: WorkItemId | null = null;
        const issue = parseBranchIssueUrl(proposal.issueUrl);
        if (issue !== null && Option.isSome(workItems)) {
          const linked = yield* workItems.value
            .associateIssue({
              projectId: projectShell.id,
              threadId: launched.threadId,
              issue,
              title: proposal.title,
              automatic: true,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot triage issue association failed", {
                      threadId: launched.threadId,
                      cause,
                    }).pipe(Effect.as(null)),
              ),
            );
          workItemId = linked?.id ?? null;
        }
        // The thread issue link takes the tracker identity from the proposal itself, so it works
        // for Linear, GitLab, and GitHub Enterprise URLs that `parseBranchIssueUrl` does not parse.
        if (Option.isSome(threadIssues)) {
          yield* threadIssues.value
            .link({
              threadId: launched.threadId,
              ref: {
                projectId: projectShell.id,
                tracker: proposal.tracker as IssueTrackerKind,
                host: proposal.host,
                scope: proposal.scope,
                key: proposal.issueKey,
              },
              url: proposal.issueUrl,
              displayKey: proposal.displayKey,
              title: proposal.title,
              source: "agent",
            })
            .pipe(Effect.ignore);
        }
        // Re-read settings after the launch: a concurrent settings change must not be clobbered by
        // the snapshot taken before the thread existed.
        const latestSettings = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (latestSettings !== null && !latestSettings.botGlobalSupervision) {
          const watched = latestSettings.botWatchedThreadIds;
          if (!watched.includes(launched.threadId)) {
            yield* serverSettings
              .updateSettings({ botWatchedThreadIds: [...watched, launched.threadId] })
              .pipe(Effect.ignore);
          }
        }

        return {
          ok: true,
          action,
          threadId: launched.threadId,
          laneThreadId: null,
          workItemId,
          clarificationPrompt: null,
          message: "Started a thread for this issue.",
        } satisfies BotRouterActOnTriageResult;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightItems.delete(itemId);
          }),
        ),
      );
    },
  );

  return BotIssueTriageService.of({
    syncSettings,
    sweepNewIssues,
    listPendingInboxItems,
    ignoreProposal,
    actOnProposal,
  });
});

export const layer = Layer.effect(BotIssueTriageService, make);
