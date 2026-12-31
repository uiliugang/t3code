import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  collectUint8StreamText,
  decodeUtf8,
  type CollectedUint8StreamText,
} from "@t3tools/provider-core/server/collectStreamText";

export interface ProcessRunInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly extendEnv?: boolean;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  /** Receives every stdout chunk, including bytes beyond the buffered output limit. */
  readonly onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined;
  readonly onStderrChunk?: ((chunk: Uint8Array) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Runs after successful spawn, before cancellation can interrupt acquisition. */
  readonly onSpawn?: (() => void) | undefined;
  readonly onFd3Chunk?: ((chunk: Uint8Array) => void) | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly outputMode?: "error" | "truncate" | "tail" | undefined;
  readonly truncatedMarker?: string | undefined;
  readonly timeoutBehavior?: "error" | "timedOutResult" | "timedOutResultWithOutput" | undefined;
  readonly routine?: boolean | undefined;
}

export interface ProcessRunOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: ChildProcessSpawner.ExitCode | null;
  readonly timedOut: boolean;
  readonly signal?: string | null;
  readonly cancelled?: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
}

const ProcessInvocationFields = {
  command: Schema.String,
  argumentCount: Schema.Number,
  cwd: Schema.optional(Schema.String),
  spawnCwd: Schema.optional(Schema.String),
};

const formatProcessInvocation = (input: {
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
}): string => {
  const executionCwd = input.spawnCwd ?? input.cwd;
  return executionCwd === undefined
    ? `'${input.command}'`
    : `'${input.command}' in '${executionCwd}'`;
};

export class ProcessSpawnError extends Schema.TaggedError<
  ProcessSpawnError,
  { readonly brand: unique symbol }
