import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { makeTraceSpanSummary, traceCommand } from "./trace.ts";

function span(name: string, durationMs: number, endMs: number, exitTag = "Success") {
  return JSON.stringify({
    type: "effect-span",
    name,
    traceId: "trace",
    spanId: "span",
    durationMs,
    endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
    exit: { _tag: exitTag, cause: "cause" },
  });
}

function otlpSpan(input: {
  readonly name: string;
  readonly durationMs: number;
  readonly endMs: number;
  readonly exit?: { readonly _tag: "Success" | "Failure" | "Interrupted"; readonly cause?: string };
  readonly status?: { readonly code?: string; readonly message?: string };
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly serviceName?: string;
  readonly resourceServiceName?: string;
}) {
  return JSON.stringify({
    type: "otlp-span",
    name: input.name,
    traceId: "trace-client",
    spanId: `span-${input.name}`,
    durationMs: input.durationMs,
    endTimeUnixNano: String(BigInt(input.endMs) * 1_000_000n),
    ...(input.serviceName === undefined ? {} : { "service.name": input.serviceName }),
    ...(input.resourceServiceName === undefined
      ? {}
      : {
          resourceAttributes: {
            "service.name": input.resourceServiceName,
            "service.namespace": "t3code",
          },
        }),
    ...(input.exit === undefined ? {} : { exit: input.exit }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.attributes === undefined ? {} : { attributes: input.attributes }),
  });
}

it("drops spans that ended outside the window and counts unreadable lines", () => {
  const nowMs = Date.UTC(2026, 10, 24);
  const cutoff = BigInt(nowMs) * 1_000_000n - 1n;
  const nextMs = BigInt(nowMs + 1) * 1_000_000n;
  const summarizer = makeTraceSpanSummary({ nowMs, duration: Duration.nanos(1n) });
  [
    span("old", 1, 0),
    JSON.stringify({
      name: "just-before",
      durationMs: 1,
      endTimeUnixNano: String(cutoff - 1n),
    }),
    "",
    "{not json",
    JSON.stringify({ name: "no-duration" }),
    JSON.stringify({ name: "far-future", durationMs: 1, endTimeUnixNano: "9".repeat(22) }),
    JSON.stringify({ name: "at-cutoff", durationMs: 4, endTimeUnixNano: String(cutoff) }),
    JSON.stringify({ name: "now", durationMs: 2, endTimeUnixNano: String(nextMs - 1n) }),
    JSON.stringify({ name: "next-ms", durationMs: 1, endTimeUnixNano: String(nextMs) }),
  ].forEach(summarizer.addLine);
  const summary = summarizer.finish();

  assert.strictEqual(summary.skippedLineCount, 3);
  assert.deepStrictEqual(
    summary.spans.map((entry) => [entry.name, entry.count]),
    [
      ["at-cutoff", 1],
      ["now", 1],
    ],
  );
});

it("counts canonical exits authoritatively and groups services", () => {
  const summarizer = makeTraceSpanSummary();
  [
    otlpSpan({
      name: "browser.render",
      durationMs: 2,
      endMs: 1_000,
      serviceName: "t3code-web",
      exit: { _tag: "Success" },
      status: { code: "2", message: "legacy status ignored" },
    }),
    otlpSpan({
      name: "browser.fail",
      durationMs: 4,
      endMs: 2_000,
      resourceServiceName: "t3code-other",
      exit: { _tag: "Failure", cause: "boom" },
      status: { code: "0" },
    }),
    otlpSpan({
      name: "browser.interrupted",
      durationMs: 6,
      endMs: 3_000,
      serviceName: "t3code-web",
      exit: { _tag: "Interrupted", cause: "cancelled" },
    }),
    JSON.stringify({
      name: "legacy-interrupted",
      durationMs: 8,
      endTimeUnixNano: String(4_000n * 1_000_000n),
      status: { code: "1", message: "Interrupted" },
    }),
    JSON.stringify({
      name: "legacy-failed",
      durationMs: 10,
      endTimeUnixNano: String(5_000n * 1_000_000n),
      status: { code: "2", message: "boom" },
    }),
    JSON.stringify({
      name: "legacy-done",
      durationMs: 12,
      endTimeUnixNano: String(6_000n * 1_000_000n),
      status: {
        code: "2",
        message: '{"~effect/Cause/Done":"~effect/Cause/Done","_tag":"Done"}',
      },
    }),
    otlpSpan({
      name: "legacy-interrupted-with-otel-error",
      durationMs: 14,
      endMs: 7_000,
      attributes: { "effect.fiber.interrupted": true },
      status: { code: "2", message: "otlp error" },
    }),
  ].forEach(summarizer.addLine);
  const summary = summarizer.finish();

  assert.deepStrictEqual(summary.services, { "t3code-web": 2, "t3code-other": 1 });
  const byName = new Map(summary.spans.map((entry) => [entry.name, entry]));
  assert.deepStrictEqual(
    [byName.get("browser.render")?.failures, byName.get("browser.render")?.interrupted],
    [0, 0],
  );
  assert.deepStrictEqual(
    [byName.get("browser.fail")?.failures, byName.get("browser.fail")?.interrupted],
    [1, 0],
  );
  assert.deepStrictEqual(
    [byName.get("browser.interrupted")?.failures, byName.get("browser.interrupted")?.interrupted],
    [0, 1],
  );
  assert.deepStrictEqual(
    [byName.get("legacy-interrupted")?.failures, byName.get("legacy-interrupted")?.interrupted],
    [0, 1],
  );
  assert.deepStrictEqual(
    [byName.get("legacy-failed")?.failures, byName.get("legacy-failed")?.interrupted],
    [1, 0],
  );
  assert.deepStrictEqual(
    [byName.get("legacy-done")?.failures, byName.get("legacy-done")?.interrupted],
    [0, 0],
  );
  assert.deepStrictEqual(
    [
      byName.get("legacy-interrupted-with-otel-error")?.failures,
      byName.get("legacy-interrupted-with-otel-error")?.interrupted,
    ],
    [0, 1],
  );
});

