import {
  type ComparisonCandidate,
  type ComparisonCheck,
  type ComparisonFile,
  NonNegativeInt,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type UsageModelPriceOverride,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { lookupRate, type RateTable } from "../usage/usagePricing.ts";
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

function isCheckCommand(input: string) {
  const shell = /^(?:\S+\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])(.*)\1$/u.exec(input.trim());
  const command = (shell?.[2] ?? input)
    .trim()
    .replace(/^cd\s+[^\s;&|]+\s*&&\s*/u, "")
    .replace(/^(?:env\s+)?(?:\w+=\S+\s+)*/u, "");
  // A compound command's exit code can belong to a different process.
  if (
    /[;&|\n]/u.test(command) ||
    /(?:^|\s)(?:--help|--version|--listTests|--list|--collect-only|--dry-run)(?:\s|$)/u.test(
      command,
    )
  )
    return false;
  const executable = command.replace(/^[^\s]*\//u, "");
  return (
    /^(?:npm|pnpm|yarn|bun|vp|make|gradlew?|mvn)(?:\s+run)?\s+(?:tests?|check|lint|typecheck)(?::[\w-]+)*(?:\s|$)/u.test(
      executable,
    ) ||
    /^(?:(?:npx|bunx|pnpm(?: exec)?|yarn|uv run|bundle exec)\s+)?(?:pytest|vitest|jest|rspec|mocha|playwright test)(?:\s|$)/u.test(
      executable,
    ) ||
    /^(?:(?:go|cargo|dotnet|deno) test|cargo check|node --test|python(?:3(?:\.\d+)?)? -m (?:pytest|unittest))(?:\s|$)/u.test(
      executable,
    )
  );
}

const missingDependency =
  /command not found|cannot find (?:module|package)|modulenotfounderror|no module named|no such file or directory|missing dependenc(?:y|ies)/iu;

function checkResult(
  code: number | null | undefined,
  log: string,
  outputIndicatesFailure = false,
): ComparisonCheck["status"] {
  if (code === 0 && !outputIndicatesFailure) return "passed";
  return code === 126 || code === 127 || missingDependency.test(log) ? "environment" : "failed";
}

export function verificationStatus(
  output: {
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    readonly cancelled?: boolean;
    readonly signal?: string | null;
  } | null,
): ComparisonCheck["status"] {
  if (!output) return "environment";
  if (output.timedOut) return "timeout";
  if (output.cancelled || output.signal) return "cancelled";
  return checkResult(output.code, [output.stdout, output.stderr].join("\n"));
}

export function selfTests(items: ReadonlyArray<OrchestrationV2TurnItem>): ComparisonCheck[] {
  return items
    .flatMap((item): ComparisonCheck[] => {
      if (item.type !== "command_execution" || !isCheckCommand(item.input)) return [];
      return [
        {
          command: item.input.slice(0, 2048),
          log: (item.output ?? "").slice(-4096),
          durationMs: null,
          version: "",
          requestId: item.id,
          status:
            item.exitCode !== undefined || item.outputIndicatesFailure
              ? checkResult(item.exitCode, item.output ?? "", item.outputIndicatesFailure)
              : item.status === "running"
                ? "running"
                : "unknown",
        },
      ];
    })
    .slice(-8);
}

type Prices = Readonly<Record<string, UsageModelPriceOverride>>;

export function comparisonRate(model: string, prices: Prices, rates?: RateTable) {
  if (Object.hasOwn(prices, model)) return prices[model];
  const rate = rates && lookupRate(rates, model);
  if (!rate || rate.contextTiers.length) return undefined;
  return {
    inputCostPerMillionTokens: rate.inputCostPerToken * 1e6,
    outputCostPerMillionTokens: rate.outputCostPerToken * 1e6,
    cacheReadCostPerMillionTokens: rate.cacheReadCostPerToken * 1e6,
    cacheWriteCostPerMillionTokens: rate.cacheCreationCostPerToken * 1e6,
  };
}

export function rateLabel(rate: UsageModelPriceOverride) {
  return `USD ↓${rate.inputCostPerMillionTokens} ↑${rate.outputCostPerMillionTokens} / 1M`;
}

export function modelUsage(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "model" | "turnTokenUsage">>,
  model: string,
  prices: Prices,
  cachedRates?: RateTable,
) {
  let input = 0,
    output = 0,
    total = 0;
  let counted = 0,
    priced = 0;
  const rates = new Set<string>();
  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (!usage || usage.localCommand) continue;
    if (usage.usageStatus === "complete") {
      input += usage.inputTokens;
      output += usage.outputTokens;
      counted++;
    }
    const charge = usage.reportedCostUsd;
    if (charge !== undefined && Number.isFinite(charge) && charge >= 0) {
      total += charge;
      priced++;
      rates.add("provider");
      continue;
    }
    const rate = comparisonRate(usage.models?.[0] ?? turn.model ?? model, prices, cachedRates);
    if (
      usage.usageStatus !== "complete" ||
      !rate ||
      usage.hasSubagents ||
      usage.otherUsage ||
      (usage.models?.length ?? 0) > 1
    )
      continue;
    priced++;
    const cached = usage.cachedInputTokens ?? 0,
      written = usage.cacheCreationTokens ?? 0;
    const uncached = Math.max(0, usage.inputTokens - cached - written);
    total +=
      (uncached * rate.inputCostPerMillionTokens +
        cached * (rate.cacheReadCostPerMillionTokens ?? rate.inputCostPerMillionTokens) +
        written * (rate.cacheWriteCostPerMillionTokens ?? rate.inputCostPerMillionTokens) +
        usage.outputTokens * rate.outputCostPerMillionTokens) /
      1e6;
    rates.add(rateLabel(rate));
  }
  const coverage = (n: number) => (n === turns.length ? "" : ` · ${n}/${turns.length}`);
  return {
    usage: counted ? `↓ ${input} ↑ ${output}${coverage(counted)}` : null,
    estimate:
      priced && Number.isFinite(total)
        ? `USD ${total.toFixed(6)} (${[...rates].join(", ")})${coverage(priced)}`
        : null,
  };
}

const isCompletionUsage = Schema.is(
  Schema.Struct({
    prompt_tokens: NonNegativeInt,
    completion_tokens: NonNegativeInt,
  }),
);

// Structured runners return only the model's JSON. The text generator records provider
// counters separately, once per completion (including a retry after a truncated reply).
export const captureReviewUsage = Effect.fn("ModelComparison.captureReviewUsage")(function* <
  A,
  E,
  R,
>(run: Effect.Effect<A, E, R>, model: string, rate: UsageModelPriceOverride | undefined) {
  const parent = yield* Effect.tracer;
  const completions: Tracer.Span[] = [];
  const tracer = Tracer.make({
    context: parent.context,
    span(options) {
      const span = parent.span(options);
      if (options.name === "TextGenerator.openAICompatible.complete") completions.push(span);
      return span;
    },
  });
  const result = yield* run.pipe(Effect.withTracer(tracer), Effect.result);
  const turns = completions.map((span) => {
    const usage = span.attributes.get("text_generation.usage");
    if (!isCompletionUsage(usage)) return {};
    return {
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
      } as const,
    };
  });
  return { result, ...modelUsage(turns, model, rate ? { [model]: rate } : {}) };
});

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