>()("ProcessSpawnError", {
  ...ProcessInvocationFields,
  resolvedCommand: Schema.optional(Schema.String),
  resolvedArgumentCount: Schema.optional(Schema.Number),
  shell: Schema.optional(Schema.Boolean),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to spawn process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessStdinError extends Schema.TaggedError<
  ProcessStdinError,
  { readonly brand: unique symbol }
>()("ProcessStdinError", {
  ...ProcessInvocationFields,
  stdinBytes: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to write stdin for process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessOutputLimitError extends Schema.TaggedError<
  ProcessOutputLimitError,
  { readonly brand: unique symbol }
>()("ProcessOutputLimitError", {
  ...ProcessInvocationFields,
  stream: Schema.Literals(["stdout", "stderr"]),
  maxBytes: Schema.Number,
  observedBytes: Schema.Number,
}) {
  override get message(): string {
    return `Process ${formatProcessInvocation(this)} ${this.stream} produced ${this.observedBytes} bytes, exceeding the ${this.maxBytes} byte limit`;
  }
}

export class ProcessReadError extends Schema.TaggedError<
  ProcessReadError,
  { readonly brand: unique symbol }
>()("ProcessReadError", {
  ...ProcessInvocationFields,
  stream: Schema.Literals(["stdout", "stderr", "exitCode"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read ${this.stream} for process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessTimeoutError extends Schema.TaggedError<
  ProcessTimeoutError,
  { readonly brand: unique symbol }
>()("ProcessTimeoutError", {
  ...ProcessInvocationFields,
  timeoutMs: Schema.Number,
}) {
  override get message(): string {
    return `Process ${formatProcessInvocation(this)} timed out after ${this.timeoutMs}ms`;
  }
}

export const ProcessRunError = Schema.Union([
  ProcessSpawnError,
  ProcessStdinError,
  ProcessOutputLimitError,
  ProcessReadError,
  ProcessTimeoutError,
]);
export type ProcessRunError = typeof ProcessRunError.Type;

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: (input: ProcessRunInput) => Effect.Effect<ProcessRunOutput, ProcessRunError>;
  }
>()("t3/processRunner") {}

const DEFAULT_TIMEOUT = "60 seconds";
// Keep SIGTERM-ignoring helpers from blocking timeouts or graceful shutdown.
const FORCE_KILL_AFTER = "1 second";
// SIGTERM grace plus the spawner's one-second wait after SIGKILL, with slack.
const RELEASE_AFTER_TIMEOUT = "3 seconds";
const FD3_DRAIN_TIMEOUT = "100 millis";
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function makeTail(limit: number) {
  let buffer = new Uint8Array(0);
  let position = 0;
  let bytes = 0;
  const append = (chunk: Uint8Array) => {
    bytes += chunk.length;
    if (limit === 0) return;
    if (buffer.length < Math.min(bytes, limit)) {
      const larger = new Uint8Array(Math.min(limit, Math.max(bytes, buffer.length * 2)));
      larger.set(buffer);
      position = bytes - chunk.length;
      buffer = larger;
    }
    const kept = chunk.subarray(Math.max(0, chunk.length - limit));
    const first = Math.min(kept.length, buffer.length - position);
    buffer.set(kept.subarray(0, first), position);
    buffer.set(kept.subarray(first));
    position = (position + kept.length) % buffer.length;
  };
  const read = () => ({
    ...decodeUtf8(
      bytes >= buffer.length
        ? Buffer.concat([buffer.subarray(position), buffer.subarray(0, position)])
        : buffer.subarray(0, bytes),
    ),
    bytes,
    truncated: bytes > limit,
  });
  return { append, read };
}

type OutputCapture = {
  stdout: ReturnType<typeof makeTail>;
  stderr: ReturnType<typeof makeTail>;
  status?: ChildProcessSpawner.ChildProcessHandle["exitStatus"];
};

const collectText = Effect.fnUntraced(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly streamName: "stdout" | "stderr";
  readonly stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly maxOutputBytes: number;
  readonly outputMode: "error" | "truncate" | "tail";
  readonly onChunk: ProcessRunInput["onStdoutChunk"];
  readonly tail: ReturnType<typeof makeTail> | undefined;
  readonly truncatedMarker: string;
}) {
  const tail = input.tail;
  const tapped =
    tail || input.onChunk
      ? input.stream.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              tail?.append(chunk);
              input.onChunk?.(chunk);
            }),
          ),
        )
      : input.stream;
  const stream = tapped.pipe(
    Stream.mapError(
      (cause) =>
        new ProcessReadError({
          command: input.command,
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          stream: input.streamName,
          cause,
        }),
    ),
  );

  if (tail && input.outputMode === "tail") {
    yield* Stream.runDrain(stream);
    return tail.read();
  }
  if (input.outputMode === "truncate") {
    return yield* collectUint8StreamText({
      stream,
      maxBytes: input.maxOutputBytes,
      truncatedMarker: input.truncatedMarker,
    });
  }

  return yield* stream.pipe(
    Stream.runFoldEffect<
      {
        readonly chunks: Uint8Array<ArrayBufferLike>[];
        readonly bytes: number;
      },
      Uint8Array<ArrayBufferLike>,
      ProcessOutputLimitError | ProcessReadError,
      never
    >(
      () => ({ chunks: [], bytes: 0 }),
      (state, chunk) => {
        const remainingBytes = input.maxOutputBytes - state.bytes;
        if (chunk.byteLength > remainingBytes) {
          return Effect.fail(
            new ProcessOutputLimitError({
              command: input.command,
              argumentCount: input.args.length,
              cwd: input.cwd,
              spawnCwd: input.spawnCwd,
              stream: input.streamName,
              maxBytes: input.maxOutputBytes,
              observedBytes: state.bytes + chunk.byteLength,
            }),
          );
        }

        state.chunks.push(chunk);
        return Effect.succeed({
          chunks: state.chunks,
          bytes: state.bytes + chunk.byteLength,
        });
      },
    ),
    Effect.map((state): CollectedUint8StreamText => ({
      ...decodeUtf8(Buffer.concat(state.chunks, state.bytes)),
      bytes: state.bytes,
      truncated: false,
    })),
  );
});

type ExitedProcess = { output: ProcessRunOutput; fd3: Fiber.Fiber<void> | undefined };

function finalizeRunProcess<R>(
  effect: Effect.Effect<ExitedProcess, ProcessRunError, R | Scope.Scope>,
  input: ProcessRunInput,
  capture: OutputCapture | undefined,
): Effect.Effect<ProcessRunOutput, ProcessRunError, Exclude<R, Scope.Scope>> {
  const timeout = Duration.fromInputUnsafe(input.timeout ?? DEFAULT_TIMEOUT);
  const timeoutBehavior = input.timeoutBehavior ?? "error";

  const timed = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const run = effect.pipe(Scope.provide(scope), Effect.timeoutOption(timeout));
      const signal = input.signal;
      const exit = yield* restore(
        signal
          ? Effect.raceFirst(
              run,
              Effect.callback<Option.Option<ExitedProcess>>((resume) => {
                const cancel = () => resume(Effect.succeedNone);
                if (signal.aborted) return cancel();
                signal.addEventListener("abort", cancel, { once: true });
                return Effect.sync(() => signal.removeEventListener("abort", cancel));
              }),
            )
          : run,
      ).pipe(Effect.exit);
      if (Exit.isSuccess(exit)) {
        if (Option.isNone(exit.value)) {
          // A child in uninterruptible sleep (macOS `U`, Linux `D`) survives SIGKILL and never
          // reports exit, so the release's kill may never finish; stop waiting for it.
          const release = yield* Scope.close(scope, exit).pipe(Effect.forkDetach);
          const closed = yield* Fiber.await(release).pipe(
            Effect.timeoutOption(RELEASE_AFTER_TIMEOUT),
          );
          if (capture && (timeoutBehavior === "timedOutResultWithOutput" || signal?.aborted)) {
            const status =
              capture.status && Option.isSome(closed)
                ? yield* capture.status.pipe(
                    Effect.orElseSucceed(() => null),
                    Effect.timeoutOption(FD3_DRAIN_TIMEOUT),
                    Effect.map(Option.getOrNull),
                  )
                : null;
            const stdout = capture.stdout.read();
            const stderr = capture.stderr.read();
            return Option.some({
              code: status?._tag === "Exited" ? status.code : null,
              signal: status?._tag === "Signaled" ? status.signal : null,
              timedOut: !signal?.aborted,
              cancelled: signal?.aborted === true,
              stdout: stdout.text,
              stderr: stderr.text,
              stdoutTruncated: stdout.truncated,
              stderrTruncated: stderr.truncated,
              stdoutInvalidUtf8: stdout.invalidUtf8,
              stderrInvalidUtf8: stderr.invalidUtf8,
            } satisfies ProcessRunOutput);
          }
          return Option.none<ProcessRunOutput>();
        }
        const { output, fd3 } = exit.value.value;
        const drained = fd3
          ? yield* restore(
              Fiber.join(fd3).pipe(Effect.timeoutOption(FD3_DRAIN_TIMEOUT), Effect.as(output)),
            ).pipe(Effect.exit)
          : Exit.succeed(output);
        yield* Scope.close(scope, exit);
        return Option.some(yield* drained);
      }
      yield* Scope.close(scope, exit);
      return yield* Effect.failCause(exit.cause);
    }),
  );

  return timed.pipe(
    Effect.flatMap((result) => {
      if (Option.isSome(result)) {
        return Effect.succeed(result.value);
      }
      if (timeoutBehavior === "timedOutResult") {
        return Effect.succeed({
          stdout: "",
          stderr: "",
          code: null,
          timedOut: true,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        } satisfies ProcessRunOutput);
      }
      return Effect.fail(
        new ProcessTimeoutError({
          command: input.command,
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          timeoutMs: Duration.toMillis(timeout),
        }),
      );
    }),
  );
}

