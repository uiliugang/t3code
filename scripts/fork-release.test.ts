// @effect-diagnostics nodeBuiltinImport:off - Workflow tests execute checked-in shell and expressions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { assert, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";

const workflowStep = Schema.Struct({
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(
    Schema.Struct({
      on: Schema.Record(Schema.String, Schema.Unknown),
      concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.String }),
      jobs: Schema.Struct({
        prepare: Schema.Struct({
          outputs: Schema.Record(Schema.String, Schema.String),
          steps: Schema.Array(workflowStep),
        }),
        android: Schema.Struct({
          needs: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
          env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          steps: Schema.Array(workflowStep),
        }),
        macos: Schema.Struct({
          if: Schema.String,
          env: Schema.Record(Schema.String, Schema.String),
        }),
        linux: Schema.Struct({ if: Schema.String }),
        publish: Schema.Struct({ if: Schema.String }),
      }),
    }),
  ),
);

const readWorkflow = () =>
  decodeWorkflow(
    NodeFS.readFileSync(new URL("../.github/workflows/fork-release.yml", import.meta.url), "utf8"),
  );

interface WorkflowInputs {
  android_only: boolean;
  verify_cache: boolean;
  force_android_apk: boolean;
  rollback_android_ota: boolean;
}

const context = (
  event: string,
  ref: string,
  inputs: Partial<WorkflowInputs> = {
    android_only: false,
    verify_cache: false,
    force_android_apk: false,
    rollback_android_ota: false,
  },
) => ({
  github: { event_name: event, ref, ref_type: ref.startsWith("refs/tags/") ? "tag" : "branch" },
  inputs,
});

// GitHub's `format` helper is not a JavaScript global; workflow expressions use it for URLs.
const githubFormat = (template: string, ...args: unknown[]) =>
  template.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

// These expressions use equality and boolean operators shared with JavaScript.
const evaluate = (expression: string, input: object): unknown =>
  NodeVM.runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, "").trim(), {
    format: githubFormat,
    ...input,
  });

const runAndroidPlan = (env: Record<string, string>) => {
  const workflow = readWorkflow();
  const step = workflow.jobs.prepare.steps.find(
    (candidate) => candidate.name === "Decide Android release mode (APK vs OTA)",
  );
  if (!step?.run) throw new Error("Expected the Android release mode step.");
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-plan-"));
  const outputPath = NodePath.join(dir, "output");
  const summaryPath = NodePath.join(dir, "summary");
  NodeFS.writeFileSync(outputPath, "");
  NodeFS.writeFileSync(summaryPath, "");
  const result = NodeChildProcess.spawnSync("bash", ["-c", step.run], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      GH_REPO: "uiliugang/t3code",
      ANDROID_ONLY: "false",
      VERIFY_CACHE: "false",
      FORCE_APK: "false",
      ROLLBACK_OTA: "false",
      ...env,
    },
  });
  return {
    ...result,
    outputs: NodeFS.readFileSync(outputPath, "utf8"),
    summary: NodeFS.readFileSync(summaryPath, "utf8"),
    cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
};

it("waits before checkout only for automatic main warmups and preserves release routing", () => {
  const workflow = readWorkflow();
  const debounce = workflow.jobs.prepare.steps[0];
  if (!debounce?.if || !debounce.run) throw new Error("Expected a guarded wait before checkout.");

  for (const [input, waits, desktop, publishes] of [
    [context("push", "refs/heads/main"), true, false, false],
    [context("push", "refs/tags/v1.2.3"), false, true, true],
    [context("workflow_dispatch", "refs/heads/main"), false, true, false],
    [context("workflow_dispatch", "refs/tags/v1.2.3"), false, true, true],
    [
      context("workflow_dispatch", "refs/heads/main", { android_only: true, verify_cache: false }),
      false,
      false,
      false,
    ],
    [
      context("workflow_dispatch", "refs/heads/main", { android_only: false, verify_cache: true }),
      false,
      false,
      false,
    ],
    [
      context("workflow_dispatch", "refs/tags/v1.2.3", {
        android_only: false,
        verify_cache: false,
        rollback_android_ota: true,
      }),
      false,
      false,
      false,
    ],
  ] as const) {
    assert.equal(evaluate(debounce.if, input), waits);
    assert.equal(evaluate(workflow.jobs.macos.if, input), desktop);
    assert.equal(evaluate(workflow.jobs.linux.if, input), desktop);
    assert.equal(evaluate(workflow.jobs.publish.if, input), publishes);
  }

  const wait = NodeChildProcess.spawnSync(
    "bash",
    ["-c", 'sleep() { printf "wait:%s\\n" "$*"; };\n' + debounce.run],
    { encoding: "utf8" },
  );
  assert.ifError(wait.error);
  assert.equal(wait.status, 0, wait.stderr);
  assert.equal(wait.stdout, "wait:300\n");
  const dependencies = workflow.jobs.android.needs;
  assert.include(typeof dependencies === "string" ? [dependencies] : dependencies, "prepare");
  assert.notProperty(workflow.on, "pull_request");
});

