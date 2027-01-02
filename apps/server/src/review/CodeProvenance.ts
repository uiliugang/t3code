import {
  type CheckpointRef,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  type ProvenanceSegment,
  type ProvenanceTurn,
  VcsRepositoryDetectionError,
} from "@t3tools/contracts";
import { codeProvenanceLinesDigest } from "@t3tools/shared/codeProvenanceCitations";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";

const operation = "ReviewService.codeProvenance";

function parseBlame(output: string, input: CodeProvenanceInput) {
  const recovery = input.linesDigest !== undefined;
  const segments: ProvenanceSegment[] = [];
  const recoveredLines: string[] = [];
  let count = 0;
  let hash = "";
  let title = "";
  let author = "";
  let time = 0;
  for (const line of output.split("\n")) {
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (header) {
      if (Number(header[2]) !== input.startLine + count) return null;
      hash = header[1]!;
    } else if (line.startsWith("author ")) author = line.slice(7, 263);
    else if (line.startsWith("author-time ")) time = Number(line.slice(12));
    else if (line.startsWith("summary ")) title = line.slice(8, 520);
    else if (line.startsWith("\t")) {
      if (!hash) return null;
      const content = line.slice(1).replace(/\r$/, "");
      if (!recovery && content !== input.lines[count]) return null;
      recoveredLines.push(content);
      // A checkpoint is a synthetic commit, never a user's commit.
      const sha = /^0+$/.test(hash) || title.startsWith("t3 checkpoint ref=") ? null : hash;
      const end = input.startLine + count++;
      const last = segments.at(-1);
      if (last && last.sha === sha) segments[segments.length - 1] = { ...last, end };
      else
        segments.push({
          start: end,
          end,
          sha,
          title: sha ? title : "",
          author: sha ? author : "",
          time: sha ? time : 0,
        });
      hash = "";
    }
  }
  return count === input.lines.length ? { segments, lines: recoveredLines } : null;
}

function matchingAdditions(patch: string, startLine: number, selectedLines: ReadonlyArray<string>) {
  const matches: { line: number; original: number; text: string; hunk: string }[] = [];
  for (const hunk of patch.split(/^@@ /m).slice(1)) {
    const start = /^-\d+(?:,\d+)? \+(\d+)/.exec(hunk);
    if (!start) continue;
    let original = Number(start[1]);
    for (const row of hunk.split("\n").slice(1)) {
      if (row.startsWith(" ")) original++;
      if (!row.startsWith("+")) continue;
      const text = row.slice(1).replace(/\r$/, "");
      if (text.trim()) {
        for (const line of [original, original - 1, original + 1]) {
          if (text !== selectedLines[line - startLine]) continue;
          if (line !== original && !/[\p{L}\p{N}]/u.test(text)) continue;
          matches.push({ line, original, text, hunk });
          break;
        }
      }
      original++;
    }
  }
  return matches;
}

// A shifted addition is a candidate only if its text occurs once in each complete file.
function uniqueLines(contents: string, selected: ReadonlySet<string>) {
  const seen = new Set<string>();
  const unique = new Set<string>();
  for (const line of contents.split(/\r?\n/)) {
    if (!selected.has(line)) continue;
    if (seen.has(line)) unique.delete(line);
    else unique.add(line);
    seen.add(line);
  }
  return unique;
}

type RecordPair = Pick<ProvenanceTurn, "threadId" | "runId" | "ordinal" | "title"> & {
  fromRef: CheckpointRef;
  toRef: CheckpointRef;
};

