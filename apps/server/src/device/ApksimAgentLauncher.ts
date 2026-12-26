import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ensureDeviceDirectory } from "./DeviceDirectory.ts";

const encodeTarget = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      bridgeOrigin: Schema.String,
      bridgeToken: Schema.String,
      deviceId: Schema.String,
      session: Schema.String,
    }),
  ),
);

const TARGETS_DIR = "device/targets";
const TARGET_FILE = "apksim-target.json";
// Keep the same filename as AgentDeviceShim so DeviceService's close fallback finds it.
const LAUNCHER_FILE = "agent-device-launcher.mjs";
const STALE_RUNTIME =
  "This agent-device command is out of date because T3 Code moved or updated its runtime. Call device_open again for a fresh one.";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const MANAGED_COMMANDS: ReadonlyArray<string> = ["connect", "disconnect", "auth", "daemon"];

const GLOBAL_VALUE_FLAGS: ReadonlyArray<string> = [
  "--config",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--device",
  "--platform",
  "--serial",
  "--session",
  "--state-dir",
  "--timeout",
  "--udid",
  "-d",
  "-s",
];

const SCREENSHOT_VALUE_FLAGS: ReadonlyArray<string> = [
  ...GLOBAL_VALUE_FLAGS,
  "--crop-on",
  "--format",
  "--pixel-density",
  "--quality",
  "--scale",
  "--screen-mask",
  "--surface",
];

