import { doctorCommand } from "./cli/doctor.ts";
import { policyCommand } from "./cli/policy.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { mcpCommand } from "./cli/connect.ts";
import { environmentCommand } from "./cli/environment.ts";
import { sshCommand } from "./cli/ssh.ts";
import { appCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { pairCommand } from "./cli/pair.ts";
import {
  extendConnectionAttemptTimeout,
  keepOutboundFetchOnHttp1,
  trustSystemCertificates,
} from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { threadCommand } from "./cli/thread.ts";
import { terminalCommand } from "./cli/terminal.ts";
import { webhookCommand } from "./cli/webhook.ts";
import { workflowCommand } from "./cli/workflow.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import {
  confirmCliInstall,
  inTerminalForeground,
  installCommand,
  offerCliInstall,
} from "./cli/install.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { runServiceLauncherCli } from "./cli/serviceLauncher.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { botPetCommand } from "./cli/botPet.ts";
import { botCommand } from "./cli/bot.ts";
import { themeCommand } from "./cli/theme.ts";
import { traceCommand } from "./cli/trace.ts";
import { triageCommand } from "./cli/triage.ts";
import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

export const makeCli = () =>
  Command.make("t3", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Run T3 Code in this terminal and open it in your browser. To use it from your other devices, run `t3 up`.",
    ),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["t3"], errors: [] })),
        ),
      ),
      acpMcpBridgeCommand,
      acpMcpCallCommand,
      startCommand,
      serveCommand,
      appCommand,
      pairCommand,
      authCommand,
      environmentCommand,
      sshCommand,
      mcpCommand,
      browserCommand,
      projectCommand,
      threadCommand,
      terminalCommand,
      workflowCommand,
      webhookCommand,
      upCommand,
      statusCommand,
      serviceCommand,
      updateCommand,
      installCommand,
      uninstallCommand,
      // bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
      Command.make("__service-launcher").pipe(
        Command.unlisted,
        // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
        Command.withHandler(() => Effect.sync(() => void runServiceLauncherCli())),
      ),
      claudeHistoryCommand,
      speechWorkerCommand,
      sshHelperCommand,

      servicePreflightCommand,
      themeCommand,
      botPetCommand,
      botCommand,
      traceCommand,
      doctorCommand,
      policyCommand,
      triageCommand,
      connectCommand,
    ]),
    // Scripts read a command's result from stdout. runServerCommand switches this back.
    Command.provideSync(References.LogToStderr, true),
  );

export const cli = makeCli();

export function runCli() {
  // The key belongs only to the initial exchange. Never pass it to subprocesses or a service.
  const relayToken = process.env.T3CODE_RELAY_TOKEN;
  delete process.env.T3CODE_RELAY_TOKEN;
  const relayConfig =
    relayToken && process.argv.some((arg) => arg === "--relay" || arg.startsWith("--relay="))
      ? ConfigProvider.layerAdd(ConfigProvider.fromEnv({ env: { T3CODE_RELAY_TOKEN: relayToken } }))
      : Layer.empty;
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  trustSystemCertificates();
  offerCliInstall({
    args: process.argv.slice(2),
    // A child started over IPC (a service launcher) has no one to answer.
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined,
    foreground: inTerminalForeground,
    confirm: confirmCliInstall,
  }).pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? Command.run(cli, { version: packageJson.version })
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provide(Layer.merge(layerCliRuntime, relayConfig)),
    // runMain reports a fatal error with console.log, which corrupts `--json` output on stdout.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
        ? Effect.void
        : Effect.logError(cause).pipe(Effect.provideService(References.LogToStderr, true)),
    ),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
