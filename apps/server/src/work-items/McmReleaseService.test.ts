import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import { ProcessRunner } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { layer, McmReleaseError, McmReleaseService, readMcmCoverage } from "./McmReleaseService.ts";

it.effect("refreshes expired MCM authentication before verifying release coverage", () =>
  Effect.gen(function* () {
    const calls: ReadonlyArray<string>[] = [];
    const testLayer = layer.pipe(
      Layer.provide([
        NodeServices.layer,
        Layer.succeed(HostProcess.Environment, { PATH: "" }),
        Layer.mock(ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            meituanIntegrationEnabled: true,
            meituanRequirementsEnabled: true,
          }),
        }),
        Layer.succeed(ProcessRunner, {
          run: ({ args }) =>
            Effect.sync(() => {
              calls.push(args);
              return {
                code: ExitCode(calls.length === 1 ? 1 : 0),
                stdout: calls.length === 3 ? JSON.stringify({ id: 123, status: 8, steps: [] }) : "",
                stderr: calls.length === 1 ? "认证失败 (401)" : "",
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      ]),
    );
    const service = yield* McmReleaseService.pipe(Effect.provide(testLayer));
    expect(yield* service.read("123", [])).toEqual([]);
    expect(calls).toEqual([
      ["plan", "detail", "123", "--format", "json"],
      ["refresh"],
      ["plan", "detail", "123", "--format", "json"],
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  {
    stderr: "\u001b[32mLoading...\u001b[0m\r\nauth expired token=private-value",
    reason: "unauthenticated",
  },
  { stderr: "Loading...\rError: permission denied secret=private-value", reason: "forbidden" },
  { stderr: "Loading...\nError: plan not found", reason: "not-found" },
  { stderr: "Unexpected failure token=private-value", reason: "command-failed" },
  { stderr: "", reason: "timeout", timedOut: true },
] as const)("classifies $reason without persisting spinner or sensitive output", (input) =>
  Effect.gen(function* () {
    const service = yield* McmReleaseService;
    const error = yield* service.read("123", []).pipe(Effect.flip);
    expect(error).toBeInstanceOf(McmReleaseError);
    expect(error.reason).toBe(input.reason);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("MCM");
    expect(error.message).not.toContain("private-value");
    expect(error.message).not.toContain("Loading");
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide([
          NodeServices.layer,
          Layer.succeed(HostProcess.Environment, { PATH: "" }),
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              meituanIntegrationEnabled: true,
              meituanRequirementsEnabled: true,
            }),
          }),
          Layer.succeed(ProcessRunner, {
            run: () =>
              Effect.succeed({
                stdout: "",
                stderr: input.stderr,
                code: ExitCode(1),
                timedOut: "timedOut" in input && input.timedOut,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          }),
        ]),
      ),
    ),
  ),
);

it("requires successful operations matching the service, target and delivery PR", () => {
  const service = {
    appkey: "acme.api",
    target: "prod",
    revision: "https://github.com/acme/app/pull/1",
  };
  const operation = {
    appKey: service.appkey,
    env: "prod",
    status: "SUCCEED",
    releaseValue: "main",
    prList: [{ link: service.revision }],
  };
  const plan = (op: object) => ({
    id: 123,
    status: 8,
    steps: [{ status: 3, stepOperation: { items: [op] } }],
  });
  expect(readMcmCoverage(plan(operation), [service])).toEqual([
    { ...service, planId: "123", completed: true },
  ]);
  for (const patch of [
    { status: "FAILED" },
    { env: "test" },
    { prList: [{ link: "https://github.com/acme/app/pull/2" }] },
  ]) {
    expect(readMcmCoverage(plan({ ...operation, ...patch }), [service])).toEqual([]);
  }
  expect(readMcmCoverage({ id: 123, status: 8, steps: [] }, [service])).toEqual([]);
});
