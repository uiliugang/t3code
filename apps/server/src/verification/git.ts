import { VerificationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export const verificationGit = Effect.fn("Verification.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) {
  const git = yield* VcsProcess.VcsProcess;
  const result = yield* git
    .run({
      operation: "Verification.git",
      command: "git",
      cwd,
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      ...(env ? { env } : {}),
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new VerificationError({
            code: "execution",
            reasonCode: "checkpoint_unavailable",
            message: "Verification Git operation failed.",
            cause,
          }),
      ),
    );
  if (result.stdoutTruncated || result.stdoutInvalidUtf8)
    return yield* new VerificationError({
      code: "execution",
      reasonCode: "candidate_incomplete",
      message: "Git returned incomplete verification data.",
    });
  return result.stdout;
});

const GITLINK_PREFIX = [0x31, 0x36, 0x30, 0x30, 0x30, 0x30, 0x20] as const;

export const hasVerificationGitlink = Effect.fn("Verification.hasGitlink")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const git = yield* VcsProcess.VcsProcess;
  let matchIndex = 0;
  let found = false;
  yield* git
    .run({
      operation: "Verification.git",
      command: "git",
      cwd,
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      outputMode: "truncate",
      maxOutputBytes: 64,
      onStdoutChunk: (chunk) => {
        for (const byte of chunk) {
          if (byte === 0) {
            matchIndex = 0;
            continue;
          }
          if (found || matchIndex < 0) continue;
          if (byte === GITLINK_PREFIX[matchIndex]) {
            matchIndex += 1;
            if (matchIndex === GITLINK_PREFIX.length) {
              found = true;
              matchIndex = -1;
            }
          } else {
            matchIndex = -1;
          }
        }
      },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new VerificationError({
            code: "execution",
            reasonCode: "checkpoint_unavailable",
            message: "Verification Git operation failed.",
            cause,
          }),
      ),
    );
  return found;
});
