import * as WorkspaceRestore from "./WorkspaceRestore.ts";
import * as Option from "effect/Option";
import { withWorkspaceLease } from "./workspaceLease.ts";
import { GitCommandError, type ThreadId, type ThreadRepositoryTarget } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";

const isGitCommandError = Schema.is(GitCommandError);

export class WorkspaceAccess extends Context.Service<
  WorkspaceAccess,
  {
    readonly run: <A, E, R>(
      input: {
        readonly cwd: string;
        readonly threadId?: ThreadId | undefined;
        readonly repositoryTarget?: ThreadRepositoryTarget | undefined;
      },
      operation: Effect.Effect<A, E, R>,
      write?: boolean | "agent",
    ) => Effect.Effect<A, E | GitCommandError, R>;
    readonly validate: (
      input: {
        readonly cwd: string;
        readonly threadId?: ThreadId | undefined;
        readonly repositoryTarget?: ThreadRepositoryTarget | undefined;
      },
      write?: boolean,
    ) => Effect.Effect<void, GitCommandError>;
  }
>()("t3/workspace/WorkspaceAccess") {}

export const layer = Layer.effect(
  WorkspaceAccess,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const recovery = yield* Effect.serviceOption(WorkspaceRestore.WorkspaceRestore);
    const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const validate: (
      input: Parameters<WorkspaceAccess["Service"]["validate"]>[0],
      write?: boolean | "agent",
    ) => Effect.Effect<void, GitCommandError> = Effect.fn("WorkspaceAccess.validate")(
      function* (
        input: Parameters<WorkspaceAccess["Service"]["validate"]>[0],
        write: boolean | "agent" = true,
      ) {
        const reject = (detail: string) =>
          new GitCommandError({
            operation: "WorkspaceAccess.validate",
            command: "git",
            cwd: input.cwd,
            detail,
          });
        const target = input.repositoryTarget;
        if (
          target !== undefined &&
          input.threadId !== undefined &&
          input.threadId !== target.threadId
        )
          return yield* reject("The repository action belongs to a different task.");
        if (target === undefined) {
          if (!write) return;
          if (write === "agent")
            return yield* reject("Select a repository from the task workspace.");
          const shell = yield* threads.getShellSnapshot();
          const cwd = yield* fs.realPath(input.cwd);
          const containingResources = [...shell.threads, ...shell.archivedThreads]
            .flatMap((thread) => thread.workspace?.resources ?? [])
            .filter((resource) => {
              const relative = path.relative(resource.checkoutRoot, cwd);
              return (
                relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative)
              );
            });
          if (containingResources.length > 0) {
            const checkoutRoot = containingResources.some(
              (resource) => resource.checkoutRoot === cwd,
            )
              ? cwd
              : (yield* resolver.inspect(cwd)).checkoutRoot;
            if (containingResources.some((resource) => resource.checkoutRoot === checkoutRoot))
              return yield* reject(
                "Select a repository from the task workspace. This client did not supply a workspace revision.",
              );
          }
          return;
        }
        const projection = yield* threads.getThreadRecords(
          target.threadId,
          write === true ? ["runs"] : [],
        );
        const workspace = projection.thread.workspace;
        const resource = workspace?.resources.find((entry) => entry.id === target.resourceId);
        if (
          workspace?.id !== target.workspaceRevisionId ||
          resource === undefined ||
          projection.thread.deletedAt !== null
        )
          return yield* reject("The task workspace changed. Reopen this repository action.");
        if ((yield* fs.realPath(input.cwd)) !== resource.checkoutRoot)
          return yield* reject(
            "The repository path does not match the selected workspace resource.",
          );
        if (
          write &&
          workspace.bindings.some(
            (binding) => binding.resourceId === resource.id && binding.accessIntent !== "write",
          )
        )
          return yield* reject("The selected workspace repository is read-only.");
        // Client writes wait for a turn to stop. The turn's own MCP write runs during that turn.
        if (
          write === true &&
          projection.runs.some((run) =>
            ["preparing", "starting", "running", "waiting"].includes(run.status),
          )
        )
          return yield* reject("Wait for this task to stop before changing its repository.");
        if (write && Option.isSome(recovery))
          yield* recovery.value.assertReady(target.threadId, workspace);
        yield* resolver.verify(resource.identity);
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isGitCommandError(cause)
              ? cause
              : new GitCommandError({
                  operation: "WorkspaceAccess.validate",
                  command: "git",
                  cwd: input.cwd,
                  detail: cause instanceof Error ? cause.message : "Repository validation failed.",
                  cause,
                }),
          ),
        ),
    );
    return WorkspaceAccess.of({
      validate,
      run: Effect.fn("WorkspaceAccess.run")((input, operation, write = true) =>
        validate(input, write).pipe(
          Effect.andThen(
            input.repositoryTarget === undefined
              ? operation
              : fs.realPath(input.cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        operation: "WorkspaceAccess.run",
                        command: "git",
                        cwd: input.cwd,
                        detail: "Repository path resolution failed.",
                        cause,
                      }),
                  ),
                  Effect.flatMap((cwd) =>
                    withWorkspaceLease(
                      `checkout:${cwd}`,
                      validate(input, write).pipe(Effect.andThen(operation)),
                    ),
                  ),
                ),
          ),
        ),
      ),
    });
  }),
);