interface TraceSummaryJson {
  readonly source: string;
  readonly traceFilePaths: ReadonlyArray<string>;
  readonly spanCount: number;
  readonly skippedLineCount: number;
  readonly firstEndAt: string | null;
  readonly lastEndAt: string | null;
  readonly minutes: number;
  readonly services: Readonly<Record<string, number>>;
  readonly totalSpanNames: number;
  readonly partialFailure: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly spans: ReadonlyArray<{
    readonly name: string;
    readonly count: number;
    readonly interrupted: number;
    readonly failures: number;
  }>;
}

it.layer(NodeServices.layer)("trace summary CLI", (it) => {
  const run = (args: ReadonlyArray<string>, env?: Record<string, string>) =>
    Effect.gen(function* () {
      yield* Command.runWith(traceCommand, { version: "0.0.0" })(args);
      return (yield* TestConsole.logLines).join("\n");
    }).pipe(
      Effect.provide(
        env === undefined
          ? Layer.fresh(TestConsole.layer)
          : Layer.merge(
              Layer.fresh(TestConsole.layer),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
            ),
      ),
    );

  it.effect("reads dev logs when only VITE_DEV_SERVER_URL is set", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trace-dev-" });
      const logsDir = path.join(home, ".t3", "dev", "logs");
      yield* fs.makeDirectory(logsDir, { recursive: true });
      const serverPath = path.join(logsDir, "server.trace.ndjson");
      const clientPath = path.join(logsDir, "client.trace.ndjson");
      yield* fs.writeFileString(serverPath, span("dev.server", 1, 1_000));
      yield* fs.writeFileString(clientPath, span("dev.client", 2, 2_000));

      const summary = (source: "client" | "all") =>
        run(["summary", "--source", source, "--json"], {
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.map((output) => JSON.parse(output) as TraceSummaryJson),
        );

      const client = yield* summary("client");
      assert.include(client.traceFilePaths, clientPath);
      assert.notInclude(client.traceFilePaths, serverPath);
      assert.deepStrictEqual(
        client.spans.map((entry) => entry.name),
        ["dev.client"],
      );

      const all = yield* summary("all");
      assert.include(all.traceFilePaths, serverPath);
      assert.include(all.traceFilePaths, clientPath);
      assert.deepStrictEqual(all.spans.map((entry) => entry.name).toSorted(), [
        "dev.client",
        "dev.server",
      ]);
    }),
  );

  it.effect("rejects hard links between current or rotated traces before summarizing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trace-hardlink-" });
      const logsDir = path.join(baseDir, "userdata", "logs");
      yield* fs.makeDirectory(logsDir, { recursive: true });
      const serverPath = path.join(logsDir, "server.trace.ndjson");
      yield* fs.writeFileString(serverPath, span("server.current", 1, 2_000));
      yield* fs.writeFileString(`${serverPath}.1`, span("server.previous", 1, 1_000));
      const clientPath = path.join(logsDir, "client.trace.ndjson");
      for (const [server, client] of [
        [`${serverPath}.1`, clientPath],
        [serverPath, `${clientPath}.1`],
        [`${serverPath}.1`, `${clientPath}.1`],
      ] as const) {
        yield* fs.link(server, client);
        for (const source of ["client", "all"]) {
          const error = yield* run(
            ["summary", "--base-dir", baseDir, "--source", source, "--json"],
            {},
          ).pipe(Effect.flip);
          assert.instanceOf(error, CliError.UserError);
          assert.include(String(error), "hard link");
        }
        yield* fs.remove(client);
      }
    }),
  );

  it.effect("reads server, client, or both by --source and prints structured output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trace-cli-" });
      const logsDir = path.join(baseDir, "userdata", "logs");
      yield* fs.makeDirectory(logsDir, { recursive: true });
      const serverPath = path.join(logsDir, "server.trace.ndjson");
      const clientPath = path.join(logsDir, "client.trace.ndjson");
      yield* fs.writeFileString(
        serverPath,
        [span("server.ok", 5, 1_000), span("server.fail", 7, 2_000, "Failure"), ""].join("\n"),
      );
      yield* fs.writeFileString(
        clientPath,
        [
          otlpSpan({
            name: "browser.render",
            durationMs: 2,
            endMs: 3_000,
            serviceName: "t3code-web",
            exit: { _tag: "Success" },
            status: { code: "2", message: "legacy status ignored" },
          }),
          otlpSpan({
            name: "browser.fail",
            durationMs: 4,
            endMs: 4_000,
            resourceServiceName: "t3code-other",
            exit: { _tag: "Failure", cause: "boom" },
          }),
          "",
        ].join("\n"),
      );
      const runJson = (source: "server" | "client" | "all") =>
        run(["summary", "--base-dir", baseDir, "--source", source, "--json"]).pipe(
          Effect.map((output) => JSON.parse(output) as TraceSummaryJson),
        );

      const client = yield* runJson("client");
      assert.equal(client.source, "client");
      assert.include(client.traceFilePaths, clientPath);
      assert.notInclude(client.traceFilePaths, serverPath);
      assert.equal(client.spanCount, 2);
      assert.equal(client.skippedLineCount, 0);
      assert.equal(client.firstEndAt, DateTime.formatIso(DateTime.makeUnsafe(3_000)));
      assert.equal(client.lastEndAt, DateTime.formatIso(DateTime.makeUnsafe(4_000)));
      assert.deepStrictEqual(client.services, { "t3code-web": 1, "t3code-other": 1 });
      assert.deepStrictEqual(
        client.spans.map((entry) => [entry.name, entry.count, entry.failures]),
        [
          ["browser.fail", 1, 1],
          ["browser.render", 1, 0],
        ],
      );

      const server = yield* runJson("server");
      assert.equal(server.source, "server");
      assert.include(server.traceFilePaths, serverPath);
      assert.notInclude(server.traceFilePaths, clientPath);
      assert.equal(server.spanCount, 2);
      assert.deepStrictEqual(server.services, {});
      assert.deepStrictEqual(
        server.spans.map((entry) => [entry.name, entry.failures]),
        [
          ["server.fail", 1],
          ["server.ok", 0],
        ],
      );

      const all = yield* runJson("all");
      assert.equal(all.source, "all");
      assert.include(all.traceFilePaths, serverPath);
      assert.include(all.traceFilePaths, clientPath);
      assert.equal(all.spanCount, 4);
      assert.deepStrictEqual(all.services, { "t3code-web": 1, "t3code-other": 1 });
      assert.deepStrictEqual(all.spans.map((entry) => entry.name).toSorted(), [
        "browser.fail",
        "browser.render",
        "server.fail",
        "server.ok",
      ]);
      assert.equal(all.totalSpanNames, 4);
      assert.equal(all.partialFailure, false);
      assert.deepStrictEqual(all.errors, []);

      const limited = yield* run([
        "summary",
        "--base-dir",
        baseDir,
        "--source",
        "all",
        "--json",
        "--limit",
        "2",
      ]).pipe(Effect.map((output) => JSON.parse(output) as TraceSummaryJson));
      assert.equal(limited.totalSpanNames, 4);
      assert.equal(limited.spans.length, 2);
      assert.equal(limited.partialFailure, false);

      const text = yield* run(["summary", "--base-dir", baseDir, "--source", "client"]);
      assert.include(text, "Services: t3code-other (1), t3code-web (1)");
      assert.include(text, "browser.render");
      assert.notInclude(text, "server.ok");

      const blankEnv = yield* run(
        ["summary", "--base-dir", baseDir, "--source", "server", "--json"],
        { T3CODE_HOME: "   ", T3CODE_TRACE_FILE: "   ", T3CODE_CLIENT_TRACE_FILE: "  " },
      ).pipe(Effect.map((output) => JSON.parse(output) as TraceSummaryJson));
      assert.equal(blankEnv.spanCount, 2);
      assert.include(blankEnv.traceFilePaths, serverPath);

      // A directory at a rotated path fails to read; JSON must surface the partial failure.
      yield* fs.makeDirectory(`${serverPath}.1`);
      const partial = yield* runJson("server");
      assert.equal(partial.partialFailure, true);
      assert.equal(partial.errors.length, 1);
      assert.equal(partial.spanCount, 2);
    }),
  );
});