it("selects a macOS SDK that provides the native Apple Speech APIs", () => {
  assert.match(readWorkflow().jobs.macos.env.DEVELOPER_DIR ?? "", /Xcode_26\./u);
});

it("hashes the release version into the prepare fingerprint and checks it inside the APK", () => {
  const workflow = readWorkflow();
  const fingerprintStep = workflow.jobs.prepare.steps.find((step) =>
    step.run?.includes("fingerprint:generate"),
  );
  if (!fingerprintStep?.run) throw new Error("Expected the Android fingerprint step.");
  assert.include(
    fingerprintStep.run,
    'T3CODE_MOBILE_VERSION="${{ steps.version.outputs.version }}"',
  );
  assert.include(
    fingerprintStep.run,
    'T3CODE_ANDROID_VERSION_CODE="${{ steps.version.outputs.version_code }}"',
  );

  const verifyStep = workflow.jobs.android.steps.find(
    (step) => step.name === "Verify and collect APK",
  );
  if (!verifyStep?.run) throw new Error("Expected the APK verification step.");
  assert.include(verifyStep.run, 'unzip -p "$apk" assets/fingerprint');
  assert.include(verifyStep.run, '"$apk_fp" == "$ANDROID_FINGERPRINT"');
  assert.match(
    verifyStep.env?.ANDROID_FINGERPRINT ?? "",
    /needs\.prepare\.outputs\.android_fingerprint/u,
  );
  assert.match(verifyStep.env?.OTA_ENABLED ?? "", /needs\.prepare\.outputs\.ota_enabled/u);
  assert.include(verifyStep.run, '"$OTA_ENABLED" == true');
});

it("installs OTA dev dependencies only when the repository variable enables OTA", () => {
  const step = readWorkflow().jobs.prepare.steps.find(
    (candidate) => candidate.if?.includes("steps.ota_cert.outputs.exists") === true,
  );
  if (!step?.if) throw new Error("Expected the setup-ci-deps condition.");
  assert.include(step.if, "vars.T3CODE_ANDROID_OTA_ENABLED == 'true'");
});

it("disables OTA when the repository variable is off even with the certificate present", () => {
  const result = runAndroidPlan({
    OTA_ENABLED_VAR: "false",
    HAS_OTA_CERT: "true",
    HAS_OTA_KEY: "true",
    IS_TAG: "true",
  });
  try {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^ota_enabled=false$/mu);
    assert.match(result.outputs, /^android_mode=apk$/mu);
    assert.match(result.outputs, /^android_fingerprint=$/mu);
    assert.include(result.summary, "T3CODE_ANDROID_OTA_ENABLED");
    assert.include(result.summary, "Android OTA 已禁用");
  } finally {
    result.cleanup();
  }
});

it("maps the repository variable into the plan step and its ota_enabled output", () => {
  const workflow = readWorkflow();
  assert.equal(
    workflow.jobs.prepare.outputs.ota_enabled,
    "${{ steps.android_plan.outputs.ota_enabled }}",
  );
  const planStep = workflow.jobs.prepare.steps.find((step) => step.name?.includes("APK vs OTA"));
  if (!planStep?.env) throw new Error("Expected the Android release mode step.");
  assert.equal(planStep.env.OTA_ENABLED_VAR, "${{ vars.T3CODE_ANDROID_OTA_ENABLED == 'true' }}");
});

