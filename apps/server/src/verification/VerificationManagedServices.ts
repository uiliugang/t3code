// oxlint-disable effecttsgo/node-builtin-import -- POSIX process groups and loopback socket probes are owned by this adapter.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import {
  VerificationError,
  type VerificationManagedServiceSpec,
  type VerificationRunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";

const blocked = (cause?: unknown) =>
  new VerificationError({
    code: "execution",
    reasonCode: "environment_blocked",
    message: "Verification service failed to start or exited unexpectedly.",
    cause,
  });
const host = "127.0.0.1";

async function claimPorts(leased: Set<number>) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const sockets: NodeNet.Server[] = [];
    try {
      let base = 0;
      for (let offset = 0; offset < 20; offset++) {
        const socket = NodeNet.createServer((client) => client.destroy());
        sockets.push(socket);
        await new Promise<void>((resolve, reject) => {
          socket.once("error", reject);
          socket.listen(base + offset, host, resolve);
        });
        if (offset === 0) {
          base = (socket.address() as NodeNet.AddressInfo).port;
          if (base > 65516 || Array.from(leased).some((other) => Math.abs(other - base) < 20))
            break;
        }
        if (offset === 19) {
          leased.add(base);
          return base;
        }
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EADDRINUSE") throw cause;
    } finally {
      for (const socket of sockets) socket.close();
    }
  }
  throw blocked();
}

const probe = (service: VerificationManagedServiceSpec, port: number) =>
  Effect.callback<boolean>((resume) => {
    const finish = (ready: boolean) => resume(Effect.succeed(ready));
    const readiness = service.readiness;
    if (readiness.type === "tcp") {
      const socket = NodeNet.connect({ host, port }, () => finish(true));
      socket.once("error", () => finish(false));
      return Effect.sync(() => {
        socket.destroy();
      });
    }
    const path = readiness.path.replace(/[^!-~]+/gu, (part) =>
      encodeURIComponent(part.toWellFormed()),
    );
    const request = NodeHttp.get({ host, port, path, agent: false }, (response) => {
      response.destroy();
      finish(
        response.statusCode !== undefined &&
          response.statusCode >= 200 &&
          response.statusCode < 300,
      );
    });
    request.once("error", () => finish(false));
    return Effect.sync(() => {
      request.destroy();
    });
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }));

// The supervisor waits for a durable registration before executing the command. EOF on the
// server-owned pipe also kills the group after an abrupt server exit, without waiting for restart.
const supervisor = [
  "read -r start || exit 1",
  "exec 3<&0",
  "(read -r stop <&3; kill -KILL -$$) &",
  "exec 3<&-",
  '/bin/sh -c "$1" </dev/null',
  "kill -KILL -$$",
].join("\n");

export const make = Effect.gen(function* () {
  const leased = new Set<number>();
  const random = yield* SecureRandom.SecureRandom;
  const materializer = yield* Materializer.VerificationWorkspaceMaterializer;
  const ports = Effect.fn("VerificationManagedServices.ports")(function* (
    services: ReadonlyArray<VerificationManagedServiceSpec>,
  ) {
    const base = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => claimPorts(leased), catch: blocked }),
      (port) =>
        Effect.sync(() => {
          leased.delete(port);
        }),
    );
    const env: NodeJS.ProcessEnv = { T3_VERIFY_PORT_BASE: String(base) };
    for (const service of services)
      env["T3_VERIFY_PORT_" + service.id.toUpperCase()] = String(
        base + service.readiness.portOffset,
      );
    return env;
  });

  const start = Effect.fn("VerificationManagedServices.start")(function* (input: {
    runId: VerificationRunId;
    services: ReadonlyArray<VerificationManagedServiceSpec>;
    env: NodeJS.ProcessEnv;
    rootDir: string;
    repoDirsByKey: ReadonlyMap<string, string>;
    deadline: number;
    authorize: Effect.Effect<void, VerificationError>;
  }) {
    const exited = yield* Deferred.make<never, VerificationError>();
    const deadlines: number[] = [];
    for (const service of input.services) {
      const cwd = yield* materializer.resolveCheckCwd(input.rootDir, input.repoDirsByKey, service);
      const id = yield* random.uuidV4();
      yield* input.authorize;
      const now = yield* Clock.currentTimeMillis;
      if (now >= input.deadline) return yield* blocked();
      const deadline = Math.min(input.deadline, now + service.startupTimeoutSeconds * 1000);
      deadlines.push(deadline);
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const proc = NodeChildProcess.spawn(
              "/bin/sh",
              ["-c", supervisor, "t3-verify-" + id, service.command],
              {
                cwd,
                env: input.env,
                detached: true,
                stdio: ["pipe", "ignore", "ignore"],
              },
            );
            const fail = () => Deferred.doneUnsafe(exited, Effect.fail(blocked()));
            proc.once("error", fail);
            proc.once("exit", fail);
            proc.stdin.on("error", fail);
            return proc;
          },
          catch: blocked,
        }),
        (proc) =>
          Effect.promise(async () => {
            proc.stdin.destroy();
            if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
            const done = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              return;
            }
            await done;
          }).pipe(Effect.timeoutOption("3 seconds"), Effect.asVoid),
      );
      if (!child.pid) return yield* blocked();
      yield* materializer.registerServiceGroup(input.runId, id, child.pid);
      yield* input.authorize;
      if ((yield* Clock.currentTimeMillis) >= deadline) return yield* blocked();
      child.stdin.write("start\n");
    }
    const watch = Deferred.await(exited);
    yield* Effect.raceFirst(
      watch,
      Effect.forEach(
        input.services,
        (service, index) =>
          Effect.gen(function* () {
            const port = Number(input.env.T3_VERIFY_PORT_BASE) + service.readiness.portOffset;
            const remaining = deadlines[index]! - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) return yield* blocked();
            yield* Effect.gen(function* () {
              while (!(yield* probe(service, port))) yield* Effect.sleep("100 millis");
            }).pipe(
              Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(blocked()) }),
            );
          }),
        { concurrency: 4, discard: true },
      ),
    );
    return watch;
  });
  return { ports, start };
});
