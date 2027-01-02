import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import {
  AuthSessionId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
  WorkspaceRootId,
  ProviderInstanceId,
  CodeProvenanceResult,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewService from "./ReviewService.ts";

const decodeEvidence = Schema.decodeEffect(CodeProvenanceResult);

function layer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly detectCalls?: Array<{ readonly cwd: string }>;
  readonly worktreesDirectory?: string;
  readonly previousWorktreesDirectories?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string> | "unavailable";
  /** Tracked by the first project. */
  readonly trackedFolders?: ReadonlyArray<string>;
  /** Extra multi-repository workspace roots configured on the first project. */
  readonly workspaceConfigRoots?: ReadonlyArray<string>;
  readonly threadWorktrees?: ReadonlyArray<{ worktreePath: string; deleted?: boolean }>;
}) {
  const projectRoots = input.projectRoots ?? [];
  const sqlite = SqlitePersistence.layerMemory;
  const projectStore =
    projectRoots === "unavailable"
      ? Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) =>
            ProjectStore.ProjectStoreV2.of({
              ...store,
              listShells: () =>
                Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({ operation: "list", cause: "offline" }),
                ),
            }),
          ),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(sqlite))
      : Layer.effectDiscard(
          Effect.gen(function* () {
            const projects = yield* ProjectStore.ProjectStoreV2;
            for (const [index, root] of projectRoots.entries()) {
              const id = ProjectId.make(`project-${index}`);
              yield* projects.apply({
                aggregateKind: "project",
                aggregateId: id,
                sequence: 1,
                eventId: EventId.make(`event-review-project-${index}`),
                type: "project.created",
                occurredAt: "2026-01-01T00:00:00.000Z",
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                payload: {
                  projectId: id,
                  title: `Project ${index}`,
                  workspaceRoot: root,
                  ...(index === 0 && input.trackedFolders !== undefined
                    ? {
                        trackedFolders: input.trackedFolders.map((path) => ({
                          path,
                          name: path,
                        })),
                      }
                    : {}),
                  ...(index === 0 && input.workspaceConfigRoots !== undefined
                    ? {
                        workspaceConfig: {
                          version: 1 as const,
                          roots: [root, ...input.workspaceConfigRoots].map(
                            (sourcePath, rootIdx) => ({
                              id: WorkspaceRootId.make(`root-${rootIdx}`),
                              alias: `repo-${rootIdx}`,
                              sourcePath,
                              description: "",
                              defaultSelected: true,
                              accessIntent: "write" as const,
                            }),
                          ),
                        },
                      }
                    : {}),
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              });
            }
          }),
        ).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provide(sqlite));
  const serverConfig = ServerConfig.layerTest(input.workspaceRoot, input.baseDir);
  const gitDriver = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ReviewService.layer.pipe(
    Layer.provide(KnownWorkspaces.layer),
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [index, thread] of (input.threadWorktrees ?? []).entries()) {
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, deleted_at, payload_json
              ) VALUES (
                ${`thread-${index}`}, 'project-0', 'Thread', 'codex', 'full-access', 'default',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                ${thread.deleted ? "2026-01-02T00:00:00.000Z" : null},
                ${JSON.stringify({ worktreePath: thread.worktreePath })}
              )
            `;
          }
        }),
      ).pipe(Layer.provideMerge(sqlite)),
    ),
    Layer.provide(projectStore),
    Layer.provide(
      Layer.effect(
        VcsDriverRegistry.VcsDriverRegistry,
        Effect.map(VcsDriverRegistry.VcsDriverRegistry, (registry) =>
          VcsDriverRegistry.VcsDriverRegistry.of({
            ...registry,
            detect: (request) =>
              Effect.suspend(() => {
                input.detectCalls?.push({ cwd: request.cwd });
                return registry.detect(request);
              }),
          }),
        ),
      ).pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provide(serverConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provide(gitDriver),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: input.worktreesDirectory ?? "",
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
      }),
    ),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(serverConfig),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewService", () => {
  it.effect(
    "pins old and new lines, separates uncommitted changes and rejects a moved workspace selection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provenance-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provenance-base-" });
        const path = "retry.ts";
        const [first, second, rebased] = yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const run = (...args: string[]) =>
            git.execute({ operation: "ReviewService.test", cwd, args });
          yield* run("init", "-b", "main");
          const commit = Effect.fn("test.commit")(function* (count: number, header = "") {
            yield* fs.writeFileString(cwd + "/" + path, header + "limit=" + count + "\nwait()\n");
            yield* run("add", path);
            yield* run(
              "-c",
              "user.name=Proof",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "limit " + count,
            );
            return (yield* run("rev-parse", "HEAD")).stdout.trim();
          });
          const first = yield* commit(5);
          const second = yield* commit(3);
          yield* run("update-ref", "refs/t3/orchestration-v2/checkpoints/test/ordinal/0", first);
          yield* run("update-ref", "refs/t3/orchestration-v2/checkpoints/test/ordinal/1", second);
          yield* run("switch", "-c", "rebased", first);
          yield* commit(5, "header\n");
          const rebased = yield* commit(3, "header\n");
          yield* run("switch", "main");
          return [first, second, rebased] as const;
        }).pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(ServerConfig.layerTest(cwd, baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const contents = "limit=3\nwait()\nlog()\n";
        yield* fs.writeFileString(cwd + "/" + path, contents);
        yield* Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          const source = {
            cwd,
            path,
            startLine: 1,
            version: { kind: "commit", sha: second },
          } as const;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
            (scope_id,thread_id,node_id,kind,ordinal_within_parent,advances_app_run_count,created_at,payload_json)
            VALUES ('scope','thread-0','node','root',0,1,'2026-01-01',json_object('cwd',${cwd}))`;
          for (const ordinal of [0, 1]) {
            yield* sql`INSERT INTO orchestration_v2_projection_checkpoints
              (checkpoint_id,thread_id,scope_id,run_id,node_id,ordinal_within_scope,app_run_ordinal,status,captured_at,payload_json)
              VALUES (${String(ordinal)},'thread-0','scope',${ordinal === 0 ? null : "run-1"},'node',${ordinal},${ordinal},'ready','2026-01-01',
                json_object('ref',${"refs/t3/orchestration-v2/checkpoints/test/ordinal/" + ordinal},'files',json_array(json_object('path',${path}))))`;
          }
          yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
            VALUES ('m1','thread-0','run-1','assistant',0,'2026-01-01','2026-01-01',json_object('text','Avoid retry amplification.'))`;
          const before = yield* service.codeProvenance(
            { ...source, side: "old", lines: ["limit=5"] },
            false,
          );
          assert.strictEqual(before.segments[0]?.sha, first);
          assert.isUndefined(before.verifiedLines);
          const selection = { ...source, side: "new", lines: ["limit=3", "wait()"] } as const;
          const session = AuthSessionId.make("reader");
          const after = yield* service.codeProvenance(selection, true, session);
          assert.deepEqual(
            after.segments.map((segment) => segment.sha),
            [second, first],
          );
          assert.isFalse(after.incomplete);
          assert.deepEqual(
            after.turns.map((turn) => turn.lines),
            [[1]],
          );
          assert.strictEqual(after.turns[0]?.messages[0]?.id, "m1");
          const recoveredHistory = yield* service.codeProvenance(
            {
              ...source,
              side: "new",
              lines: ["", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wait()"])),
            },
            true,
          );
          assert.deepEqual(recoveredHistory.verifiedLines, ["limit=3", "wait()"]);
          assert.deepEqual(
            recoveredHistory.segments.map((segment) => segment.sha),
            [second, first],
          );
          assert.deepEqual(
            recoveredHistory.turns.map((turn) => turn.lines),
            [[1]],
          );
          const recoveredTurn = yield* service.codeProvenance(
            {
              cwd,
              path,
              startLine: 1,
              side: "new",
              version: {
                kind: "turn",
                threadId: ThreadId.make("thread-0"),
                runId: RunId.make("run-1"),
              },
              lines: ["", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wait()"])),
            },
            true,
          );
          assert.deepEqual(recoveredTurn.verifiedLines, ["limit=3", "wait()"]);
          assert.strictEqual(recoveredTurn.turns[0]?.messages[0]?.id, "m1");
          const wrongHistoryDigest = yield* service.codeProvenance(
            {
              ...source,
              side: "new",
              lines: ["", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wrong()"])),
            },
            false,
          );
          assert.isTrue(wrongHistoryDigest.stale);
          assert.isUndefined(wrongHistoryDigest.verifiedLines);
          const incompleteHistoryRange = yield* service.codeProvenance(
            {
              ...source,
              side: "new",
              lines: ["", "", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wait()", "missing()"])),
            },
            false,
          );
          assert.isTrue(incompleteHistoryRange.stale);
          assert.isUndefined(incompleteHistoryRange.verifiedLines);
          assert.deepEqual(
            (yield* service.codeProvenance({ ...source, side: "new", lines: ["limit=3"] }, false))
              .turns,
            [],
          );
          const [candidate] = (yield* decodeEvidence(after)).turns;
          assert.isDefined(candidate);
          const digest = fileContentRevision(JSON.stringify(candidate));
          const key = after.summaryKeys?.[digest];
          assert.isDefined(key);
          assert.strictEqual(
            (yield* service.codeProvenance(selection, true, session)).summaryKeys?.[digest],
            key,
          );
          assert.notStrictEqual(
            (yield* service.codeProvenance(selection, true, AuthSessionId.make("another")))
              .summaryKeys?.[digest],
            key,
          );
          assert.notStrictEqual(
            (yield* service.codeProvenance({ ...selection, lines: ["limit=3"] }, true, session))
              .summaryKeys?.[digest],
            key,
          );
          assert.isUndefined(
            (yield* service.codeProvenance(selection, false, session)).summaryKeys,
          );
          const movedCommit = yield* service.codeProvenance(
            {
              ...selection,
              version: { kind: "commit", sha: rebased },
              startLine: 2,
            },
            true,
            session,
          );
          assert.strictEqual(movedCommit.segments[0]?.sha, rebased);
          assert.deepEqual(
            movedCommit.turns.map((turn) => [turn.patchLines, turn.lines]),
            [[[1], [2]]],
          );
          assert.strictEqual(movedCommit.turns[0]?.messages[0]?.id, "m1");
          assert.isUndefined(movedCommit.summaryKeys?.[digest]);
          const prompts: string[] = [];
          const instanceId = ProviderInstanceId.make("test-generator");
          const generate = service
            .summarizeCode({
              selection,
              revision: after.revision,
              threadId: candidate!.threadId,
              runId: candidate!.runId,
              digest,
              instanceId,
              model: "test",
            })
            .pipe(
              Effect.provideService(
                TextGenerators.TextGenerators,
                TextGenerators.TextGenerators.of({
                  listModels: () => Effect.die("unexpected model list"),
                  runner: () =>
                    Effect.succeed((request) => {
                      prompts.push(request.prompt);
                      return TextGenerationOperations.decodeJsonReply(
                        request,
                        "test",
                        '{"summary":"test summary"}',
                      );
                    }),
                }),
              ),
              Effect.provide(
                ServerSettings.ServerSettingsService.layerTest({
                  textGenerators: {
                    [instanceId]: {
                      kind: "openaiCompatible",
                      baseUrl: "https://example.invalid",
                      enabled: true,
                      model: "test",
                    },
                  },
                }),
              ),
            );
          assert.strictEqual(yield* generate, "test summary");
          assert.include(prompts[0]!, "Avoid retry amplification.");
          assert.notInclude(prompts[0]!, "wait()");
          yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id='m1'`;
          assert.strictEqual((yield* generate.pipe(Effect.flip))._tag, "TextGeneratorError");
          assert.isUndefined(
            (yield* service.codeProvenance(selection, true, session)).summaryKeys?.[digest],
          );
          assert.lengthOf(prompts, 1);
          const workspace = {
            ...source,
            side: "file",
            version: { kind: "workspace", fingerprint: fileContentRevision(contents) },
            lines: ["limit=3", "wait()", "log()"],
          } as const;
          const result = yield* service.codeProvenance(workspace, false);
          assert.deepEqual(
            result.segments.map((segment) => segment.sha),
            [second, first, null],
          );
          assert.isUndefined(result.verifiedLines);
          const recoveredWorkspace = yield* service.codeProvenance(
            {
              ...workspace,
              lines: ["", "", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wait()", "log()"])),
            },
            false,
          );
          assert.deepEqual(recoveredWorkspace.verifiedLines, ["limit=3", "wait()", "log()"]);
          assert.deepEqual(
            recoveredWorkspace.segments.map((segment) => segment.sha),
            [second, first, null],
          );
          const wrongWorkspaceDigest = yield* service.codeProvenance(
            {
              ...workspace,
              lines: ["", "", ""],
              linesDigest: fileContentRevision(JSON.stringify(["limit=3", "wait()", "changed()"])),
            },
            false,
          );
          assert.isTrue(wrongWorkspaceDigest.stale);
          assert.isUndefined(wrongWorkspaceDigest.verifiedLines);
          const incompleteWorkspaceRange = yield* service.codeProvenance(
            {
              ...workspace,
              lines: ["", "", "", ""],
              linesDigest: fileContentRevision(
                JSON.stringify(["limit=3", "wait()", "log()", "extra"]),
              ),
            },
            false,
          );
          assert.isTrue(incompleteWorkspaceRange.stale);
          assert.isUndefined(incompleteWorkspaceRange.verifiedLines);
          const untrackedPath = "untracked.ts";
          const untrackedContents = "alpha()\nbeta()\n";
          yield* fs.writeFileString(cwd + "/" + untrackedPath, untrackedContents);
          const recoveredUntracked = yield* service.codeProvenance(
            {
              cwd,
              path: untrackedPath,
              startLine: 1,
              side: "file",
              version: {
                kind: "workspace",
                fingerprint: fileContentRevision(untrackedContents),
              },
              lines: ["", ""],
              linesDigest: fileContentRevision(JSON.stringify(["alpha()", "beta()"])),
            },
            false,
          );
          assert.deepEqual(recoveredUntracked.verifiedLines, ["alpha()", "beta()"]);
          assert.deepEqual(
            recoveredUntracked.segments.map((segment) => segment.sha),
            [null],
          );
          yield* fs.writeFileString(cwd + "/" + path, contents + "extra");
          assert.isTrue((yield* service.codeProvenance(workspace, false)).stale);
          const moved = Effect.fn("test.moved")(function* (text: string) {
            yield* fs.writeFileString(cwd + "/" + path, text);
            return yield* service.codeProvenance(
              {
                ...workspace,
                version: { kind: "workspace", fingerprint: fileContentRevision(text) },
                startLine: 2,
                lines: ["limit=3"],
              },
              true,
            );
          });
          const shifted = yield* moved("header\nlimit=3\nwait()\n");
          assert.strictEqual(shifted.segments[0]?.sha, second);
          assert.deepEqual(
            shifted.turns.map((turn) => [turn.patchLines, turn.lines]),
            [[[1], [2]]],
          );
          assert.deepEqual((yield* moved("header\nlimit=3\nwait()\nlimit=3\n")).turns, []);
          const rejected = yield* service
            .codeProvenance({ ...workspace, path: "../other" }, true)
            .pipe(Effect.flip);
          assert.strictEqual(rejected._tag, "VcsRepositoryDetectionError");
        }).pipe(
          Effect.provide(
            layer({ workspaceRoot: cwd, baseDir, threadWorktrees: [{ worktreePath: cwd }] }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects diff preview cwd outside the configured workspace roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      assert.match(
        "detail" in error ? error.detail : "",
        /must stay within the configured workspace root/,
      );
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "allows previous custom worktree locations but never a filesystem root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
        const previous = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-old-worktrees-" });
        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });

        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: previous });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              worktreesDirectory: "/",
              previousWorktreesDirectories: [previous],
            }),
          ),
        );
        assert.strictEqual(result.cwd, previous);

        const rootLink = `${baseDir}/root-link`;
        yield* fs.symlink("/", rootLink);
        for (const worktreesDirectory of ["/", rootLink]) {
          const error = yield* Effect.gen(function* () {
            const review = yield* ReviewService.ReviewService;
            return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
          }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, worktreesDirectory })));
          assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows registered project roots outside the server cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const projectChild = `${projectRoot}/packages/app`;
      yield* fs.makeDirectory(projectChild, { recursive: true });
      const sibling = `${projectRoot}-sibling`;
      yield* fs.makeDirectory(sibling);
      yield* Effect.addFinalizer(() => fs.remove(sibling, { recursive: true }).pipe(Effect.ignore));

      const review = (cwd: string, projectRoots: ReadonlyArray<string> | "unavailable") =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots })));

      assert.strictEqual((yield* review(projectRoot, [projectRoot])).cwd, projectRoot);
      assert.strictEqual((yield* review(projectChild, [projectRoot])).cwd, projectChild);
      const dottedChild = `${projectRoot}/..feature`;
      yield* fs.makeDirectory(dottedChild);
      assert.strictEqual((yield* review(dottedChild, [projectRoot])).cwd, dottedChild);
      for (const [cwd, projectRoots] of [
        [sibling, [projectRoot]],
        [projectRoot, []],
        [projectRoot, "unavailable"],
      ] as const) {
        const error = yield* review(cwd, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows secondary multi-repository workspace roots outside workspaceRoot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const primaryRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-primary-" });
      const secondaryRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-secondary-" });
      const secondaryChild = `${secondaryRoot}/src/views`;
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      yield* fs.makeDirectory(secondaryChild, { recursive: true });

      const review = (cwd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [primaryRoot],
              workspaceConfigRoots: [secondaryRoot],
            }),
          ),
        );

      assert.strictEqual((yield* review(secondaryRoot)).cwd, secondaryRoot);
      assert.strictEqual((yield* review(secondaryChild)).cwd, secondaryChild);
      const error = yield* review(outsideRoot).pipe(Effect.flip);
      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a project's tracked folders outside the project folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-tracked-" });
      const repository = `${outside}/api`;
      const nested = `${repository}/src`;
      const untracked = `${outside}/web`;
      const linked = `${outside}/api-link`;
      const missing = `${outside}/gone`;
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.makeDirectory(untracked);
      yield* fs.symlink(repository, linked);

      const review = (
        cwd: string,
        trackedFolders: ReadonlyArray<string>,
        projectRoots: ReadonlyArray<string> = [projectRoot],
      ) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots, trackedFolders })));

      assert.strictEqual((yield* review(repository, [repository])).cwd, repository);
      assert.strictEqual((yield* review(nested, [repository])).cwd, nested);
      // Tracked under a symlink's name, reached by the real path, and the reverse.
      assert.strictEqual((yield* review(repository, [linked])).cwd, repository);
      assert.strictEqual((yield* review(linked, [repository])).cwd, linked);
      // A tracked folder that is gone stays known, as a missing project folder does.
      assert.strictEqual((yield* review(missing, [missing])).cwd, missing);
      for (const [cwd, trackedFolders, projectRoots] of [
        [untracked, [repository], [projectRoot]],
        [outside, [repository], [projectRoot]],
        [repository, [], [projectRoot]],
        // A deleted project is no longer listed, and its tracked folders go with it.
        [repository, [repository], []],
      ] as const) {
        const error = yield* review(cwd, trackedFolders, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows the worktree a thread is bound to, and nothing else outside the project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const project = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const worktreesParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-worktrees-" });
      const bound = `${worktreesParent}/bound`;
      const deleted = `${worktreesParent}/deleted`;
      const unbound = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unbound-" });
      const claimed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-claimed-" });

      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const run = (...args: ReadonlyArray<string>) =>
          git.execute({ operation: "ReviewService.test.git", cwd: project, args });
        yield* run("init", "-b", "main");
        yield* run(
          "-c",
          "user.name=ReviewService",
          "-c",
          "user.email=review@example.test",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        );
        yield* run("worktree", "add", "--detach", bound);
        yield* run("worktree", "add", "--detach", deleted);
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* fs.makeDirectory(`${bound}/sub`);

      const review = (cwd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [project],
              threadWorktrees: [
                { worktreePath: bound },
                { worktreePath: claimed },
                { worktreePath: deleted, deleted: true },
                { worktreePath: "t3-review-relative" },
                { worktreePath: "/" },
              ],
            }),
          ),
        );

      for (const cwd of [bound, `${bound}/sub`]) {
        assert.strictEqual((yield* review(cwd)).cwd, cwd);
      }
      for (const cwd of [deleted, unbound, claimed, `${process.cwd()}/t3-review-relative`]) {
        const error = yield* review(cwd).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
