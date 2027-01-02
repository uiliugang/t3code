import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MessageId, ProjectId, ProviderInstanceId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import migration from "../persistence/Migrations/233_ModelComparisons.ts";
import { TEXT_GENERATOR_DRIVERS } from "../textGeneration/textGeneratorDrivers.ts";
import { createOverrideRateTable } from "../usage/usagePricing.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Comparison from "./ModelComparisonService.ts";
import {
  captureReviewUsage,
  modelUsage,
  readChanges,
  selfTests,
  verificationStatus,
} from "./evidence.ts";

const infrastructure = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-comparison-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "pins the batch once, resolves every candidate, and only lets one client claim a failed position",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const git = yield* GitVcsDriver.GitVcsDriver;
      const run = (...args: string[]) => git.execute({ cwd, args, operation: "comparison.test" });
      yield* run("init", "-b", "main");
      yield* run("config", "user.email", "user@example.com");
      yield* run("config", "user.name", "Test");
      yield* fs.writeFileString(path.join(cwd, "removed"), "first\n");
      yield* fs.writeFileString(path.join(cwd, "changed"), "before\n");
      yield* run("add", ".");
      yield* run("commit", "-m", "base");
      const head = (yield* run("rev-parse", "HEAD")).stdout.trim();
      const projectId = ProjectId.make("comparison-project");
      const candidates = ["a", "b"].map((model) => ({
        threadId: ThreadId.make(model),
        messageId: MessageId.make("message-" + model),
        selection: { instanceId: ProviderInstanceId.make("test"), model },
      }));
      const first = candidates[0]!.threadId;
      const second = candidates[1]!.threadId;
      yield* Effect.gen(function* () {
        yield* migration;
        const service = yield* Comparison.makeComparisonStore;
        const batch = yield* service.insert(
          {
            projectId,
            candidates,
            task: "compare",
            branch: "main",
            startFromOrigin: false,
          },
          [{ path: cwd, commit: head }],
        );
        expect(batch.baselines).toEqual([{ path: cwd, commit: head }]);
        expect((yield* service.load(second))?.id).toBe(first);
        expect((yield* service.load(second))?.review).toBeNull();
        yield* service.update(first, (batch) => batch, "confirmed-once");
        yield* service.update(second, (batch) => batch, "later-confirmation");
        const replay = yield* service
          .update(second, (batch) => batch, "confirmed-once")
          .pipe(Effect.result);
        expect(replay._tag).toBe("Failure");
        yield* service.receipt({
          type: "receipt",
          threadId: first,
          attempt: 1,
          outcome: "started",
        });
        yield* service.receipt({
          type: "receipt",
          threadId: second,
          attempt: 1,
          outcome: "failed",
        });
        const claim = (requestId: string) =>
          service
            .receipt({ type: "retry", threadId: second, attempt: 1, requestId })
            .pipe(Effect.result);
        const results = yield* Effect.all([claim("a"), claim("b")], { concurrency: 2 });
        expect(results.filter((item) => item._tag === "Success")).toHaveLength(1);
        const winner = results[0]._tag === "Success" ? "a" : "b";
        // Lose the winning response, then replay the same claim after rebuilding the store.
        const reopened = yield* Comparison.makeComparisonStore;
        yield* reopened.receipt({ type: "retry", threadId: second, attempt: 1, requestId: winner });
        expect((yield* service.load(first))?.candidates[1]).toMatchObject({
          attempt: 2,
          status: "preparing",
        });
        yield* reopened.receipt({
          type: "receipt",
          threadId: second,
          attempt: 2,
          outcome: "failed",
        });
        expect((yield* claim(winner))._tag).toBe("Failure");
        yield* reopened.receipt({ type: "retry", threadId: second, attempt: 2, requestId: "next" });
        expect((yield* service.load(first))?.candidates[1]?.attempt).toBe(3);
        const competing = yield* reopened
          .receipt({
            type: "retry",
            threadId: second,
            attempt: 3,
            requestId: "other-client",
          })
          .pipe(Effect.result);
        expect(competing._tag).toBe("Failure");
        // Only the claimant can advance an attempt whose launch receipt was lost.
        yield* reopened.receipt({
          type: "retry",
          threadId: second,
          attempt: 3,
          requestId: "next",
        });
        expect((yield* service.load(first))?.candidates[1]).toMatchObject({
          attempt: 4,
          status: "preparing",
        });
        yield* reopened.receipt({
          type: "receipt",
          threadId: second,
          attempt: 4,
          outcome: "uncertain",
        });
        yield* reopened.receipt({
          type: "retry",
          threadId: second,
          attempt: 4,
          requestId: "confirmed",
        });
        expect((yield* service.load(first))?.candidates[1]).toMatchObject({
          attempt: 5,
          status: "preparing",
        });

        yield* fs.writeFileString(path.join(cwd, "added"), "addition\n");
        yield* run("add", "added");
        yield* run("commit", "-m", "advance");
        yield* fs.remove(path.join(cwd, "removed"));
        yield* fs.writeFileString(path.join(cwd, "changed"), "after\n");
        const changes = yield* readChanges(git, cwd, cwd, head);
        expect(
          changes?.files.map(({ path, kind, added, removed }) => [path, kind, added, removed]),
        ).toEqual([
          ["added", "A", 1, 0],
          ["changed", "M", 1, 1],
          ["removed", "D", 0, 1],
        ]);
        yield* fs.writeFileString(path.join(cwd, "untracked"), "more\n");
        const next = yield* readChanges(git, cwd, cwd, head);
        expect(next?.files.at(-1)).toMatchObject({ kind: "A", path: "untracked", added: 1 });
        expect(next?.version).not.toBe(changes?.version);
        expect((yield* run("diff", "--cached", "--name-only")).stdout).toBe("");
        expect((yield* service.load(first))?.baselines[0]?.commit).toBe(head);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    }).pipe(Effect.scoped, Effect.provide(infrastructure)),
);

