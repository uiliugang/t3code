import {
  CommandId,
  FirstMateEnsureError,
  type FirstMateEnsureInput,
  type FirstMateEnsureResult,
  MessageId,
  type ModelSelection,
  ProjectId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  FIRST_MATE_ICON_SVG,
  buildFirstMateAgentsMd,
  buildFirstMateReadmeMd,
  buildFirstMateStarterMemoryMd,
} from "./firstMateCharter.ts";

const FIRST_MATE_TITLE = "First Mate";
const FIRST_MATE_FOLDER = "first-mate";

export class FirstMateService extends Context.Service<
  FirstMateService,
  {
    readonly ensure: (
      input: FirstMateEnsureInput,
    ) => Effect.Effect<FirstMateEnsureResult, FirstMateEnsureError>;
  }
>()("t3/assistant/FirstMateService") {}

function isSelectionReady(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  selection: ModelSelection | null,
): selection is ModelSelection {
  if (selection === null) return false;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined || !provider.enabled || provider.status !== "ready") {
    return false;
  }
  return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
}

function pickFallbackSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  requireReady: boolean,
): ModelSelection | null {
  let replayCandidate: ModelSelection | null = null;
  for (const provider of providers) {
    if (!provider.enabled) continue;
    if (requireReady && provider.status !== "ready") continue;
    if (!resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)) continue;
    const model = provider.models[0];
    if (model === undefined) continue;
    const candidate: ModelSelection = { instanceId: provider.instanceId, model: model.slug };
    if (String(provider.instanceId).includes("replay")) {
      replayCandidate ??= candidate;
      continue;
    }
    return candidate;
  }
  return replayCandidate;
}

function isSelectionEnabledForProject(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  selection: ModelSelection | null,
): selection is ModelSelection {
  if (selection === null) return false;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined || !provider.enabled) return false;
  return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
}

