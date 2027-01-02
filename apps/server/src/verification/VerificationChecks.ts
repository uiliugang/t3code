import {
  type ProjectId,
  type VerificationAttempt,
  type VerificationCheckResult,
  type VerificationCheckSpec,
  VerificationError,
  type VerificationGetAttemptLogInput,
  type VerificationReasonCode,
  type VerificationSpec,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";
import * as Approvals from "./VerificationCommandApprovals.ts";
import * as ManagedServices from "./VerificationManagedServices.ts";
import * as Store from "./VerificationStore.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";
import { extractMetric } from "./optimization.ts";
import { verificationGit } from "./git.ts";

const blocked = (cause?: unknown) =>
  Approvals.isVerificationError(cause)
    ? cause
    : new VerificationError({
        code: "execution",
        reasonCode: "environment_blocked",
        message: "Verification environment unavailable.",
        cause,
      });
const invalidLog = new VerificationError({
  code: "invalid_request",
  message: "Invalid verification log path.",
});
const replacedLog = new VerificationError({
  code: "conflict",
  message: "The verification log has changed. Refresh the run.",
});
const maxLog = 2 * 1024 * 1024;
const headSize = 4096;
const tailSize = 65536;

function captureOutput(check: VerificationCheckSpec) {
  const { mustContain = [], mustNotContain = [] } = check.outputGuards ?? {};
  const literals = [...mustContain, ...mustNotContain].map((literal) => Buffer.from(literal));
  const found = new Set<number>();
  const overlap = Math.max(0, ...literals.map((bytes) => bytes.length - 1));
  const log = Buffer.allocUnsafe(maxLog);
  let length = 0;
  let truncated = false;
  function stream() {
    let carry = Buffer.alloc(0);
    return (chunk: Uint8Array) => {
      if (literals.length) {
        const bytes = Buffer.concat([carry, chunk]);
        for (const [index, literal] of literals.entries()) {
          if (!found.has(index) && bytes.includes(literal)) found.add(index);
        }
        carry = Buffer.from(bytes.subarray(Math.max(0, bytes.length - overlap)));
      }
      if (!truncated && length + chunk.length <= maxLog) {
        log.set(chunk, length);
        length += chunk.length;
        return;
      }
      if (!truncated && length < headSize) log.set(chunk.subarray(0, headSize - length), length);
      truncated = true;
      const keep = Math.max(0, tailSize - chunk.length);
      log.copy(log, headSize, length - keep, length);
      log.set(chunk.subarray(Math.max(0, chunk.length - tailSize)), headSize + keep);
      length = headSize + tailSize;
    };
  }
  return {
    onStdoutChunk: stream(),
    onStderrChunk: stream(),
    bytes: () => log.subarray(0, length),
    truncated: () => truncated,
    failed: () =>
      mustContain.some((_, i) => !found.has(i)) ||
      mustNotContain.some((_, i) => found.has(mustContain.length + i)),
  };
}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* HostProcess.Environment;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const managed = yield* ManagedServices.make;
  const approvals = yield* Approvals.VerificationCommandApprovals;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const materializer = yield* Materializer.VerificationWorkspaceMaterializer;
  const store = yield* Store.VerificationStore;
  const vcs = yield* VcsProcess.VcsProcess;
  const authorize = Effect.fn("VerificationChecks.authorize")(function* (
    projectId: ProjectId,
    spec: VerificationSpec,
  ) {
    if (
      ManagedPolicy.deniedBy(policy, "worktreeLayoutCommands") ||
      managedRuntimeModeDenial(policy.summary, "full-access") ||
      !(yield* approvals.isApproved({ projectId, spec }))
    )
      return yield* new VerificationError({
        code: "approval_required",
        reasonCode: "approval_revoked",
        message: "Verification commands need approval and must be allowed by managed policy.",
      });
  });
  const logPath = Effect.fn("VerificationChecks.logPath")(function* (
    attempt: VerificationAttempt,
    checkId: string,
    write: boolean,
  ) {
    if (!/^[\w-]+$/.test(attempt.runId) || !/^[\w.-]+$/.test(checkId)) return yield* invalidLog;
    const base = yield* fs.realPath(config.baseDir);
    let dir = base;
    for (const segment of ["verification-logs", attempt.runId, "attempt-" + attempt.sequence]) {
      dir = path.join(dir, segment);
      if (write) yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      if ((yield* fs.realPath(dir)) !== dir) return yield* invalidLog;
    }
    const file = path.join(dir, checkId + ".log");
    if (!write && ((yield* fs.realPath(file)) !== file || (yield* fs.stat(file)).type !== "File"))
      return yield* invalidLog;
    return file;
  }, Effect.mapError(blocked));
  const getAttemptLog = Effect.fn("VerificationChecks.getAttemptLog")(
    function* ({
      attemptId,
      checkId,
      logId,
      offset = 0,
      limit = 65536,
    }: VerificationGetAttemptLogInput) {
      const attempt = yield* store.getAttempt(attemptId);
      if (
        !attempt ||
        !(yield* store.getRun(attempt.runId))?.frozenSpec.checks.some((c) => c.id === checkId)
      )
        return yield* invalidLog;
      const check = attempt.checks.find((entry) => entry.checkId === checkId);
      if (logId !== undefined && (!check || (check.logId ?? attempt.startedAt) !== logId))
        return yield* replacedLog;
      if (check?.logId === null)
        return { text: offset === 0 ? check.logTail : "", nextOffset: null };
      const file = yield* logPath(attempt, checkId, false);
      const handle = yield* fs.open(file);
      // Resume clears checks before replacing the file by rename. Fence the open on both
      // sides so the handle cannot point at a newer execution of the same attempt.
      if (logId !== undefined) {
        const current = yield* store.getAttempt(attemptId);
        const latest = current?.checks.find((entry) => entry.checkId === checkId);
        if (!latest || (latest.logId ?? current?.startedAt) !== logId) return yield* replacedLog;
      }
      const size = Number((yield* handle.stat).size);
      if (size > maxLog) return yield* invalidLog;
      if (offset >= size) return { text: "", nextOffset: null };
      // Prime the decoder with up to three bytes so a split UTF-8 character is
      // emitted only on the page containing its last byte, even after reconnect.
      const prefix = Math.min(offset, 3);
      yield* handle.seek(BigInt(offset - prefix), "start");
      const page = yield* handle.readAlloc(Math.min(limit + prefix, 65536));
      if (page._tag === "None" || page.value.length <= prefix) return yield* invalidLog;
      const end = offset + page.value.length - prefix;
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      decoder.decode(page.value.subarray(0, prefix), { stream: true });
      const text = decoder.decode(page.value.subarray(prefix), { stream: end < size });
      return { text, nextOffset: end < size ? end : null };
    },
    Effect.scoped,
    Effect.mapError(blocked),
  );

  const execute = Effect.fn("VerificationChecks.execute")(
    function* (
      run: Store.StoredRun,
      attempt: VerificationAttempt,
      deadline: number,
      selected = run.frozenSpec.checks,
      baseline = false,
    ) {
      const { manifest } = attempt;
      const repositories = run.hostBindings;
      if (!repositories?.length || !manifest) return yield* blocked();
      yield* authorize(run.projectId, run.frozenSpec);
      const { rootDir, repoDirsByKey } = yield* materializer.prepareCheckWorkspace(manifest, {
        runId: run.id,
        projectId: run.projectId,
        repositories,
      });
      const services = run.frozenSpec.services ?? [];
      const env: NodeJS.ProcessEnv = {
        ...worktreeDependencyEnvironment(yield* settings.getSettings, run.projectId),
        ...(yield* managed.ports(services)),
      };
      for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"])
        if (host[key]) env[key] = host[key];
      let watch: Effect.Effect<never, VerificationError> | undefined;
      const checks: VerificationCheckResult[] = [];
      let reasonCode: VerificationReasonCode | null = null;
      const { optimization } = run.frozenSpec;
      let metricValue: number | null = null;
      for (const check of selected) {
        const metric = optimization?.metricCheckId === check.id;
        if (baseline && !metric) continue;
        if (reasonCode) {
          checks.push({
            checkId: check.id,
            repoKey: check.repoKey,
            passed: false,
            skipped: true,
            exitCode: null,
            timedOut: false,
            outputGuardFailed: false,
            durationMs: 0,
            logTail: "",
          });
          continue;
        }
        const cwd = yield* materializer.resolveCheckCwd(rootDir, repoDirsByKey, check);
        const file = baseline ? null : yield* logPath(attempt, check.id, true);
        if (check.repoKey === null && services.length && !watch) {
          watch = yield* managed.start({
            runId: run.id,
            services,
            env,
            rootDir,
            repoDirsByKey,
            deadline,
            authorize: authorize(run.projectId, run.frozenSpec),
          });
        }
        const output = captureOutput(check);
        const signal = yield* Effect.abortSignal;
        yield* authorize(run.projectId, run.frozenSpec);
        const start = yield* Clock.currentTimeMillis;
        const timeout = Math.min(check.timeoutSeconds * 1000, deadline - start);
        if (timeout <= 0) {
          reasonCode = "check_timed_out";
          checks.push({
            checkId: check.id,
            repoKey: check.repoKey,
            passed: false,
            exitCode: null,
            timedOut: true,
            logId: null,
            outputGuardFailed: false,
            durationMs: 0,
            logTail: "",
          });
          continue;
        }
        let logId: string | null = null;
        const writeLog = Effect.gen(function* () {
          if (!file) return;
          const temp = yield* fs.makeTempFile({ directory: path.dirname(file) });
          yield* fs.writeFile(temp, output.bytes());
          yield* fs.rename(temp, file);
          logId = yield* random.uuidV4();
        });
        const command = runner
          .run({
            command: "/bin/sh",
            args: ["-c", check.command],
            cwd,
            env,
            extendEnv: false,
            timeout,
            timeoutBehavior: "timedOutResultWithOutput",
            outputMode: "tail",
            maxOutputBytes: 32768,
            signal,
            onStdoutChunk: output.onStdoutChunk,
            onStderrChunk: output.onStderrChunk,
          })
          .pipe(
            Effect.ensuring(
              writeLog.pipe(
                Effect.catch(() =>
                  Effect.logWarning("Verification log unavailable", { runId: run.id }),
                ),
              ),
            ),
          );
        const result = yield* watch ? Effect.raceFirst(watch, command) : command;
        if (
          metric &&
          optimization &&
          !result.timedOut &&
          (optimization.extractor.type === "regex" || !output.truncated())
        )
          metricValue = yield* extractMetric(optimization.extractor, output.bytes());
        const outputGuardFailed = output.failed();
        reasonCode = result.timedOut
          ? "check_timed_out"
          : result.code === 126 || result.code === 127
            ? "environment_blocked"
            : result.code !== 0
              ? "check_failed"
              : outputGuardFailed
                ? "output_guard_failed"
                : null;
        if (reasonCode === null) {
          for (const snapshot of manifest.repoSnapshots) {
            const modified = yield* verificationGit(repoDirsByKey.get(snapshot.repoKey)!, [
              "diff",
              "--no-ext-diff",
              "--name-only",
              "-z",
              snapshot.candidateTreeSha,
              "--",
            ]).pipe(Effect.provideService(VcsProcess.VcsProcess, vcs));
            if (modified) {
              reasonCode = "workspace_changed";
              break;
            }
          }
        }
        checks.push({
          checkId: check.id,
          repoKey: check.repoKey,
          passed: reasonCode === null,
          exitCode: result.code,
          timedOut: result.timedOut,
          outputGuardFailed,
          durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - start),
          logId,
          logTail: output.bytes().subarray(-32768).toString().slice(-4096),
        });
      }
      return { ...attempt, checks, reasonCode, ...(optimization ? { metricValue } : {}) };
    },
    Effect.scoped,
    Effect.mapError(blocked),
  );
  return { authorize, execute, getAttemptLog };
});