it("recognizes executed checks without accepting test names in ordinary arguments", () => {
  const commands = [
    "printf 'npm test'",
    "rg vitest src",
    "cat tests/example.test.ts",
    "test -d tests",
    "npm test || true",
    "echo test",
    "CI=1 pnpm run test:unit",
    "cd app && ./vp test run",
    "/bin/zsh -lc 'python3 -m pytest -q'",
    "npx playwright test",
    "go test ./...",
  ];
  const checks = selfTests(
    commands.map((input, index) => ({
      type: "command_execution",
      input,
      id: TurnItemId.make(String(index)),
      threadId: ThreadId.make("candidate"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index,
      title: null,
      status: "completed",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(0),
      exitCode: 0,
    })),
  );
  expect(checks.map((check) => check.command)).toEqual(commands.slice(6));
});

it("distinguishes dependency errors on either stream from failed assertions", () => {
  const output = { code: 1, timedOut: false, stdout: "", stderr: "" };
  expect(verificationStatus({ ...output, stdout: "Error: Cannot find module 'vitest'" })).toBe(
    "environment",
  );
  expect(
    verificationStatus({ ...output, stderr: "ModuleNotFoundError: No module named pytest" }),
  ).toBe("environment");
  expect(verificationStatus({ ...output, stdout: "AssertionError: expected 1 to equal 2" })).toBe(
    "failed",
  );
  expect(verificationStatus({ ...output, code: 0, stdout: "PASS handles command not found" })).toBe(
    "passed",
  );
});

it("uses provider charges including explicit zero and never prices an unreported turn as free", () => {
  const usage = {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: 100,
    outputTokens: 50,
  } as const;
  const reported = { turnTokenUsage: { ...usage, reportedCostUsd: 0.125 } };
  const unknown = { turnTokenUsage: usage };
  const cachedRates = createOverrideRateTable({
    model: { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 6 },
  });
  expect(modelUsage([unknown], "model", {}, cachedRates).estimate).toContain("USD 0.000500");
  expect(
    modelUsage(
      [{ turnTokenUsage: { ...reported.turnTokenUsage, usageStatus: "partial" } }],
      "model",
      {},
    ),
  ).toMatchObject({ usage: null, estimate: expect.stringContaining("USD 0.125000") });
  expect(modelUsage([reported], "model", {})).toMatchObject({
    usage: "↓ 100 ↑ 50",
    estimate: expect.stringContaining("USD 0.125000"),
  });
  expect(
    modelUsage([{ turnTokenUsage: { ...usage, reportedCostUsd: 0 } }], "model", {}).estimate,
  ).toContain("USD 0.000000");
  expect(modelUsage([unknown], "model", {}).estimate).toBeNull();
  expect(modelUsage([reported, unknown], "model", {}).estimate).toContain("1/2");
  expect(
    modelUsage([reported, unknown], "model", {
      model: { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 6 },
    }).estimate,
  ).toContain("USD 0.125500");
});

it.effect("prices review completions including retries using only the API's usage metadata", () =>
  Effect.gen(function* () {
    const rate = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 6 };
    let calls = 0;
    const run = TEXT_GENERATOR_DRIVERS.openaiCompatible
      .generate(
        {
          baseUrl: "https://api.test/v1",
          apiKey: "",
          label: "Review",
        },
        "reviewer",
        "Compare",
      )
      .pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          calls++;
          return Response.json({
            choices: [
              {
                finish_reason: calls === 1 ? "length" : "stop",
                message: {
                  content:
                    '{"report":"A","usage":{"prompt_tokens":99,"completion_tokens":999},"reportedCostUsd":42}',
                },
              },
            ],
            ...(calls <= 3 ? { usage: { prompt_tokens: 100, completion_tokens: 50 } } : {}),
          });
        }),
      );
    const review = yield* captureReviewUsage(run, "reviewer", rate);
    expect(review.result._tag).toBe("Success");
    expect(calls).toBe(2);
    expect(review.usage).toBe("↓ 200 ↑ 100");
    expect(review.estimate).toContain("USD 0.001000");
    expect(yield* captureReviewUsage(run, "reviewer", undefined)).toMatchObject({
      usage: "↓ 100 ↑ 50",
      estimate: null,
    });
    expect(yield* captureReviewUsage(run, "reviewer", rate)).toMatchObject({
      usage: null,
      estimate: null,
    });
  }),
);
