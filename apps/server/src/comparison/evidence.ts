import type {
  ComparisonCandidate,
  ComparisonCheck,
  ComparisonFile,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  UsageModelPriceOverride,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fingerprint of bounded evidence, never sent to the model as workspace content.
import * as NodeCrypto from "node:crypto";

export function versionOf(value: unknown) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function executionStatus(
  run: OrchestrationV2Run,
  waiting: boolean,
): ComparisonCandidate["status"] {
  switch (run.status) {
    case "preparing":
    case "queued":
    case "starting":
      return "preparing";
    case "running":
    case "waiting":
      return waiting ? "waiting" : "running";
    case "completed":
      return "completed";
    case "failed":
      return run.startedAt === null ? "startup-failed" : "failed";
    default:
      return "cancelled";
  }
}

export function selfTests(items: ReadonlyArray<OrchestrationV2TurnItem>): ComparisonCheck[] {
  return items
    .flatMap((item): ComparisonCheck[] => {
      if (
        item.type !== "command_execution" ||
        !/\b(test(s|ing)?|pytest|vitest|jest|cargo test|go test|check|lint|typecheck|rspec|mocha|playwright)\b/i.test(
          item.input,
        )
      )
        return [];
      return [
        {
          command: item.input.slice(0, 2048),
          log: (item.output ?? "").slice(-4096),
          durationMs: null,
          version: "",
          requestId: item.id,
          status:
            item.exitCode === 126 || item.exitCode === 127
              ? "environment"
              : item.exitCode === 0 && !item.outputIndicatesFailure
                ? "passed"
                : item.exitCode !== undefined || item.outputIndicatesFailure
                  ? "failed"
                  : item.status === "running"
                    ? "running"
                    : "unknown",
        },
      ];
    })
    .slice(-8);
}

export function modelUsage(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  model: string,
  prices: Readonly<Record<string, UsageModelPriceOverride>>,
) {
  const unknown = { usage: null, estimate: null };
  if (!turns.length) return unknown;
  let input = 0,
    output = 0,
    total = 0;
  let priced = true;
  const rates = new Set<string>();
  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage?.usageStatus !== "complete" || usage.localCommand) return unknown;
    const rate = prices[turn.model ?? model];
    input += usage.inputTokens;
    output += usage.outputTokens;
    if (!rate || usage.hasSubagents || usage.otherUsage || (usage.models?.length ?? 0) > 1) {
      priced = false;
      continue;
    }
    const cached = usage.cachedInputTokens ?? 0,
      written = usage.cacheCreationTokens ?? 0;
    const uncached = Math.max(0, usage.inputTokens - cached - written);
    total +=
      (uncached * rate.inputCostPerMillionTokens +
        cached * (rate.cacheReadCostPerMillionTokens ?? rate.inputCostPerMillionTokens) +
        written * (rate.cacheWriteCostPerMillionTokens ?? rate.inputCostPerMillionTokens) +
        usage.outputTokens * rate.outputCostPerMillionTokens) /
      1e6;
    rates.add(`↓${rate.inputCostPerMillionTokens} ↑${rate.outputCostPerMillionTokens} / 1M`);
  }
  return {
    usage: `↓ ${input} ↑ ${output}`,
    estimate: priced ? `USD ${total.toFixed(6)} (${[...rates].join(", ")})` : null,
  };
}

function parseFiles(repository: string, text: string, untracked?: string): ComparisonFile[] {
  if (!text) return [];
  const boundary = text.indexOf("\0\0");
  if (boundary < 0) return [];
  const patches = text.slice(boundary + 2).split(/(?=^diff --git )/m);
  const stats = text.slice(0, boundary).split("\0");
  return (untracked ? stats.slice(0, 1) : stats).map((stat, index) => {
    const [added, removed, ...name] = stat.split("\t");
    const patch = patches[index] ?? "";
    return {
      repository,
      path: untracked ?? name.join("\t"),
      kind:
        untracked || /^new file mode /m.test(patch)
          ? "A"
          : /^deleted file mode /m.test(patch)
            ? "D"
            : "M",
      added: added === "-" ? null : Number(added),
      removed: removed === "-" ? null : Number(removed),
      patch: patch.slice(0, 16384),
      truncated: patch.length > 16384 || !patch,
    };
  });
}

// Compare against the live checkout, including commits and unstaged files, without touching the index.
export const readChanges = Effect.fn("ModelComparison.readChanges")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  repository: string,
  commit: string,
) {
  const read = (args: string[], allowNonZeroExit = false) =>
    git.execute({
      operation: "ModelComparison.readChanges",
      cwd,
      args,
      allowNonZeroExit,
      maxOutputBytes: 1024 * 1024,
      timeoutMs: 10000,
    });
  const flags = [
    "--numstat",
    "-z",
    "--patch",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-color",
  ];
  const [head, diff, others] = yield* Effect.all(
    [
      git.resolveCommit({ cwd, revision: "HEAD" }),
      read(["diff", ...flags, commit, "--"]),
      read(["ls-files", "-z", "--others", "--exclude-standard"]),
    ],
    { concurrency: 2 },
  );
  const paths = others.stdout.split("\0").filter(Boolean);
  if (diff.stdoutTruncated || others.stdoutTruncated || paths.length > 100) return null;
  const added = yield* Effect.forEach(
    paths,
    (path) => read(["diff", "--no-index", ...flags, "--", "/dev/null", path], true),
    { concurrency: 2 },
  );
  if (added.some((result) => result.exitCode > 1 || result.stdoutTruncated)) return null;
  const files = parseFiles(repository, diff.stdout).concat(
    added.flatMap((result, index) => parseFiles(repository, result.stdout, paths[index])),
  );
  const version = versionOf([head.commitSha, diff.stdout, ...added.map((result) => result.stdout)]);
  return { version, files };
});