function validateLoopbackBridgeOrigin(bridgeOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(bridgeOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  const port = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  return parsed.origin;
}

const APKSIM_COMMANDS: Readonly<Record<string, string>> = {
  open: "open [apk|package]          Launch an app or load an APK in apksim",
  install: "install <apk>               Install or load an APK into apksim",
  apps: "apps                        List installed apps in apksim",
  snapshot: "snapshot [-i] [-c] [-d N]   Capture the UI tree with element refs",
  press: "press <ref|x y>             Tap an element ref or screen coordinate",
  tap: "tap <ref|x y>               Tap an element ref or screen coordinate",
  fill: "fill <ref> <text>           Focus an element and enter text",
  type: "type <text>                 Type text into the focused element",
  swipe: "swipe <x1> <y1> <x2> <y2>   Swipe across the screen",
  gesture: "gesture <args...>           Perform a touch gesture",
  back: "back                        Press Android Back",
  home: "home                        Press Android Home",
  recents: "recents                     Open Android Recents",
  "app-switcher": "app-switcher                Open Android Recents / app switcher",
  screenshot:
    "screenshot [path]           Save a PNG screenshot on the host (supports --out <path>)",
  settings: "settings [args...]          Inspect or change device settings",
  logs: "logs [args...]              Read recent apksim runtime and app logs",
  compat: "compat [args...]            Inspect apksim compatibility diagnostics",
  close: "close                       Close the active apksim session",
};

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

// Keeps bridgeToken in the 0o600 target file and writes screenshot PNG bytes host-side
// so agents can save captures outside apksim's macOS sandbox-exec boundary.
const launcherSource = (targetPath: string) =>
  `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { dirname, resolve as resolvePath } from "node:path";

const targetPath = ${JSON.stringify(targetPath)};
const managed = new Set(${JSON.stringify(MANAGED_COMMANDS)});
const globalValueFlags = new Set(${JSON.stringify(GLOBAL_VALUE_FLAGS)});
const screenshotValueFlags = new Set(${JSON.stringify(SCREENSHOT_VALUE_FLAGS)});
const commands = ${JSON.stringify(APKSIM_COMMANDS)};

const fullGuide = () =>
  "agent-device (apksim)\\n\\nUsage: agent-device <command> [args...]\\n\\nCommands:\\n" +
  Object.values(commands)
    .map((line) => "  " + line)
    .join("\\n") +
  "\\n";

const errorCode = (error) => {
  if (error && typeof error.code === "string" && error.code) return error.code;
  if (error && Array.isArray(error.errors)) {
    for (const inner of error.errors) {
      if (inner && typeof inner.code === "string" && inner.code) return inner.code;
    }
  }
  return "ERROR";
};

const resolveScreenshotDestination = (cmdArgs) => {
  let outValue;
  let positional;
  for (let index = 0; index < cmdArgs.length; index++) {
    const arg = cmdArgs[index];
    if (arg === "--") {
      if (positional === undefined && index + 1 < cmdArgs.length) positional = cmdArgs[index + 1];
      break;
    }
    if (arg === "--out") {
      if (index + 1 < cmdArgs.length && cmdArgs[index + 1] !== "--") {
        outValue = cmdArgs[index + 1];
        index++;
      }
      continue;
    }
    if (arg.startsWith("--out=") && arg.length > 6) {
      const candidate = arg.slice(6);
      if (candidate !== "--") outValue = candidate;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && screenshotValueFlags.has(arg)) index++;
      continue;
    }
    if (positional === undefined) positional = arg;
  }
  return outValue ?? positional;
};

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

const parseBridgeCommandUrl = (bridgeOrigin) => {
  let parsed;
  try {
    parsed = new URL(bridgeOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!loopbackHosts.has(parsed.hostname)) return null;
  const port = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  return new URL("/agent/command", parsed.origin);
};

const checkLoopback = (url) => {
  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve("EINVAL");
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\\[|\\]$/g, ""), port });
    socket.setTimeout(3000, () => {
      socket.destroy();
      resolve("ETIMEDOUT");
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.once("error", (error) => {
      socket.destroy();
      resolve(errorCode(error));
    });
  });
};

const postCommand = (url, token, body) =>
  new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    let settled = false;
    const forwardedSignals = ["SIGTERM", "SIGINT"];
    let req;
    const clearSignalListeners = () => {
      for (const signal of forwardedSignals) process.off(signal, forwardSignal);
    };
    const forwardSignal = (signal) => {
      req?.destroy();
      clearSignalListeners();
      process.kill(process.pid, signal);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearSignalListeners();
      fn(value);
    };
    req = transport(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (error) => finish(reject, error));
        res.on("end", () =>
          finish(resolve, {
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    for (const signal of forwardedSignals) process.on(signal, forwardSignal);
    req.on("error", (error) => finish(reject, error));
    req.end(payload);
  });

const main = async () => {
  const args = process.argv.slice(2);
  let separatorIndex = -1;
  let commandIndex = -1;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      separatorIndex = index;
      if (index + 1 < args.length) commandIndex = index + 1;
      break;
    }
    if (!arg.startsWith("-")) {
      commandIndex = index;
      break;
    }
    if (!arg.includes("=") && globalValueFlags.has(arg)) index++;
  }
  const end = separatorIndex >= 0 ? separatorIndex : args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  const command = commandIndex >= 0 ? args[commandIndex] : "";
  const commandArgs =
    commandIndex < 0
      ? args
      : separatorIndex >= 0 && commandIndex === separatorIndex + 1
        ? [...args.slice(0, separatorIndex), ...args.slice(commandIndex + 1)]
        : [...args.slice(0, commandIndex), ...args.slice(commandIndex + 1)];

  const informational =
    args.length === 0 ||
    command === "help" ||
    command === "version" ||
    options.includes("--help") ||
    options.includes("-h") ||
    options.includes("--version");
  if (informational) {
    const topic =
      command === "help"
        ? args[commandIndex + 1]
        : command && command !== "version"
          ? command
          : undefined;
    if (topic && Object.hasOwn(commands, topic)) {
      process.stdout.write("agent-device (apksim)\\n\\nUsage: agent-device " + commands[topic] + "\\n");
    } else {
      process.stdout.write(fullGuide());
    }
    return;
  }

  if (managed.has(command)) {
    console.error(
      "T3 Code manages this command's connection to the device, so \`" +
        command +
        "\` is not available through it.",
    );
    process.exitCode = 1;
    return;
  }
  if (command === "device") {
    console.error(
      "T3 Code manages this device's lifecycle and claims, so \`device\` is not available through this command. Use T3 Code's device tools instead.",
    );
    process.exitCode = 1;
    return;
  }
  if (!command) {
    console.error("Missing apksim agent-device command. Run \`help\` to list supported commands.");
    process.exitCode = 1;
    return;
  }

  if (!existsSync(targetPath)) {
    console.error(${JSON.stringify(STALE_RUNTIME)});
    process.exitCode = 1;
    return;
  }
  let target;
  try {
    target = JSON.parse(readFileSync(targetPath, "utf8"));
  } catch {
    console.error(${JSON.stringify(STALE_RUNTIME)});
    process.exitCode = 1;
    return;
  }
  if (
    !target ||
    typeof target.bridgeOrigin !== "string" ||
    typeof target.bridgeToken !== "string" ||
    typeof target.deviceId !== "string" ||
    typeof target.session !== "string"
  ) {
    console.error(${JSON.stringify(STALE_RUNTIME)});
    process.exitCode = 1;
    return;
  }

  const commandUrl = parseBridgeCommandUrl(target.bridgeOrigin);
  if (!commandUrl) {
    console.error(
      "Refused apksim bridge origin in target configuration (must be a loopback http/https origin with an explicit port). Call device_open again.",
    );
    process.exitCode = 1;
    return;
  }

  const failure = await checkLoopback(commandUrl);
  if (failure === "EPERM" || failure === "EACCES") {
    console.error(
      "This shell cannot reach T3 Code's device connection at " +
        commandUrl.host +
        " (connect " +
        failure +
        "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.",
    );
    process.exitCode = 1;
    return;
  }
  if (failure) {
    console.error(
      "T3 Code's device connection at " +
        commandUrl.host +
        " is not reachable from this shell (connect " +
        failure +
        "). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.",
    );
    process.exitCode = 1;
    return;
  }

  let response;
  try {
    response = await postCommand(commandUrl, target.bridgeToken, {
      deviceId: target.deviceId,
      session: target.session,
      command,
      args: commandArgs,
      cwd: process.cwd(),
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === "EPERM" || code === "EACCES") {
      console.error(
        "This shell cannot reach T3 Code's device connection at " +
          commandUrl.host +
          " (connect " +
          code +
          "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.",
      );
    } else {
      console.error(
        "T3 Code's device connection at " +
          commandUrl.host +
          " is not reachable from this shell (" +
          code +
          "). Call device_open again to reconnect.",
      );
    }
    process.exitCode = 1;
    return;
  }

  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    payload = undefined;
  }
  if (!payload || typeof payload !== "object" || typeof payload.ok !== "boolean") {
    if (response.status === 401 || response.status === 403) {
      console.error(
        "T3 Code's apksim bridge rejected this launcher's credentials (HTTP " +
          response.status +
          "). Call device_open again for a fresh launcher.",
      );
    } else {
      const detail = response.body.trim();
      console.error(
        "apksim bridge returned an unexpected response (HTTP " +
          response.status +
          (detail ? "): " + detail : ")."),
      );
    }
    process.exitCode = 1;
    return;
  }

  const ok = response.status >= 200 && response.status < 300 && payload.ok === true;
  if (
    command === "screenshot" &&
    ok &&
    typeof payload.pngBase64 === "string" &&
    payload.pngBase64.length > 0
  ) {
    const destination = resolveScreenshotDestination(commandArgs);
    if (destination) {
      const resolvedPath = resolvePath(process.cwd(), destination);
      try {
        mkdirSync(dirname(resolvedPath), { recursive: true });
        writeFileSync(resolvedPath, Buffer.from(payload.pngBase64, "base64"));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to write screenshot to " + resolvedPath + ": " + message);
        process.exitCode = 1;
        return;
      }
      if (typeof payload.stdout === "string" && payload.stdout.length > 0) {
        process.stdout.write(payload.stdout);
      } else {
        process.stdout.write("Saved screenshot to " + resolvedPath + "\\n");
      }
      if (typeof payload.stderr === "string" && payload.stderr.length > 0) {
        process.stderr.write(payload.stderr);
      }
      process.exitCode =
        typeof payload.exitCode === "number" && Number.isInteger(payload.exitCode)
          ? payload.exitCode
          : 0;
      return;
    }
  }

  const hasStdout = typeof payload.stdout === "string" && payload.stdout.length > 0;
  const hasStderr = typeof payload.stderr === "string" && payload.stderr.length > 0;
  if (hasStdout) {
    process.stdout.write(payload.stdout);
  }
  if (hasStderr) {
    process.stderr.write(payload.stderr);
  } else if (!ok && !hasStdout) {
    console.error("apksim command \`" + command + "\` failed (HTTP " + response.status + ").");
  }
  const rawExitCode = payload.exitCode;
  process.exitCode = ok
    ? typeof rawExitCode === "number" && Number.isInteger(rawExitCode)
      ? rawExitCode
      : 0
    : typeof rawExitCode === "number" && Number.isInteger(rawExitCode) && rawExitCode > 0
      ? rawExitCode
      : 1;
};

await main();
`;

/**
 * Writes a session-bound `agent-device` launcher that forwards commands to T3 Code's
 * local apksim bridge and writes returned PNG screenshots on the host side.
 */
export const bindApksimAgentLauncher = Effect.fn("ApksimAgentLauncher.bind")(function* (input: {
  readonly stateDir: string;
  readonly session: string;
  readonly bridgeOrigin: string;
  readonly bridgeToken: string;
  readonly deviceId: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetsDir = path.join(input.stateDir, TARGETS_DIR);
  const dir = path.join(targetsDir, input.session);
  if (
    !input.session ||
    input.session === "." ||
    input.session === ".." ||
    path.basename(input.session) !== input.session ||
    path.dirname(path.normalize(dir)) !== path.normalize(targetsDir)
  ) {
    return yield* PlatformError.badArgument({
      module: "ApksimAgentLauncher",
      method: "bind",
      description: "Invalid device session path",
    });
  }

  const normalizedOrigin = validateLoopbackBridgeOrigin(input.bridgeOrigin);
  if (!normalizedOrigin) {
    return yield* PlatformError.badArgument({
      module: "ApksimAgentLauncher",
      method: "bind",
      description: "Bridge origin must be a loopback http/https origin with an explicit port",
    });
  }

  const node = yield* resolveNodeExecutable("Device automation");
  yield* ensureDeviceDirectory(input.stateDir, dir);

  const targetPath = path.join(dir, TARGET_FILE);
  const targetContent = yield* encodeTarget({
    bridgeOrigin: normalizedOrigin,
    bridgeToken: input.bridgeToken,
    deviceId: input.deviceId,
    session: input.session,
  }).pipe(Effect.orDie);
  const temporary = yield* fs.makeTempFile({ directory: dir, prefix: ".apksim-target-" });
  yield* Effect.gen(function* () {
    yield* fs.chmod(temporary, 0o600);
    yield* fs.writeFileString(temporary, targetContent);
    yield* fs.rename(temporary, targetPath);
  }).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));

  const launcherPath = path.join(dir, LAUNCHER_FILE);
  yield* fs.writeFileString(launcherPath, launcherSource(targetPath));

  const script = `#!/bin/sh\n[ -x ${quoteShell(node)} ] || { echo ${quoteShell(STALE_RUNTIME)} >&2; exit 1; }\nexport ELECTRON_RUN_AS_NODE=1\nexec ${quoteShell(node)} ${quoteShell(launcherPath)} "$@"\n`;
  const scriptPath = path.join(dir, "agent-device");
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});