it("keeps the APK path when OTA is enabled on a branch", () => {
  const result = runAndroidPlan({
    OTA_ENABLED_VAR: "true",
    HAS_OTA_CERT: "true",
    IS_TAG: "false",
  });
  try {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^ota_enabled=true$/mu);
    assert.match(result.outputs, /^android_mode=apk$/mu);
  } finally {
    result.cleanup();
  }
});

it("refuses an OTA rollback when the repository variable is off", () => {
  const result = runAndroidPlan({
    OTA_ENABLED_VAR: "false",
    HAS_OTA_CERT: "true",
    HAS_OTA_KEY: "true",
    ROLLBACK_OTA: "true",
    IS_TAG: "true",
  });
  try {
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.include(result.stderr, "T3CODE_ANDROID_OTA_ENABLED=true");
  } finally {
    result.cleanup();
  }
});

it("falls back to GitHub Releases APK settings when OTA is disabled", () => {
  const env = readWorkflow().jobs.android.env;
  if (!env) throw new Error("Expected the android job env.");
  const otaEnvKeys = [
    "T3CODE_MOBILE_UPDATES_ENABLED",
    "T3CODE_MOBILE_UPDATES_URL",
    "T3CODE_MOBILE_CODE_SIGNING_CERT",
    "T3CODE_ANDROID_APK_UPDATE_URL",
    "MOBILE_VERSION_POLICY",
  ] as const;
  const evaluateEnv = (otaEnabled: string) =>
    Object.fromEntries(
      otaEnvKeys.map((key) => [
        key,
        evaluate(env[key] ?? "", {
          github: { repository: "uiliugang/t3code" },
          needs: { prepare: { outputs: { ota_enabled: otaEnabled } } },
        }),
      ]),
    );

  const disabled = evaluateEnv("false");
  assert.equal(disabled.T3CODE_MOBILE_UPDATES_ENABLED, "0");
  assert.equal(disabled.T3CODE_MOBILE_UPDATES_URL, "");
  assert.equal(disabled.T3CODE_MOBILE_CODE_SIGNING_CERT, "");
  assert.equal(
    disabled.T3CODE_ANDROID_APK_UPDATE_URL,
    "https://github.com/uiliugang/t3code/releases/latest/download/android-update.json",
  );
  assert.equal(disabled.MOBILE_VERSION_POLICY, "appVersion");
  assert.notInclude(JSON.stringify(disabled), "ota.uiliugang.site");

  const enabled = evaluateEnv("true");
  assert.equal(enabled.T3CODE_MOBILE_UPDATES_ENABLED, "1");
  assert.equal(enabled.T3CODE_MOBILE_UPDATES_URL, "https://ota.uiliugang.site/expo/manifest");
  assert.equal(enabled.T3CODE_MOBILE_CODE_SIGNING_CERT, "./certs/fork-ota-certificate.pem");
  assert.equal(
    enabled.T3CODE_ANDROID_APK_UPDATE_URL,
    "https://ota.uiliugang.site/android/apk.json",
  );
  assert.equal(enabled.MOBILE_VERSION_POLICY, "fingerprint");
});

it("replaces earlier main warmups without cancelling tag releases or manual cache checks", () => {
  const { concurrency } = readWorkflow();
  const group = (input: ReturnType<typeof context>) =>
    concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) =>
      String(evaluate(expression, input)),
    );
  const first = context("push", "refs/heads/main");
  const warmupGroup = group(first);
  for (const sha of ["first-merge", "second-merge", "last-merge"]) {
    const input = { ...first, github: { ...first.github, sha } };
    assert.equal(group(input), warmupGroup);
    assert.equal(evaluate(concurrency["cancel-in-progress"], input), true);
  }
  const tag = context("push", "refs/tags/v1.2.3");
  assert.notEqual(group(tag), warmupGroup);
  assert.equal(evaluate(concurrency["cancel-in-progress"], tag), false);
  for (const inputs of [
    { android_only: false, verify_cache: false },
    { android_only: true, verify_cache: false },
    { android_only: false, verify_cache: true },
  ]) {
    assert.notEqual(group(context("workflow_dispatch", "refs/heads/main", inputs)), warmupGroup);
  }
});
