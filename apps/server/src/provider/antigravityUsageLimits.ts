import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";
import { resolveAntigravityUserHome } from "./Drivers/AntigravitySkills.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const LOCATION_INELIGIBLE_MESSAGE =
  "Antigravity limits are unavailable in this account's location. Check your Google account region or proxy exit node.";
const ELIGIBILITY_FAILED_MESSAGE =
  "Antigravity account failed the usage eligibility check. Refresh provider status to retry.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

/** Checks keychain metadata without reading the secret, so macOS never prompts for access. */
const hasMacosKeychainCredential = Effect.fn("antigravityUsageLimits.hasMacosKeychainCredential")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly userHome: string;
    readonly userKeychainsDir: string;
  }) {
    if (!(yield* input.fs.exists(input.userKeychainsDir))) return false;
    const child = yield* input.spawner.spawn(
      ChildProcess.make(
        "/usr/bin/security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity"],
        {
          env: { HOME: input.userHome },
          extendEnv: false,
          shell: false,
          stdin: "ignore",
        },
      ),
    );
    const [exitCode] = yield* Effect.all(
      [child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)],
      { concurrency: "unbounded" },
    );
    return Number(exitCode) === 0;
  },
);

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
  readonly platform?: NodeJS.Platform;
  readonly hasKeychainCredential?: Effect.Effect<boolean>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome = resolveAntigravityUserHome(input.environment, yield* HostProcess.HomeDirectory);
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  const userKeychainsDir = path.join(userHome, "Library", "Keychains");
  const usageKeychainsLink = path.join(usageHome, "Library", "Keychains");
  const hasKeychainCredential =
    input.hasKeychainCredential ??
    (platform === "darwin"
      ? hasMacosKeychainCredential({ fs, spawner, userHome, userKeychainsDir }).pipe(
          Effect.scoped,
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false));

  const unlinkUsageKeychains = fs.remove(usageKeychainsLink, { force: true }).pipe(Effect.ignore);

  const linkUsageKeychains = Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(usageKeychainsLink), { recursive: true, mode: 0o700 });
    const existing = yield* fs.readLink(usageKeychainsLink).pipe(
      Effect.map((target): string | undefined =>
        path.resolve(path.dirname(usageKeychainsLink), target),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (existing === userKeychainsDir) return;
    yield* fs.remove(usageKeychainsLink, { force: true });
    yield* fs.symlink(userKeychainsDir, usageKeychainsLink);
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasTokenFile = yield* fs.exists(tokenPath);
    const useMacosKeychain = !hasTokenFile && platform === "darwin";
    // Gemini Enterprise (`oauth-business`) signs in via the OS keyring on all platforms; on macOS,
    // `agy` 1.5.x also keeps `oauth-personal` in the login keychain despite SSH_CONNECTION.
    const mayUseOsKeyring = !hasTokenFile && input.authMethod === "oauth-business";
    if (!hasTokenFile) {
      yield* fs.remove(usageTokenPath, { force: true });
      if (useMacosKeychain) {
        if (!(yield* hasKeychainCredential)) {
          yield* unlinkUsageKeychains;
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          });
        }
      } else if (!mayUseOsKeyring) {
        yield* unlinkUsageKeychains;
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    yield* fs.makeDirectory(usageHome, { recursive: true, mode: 0o700 });
    if (hasTokenFile) {
      yield* unlinkUsageKeychains;
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
      yield* fs.copyFile(tokenPath, usageTokenPath);
      yield* fs.chmod(usageTokenPath, 0o600);
    } else if (useMacosKeychain) {
      // Link only Library/Keychains into usageHome so agy reads the login keychain without writing to ~/.gemini.
      yield* linkUsageKeychains;
    } else {
      yield* unlinkUsageKeychains;
    }
    const usageEnvironment = antigravityUsageEnvironment(
      input.environment,
      usageHome,
      caBundlePath,
      {
        useFileToken: hasTokenFile,
      },
    );
    const resolved = yield* resolveSpawnCommand(executable.executablePath, ["usage", "--json"], {
      env: usageEnvironment,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env: usageEnvironment,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    if (/please sign in/i.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    if (/not currently available in your location|location_not_eligible/i.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: LOCATION_INELIGIBLE_MESSAGE,
      });
    }
    if (/eligibility check failed/i.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: ELIGIBILITY_FAILED_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // Sign-out removes the copied credential and keychain link with the instance's own.
    clear: fs
      .remove(usageTokenPath, { force: true })
      .pipe(Effect.ignore, Effect.andThen(unlinkUsageKeychains)),
  };
});