const commandName = (command: string) => command.replace(/^.*[\\/]/, "");

const runProcessCore = Effect.fn("processRunner.runProcessCore")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  input: ProcessRunInput,
  capture: OutputCapture | undefined,
): Effect.fn.Return<ExitedProcess, ProcessRunError, Scope.Scope> {
  yield* Effect.annotateCurrentSpan("process.command", commandName(input.command));
  if (input.routine === true) {
    yield* Effect.annotateCurrentSpan(routineSpan);
  }
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const outputMode = input.outputMode ?? "error";
  const truncatedMarker = input.truncatedMarker ?? "";
  const extendEnv = input.extendEnv ?? input.env !== undefined;
  const spawnCommand = yield* resolveSpawnCommand(
    input.command,
    input.args,
    input.env === undefined ? {} : { env: input.env, extendEnv },
  );

  const toSpawnError = (cause: unknown) =>
    new ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cwd: input.cwd,
      spawnCwd: input.spawnCwd,
      resolvedCommand: spawnCommand.command,
      resolvedArgumentCount: spawnCommand.args.length,
      shell: spawnCommand.shell,
      cause,
    });

  const spawn = spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...((input.spawnCwd ?? input.cwd) ? { cwd: input.spawnCwd ?? input.cwd } : {}),
        ...(input.stdin === undefined ? { stdin: "ignore" as const } : {}),
        ...(input.env !== undefined
          ? {
              env: input.env,
              extendEnv,
            }
          : {}),
        shell: spawnCommand.shell,
        ...(input.onFd3Chunk ? { additionalFds: { fd3: { type: "output" as const } } } : {}),
        forceKillAfter: FORCE_KILL_AFTER,
      }),
    )
    .pipe(
      Effect.mapError(toSpawnError),
      // Synchronous spawn throws arrive as defects; recover them too so callers see typed spawn failures.
      Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
    );
  const child = yield* input.onSpawn === undefined
    ? spawn
    : spawn.pipe(
        Effect.tap(() => Effect.sync(() => input.onSpawn?.())),
        Effect.uninterruptible,
      );

  if (capture) capture.status = child.exitStatus;
  const stdin = input.stdin;
  const onFd3Chunk = input.onFd3Chunk;
  const fd3 = onFd3Chunk
    ? yield* child.getOutputFd(3).pipe(
        Stream.runForEach((chunk) => Effect.sync(() => onFd3Chunk(chunk))),
        Effect.ignoreCause,
        Effect.forkScoped,
      )
    : undefined;
  const onStdoutChunk = input.onStdoutChunk;
  const onStderrChunk = input.onStderrChunk;
  const writeStdin =
    stdin === undefined
      ? Effect.void
      : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin).pipe(
          Effect.mapError(
            (cause) =>
              new ProcessStdinError({
                command: input.command,
                argumentCount: input.args.length,
                cwd: input.cwd,
                spawnCwd: input.spawnCwd,
                stdinBytes: Buffer.byteLength(stdin),
                cause,
              }),
          ),
        );

  const [stdout, stderr] = yield* Effect.all(
    [
      collectText({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        spawnCwd: input.spawnCwd,
        streamName: "stdout",
        tail: capture?.stdout,
        stream: child.stdout,
        onChunk: onStdoutChunk,
        maxOutputBytes,
        outputMode,
        truncatedMarker,
      }),
      collectText({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        spawnCwd: input.spawnCwd,
        streamName: "stderr",
        tail: capture?.stderr,
        stream: child.stderr,
        onChunk: onStderrChunk,
        maxOutputBytes,
        outputMode,
        truncatedMarker,
      }),
      writeStdin,
    ],
    { concurrency: "unbounded" },
  );

  const status = yield* (
    capture
      ? child.exitStatus
      : child.exitCode.pipe(Effect.map((code) => ({ _tag: "Exited" as const, code })))
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ProcessReadError({
          command: input.command,
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          stream: "exitCode",
          cause,
        }),
    ),
  );

  return {
    fd3,
    output: {
      stdout: stdout.text,
      stderr: stderr.text,
      code: status._tag === "Exited" ? status.code : null,
      ...(capture ? { signal: status._tag === "Signaled" ? status.signal : null } : {}),
      timedOut: false,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutInvalidUtf8: stdout.invalidUtf8,
      stderrInvalidUtf8: stderr.invalidUtf8,
    },
  };
});

/** @public */
export const make = Effect.fn("ProcessRunner.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const run: ProcessRunner["Service"]["run"] = (input) =>
    Effect.suspend(() => {
      const limit = Math.max(0, Math.trunc(input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));
      const capture =
        input.outputMode === "tail" ||
        input.timeoutBehavior === "timedOutResultWithOutput" ||
        input.signal
          ? { stdout: makeTail(limit), stderr: makeTail(limit) }
          : undefined;
      return finalizeRunProcess(runProcessCore(spawner, input, capture), input, capture);
    });

  return ProcessRunner.of({
    run,
  });
});

export const layer = Layer.effect(ProcessRunner, make());