function resolveRuntimeModeForProvider(
  preferred: RuntimeMode,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): RuntimeMode {
  const supported = providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  )?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(preferred)) {
    return preferred;
  }
  return supported[0]!;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);

  const uuid = () =>
    random
      .uuidV4()
      .pipe(
        Effect.mapError((cause) => new FirstMateEnsureError({ reason: "launch_failed", cause })),
      );

  const ensureWorkspace = Effect.fn("FirstMateService.ensureWorkspace")(function* (
    workspaceRoot: string,
    settings: ServerSettings,
  ) {
    yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
    yield* fileSystem.makeDirectory(path.join(workspaceRoot, "assets"), { recursive: true });

    const agentsPath = path.join(workspaceRoot, "AGENTS.md");
    const readmePath = path.join(workspaceRoot, "README.md");
    const iconPath = path.join(workspaceRoot, "assets", "icon.svg");
    const memoryPath = path.join(workspaceRoot, "MEMORY.md");
    const gitDirPath = path.join(workspaceRoot, ".git");

    yield* fileSystem.writeFileString(
      agentsPath,
      buildFirstMateAgentsMd({
        globalSupervision: settings.firstMateGlobalSupervision,
        autoRemediate: settings.firstMateAutoRemediate,
      }),
    );
    yield* fileSystem.writeFileString(readmePath, buildFirstMateReadmeMd());
    yield* fileSystem.writeFileString(iconPath, FIRST_MATE_ICON_SVG);

    if (!(yield* fileSystem.exists(memoryPath))) {
      yield* fileSystem.writeFileString(memoryPath, buildFirstMateStarterMemoryMd());
    }

    if (!(yield* fileSystem.exists(gitDirPath))) {
      const branch =
        (yield* git
          .readConfigValue(workspaceRoot, "init.defaultBranch")
          .pipe(Effect.orElseSucceed(() => null))) ?? "main";
      yield* git.execute({
        operation: "FirstMateService.init",
        cwd: workspaceRoot,
        args: ["init", `--initial-branch=${branch}`],
        timeoutMs: 10_000,
      });
      yield* git.execute({
        operation: "FirstMateService.add",
        cwd: workspaceRoot,
        args: [
          "-c",
          "core.safecrlf=false",
          "add",
          "--force",
          "--",
          "AGENTS.md",
          "README.md",
          "MEMORY.md",
          "assets/icon.svg",
        ],
        timeoutMs: 10_000,
      });
      const userName = yield* git
        .readConfigValue(workspaceRoot, "user.name")
        .pipe(Effect.orElseSucceed(() => null));
      const userEmail = yield* git
        .readConfigValue(workspaceRoot, "user.email")
        .pipe(Effect.orElseSucceed(() => null));
      yield* git
        .execute({
          operation: "FirstMateService.commit",
          cwd: workspaceRoot,
          args: [
            "-c",
            "commit.gpgsign=false",
            ...(userName === null ? ["-c", "user.name=First Mate"] : []),
            ...(userEmail === null ? ["-c", "user.email=first-mate@t3.local"] : []),
            "commit",
            "--message",
            "Initial First Mate workspace",
          ],
          allowNonZeroExit: true,
          timeoutMs: 30_000,
        })
        .pipe(Effect.ignore);
    }
  });

  const ensureProject = Effect.fn("FirstMateService.ensureProject")(function* (
    workspaceRoot: string,
  ) {
    const id = yield* uuid();
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(`first-mate-project:${id}`),
        projectId: ProjectId.make(id),
        title: FIRST_MATE_TITLE,
        workspaceRoot,
      })
      .pipe(
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            Effect.succeed({
              project: { id: conflict.conflictingProjectId },
              created: false,
            }),
        }),
        Effect.mapError((cause) => new FirstMateEnsureError({ reason: "launch_failed", cause })),
      );
    if (bootstrapped.created) {
      yield* projects
        .update({
          commandId: CommandId.make(`first-mate-project-icon:${id}`),
          projectId: bootstrapped.project.id,
          projectIcon: { kind: "lucide", name: "compass", color: "blue" },
        })
        .pipe(
          Effect.mapError((cause) => new FirstMateEnsureError({ reason: "launch_failed", cause })),
        );
    }
    return bootstrapped.project.id;
  });

  const disableAutoSettle = Effect.fn("FirstMateService.disableAutoSettle")(function* (
    threadId: ThreadId,
  ) {
    const id = yield* uuid();
    yield* threadManagement
      .dispatch({
        type: "thread.auto-settle.set",
        commandId: CommandId.make(`first-mate-auto-settle:${id}`),
        threadId,
        enabled: false,
      })
      .pipe(
        Effect.mapError((cause) => new FirstMateEnsureError({ reason: "launch_failed", cause })),
      );
  });

  const ensure: FirstMateService["Service"]["ensure"] = Effect.fn("FirstMateService.ensure")(
    function* (input) {
      return yield* mutex.withPermit(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
            ),
          );
          if (!settings.firstMateEnabled) {
            return yield* new FirstMateEnsureError({ reason: "disabled" });
          }

          const workspaceRoot = path.resolve(config.baseDir, FIRST_MATE_FOLDER);
          yield* ensureWorkspace(workspaceRoot, settings).pipe(
            Effect.mapError(
              (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
            ),
          );

          const projectId = yield* ensureProject(workspaceRoot);

          if (settings.firstMateThreadId !== null) {
            const existing = yield* threadManagement
              .getThreadShell(settings.firstMateThreadId)
              .pipe(
                Effect.mapError(
                  (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
                ),
              );
            if (existing !== null && existing.deletedAt === null) {
              if (existing.archivedAt !== null) {
                const id = yield* uuid();
                yield* threadManagement
                  .dispatch({
                    type: "thread.unarchive",
                    commandId: CommandId.make(`first-mate-unarchive:${id}`),
                    threadId: existing.id,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
                    ),
                  );
              }
              if (existing.settledOverride === "settled") {
                const id = yield* uuid();
                yield* threadManagement
                  .dispatch({
                    type: "thread.unsettle",
                    commandId: CommandId.make(`first-mate-unsettle:${id}`),
                    threadId: existing.id,
                    reason: "user",
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
                    ),
                  );
              }
              if (existing.autoSettleDisabledAt == null) {
                yield* disableAutoSettle(existing.id);
              }
              if (input.prompt !== undefined) {
                const id = yield* uuid();
                yield* threadManagement
                  .sendToThread({
                    projectId: existing.projectId,
                    threadId: existing.id,
                    commandId: CommandId.make(`first-mate-send:${id}`),
                    messageId: MessageId.make(`first-mate-msg:${id}`),
                    text: input.prompt,
                    attachments: [],
                    mode: "queue",
                    createdBy: "user",
                    creationSource: "server",
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
                    ),
                  );
              }
              return { projectId: existing.projectId, threadId: existing.id, created: false };
            }
          }

          const providers = yield* providerRegistry.getProviders;
          const { settings: projectSettings } = resolveProjectSettings(settings, projectId);
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const resolvedSelection = resolveNewThreadModelSelection({
            defaultSelection: projectSettings.defaultModelSelection,
            fallbackSelection: projectSettings.fallbackModelSelection,
            providers,
            settings: projectSettings,
            projectId,
            now,
          }).selection;
          const modelSelection = isSelectionReady(settings, providers, projectId, resolvedSelection)
            ? resolvedSelection
            : (pickFallbackSelection(settings, providers, projectId, true) ??
              (isSelectionEnabledForProject(settings, providers, projectId, resolvedSelection)
                ? resolvedSelection
                : pickFallbackSelection(settings, providers, projectId, false)));
          if (modelSelection === null) {
            return yield* new FirstMateEnsureError({ reason: "unavailable" });
          }

          const runtimeMode = resolveRuntimeModeForProvider(
            projectSettings.defaultRuntimeMode,
            providers,
            modelSelection,
          );
          const launchId = yield* uuid();
          const threadId = ThreadId.make(`first-mate:${launchId}`);
          yield* threadLaunch
            .launch({
              commandId: CommandId.make(`first-mate-launch:${launchId}`),
              threadId,
              projectId,
              title: FIRST_MATE_TITLE,
              titleRenamed: true,
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              ...(input.prompt === undefined
                ? {}
                : {
                    initialMessage: {
                      messageId: MessageId.make(`first-mate-init:${launchId}`),
                      text: input.prompt,
                      attachments: [],
                    },
                  }),
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
              ),
            );

          yield* disableAutoSettle(threadId);
          yield* serverSettings
            .updateSettings({ firstMateThreadId: threadId })
            .pipe(
              Effect.mapError(
                (cause) => new FirstMateEnsureError({ reason: "launch_failed", cause }),
              ),
            );

          return { projectId, threadId, created: true };
        }),
      );
    },
  );

  return FirstMateService.of({ ensure });
});

export const layer = Layer.effect(FirstMateService, make);