export const makeCodeProvenance = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkpoints = yield* CheckpointStore.make;
  return Effect.fn("CodeProvenance.trace")(function* (
    input: CodeProvenanceInput,
    readHistory: boolean,
  ) {
    const { cwd, version, side, startLine, lines } = input;
    const invalid = new VcsRepositoryDetectionError({
      operation,
      cwd,
      detail: "Cannot verify the selected repository, revision or line range.",
    });
    if (
      input.path.includes("\0") ||
      path.isAbsolute(input.path) ||
      input.path
        .split(/[\\/]/)
        .some((part) => !part || part === ".." || part === "." || part.toLowerCase() === ".git")
    )
      return yield* invalid;
    const run = (args: string[], directory = cwd, stdin?: string) =>
      git
        .execute({
          operation,
          cwd: directory,
          args: ["--literal-pathspecs", ...args],
          timeoutMs: 5000,
          maxOutputBytes: 1024 * 1024,
          env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
          ...(stdin === undefined ? {} : { stdin }),
        })
        .pipe(
          Effect.flatMap((result) =>
            result.stdoutTruncated ? Effect.fail(invalid) : Effect.succeed(result.stdout),
          ),
        );
    const directory = yield* fs.realPath(cwd).pipe(Effect.mapError(() => invalid));
    const root = (yield* run(["rev-parse", "--show-toplevel"])).trimEnd();
    const file = path.resolve(directory, input.path);
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (relative.startsWith("../") || path.isAbsolute(relative)) return yield* invalid;
    const target = version.kind === "turn" ? version : null;
    if (target && !readHistory) return yield* invalid;
    let incomplete = (yield* run(["rev-parse", "--is-shallow-repository"])).trim() === "true";
    const records = readHistory
      ? yield* sql<RecordPair>`
      SELECT c.thread_id AS threadId,c.run_id AS runId,c.app_run_ordinal AS ordinal,t.title,
        coalesce(json_extract(b.payload_json,'$.resources[' || coalesce(w.key,0) || '].ref'),json_extract(b.payload_json,'$.ref')) AS fromRef,
        coalesce(json_extract(c.payload_json,'$.resources[' || coalesce(w.key,0) || '].ref'),json_extract(c.payload_json,'$.ref')) AS toRef
      FROM orchestration_v2_projection_checkpoint_scopes s
      JOIN orchestration_v2_projection_checkpoints c ON c.scope_id=s.scope_id AND c.thread_id=s.thread_id
      JOIN orchestration_v2_projection_checkpoints b ON b.scope_id=s.scope_id AND b.thread_id=s.thread_id AND b.ordinal_within_scope=c.ordinal_within_scope-1
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.thread_id
      LEFT JOIN json_each(s.payload_json,'$.workspace.resources') w
      WHERE t.deleted_at IS NULL AND c.run_id IS NOT NULL AND c.status='ready' AND b.status='ready'
        AND coalesce(json_extract(w.value,'$.checkoutRoot'),json_extract(s.payload_json,'$.cwd')) IN (${root},${directory},${cwd})
        AND (${target?.threadId ?? null} IS NULL OR (c.thread_id=${target?.threadId ?? null} AND c.run_id=${target?.runId ?? null}))
        AND EXISTS (SELECT 1 FROM json_each(coalesce(json_extract(c.payload_json,'$.resources[' || coalesce(w.key,0) || '].files'),json_extract(c.payload_json,'$.files'))) f
          WHERE json_extract(f.value,'$.path') IN (${input.path},${relative}))
      ORDER BY c.captured_at DESC LIMIT 17
    `.pipe(
          Effect.orElseSucceed(() => {
            incomplete = true;
            return [];
          }),
        )
      : [];
    if (records.length > 16) incomplete = true;
    const pairs = records
      .slice(0, 16)
      .filter(
        (pair) =>
          pair.fromRef?.startsWith(CHECKPOINT_REFS_PREFIX + "/") &&
          pair.toRef?.startsWith(CHECKPOINT_REFS_PREFIX + "/"),
      );
    const worktree =
      version.kind === "workspace" ||
      ((version.kind === "working-tree" || version.kind === "branch-range") && side === "new");
    let ref = "HEAD";
    if (version.kind === "turn") {
      if (pairs.length !== 1) return yield* invalid;
      ref = side === "old" ? pairs[0]!.fromRef : pairs[0]!.toRef;
    } else if (version.kind === "commit") ref = version.sha + (side === "old" ? "^1" : "");
    else if (version.kind === "branch-range" && side === "old") ref = version.mergeBase;
    const revision = (yield* run(["rev-parse", "--verify", ref + "^{commit}"])).trim();
    const stale: CodeProvenanceResult = {
      root,
      revision,
      stale: true,
      incomplete,
      segments: [],
      turns: [],
    };
    const readFile = Effect.gen(function* () {
      if ((yield* fs.realPath(file)) !== file) return yield* invalid;
      const stat = yield* fs.stat(file);
      if (stat.type !== "File" || stat.size > 8_388_608n) return yield* invalid;
      return yield* fs.readFileString(file);
    }).pipe(Effect.mapError(() => invalid));
    const contents = worktree ? yield* readFile : undefined;
    if (version.kind === "workspace") {
      if (contents === undefined || fileContentRevision(contents) !== version.fingerprint)
        return stale;
    } else if (input.blob) {
      const oid = (yield* contents === undefined
        ? run(["rev-parse", "--verify", revision + ":" + relative], root)
        : run(["hash-object", "--stdin"], root, contents)).trim();
      if (!oid.startsWith(input.blob)) return stale;
    } else if (version.kind !== "commit" && version.kind !== "turn") return stale;
    const output = yield* run(
      [
        "blame",
        "--no-textconv",
        "--line-porcelain",
        "-L",
        startLine + "," + (startLine + lines.length - 1),
        ...(worktree ? ["--contents", "-"] : [revision]),
        "--",
        relative,
      ],
      root,
      contents,
    ).pipe(Effect.orElseSucceed(() => ""));
    const recovery = input.linesDigest !== undefined;
    const parsedBlame = parseBlame(output, input);
    let segments = parsedBlame?.segments ?? [];
    let recoveredLines: ReadonlyArray<string> | undefined = parsedBlame?.lines;
    if (!segments.length && contents !== undefined) {
      const fileLines = contents.split(/\r?\n/);
      const tracked = yield* run(["ls-tree", revision, "--", relative], root);
      const range = fileLines.slice(startLine - 1, startLine - 1 + lines.length);
      if (
        !tracked &&
        range.length === lines.length &&
        (recovery || lines.every((line, index) => range[index] === line))
      ) {
        segments = [
          {
            start: startLine,
            end: startLine + lines.length - 1,
            sha: null,
            time: 0,
            title: "",
            author: "",
          },
        ];
        recoveredLines = range;
      }
    }
    let selectedLines: ReadonlyArray<string> = lines;
    if (recovery) {
      if (
        !segments.length ||
        recoveredLines === undefined ||
        codeProvenanceLinesDigest(recoveredLines) !== input.linesDigest
      )
        return stale;
      selectedLines = recoveredLines;
    }
    if (!segments.length) return stale;
    const turns: ProvenanceTurn[] = [];
    const selected = new Set(selectedLines);
    let uniqueSelected: Set<string> | undefined;
    for (const pair of pairs) {
      const turn = yield* Effect.gen(function* () {
        const patch = yield* run(
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "-U0",
            pair.fromRef,
            pair.toRef,
            "--",
            relative,
          ],
          root,
        );
        let matches = matchingAdditions(patch, startLine, selectedLines);
        if (matches.some(({ line, original }) => line !== original)) {
          const unique = yield* Effect.gen(function* () {
            uniqueSelected ??= uniqueLines(
              contents ?? (yield* run(["cat-file", "blob", revision + ":" + relative], root)),
              selected,
            );
            return uniqueLines(
              yield* run(["cat-file", "blob", pair.toRef + ":" + relative], root),
              uniqueSelected,
            );
          }).pipe(
            Effect.orElseSucceed(() => {
              incomplete = true;
              return new Set<string>();
            }),
          );
          matches = matches.filter(
            ({ line, original, text }) => line === original || unique.has(text),
          );
        }
        if (!matches.length) return null;
        const authored = yield* checkpoints.listAuthoredPaths({
          cwd: root,
          fromCheckpointRef: pair.fromRef,
          toCheckpointRef: pair.toRef,
        });
        if (authored && !authored.has(relative)) return null;
        const messages = yield* sql<ProvenanceTurn["messages"][number]>`
          SELECT message_id AS id,role,substr(json_extract(payload_json,'$.text'),1,1600) AS text
          FROM orchestration_v2_projection_messages WHERE thread_id=${pair.threadId} AND run_id=${pair.runId}
            AND role IN ('user','assistant') AND streaming=0 AND length(json_extract(payload_json,'$.text'))>0
          ORDER BY created_at LIMIT 6`;
        return {
          threadId: pair.threadId,
          runId: pair.runId,
          ordinal: pair.ordinal,
          title: pair.title,
          lines: matches.map(({ line }) => line),
          ...(matches.some(({ line, original }) => line !== original)
            ? { patchLines: matches.map(({ original }) => original) }
            : {}),
          patch: [...new Set(matches.map(({ hunk }) => hunk))]
            .map((hunk) => "@@ " + hunk)
            .join("")
            .slice(0, 4096),
          messages,
        };
      }).pipe(
        Effect.orElseSucceed(() => {
          incomplete = true;
          return null;
        }),
      );
      if (turn) turns.push(turn);
    }
    if (
      worktree &&
      ((yield* readFile) !== contents || (yield* run(["rev-parse", "HEAD"])).trim() !== revision)
    )
      return stale;
    return {
      root,
      revision,
      segments,
      turns,
      incomplete,
      stale: false,
      ...(recovery ? { verifiedLines: selectedLines } : {}),
    };
  });
});
