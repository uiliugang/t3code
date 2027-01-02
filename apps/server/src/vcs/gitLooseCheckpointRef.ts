import * as NodeWorkerThreads from "node:worker_threads";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// Inlined so CLI and Electron single-file bundles need no separate asset loader.
const looseCheckpointRefWorkerSource = `"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parentPort } = require("node:worker_threads");
const zlib = require("node:zlib");
const MAX_FILE_BYTES = 1024 * 1024;
function read(file, encoding) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("Left to Git");
  return fs.readFileSync(file, encoding);
}
function readOptional(file) {
  try { return read(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function resolveFrom(base, target) {
  return path.isAbsolute(target) ? target : base + "/" + target;
}
function findCommonDir(cwd) {
  const dotGit = cwd + "/.git";
  let gitDir = dotGit;
  if (!fs.statSync(dotGit).isDirectory()) {
    const link = /^gitdir: (.+?)[\\r\\n]*$/.exec(read(dotGit, "utf8"));
    if (link === null) return null;
    gitDir = resolveFrom(cwd, link[1]);
  }
  if (!/^(ref:\\s*refs\\/|[0-9a-f]{40}\\s*$)/.test(read(gitDir + "/HEAD", "utf8"))) return null;
  const common = readOptional(gitDir + "/commondir");
  return common === null ? gitDir : resolveFrom(gitDir, common.replace(/[\\r\\n]+$/, ""));
}
function resolveLooseCommit(cwd, ref) {
  const commonDir = findCommonDir(cwd);
  if (commonDir === null) return null;
  const oid = /^([0-9a-f]{40})\\n$/.exec(read(commonDir + "/" + ref, "utf8"))?.[1];
  if (oid === undefined) return null;
  const config = read(commonDir + "/config", "utf8");
  if (/\\[\\s*extensions|repositoryformatversion\\s*=(?!\\s*[01]\\s*$)/im.test(config)) return null;
  const object = zlib.inflateSync(read(commonDir + "/objects/" + oid.slice(0, 2) + "/" + oid.slice(2)), {
    maxOutputLength: MAX_FILE_BYTES,
  });
  const isCommit = /^commit \\d+\\0tree [0-9a-f]{40}\\n(parent [0-9a-f]{40}\\n)*author /;
  if (!isCommit.test(object.toString("latin1"))) return null;
  return crypto.createHash("sha1").update(object).digest("hex") === oid ? oid : null;
}
parentPort.on("message", ({ id, cwd, ref }) => {
  let commit = null;
  try { commit = resolveLooseCommit(cwd, ref); } catch {}
  parentPort.postMessage({ id, commit });
});
parentPort.postMessage("ready");`;

// A disk that stops answering must not hold up the lookups of other repositories behind it.
const LOOKUP_TIMEOUT = Duration.seconds(5);

type FromWorker = "ready" | { readonly id: number; readonly commit: string | null };

class LooseRefWorker {
  readonly #worker = new NodeWorkerThreads.Worker(looseCheckpointRefWorkerSource, {
    eval: true,
  });
  readonly #pending = new Map<number, (commit: string | null) => void>();
  readonly #started = Promise.withResolvers<void>();
  /** Resolves once the worker answers lookups, or has stopped. */
  readonly started = this.#started.promise;
  #nextId = 0;
  ready = false;
  stopped = false;

  constructor() {
    this.#worker.on("message", (message: FromWorker) => {
      if (message === "ready") {
        this.ready = true;
        this.#started.resolve();
        return;
      }
      this.#pending.get(message.id)?.(message.commit);
      this.#pending.delete(message.id);
    });
    this.#worker.on("error", () => this.stop());
    this.#worker.on("exit", () => this.stop());
    // Last, because a "message" listener makes the worker hold the process open again.
    this.#worker.unref();
  }

  lookup(cwd: string, ref: string): Effect.Effect<string | null> {
    return Effect.callback((resume) => {
      if (this.stopped) return resume(Effect.succeed(null));
      const id = ++this.#nextId;
      this.#pending.set(id, (commit) => resume(Effect.succeed(commit)));
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      this.#worker.postMessage({ id, cwd, ref });
      return Effect.sync(() => this.#pending.delete(id));
    });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.#started.resolve();
    for (const answer of this.#pending.values()) answer(null);
    this.#pending.clear();
    void this.#worker.terminate();
  }
}

/**
 * Reads checkpoint refs from disk on one worker, because waiting for a Git process takes many
 * event-loop turns on a busy server. The worker stops with the scope.
 */
export const makeLooseCheckpointRefs = Effect.gen(function* () {
  let current: LooseRefWorker | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => current?.stop()));

  const worker = () => {
    if (current === undefined || current.stopped) current = new LooseRefWorker();
    return current;
  };

  return {
    /** Waits for the worker, which `resolve` starts but never waits for. */
    start: Effect.promise(() => worker().started),
    /** The commit a loose ref names, or null when Git has to answer. */
    resolve: Effect.fnUntraced(function* (cwd: string, ref: string) {
      if (!ref.startsWith("refs/t3/") || ref.includes("..")) return null;
      const active = worker();
      if (!active.ready) return null;
      const commit = yield* active.lookup(cwd, ref).pipe(Effect.timeoutOption(LOOKUP_TIMEOUT));
      if (Option.isNone(commit)) active.stop();
      return Option.getOrNull(commit);
    }),
  };
});
