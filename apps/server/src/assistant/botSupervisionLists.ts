import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as ServerSettings from "../serverSettings.ts";

type UpdateBotSupervisionLists =
  ServerSettings.ServerSettingsService["Service"]["updateBotSupervisionLists"];

interface BotSupervisionLists {
  readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
  readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
}

export function readOptionalUpdateBotSupervisionLists(service: {
  readonly updateBotSupervisionLists: UpdateBotSupervisionLists;
}): UpdateBotSupervisionLists | null {
  try {
    const method = service.updateBotSupervisionLists;
    return typeof method === "function" && !Effect.isEffect(method) ? method : null;
  } catch {
    return null;
  }
}

type BotSupervisionSettingsService = Pick<
  ServerSettings.ServerSettingsService["Service"],
  "getSettings" | "updateSettings" | "updateBotSupervisionLists"
>;

const mutateBotSupervisionLists = Effect.fn("mutateBotSupervisionLists")(function* (
  settingsService: BotSupervisionSettingsService,
  currentSettings: BotSupervisionLists | null | undefined,
  mutateLists: (latest: BotSupervisionLists) => Partial<BotSupervisionLists> | null,
) {
  const updateBotSupervisionLists = readOptionalUpdateBotSupervisionLists(settingsService);
  if (updateBotSupervisionLists !== null) {
    yield* updateBotSupervisionLists(mutateLists).pipe(Effect.ignore);
    return;
  }
  const latest =
    currentSettings !== undefined
      ? currentSettings
      : yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
  const patch = latest === null ? null : mutateLists(latest);
  if (patch !== null) {
    yield* settingsService.updateSettings(patch).pipe(Effect.ignore);
  }
});

export function watchBotLaunchedThreadInSettings(input: {
  readonly settingsService: BotSupervisionSettingsService;
  readonly currentSettings?: BotSupervisionLists | null | undefined;
  readonly threadId: ThreadId;
  readonly respectExcluded?: boolean | undefined;
}) {
  return mutateBotSupervisionLists(input.settingsService, input.currentSettings, (latest) => {
    if (input.respectExcluded === true && latest.botExcludedThreadIds.includes(input.threadId)) {
      return null;
    }
    const nextWatched = latest.botWatchedThreadIds.includes(input.threadId)
      ? latest.botWatchedThreadIds
      : [...latest.botWatchedThreadIds, input.threadId];
    const nextExcluded = latest.botExcludedThreadIds.filter((id) => id !== input.threadId);
    if (
      nextWatched.length === latest.botWatchedThreadIds.length &&
      nextExcluded.length === latest.botExcludedThreadIds.length
    ) {
      return null;
    }
    return { botWatchedThreadIds: nextWatched, botExcludedThreadIds: nextExcluded };
  });
}

export function unwatchBotLaunchedThreadInSettings(input: {
  readonly settingsService: BotSupervisionSettingsService;
  readonly currentSettings?: BotSupervisionLists | null | undefined;
  readonly threadId: ThreadId;
}) {
  return mutateBotSupervisionLists(input.settingsService, input.currentSettings, (latest) => {
    if (!latest.botWatchedThreadIds.includes(input.threadId)) return null;
    return {
      botWatchedThreadIds: latest.botWatchedThreadIds.filter((id) => id !== input.threadId),
    };
  });
}
