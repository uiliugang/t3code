// oxlint-disable effecttsgo/node-builtin-import -- Runs the generated remote install command in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { DesktopSshTrustHostKeyInputSchema } from "@t3tools/contracts";
import type { DesktopSshInstallPublicKeyResult } from "@t3tools/contracts";

import { inspectSshConfigAlias } from "./command.ts";
import {
  buildRemotePublicKeyInstallCommand,
  formatSshConfigValue,
  isIpAddress,
  knownHostsPattern,
  listManagedSshConfigHosts,
  parseFingerprintLines,
  parseKeyLines,
  parseManagedSshConfigBlocks,
  parseSshConfigValue,
  installSshPublicKey,
  parseSshHostInput,
  probeSshTarget,
  removeSshConfigHost,
  trustSshHostKey,
  upsertSshConfigHost,
  validateIdentityPath,
  writeFileAtomic,
} from "./onboarding.ts";

function readPathEnv(): string | undefined {
  return process.env.PATH;
}

function writePathEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.PATH;
  else process.env.PATH = value;
}

function resolveRealTool(name: string): string {
  const result = NodeChildProcess.spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
    encoding: "utf8",
  });
  const path = result.stdout.trim();
  if (path.length === 0) throw new Error(`Could not resolve ${name} in PATH.`);
  return path;
}

const decodeTrustHostKeyInput = Schema.decodeUnknownSync(DesktopSshTrustHostKeyInputSchema);

const FIXTURE_KEY_A = "AAAAC3NzaC1lZDI1NTE5AAAAIPebKbsw5fs/bJ9tRiTo610d2tqUAlT2i9YEL8oBR0ph";
const FIXTURE_KEY_B = "AAAAC3NzaC1lZDI1NTE5AAAAIErWPeyg+cnM6iIHGuoaxq/XttJ6oj3McwntfbfyNLlq";
const FINGERPRINT_KEY_A = "SHA256:BgbOIxl7OAwEmrvACBF30LaRXJA5/mZv951PWDBjkko";
const FINGERPRINT_KEY_B = "SHA256:KTcuxmpR1A0xr77SiaULhz0uso95hcVYaqQMkfXe3VI";

describe("ssh/onboarding", () => {
  it.effect("parses and validates SSH host targets safely", () =>
    Effect.gen(function* () {
      assert.isTrue(isIpAddress("192.0.2.10"));
      assert.isTrue(isIpAddress("fe80::1"));
      assert.isFalse(isIpAddress("dev-workspace"));

      assert.equal(knownHostsPattern("192.0.2.10", 8089), "[192.0.2.10]:8089");
      assert.equal(knownHostsPattern("192.0.2.10", 22), "192.0.2.10");
      assert.equal(knownHostsPattern("::1", 22), "::1");
      assert.equal(knownHostsPattern("::1", 8089), "[::1]:8089");

      assert.deepEqual(yield* parseSshHostInput("root@192.0.2.10:8089"), {
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        isIp: true,
      });
      assert.deepEqual(yield* parseSshHostInput("[192.0.2.10]:8089"), {
        host: "192.0.2.10",
        port: 8089,
        username: null,
        isIp: true,
      });

      const rejectedFlag = yield* parseSshHostInput("-oProxyCommand=bad").pipe(Effect.flip);
      assert.include(rejectedFlag.message, "'-'");
      const rejectedSpace = yield* parseSshHostInput("192.0.2.60 bad").pipe(Effect.flip);
      assert.include(rejectedSpace.message, "whitespace");
      const rejectedPort = yield* parseSshHostInput("192.0.2.60:70000").pipe(Effect.flip);
      assert.include(rejectedPort.message, "65535");
    }),
  );

  it("parses ssh-keyscan and ssh-keygen fingerprint output", () => {
    const entries = parseKeyLines([
      "# 192.0.2.10:8089 SSH-2.0-OpenSSH_7.9",
      "[192.0.2.10]:8089 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAA=",
      "[192.0.2.10]:8089 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAA=",
      "@cert-authority [192.0.2.10]:8089 ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ==",
    ]);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.keyType, "ecdsa-sha2-nistp256");
    assert.equal(entries[1]?.keyType, "ssh-rsa");

    const fps = parseFingerprintLines(
      [
        "256 SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo [192.0.2.10]:8089 (ECDSA)",
        "3072 SHA256:gTLwqY42Wb2m2QlmoCqnuLolUjhH43abmgm/ZVyVpxM [192.0.2.10]:8089 (RSA)",
      ].join("\n"),
    );
    assert.deepEqual(fps, [
      {
        keyType: "ECDSA",
        fingerprint: "SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo",
        bits: 256,
      },
      {
        keyType: "RSA",
        fingerprint: "SHA256:gTLwqY42Wb2m2QlmoCqnuLolUjhH43abmgm/ZVyVpxM",
        bits: 3072,
      },
    ]);
  });

  it("builds idempotent base64 remote authorized_keys install command", () => {
    const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForTest user@host";
    const cmd = buildRemotePublicKeyInstallCommand(pub);
    assert.include(cmd, "T3_KEY_EXISTS:");
    assert.include(cmd, "T3_KEY_ADDED:");
    assert.include(cmd, Buffer.from(pub, "utf8").toString("base64"));
    assert.throws(() => buildRemotePublicKeyInstallCommand("not-a-valid-key; rm -rf /"));
  });

  it.effect(
    "upserts, lists, protects unmanaged entries, and removes managed ~/.ssh/config blocks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sshDir, "config"),
          [
            "Host manual-box",
            "  HostName 192.0.2.50",
            "  User alice",
            "",
            "# >>> cloudide-ssh-setup: legacy-ide >>>",
            "Host legacy-ide",
            "  HostName 192.0.2.13",
            "  Port 8089",
            "  User root",
            "# <<< cloudide-ssh-setup: legacy-ide <<<",
            "",
          ].join("\n"),
        );

        const initial = yield* listManagedSshConfigHosts({ homeDir });
        assert.deepEqual(initial, [
          {
            alias: "legacy-ide",
            hostname: "192.0.2.13",
            port: 8089,
            username: "root",
            identityFile: null,
            managed: true,
          },
        ]);

        const conflict = yield* upsertSshConfigHost(
          {
            alias: "manual-box",
            host: "192.0.2.10",
            port: 8089,
            username: "root",
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(conflict.message, "unmanaged");

        const created = yield* upsertSshConfigHost(
          {
            alias: "dev-workspace",
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            identityPath: "~/.ssh/id_rsa",
          },
          { homeDir },
        );
        assert.equal(created.alias, "dev-workspace");
        assert.isNull(created.warning);

        const updated = yield* upsertSshConfigHost(
          {
            alias: "dev-workspace",
            host: "192.0.2.12",
            port: 8089,
            username: "root",
            identityPath: "~/.ssh/id_ed25519",
            previousAlias: "dev-workspace",
          },
          { homeDir },
        );
        assert.equal(updated.alias, "dev-workspace");

        const afterUpsert = yield* listManagedSshConfigHosts({ homeDir });
        assert.equal(afterUpsert.length, 2);
        assert.deepEqual(afterUpsert[1], {
          alias: "dev-workspace",
          hostname: "192.0.2.12",
          port: 8089,
          username: "root",
          identityFile: "~/.ssh/id_ed25519",
          managed: true,
        });

        yield* removeSshConfigHost("dev-workspace", { homeDir });
        const rawAfterRemove = yield* fs.readFileString(path.join(sshDir, "config"));
        assert.include(rawAfterRemove, "Host manual-box");
        assert.notInclude(rawAfterRemove, "Host dev-workspace");
        assert.equal(parseManagedSshConfigBlocks(rawAfterRemove).length, 1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("quotes IdentityFile paths containing whitespace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      yield* upsertSshConfigHost(
        {
          alias: "spaced-key",
          host: "192.0.2.10",
          port: 8089,
          username: "root",
          identityPath: "/home/alice/.ssh/my key",
        },
        { homeDir },
      );
      const raw = yield* fs.readFileString(path.join(homeDir, ".ssh", "config"));
      assert.include(raw, '  IdentityFile "/home/alice/.ssh/my key"');
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects trusting a mismatched host key without replacement confirmation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const existingLine = `[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      yield* fs.writeFileString(knownHostsPath, `${existingLine}\n`);

      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);

      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.30",
            port: 8089,
            replace: false,
            expectedFingerprints: ["SHA256:KTcuxmpR1A0xr77SiaULhz0uso95hcVYaqQMkfXe3VI"],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "Confirm replacement");
      } finally {
        writePathEnv(originalPath);
      }
      const raw = yield* fs.readFileString(knownHostsPath);
      assert.equal(raw, `${existingLine}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("round-trips quoted SSH config values and rejects unsafe identity paths", () =>
    Effect.gen(function* () {
      for (const value of ["/home/alice/.ssh/id_ed25519", "/home/alice/.ssh/my key", "a b c"]) {
        const formatted = formatSshConfigValue(value);
        assert.equal(parseSshConfigValue(formatted), value);
      }
      assert.equal(
        formatSshConfigValue("/home/alice/.ssh/id_ed25519"),
        "/home/alice/.ssh/id_ed25519",
      );
      assert.equal(formatSshConfigValue("/home/alice/.ssh/my key"), '"/home/alice/.ssh/my key"');
      assert.equal(parseSshConfigValue('  "quoted value"  '), "quoted value");

      for (const invalid of ["", "   ", "line\nbreak", "tab\tchar", 'query"quote', "back\\slash"]) {
        const failure = yield* validateIdentityPath(invalid).pipe(Effect.flip);
        assert.isTrue(failure._tag === "SshInvalidTargetError");
      }
      assert.equal(
        yield* validateIdentityPath("/home/alice/.ssh/my key"),
        "/home/alice/.ssh/my key",
      );
    }),
  );

  it.effect("quotes IdentityFile paths containing whitespace once across repeated saves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        yield* upsertSshConfigHost(
          {
            alias: "spaced-key",
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            identityPath: "/home/alice/.ssh/my key",
            ...(attempt === 0 ? {} : { previousAlias: "spaced-key" }),
          },
          { homeDir },
        );
      }
      const raw = yield* fs.readFileString(path.join(homeDir, ".ssh", "config"));
      assert.equal(raw.split('IdentityFile "/home/alice/.ssh/my key"').length - 1, 1);
      assert.notInclude(raw, 'IdentityFile ""');
      assert.notInclude(raw, "ForwardAgent");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a host key whose scanned fingerprint set differs from confirmation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      yield* fs.writeFileString(knownHostsPath, "");
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.30",
            port: 8089,
            replace: false,
            expectedFingerprints: [FINGERPRINT_KEY_A],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "changed");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), "");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "requires matching existing fingerprints and preserves shared and special lines on replace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const binDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        const knownHostsPath = path.join(sshDir, "known_hosts");
        const existing = [
          `hostA,[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`,
          `@revoked [192.0.2.31]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`,
          `@cert-authority [192.0.2.32]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`,
          `[192.0.2.99]:22 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`,
        ].join("\n");
        yield* fs.writeFileString(knownHostsPath, `${existing}\n`);
        const fakeKeyscan = path.join(binDir, "ssh-keyscan");
        yield* fs.writeFileString(
          fakeKeyscan,
          `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
        );
        yield* fs.chmod(fakeKeyscan, 0o755);
        const originalPath = readPathEnv();
        writePathEnv(`${binDir}:${originalPath ?? ""}`);
        try {
          const mismatch = yield* trustSshHostKey(
            {
              host: "192.0.2.30",
              port: 8089,
              replace: true,
              expectedFingerprints: [FINGERPRINT_KEY_B],
              expectedExistingFingerprints: ["SHA256:wrong"],
            },
            { homeDir },
          ).pipe(Effect.flip);
          assert.include(mismatch.message, "changed");
          assert.equal(yield* fs.readFileString(knownHostsPath), `${existing}\n`);

          yield* trustSshHostKey(
            {
              host: "192.0.2.30",
              port: 8089,
              replace: true,
              expectedFingerprints: [FINGERPRINT_KEY_B],
              expectedExistingFingerprints: [FINGERPRINT_KEY_A],
            },
            { homeDir },
          );
        } finally {
          writePathEnv(originalPath);
        }
        const raw = yield* fs.readFileString(knownHostsPath);
        assert.include(raw, `hostA ssh-ed25519 ${FIXTURE_KEY_A}`);
        assert.include(raw, `@revoked [192.0.2.31]:8089 ssh-ed25519 ${FIXTURE_KEY_A}`);
        assert.include(raw, `@cert-authority [192.0.2.32]:8089 ssh-ed25519 ${FIXTURE_KEY_A}`);
        assert.include(raw, `[192.0.2.99]:22 ssh-ed25519 ${FIXTURE_KEY_A}`);
        assert.include(raw, `[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B}`);
        assert.notInclude(raw, `[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A}`);
        assert.isTrue(yield* fs.exists(path.join(sshDir, "known_hosts.t3.bak")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to trust a revoked host key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const existing = `@revoked [192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`;
      yield* fs.writeFileString(knownHostsPath, existing);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.30",
            port: 8089,
            replace: true,
            expectedFingerprints: [FINGERPRINT_KEY_A],
            expectedExistingFingerprints: [FINGERPRINT_KEY_A],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "revoked");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), existing);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails instead of overwriting unreadable SSH files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      const configDir = path.join(sshDir, "config");
      yield* fs.makeDirectory(configDir, { recursive: true });
      const failure = yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(failure.message, "Could not read");
      assert.equal((yield* fs.stat(configDir)).type, "Directory");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("renames managed hosts without overwriting another managed host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host manual-box\n  HostName 192.0.2.50\n  User alice\n",
      );
      yield* upsertSshConfigHost(
        { alias: "alpha", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      );
      yield* upsertSshConfigHost(
        { alias: "beta", host: "192.0.2.11", port: 8089, username: "root" },
        { homeDir },
      );
      const conflict = yield* upsertSshConfigHost(
        {
          alias: "beta",
          host: "192.0.2.12",
          port: 8089,
          username: "root",
          previousAlias: "alpha",
        },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(conflict.message, "managed Host");

      yield* upsertSshConfigHost(
        {
          alias: "gamma",
          host: "192.0.2.12",
          port: 8089,
          username: "root",
          previousAlias: "alpha",
        },
        { homeDir },
      );
      const raw = yield* fs.readFileString(path.join(sshDir, "config"));
      assert.include(raw, "Host manual-box");
      assert.notInclude(raw, "Host alpha");
      assert.include(raw, "Host beta");
      assert.include(raw, "Host gamma");
      const hosts = yield* listManagedSshConfigHosts({ homeDir });
      assert.deepEqual(hosts.map((entry) => entry.alias).sort(), ["beta", "gamma"]);
      const list = yield* listManagedSshConfigHosts({ homeDir });
      assert.equal(list.find((entry) => entry.alias === "gamma")?.hostname, "192.0.2.12");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects unmanaged Host conflicts case-insensitively with Host= and quoted aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sshDir, "config"),
          'Host="Manual-Box" other-alias\n  HostName 192.0.2.50\nHost=Third\n  HostName 192.0.2.51\n',
        );
        for (const alias of ["manual-box", "MANUAL-BOX", "third"]) {
          const failure = yield* upsertSshConfigHost(
            { alias, host: "192.0.2.10", port: 8089, username: "root" },
            { homeDir },
          ).pipe(Effect.flip);
          assert.include(failure.message, "unmanaged");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports structured config shadowing and refuses to write invalid candidates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      yield* fs.writeFileString(configPath, "Host *\n  User override\n");
      const result = yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      );
      assert.isNull(result.warning);
      assert.equal(result.configWarningCode, "config-shadowed");
      assert.equal(result.configWarningDetails?.user, "override");

      const invalidRaw = "Host manual-box\n  InvalidDirective yes\n";
      yield* fs.writeFileString(configPath, invalidRaw);
      const failure = yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(failure.message, "Bad configuration option");
      assert.equal(yield* fs.readFileString(configPath), invalidRaw);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("serializes concurrent ~/.ssh/config updates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.all(
        [
          upsertSshConfigHost(
            { alias: "first", host: "192.0.2.10", port: 8089, username: "root" },
            { homeDir },
          ),
          upsertSshConfigHost(
            { alias: "second", host: "192.0.2.11", port: 8089, username: "root" },
            { homeDir },
          ),
        ],
        { concurrency: 2 },
      );
      const hosts = yield* listManagedSshConfigHosts({ homeDir });
      assert.deepEqual(hosts.map((entry) => entry.alias).sort(), ["first", "second"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes through a symlinked SSH config instead of replacing the symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      const targetDir = path.join(homeDir, "dotfiles");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.makeDirectory(targetDir, { recursive: true });
      const targetConfig = path.join(targetDir, "ssh-config");
      yield* fs.writeFileString(targetConfig, "Host manual-box\n  HostName 192.0.2.50\n");
      const configPath = path.join(sshDir, "config");
      yield* fs.symlink(targetConfig, configPath);
      yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      );
      const linkStat = yield* fs.lstat(configPath);
      assert.equal(linkStat.type, "SymbolicLink");
      assert.equal(yield* fs.readLink(configPath), targetConfig);
      const raw = yield* fs.readFileString(targetConfig);
      assert.include(raw, "Host dev-workspace");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves SSH config aliases before probing and keeps proxy aliases connectable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const fakeSsh = path.join(binDir, "ssh");
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.10\\nport 8089\\nuser root\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '192.0.2.10 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget(
          { host: "dev-workspace", port: 2222, username: null },
          { homeDir },
        );
        assert.equal(probed.host, "192.0.2.10");
        assert.equal(probed.port, 2222);
        assert.equal(probed.suggestedUsername, "root");
        assert.equal(probed.sshConfigAlias, "dev-workspace");
        assert.equal(probed.usesSshConfigProxy, false);
      } finally {
        writePathEnv(originalPath);
      }

      const unreachableBin = path.join(homeDir, "proxy-bin");
      yield* fs.makeDirectory(unreachableBin, { recursive: true });
      const proxySsh = path.join(unreachableBin, "ssh");
      const silentKeyscan = path.join(unreachableBin, "ssh-keyscan");
      yield* fs.writeFileString(
        proxySsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname dev-workspace\\nport 22\\nuser root\\nproxyjump jump.example.test\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(proxySsh, 0o755);
      yield* fs.writeFileString(silentKeyscan, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(silentKeyscan, 0o755);
      writePathEnv(`${unreachableBin}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "proxy-alias" }, { homeDir });
        assert.equal(probed.kind, "standard");
        assert.equal(probed.port, 22);
        assert.equal(probed.usesSshConfigProxy, true);
        assert.equal(probed.sshConfigAlias, "proxy-alias");
        assert.equal(probed.host, "dev-workspace");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects weak RSA keys for explicit identity paths and derives a missing .pub key",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const weakHome = yield* fs.makeTempDirectoryScoped();
        const weakSshDir = path.join(weakHome, ".ssh");
        const weakKey = path.join(weakSshDir, "id_rsa");
        yield* fs.makeDirectory(weakSshDir, { recursive: true });
        yield* fs.writeFileString(weakKey, "private-key");
        yield* fs.writeFileString(
          `${weakKey}.pub`,
          "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ== alice@example.test",
        );
        const weakBin = path.join(weakHome, "bin");
        yield* fs.makeDirectory(weakBin, { recursive: true });
        const weakKeygen = path.join(weakBin, "ssh-keygen");
        yield* fs.writeFileString(
          weakKeygen,
          '#!/bin/sh\nif [ "$1" = "-lf" ]; then cat >/dev/null; printf \'1024 SHA256:weak [x] (RSA)\\n\'; exit 0; fi\nexit 1\n',
        );
        yield* fs.chmod(weakKeygen, 0o755);
        const originalPath = readPathEnv();
        writePathEnv(`${weakBin}:${originalPath ?? ""}`);
        try {
          const failure = yield* installSshPublicKey(
            {
              host: "192.0.2.10",
              port: 8089,
              username: "root",
              password: Redacted.make("fixture-password"),
              identityPath: weakKey,
            },
            { homeDir: weakHome },
          ).pipe(Effect.flip);
          assert.include(failure.message, "2048");
        } finally {
          writePathEnv(originalPath);
        }

        const deriveHome = yield* fs.makeTempDirectoryScoped();
        const deriveSshDir = path.join(deriveHome, ".ssh");
        const deriveKey = path.join(deriveSshDir, "id_ed25519");
        yield* fs.makeDirectory(deriveSshDir, { recursive: true });
        yield* fs.writeFileString(deriveKey, "private-key-contents");
        const deriveBin = path.join(deriveHome, "bin");
        yield* fs.makeDirectory(deriveBin, { recursive: true });
        const deriveKeygen = path.join(deriveBin, "ssh-keygen");
        yield* fs.writeFileString(
          deriveKeygen,
          `#!/bin/sh\nif [ "$1" = "-y" ]; then printf '%s\\n' 'ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test'; exit 0; fi\nif [ "$1" = "-lf" ]; then cat >/dev/null; printf '256 SHA256:derived [x] (ED25519)\\n'; exit 0; fi\nexit 1\n`,
        );
        yield* fs.chmod(deriveKeygen, 0o755);
        const fakeSsh = path.join(deriveBin, "ssh");
        yield* fs.writeFileString(
          fakeSsh,
          '#!/bin/sh\ncase "$*" in *" true"*) exit 0;; *) printf \'T3_KEY_ADDED:fake-remote\\n\'; exit 0;; esac\n',
        );
        yield* fs.chmod(fakeSsh, 0o755);
        writePathEnv(`${deriveBin}:${originalPath ?? ""}`);
        try {
          const installed = yield* installSshPublicKey(
            {
              host: "192.0.2.10",
              port: 8089,
              username: "root",
              password: Redacted.make("fixture-password"),
            },
            { homeDir: deriveHome },
          );
          assert.equal(installed.status, "added");
          assert.equal(installed.identity.path, deriveKey);
          assert.equal(yield* fs.readFileString(deriveKey), "private-key-contents");
          assert.isFalse(yield* fs.exists(`${deriveKey}.pub`));
        } finally {
          writePathEnv(originalPath);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores commented authorized_keys lines and matches full key type and blob", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      const akPath = path.join(sshDir, "authorized_keys");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const pub = `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      yield* fs.writeFileString(akPath, `# ${pub}\n`);
      const command = buildRemotePublicKeyInstallCommand(pub);
      const run = () =>
        NodeChildProcess.spawnSync("sh", ["-c", command], {
          env: { PATH: readPathEnv(), HOME: homeDir },
          encoding: "utf8",
        });
      const first = yield* Effect.sync(run);
      assert.include(first.stdout, "T3_KEY_ADDED:");
      assert.equal((yield* fs.readFileString(akPath)).trim().split("\n").length, 2);
      const second = yield* Effect.sync(run);
      assert.include(second.stdout, "T3_KEY_EXISTS:");

      yield* fs.writeFileString(akPath, `from="192.0.2.10" ${pub}\n`);
      const third = yield* Effect.sync(run);
      assert.include(third.stdout, "T3_KEY_EXISTS:");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores key material mentioned only in an authorized_keys trailing comment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      const akPath = path.join(sshDir, "authorized_keys");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const target = `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      const existing = `ssh-ed25519 ${FIXTURE_KEY_B} comment ssh-ed25519 ${FIXTURE_KEY_A}`;
      yield* fs.writeFileString(akPath, `${existing}\n`);
      const command = buildRemotePublicKeyInstallCommand(target);
      const result = yield* Effect.sync(() =>
        NodeChildProcess.spawnSync("sh", ["-c", command], {
          env: { PATH: readPathEnv(), HOME: homeDir },
          encoding: "utf8",
        }),
      );
      assert.include(result.stdout, "T3_KEY_ADDED:");
      assert.notInclude(result.stdout, "T3_KEY_EXISTS:");
      const saved = yield* fs.readFileString(akPath);
      assert.include(saved, existing);
      assert.equal(saved.trim().split("\n").length, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(process.getuid?.() === 0)(
    "aborts without appending when authorized_keys cannot be read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        const akPath = path.join(sshDir, "authorized_keys");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        const pub = `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
        yield* fs.writeFileString(akPath, `${pub}\n`);
        yield* fs.chmod(akPath, 0o000);
        const command = buildRemotePublicKeyInstallCommand(pub);
        try {
          const failed = yield* Effect.sync(() =>
            NodeChildProcess.spawnSync("sh", ["-c", command], {
              env: { PATH: readPathEnv(), HOME: homeDir },
              encoding: "utf8",
            }),
          );
          assert.notEqual(failed.status, 0);
          assert.notInclude(failed.stdout, "T3_KEY_ADDED:");
          assert.notInclude(failed.stdout, "T3_KEY_EXISTS:");
        } finally {
          yield* fs.chmod(akPath, 0o600);
        }
        assert.equal(yield* fs.readFileString(akPath), `${pub}\n`);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "aborts when known_hosts changes after the snapshot check and keeps the external content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const binDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        const knownHostsPath = path.join(sshDir, "known_hosts");
        const existingLine = `[192.0.2.40]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
        yield* fs.writeFileString(knownHostsPath, `${existingLine}\n`);
        const externalContent = `[192.0.2.40]:8089 ssh-ed25519 ${FIXTURE_KEY_A} external@test\n`;
        const realKeygen = resolveRealTool("ssh-keygen");
        const counterPath = path.join(homeDir, "keygen.count");
        const fakeKeygen = path.join(binDir, "ssh-keygen");
        yield* fs.writeFileString(
          fakeKeygen,
          `#!/bin/sh\nCOUNT=0\nif [ -f '${counterPath}' ]; then COUNT=$(cat '${counterPath}'); fi\nCOUNT=$((COUNT + 1))\nprintf '%s' "$COUNT" > '${counterPath}'\nif [ "$1" = "-lf" ] && [ "$COUNT" -eq 2 ]; then printf '%s\\n' '${externalContent.replace(/\n$/u, "")}' > '${knownHostsPath}'; fi\nexec '${realKeygen}' "$@"\n`,
        );
        yield* fs.chmod(fakeKeygen, 0o755);
        const fakeKeyscan = path.join(binDir, "ssh-keyscan");
        yield* fs.writeFileString(
          fakeKeyscan,
          `#!/bin/sh\nprintf '%s\\n' '[192.0.2.40]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
        );
        yield* fs.chmod(fakeKeyscan, 0o755);
        const originalPath = readPathEnv();
        writePathEnv(`${binDir}:${originalPath ?? ""}`);
        try {
          const failure = yield* trustSshHostKey(
            {
              host: "192.0.2.40",
              port: 8089,
              replace: true,
              expectedFingerprints: [FINGERPRINT_KEY_B],
              expectedExistingFingerprints: [FINGERPRINT_KEY_A],
            },
            { homeDir },
          ).pipe(Effect.flip);
          assert.include(failure.message, "t3_ssh_error:file_changed");
          assert.include(failure.message, "changed on disk");
        } finally {
          writePathEnv(originalPath);
        }
        assert.equal(yield* fs.readFileString(knownHostsPath), externalContent);
        assert.isFalse(yield* fs.exists(path.join(sshDir, "known_hosts.t3.bak")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not block a new host key when only an old different key is marked revoked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      yield* fs.writeFileString(
        knownHostsPath,
        `@revoked [192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A} old@test\n`,
      );
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        yield* trustSshHostKey(
          {
            host: "192.0.2.30",
            port: 8089,
            replace: false,
            expectedFingerprints: [FINGERPRINT_KEY_B],
          },
          { homeDir },
        );
      } finally {
        writePathEnv(originalPath);
      }
      const raw = yield* fs.readFileString(knownHostsPath);
      assert.include(raw, `[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B}`);
      assert.include(raw, `@revoked [192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_A}`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves a config Host entry for a bare IP before probing the real endpoint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host 192.0.2.10\n  HostName 192.0.2.11\n  Port 2222\n  User root\n",
      );
      const keyscanLog = path.join(homeDir, "keyscan.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.11\\nport 2222\\nuser root\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${keyscanLog}'\nprintf '%s\\n' '[192.0.2.11]:2222 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "192.0.2.10" }, { homeDir });
        assert.equal(probed.host, "192.0.2.11");
        assert.equal(probed.port, 2222);
        assert.equal(probed.suggestedUsername, "root");
        assert.equal(probed.sshConfigAlias, "192.0.2.10");
        assert.equal(probed.usesSshConfigProxy, false);
        const log = yield* fs.readFileString(keyscanLog);
        assert.include(log, "192.0.2.11");
        assert.notInclude(log, "192.0.2.10");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("respects an explicit Port 22 and does not scan 8089", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host explicit-port\n  HostName 192.0.2.22\n  Port 22\n  User alice\n",
      );
      const keyscanLog = path.join(homeDir, "keyscan.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.22\\nport 22\\nuser alice\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${keyscanLog}'\nprintf '%s\\n' '192.0.2.22 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "explicit-port" }, { homeDir });
        assert.equal(probed.port, 22);
        assert.equal(probed.kind, "standard");
        const log = yield* fs.readFileString(keyscanLog);
        assert.include(log, "-p 22");
        assert.notInclude(log, "-p 8089");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not scan or directly install a key for proxy hosts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host jumpbox\n  HostName 192.0.2.50\n  ProxyJump bastion\n  Port 22\n  User root\n",
      );
      const keyscanMarker = path.join(homeDir, "keyscan-called");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.50\\nport 22\\nuser root\\nproxyjump bastion\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(fakeKeyscan, `#!/bin/sh\ntouch '${keyscanMarker}'\nexit 1\n`);
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "jumpbox" }, { homeDir });
        assert.equal(probed.kind, "standard");
        assert.equal(probed.port, 22);
        assert.equal(probed.host, "192.0.2.50");
        assert.equal(probed.suggestedUsername, "root");
        assert.equal(probed.usesSshConfigProxy, true);
        assert.equal(probed.sshConfigAlias, "jumpbox");
        assert.isFalse(yield* fs.exists(keyscanMarker));

        const failure = yield* installSshPublicKey(
          {
            host: "jumpbox",
            port: 22,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: false,
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "proxy");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects malformed managed SSH config blocks without rewriting the file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      const block = (alias: string, hostname: string) =>
        [
          `# >>> t3-ssh-host: ${alias} >>>`,
          `Host ${alias}`,
          `  HostName ${hostname}`,
          "  Port 8089",
          "  User root",
          `# <<< t3-ssh-host: ${alias} <<<`,
        ].join("\n");
      const malformedCases = [
        "unclosed",
        "orphan",
        "mismatch",
        "nested",
        "duplicate",
        "missing-host",
        "multi-host",
        "host-mismatch",
      ];
      const raws: Record<string, string> = {
        unclosed: "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n",
        orphan: "# <<< t3-ssh-host: ghost <<<\n",
        mismatch:
          "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n# <<< t3-ssh-host: beta <<<\n",
        nested:
          "# >>> t3-ssh-host: outer >>>\nHost outer\n  HostName 192.0.2.10\n# >>> t3-ssh-host: inner >>>\nHost inner\n  HostName 192.0.2.11\n# <<< t3-ssh-host: inner <<<\n# <<< t3-ssh-host: outer <<<\n",
        duplicate: `${block("dup", "192.0.2.10")}\n\n${block("dup", "192.0.2.11")}\n`,
        "missing-host":
          "# >>> t3-ssh-host: alpha >>>\n  HostName 192.0.2.10\n# <<< t3-ssh-host: alpha <<<\n",
        "multi-host":
          "# >>> t3-ssh-host: alpha >>>\nHost alpha beta\n  HostName 192.0.2.10\n# <<< t3-ssh-host: alpha <<<\n",
        "host-mismatch":
          "# >>> t3-ssh-host: alpha >>>\nHost beta\n  HostName 192.0.2.10\n# <<< t3-ssh-host: alpha <<<\n",
      };
      for (const label of malformedCases) {
        const raw = raws[label]!;
        yield* fs.writeFileString(configPath, raw);
        const upsertFailure = yield* upsertSshConfigHost(
          { alias: "new-host", host: "192.0.2.99", port: 8089, username: "root" },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(upsertFailure.message, "t3_ssh_error:config_parse_failed", label);
        const listFailure = yield* listManagedSshConfigHosts({ homeDir }).pipe(Effect.flip);
        assert.include(listFailure.message, "t3_ssh_error:config_parse_failed", label);
        const removeFailure = yield* removeSshConfigHost("alpha", { homeDir }).pipe(Effect.flip);
        assert.include(removeFailure.message, "t3_ssh_error:config_parse_failed", label);
        assert.equal(yield* fs.readFileString(configPath), raw, label);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to modify a dangling SSH config symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      const missingTarget = path.join(homeDir, "missing-ssh-config");
      yield* fs.symlink(missingTarget, configPath);
      const failure = yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(failure.message, "t3_ssh_error:file_changed");
      assert.include(failure.message, "dangling symbolic link");
      assert.equal((yield* fs.lstat(configPath)).type, "SymbolicLink");
      assert.equal(yield* fs.readLink(configPath), missingTarget);
      assert.isFalse(yield* fs.exists(missingTarget));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects single-quoted IdentityFile values and keeps spaced paths intact in ssh -G",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const singleQuoteFailure = yield* validateIdentityPath("/home/alice/.ssh/it's").pipe(
          Effect.flip,
        );
        assert.isTrue(singleQuoteFailure._tag === "SshInvalidTargetError");
        const upsertFailure = yield* upsertSshConfigHost(
          {
            alias: "bad-key",
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            identityPath: "/home/alice/.ssh/it's",
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.isTrue(upsertFailure._tag === "SshInvalidTargetError");

        yield* upsertSshConfigHost(
          {
            alias: "spaced-key",
            host: "192.0.2.10",
            port: 2222,
            username: "root",
            identityPath: "/home/alice/.ssh/my key",
          },
          { homeDir },
        );
        const configPath = path.join(homeDir, ".ssh", "config");
        const resolved = yield* Effect.sync(() =>
          NodeChildProcess.spawnSync("ssh", ["-F", configPath, "-G", "--", "spaced-key"], {
            encoding: "utf8",
          }),
        );
        assert.equal(resolved.status, 0);
        const identityLine = resolved.stdout
          .split(/\r?\n/u)
          .find((line) => line.startsWith("identityfile "));
        assert.equal(identityLine, "identityfile /home/alice/.ssh/my key");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects creating or renaming onto an existing managed alias without touching it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      yield* upsertSshConfigHost(
        { alias: "alpha", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      );
      const createdConflict = yield* upsertSshConfigHost(
        { alias: "alpha", host: "192.0.2.20", port: 8089, username: "root" },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(createdConflict.message, "t3_ssh_error:managed_alias_conflict");
      yield* upsertSshConfigHost(
        { alias: "beta", host: "192.0.2.11", port: 8089, username: "root" },
        { homeDir },
      );
      const before = yield* fs.readFileString(configPath);
      const renameConflict = yield* upsertSshConfigHost(
        {
          alias: "beta",
          host: "192.0.2.12",
          port: 8089,
          username: "root",
          previousAlias: "alpha",
        },
        { homeDir },
      ).pipe(Effect.flip);
      assert.include(renameConflict.message, "t3_ssh_error:managed_alias_conflict");
      assert.equal(yield* fs.readFileString(configPath), before);
      const hosts = yield* listManagedSshConfigHosts({ homeDir });
      assert.equal(hosts.find((entry) => entry.alias === "beta")?.hostname, "192.0.2.11");
      assert.equal(hosts.find((entry) => entry.alias === "alpha")?.hostname, "192.0.2.10");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes comments, spaced options, and reports read failures in authorized_keys", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      const akPath = path.join(sshDir, "authorized_keys");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const pub = `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      const existingWithComment = `command="echo a b",no-port-forwarding ${pub} trailing comment ssh-ed25519 ${FIXTURE_KEY_A}`;
      yield* fs.writeFileString(akPath, `${existingWithComment}\n`);
      const command = buildRemotePublicKeyInstallCommand(pub);
      const run = () =>
        NodeChildProcess.spawnSync("sh", ["-c", command], {
          env: { PATH: readPathEnv(), HOME: homeDir },
          encoding: "utf8",
        });
      const exists = yield* Effect.sync(run);
      assert.include(exists.stdout, "T3_KEY_EXISTS:");

      yield* fs.writeFileString(akPath, `# ${pub} trailing comment\n  \n`);
      const added = yield* Effect.sync(run);
      assert.include(added.stdout, "T3_KEY_ADDED:");

      yield* fs.remove(akPath);
      yield* fs.makeDirectory(akPath, { recursive: true });
      const failure = yield* Effect.sync(run);
      assert.notEqual(failure.status, 0);
      assert.notInclude(failure.stdout, "T3_KEY_ADDED:");
      assert.notInclude(failure.stdout, "T3_KEY_EXISTS:");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aborts when ssh-keygen -F fails on a hashed known_hosts lookup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const hashedLine = `|1|abc=|def= ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      yield* fs.writeFileString(knownHostsPath, `${hashedLine}\n`);
      const realKeygen = resolveRealTool("ssh-keygen");
      const fakeKeygen = path.join(binDir, "ssh-keygen");
      yield* fs.writeFileString(
        fakeKeygen,
        `#!/bin/sh\nif [ "$1" = "-F" ]; then printf 'known_hosts read failed\\n' >&2; exit 1; fi\nexec '${realKeygen}' "$@"\n`,
      );
      yield* fs.chmod(fakeKeygen, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.41]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.41",
            port: 8089,
            replace: false,
            expectedFingerprints: [FINGERPRINT_KEY_B],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "known_hosts read failed");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), `${hashedLine}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aborts when any existing known_hosts record cannot be fingerprinted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const existing = `[192.0.2.42]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`;
      yield* fs.writeFileString(knownHostsPath, existing);
      const realKeygen = resolveRealTool("ssh-keygen");
      const fakeKeygen = path.join(binDir, "ssh-keygen");
      yield* fs.writeFileString(
        fakeKeygen,
        `#!/bin/sh\nif [ "$1" = "-lf" ]; then INPUT=$(cat); case "$INPUT" in *${FIXTURE_KEY_A}*) printf 'cannot fingerprint record\\n' >&2; exit 1;; esac; printf '%s\\n' "$INPUT" | '${realKeygen}' "$@"; exit $?; fi\nexec '${realKeygen}' "$@"\n`,
      );
      yield* fs.chmod(fakeKeygen, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.42]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.42",
            port: 8089,
            replace: true,
            expectedFingerprints: [FINGERPRINT_KEY_B],
            expectedExistingFingerprints: [FINGERPRINT_KEY_A],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "cannot fingerprint record");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), existing);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("rejects an empty expectedExistingFingerprints array at the schema boundary", () => {
    assert.throws(() =>
      decodeTrustHostKeyInput({
        host: "192.0.2.10",
        port: 22,
        replace: true,
        expectedFingerprints: ["SHA256:abc"],
        expectedExistingFingerprints: [],
      }),
    );
  });

  it("rejects replace=true without expectedExistingFingerprints at the schema boundary", () => {
    assert.throws(() =>
      decodeTrustHostKeyInput({
        host: "192.0.2.10",
        port: 22,
        replace: true,
        expectedFingerprints: ["SHA256:abc"],
      }),
    );
  });

  it.effect("safely updates or conflicts with an existing managed alias during key install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(path.join(sshDir, "id_ed25519"), "private-key-placeholder");
      yield* fs.writeFileString(
        path.join(sshDir, "id_ed25519.pub"),
        `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      yield* upsertSshConfigHost(
        { alias: "dev-workspace", host: "192.0.2.10", port: 8089, username: "root" },
        { homeDir },
      );
      const binDir = path.join(homeDir, "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *" true"*) exit 0;; *-G*) printf 'hostname 192.0.2.10\\nport 8089\\nuser root\\nproxyjump none\\nproxycommand none\\n';; *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const updated = yield* installSshPublicKey(
          {
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: true,
            alias: "dev-workspace",
          },
          { homeDir },
        );
        assert.equal(updated.configAlias, "dev-workspace");
        assert.isUndefined(updated.configWarningCode);
        const hosts = yield* listManagedSshConfigHosts({ homeDir });
        assert.equal(hosts.filter((entry) => entry.alias === "dev-workspace").length, 1);

        const conflictHome = yield* fs.makeTempDirectoryScoped();
        const conflictSshDir = path.join(conflictHome, ".ssh");
        yield* fs.makeDirectory(conflictSshDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(conflictSshDir, "id_ed25519"),
          "private-key-placeholder",
        );
        yield* fs.writeFileString(
          path.join(conflictSshDir, "id_ed25519.pub"),
          `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
        );
        yield* upsertSshConfigHost(
          { alias: "dev-workspace", host: "192.0.2.99", port: 8089, username: "root" },
          { homeDir: conflictHome },
        );
        const conflictRaw = yield* fs.readFileString(path.join(conflictSshDir, "config"));
        const conflict = yield* installSshPublicKey(
          {
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: true,
            alias: "dev-workspace",
          },
          { homeDir: conflictHome },
        );
        assert.equal(conflict.configAlias, null);
        assert.equal(conflict.configWarningCode, "alias-conflict");
        assert.isString(conflict.configWarning);
        assert.equal(yield* fs.readFileString(path.join(conflictSshDir, "config")), conflictRaw);
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports @cert-authority trusted hosts without appending a bare key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const caLine = `@cert-authority 192.0.2.60 ssh-ed25519 ${FIXTURE_KEY_A} ca@example.test`;
      yield* fs.writeFileString(knownHostsPath, `${caLine}\n`);
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.60\\nport 22\\nuser alice\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '192.0.2.60 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "192.0.2.60", port: 22 }, { homeDir });
        assert.equal(probed.hostKeyStatus, "ca-trusted");
        const failure = yield* trustSshHostKey(
          {
            host: "192.0.2.60",
            port: 22,
            replace: false,
            expectedFingerprints: [FINGERPRINT_KEY_B],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "@cert-authority");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), `${caLine}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a newly generated key that fails validation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const fakeKeygen = path.join(binDir, "ssh-keygen");
      yield* fs.writeFileString(
        fakeKeygen,
        `#!/bin/sh\nif [ "$1" = "-t" ]; then\n  KEY_PATH=""\n  for ARG in "$@"; do KEY_PATH="$ARG"; done\n  printf 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ== weak@test\\n' > "$KEY_PATH.pub"\n  printf 'generated-private-key\\n' > "$KEY_PATH"\n  exit 0\nfi\nif [ "$1" = "-lf" ]; then cat >/dev/null; printf '1024 SHA256:weak [x] (RSA)\\n'; exit 0; fi\nexit 1\n`,
      );
      yield* fs.chmod(fakeKeygen, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* installSshPublicKey(
          {
            host: "192.0.2.10",
            port: 8089,
            username: "root",
            password: Redacted.make("secret"),
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "2048");
        assert.include(failure.message, "t3_ssh_error:weak_key_rejected");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-reads the lock-bound target and snapshot after writing the backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      const backupPath = path.join(sshDir, "config.t3.bak");
      const original = "Host original\n  HostName 192.0.2.10\n";
      yield* fs.writeFileString(configPath, original);
      const expectedResolvedPath = yield* fs.realPath(configPath);
      const backupFailure = yield* writeFileAtomic(configPath, "Host next\n", 0o600, {
        expectedResolvedPath,
        initialSnapshot: { existed: true, raw: original },
        backupPath,
        afterBackup: () => NodeFS.writeFileSync(configPath, "external-change\n"),
      }).pipe(Effect.flip);
      assert.include(backupFailure.message, "t3_ssh_error:file_changed");
      assert.equal(yield* fs.readFileString(configPath), "external-change\n");
      assert.equal(yield* fs.readFileString(backupPath), original);
      const entries = yield* fs.readDirectory(sshDir);
      assert.isFalse(entries.some((entry) => entry.startsWith(".config.")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to write backups through pre-existing symbolic links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      const configBackupPath = path.join(sshDir, "config.t3.bak");
      const externalConfig = path.join(homeDir, "outside-config.txt");
      const originalConfig = "Host original\n  HostName 192.0.2.10\n";
      yield* fs.writeFileString(configPath, originalConfig);
      yield* fs.writeFileString(externalConfig, "outside config content\n");
      yield* fs.symlink(externalConfig, configBackupPath);
      const configFailure = yield* writeFileAtomic(configPath, "Host next\n", 0o600, {
        expectedResolvedPath: yield* fs.realPath(configPath),
        initialSnapshot: { existed: true, raw: originalConfig },
        backupPath: configBackupPath,
      }).pipe(Effect.flip);
      assert.include(configFailure.message, "symbolic link");
      assert.equal(yield* fs.readFileString(configPath), originalConfig);
      assert.equal(yield* fs.readFileString(externalConfig), "outside config content\n");
      assert.equal(yield* fs.readLink(configBackupPath), externalConfig);

      const knownHostsPath = path.join(sshDir, "known_hosts");
      const knownHostsBackupPath = path.join(sshDir, "known_hosts.t3.bak");
      const externalKnownHosts = path.join(homeDir, "outside-known-hosts.txt");
      const originalKnownHosts = `[192.0.2.31]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`;
      yield* fs.writeFileString(knownHostsPath, originalKnownHosts);
      yield* fs.writeFileString(externalKnownHosts, "outside known hosts content\n");
      yield* fs.symlink(externalKnownHosts, knownHostsBackupPath);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.30]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const knownHostsFailure = yield* trustSshHostKey(
          {
            host: "192.0.2.30",
            port: 8089,
            replace: false,
            expectedFingerprints: [FINGERPRINT_KEY_B],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(knownHostsFailure.message, "symbolic link");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), originalKnownHosts);
      assert.equal(yield* fs.readFileString(externalKnownHosts), "outside known hosts content\n");
      assert.equal(yield* fs.readLink(knownHostsBackupPath), externalKnownHosts);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to rename through a symlink switched to another identical file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const fileA = path.join(homeDir, "config-a");
      const fileB = path.join(homeDir, "config-b");
      const linkPath = path.join(sshDir, "config");
      const original = "Host original\n";
      yield* fs.writeFileString(fileA, original);
      yield* fs.writeFileString(fileB, original);
      yield* fs.symlink(fileA, linkPath);
      const expectedResolvedPath = yield* fs.realPath(fileA);
      const failure = yield* writeFileAtomic(linkPath, "Host next\n", 0o600, {
        expectedResolvedPath,
        initialSnapshot: { existed: true, raw: original },
        afterBackup: () => {
          NodeFS.unlinkSync(linkPath);
          NodeFS.symlinkSync(fileB, linkPath);
        },
      }).pipe(Effect.flip);
      assert.include(failure.message, "t3_ssh_error:file_changed");
      assert.equal(yield* fs.readFileString(fileA), original);
      assert.equal(yield* fs.readFileString(fileB), original);
      assert.equal(yield* fs.readLink(linkPath), fileB);
      const entries = yield* fs.readDirectory(sshDir);
      assert.isFalse(entries.some((entry) => entry.startsWith(".config.")));
      const homeEntries = yield* fs.readDirectory(homeDir);
      assert.isFalse(homeEntries.some((entry) => entry.startsWith(".config-a.")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects updating a managed block whose endpoint differs for the same alias concurrently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const sshDir = path.join(homeDir, ".ssh");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        yield* fs.writeFileString(path.join(sshDir, "id_ed25519"), "placeholder");
        yield* fs.writeFileString(
          path.join(sshDir, "id_ed25519.pub"),
          `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
        );
        const binDir = path.join(homeDir, "bin");
        yield* fs.makeDirectory(binDir, { recursive: true });
        const fakeSsh = path.join(binDir, "ssh");
        yield* fs.writeFileString(
          fakeSsh,
          `#!/bin/sh\ncase "$*" in\n  *" true"*) exit 0;;\n  *-G*)\n    F=""\n    PREV=""\n    for ARG in "$@"; do\n      if [ "$PREV" = "-F" ]; then F="$ARG"; fi\n      PREV="$ARG"\n    done\n    case "$*" in\n      *"root@192.0.2.20"*) HOST=192.0.2.20;;\n      *"root@192.0.2.10"*) HOST=192.0.2.10;;\n      *)\n        HOST=192.0.2.10\n        if [ -n "$F" ] && [ -f "$F" ]; then\n          H=$(awk 'tolower($1)=="hostname"{print $2; exit}' "$F")\n          if [ -n "$H" ]; then HOST="$H"; fi\n        fi\n        ;;\n    esac\n    printf 'hostname %s\\nport 8089\\nuser root\\nproxyjump none\\nproxycommand none\\n' "$HOST";;\n  *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;;\nesac\n`,
        );
        yield* fs.chmod(fakeSsh, 0o755);
        const originalPath = readPathEnv();
        writePathEnv(`${binDir}:${originalPath ?? ""}`);
        let installed: ReadonlyArray<DesktopSshInstallPublicKeyResult> = [];
        try {
          installed = yield* Effect.all(
            [
              installSshPublicKey(
                {
                  host: "192.0.2.10",
                  port: 8089,
                  username: "root",
                  password: Redacted.make("secret"),
                  writeSshConfig: true,
                  alias: "dev-workspace",
                },
                { homeDir },
              ),
              installSshPublicKey(
                {
                  host: "192.0.2.20",
                  port: 8089,
                  username: "root",
                  password: Redacted.make("secret"),
                  writeSshConfig: true,
                  alias: "dev-workspace",
                },
                { homeDir },
              ),
            ],
            { concurrency: 2 },
          );
        } finally {
          writePathEnv(originalPath);
        }
        const winnerIndex = installed.findIndex(
          (result) =>
            result.configAlias === "dev-workspace" && result.configWarningCode === undefined,
        );
        const loserIndex = installed.findIndex(
          (result) => result.configWarningCode === "alias-conflict",
        );
        assert.isAtLeast(winnerIndex, 0);
        assert.isAtLeast(loserIndex, 0);
        assert.notEqual(winnerIndex, loserIndex);
        const winnerHost = winnerIndex === 0 ? "192.0.2.10" : "192.0.2.20";
        const loserHost = winnerIndex === 0 ? "192.0.2.20" : "192.0.2.10";
        const loser = installed[loserIndex]!;
        assert.equal(loser.configAlias, null);
        assert.isString(loser.configWarning);
        const raw = yield* fs.readFileString(path.join(sshDir, "config"));
        assert.equal(raw.split("# >>> t3-ssh-host: dev-workspace >>>").length - 1, 1);
        assert.include(raw, `HostName ${winnerHost}`);
        assert.notInclude(raw, `HostName ${loserHost}`);
        const hosts = yield* listManagedSshConfigHosts({ homeDir });
        assert.lengthOf(hosts, 1);
        assert.equal(hosts[0]?.hostname, winnerHost);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects duplicate managed directives and invalid ports as malformed blocks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const configPath = path.join(sshDir, "config");
      const cases = [
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  HostName 192.0.2.11\n  Port 8089\n  User root\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port 8089\n  Port 22\n  User root\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port 8089\n  User root\n  User alice\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port 8089\n  User root\n  IdentityFile ~/.ssh/a\n  IdentityFile ~/.ssh/b\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port abc\n  User root\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port 0\n  User root\n# <<< t3-ssh-host: alpha <<<\n",
        "# >>> t3-ssh-host: alpha >>>\nHost alpha\n  HostName 192.0.2.10\n  Port 65536\n  User root\n# <<< t3-ssh-host: alpha <<<\n",
      ];
      for (const raw of cases) {
        yield* fs.writeFileString(configPath, raw);
        const failure = yield* listManagedSshConfigHosts({ homeDir }).pipe(Effect.flip);
        assert.include(failure.message, "t3_ssh_error:config_parse_failed", raw);
        assert.equal(yield* fs.readFileString(configPath), raw);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to auto-replace a host key matched by a wildcard known_hosts record", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const original = `*.example.test ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`;
      yield* fs.writeFileString(knownHostsPath, original);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' 'foo.example.test ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const failure = yield* trustSshHostKey(
          {
            host: "foo.example.test",
            port: 22,
            replace: true,
            expectedFingerprints: [FINGERPRINT_KEY_B],
            expectedExistingFingerprints: [FINGERPRINT_KEY_A],
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(failure.message, "t3_ssh_error:wildcard_host_key");
      } finally {
        writePathEnv(originalPath);
      }
      assert.equal(yield* fs.readFileString(knownHostsPath), original);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aborts on mixed valid and malformed known_hosts records for the same host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.44]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        for (const malformed of [
          `[192.0.2.44]:8089 ssh-ed25519`,
          `[192.0.2.44]:8089 ssh-ed25519 not-valid-base64!`,
        ]) {
          const raw = `[192.0.2.44]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n${malformed}\n`;
          yield* fs.writeFileString(knownHostsPath, raw);
          const failure = yield* trustSshHostKey(
            {
              host: "192.0.2.44",
              port: 8089,
              replace: false,
              expectedFingerprints: [FINGERPRINT_KEY_B],
            },
            { homeDir },
          ).pipe(Effect.flip);
          assert.include(failure.message, "malformed");
          assert.equal(yield* fs.readFileString(knownHostsPath), raw);
        }
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the Cloud IDE root default when ssh -G reports only the local default user",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const binDir = path.join(homeDir, "bin");
        yield* fs.makeDirectory(binDir, { recursive: true });
        const systemUsername = NodeOS.userInfo().username;
        const fakeSsh = path.join(binDir, "ssh");
        yield* fs.writeFileString(
          fakeSsh,
          `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.10\\nport 22\\nuser ${systemUsername}\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac\n`,
        );
        yield* fs.chmod(fakeSsh, 0o755);
        const fakeKeyscan = path.join(binDir, "ssh-keyscan");
        yield* fs.writeFileString(
          fakeKeyscan,
          `#!/bin/sh\nprintf '%s\\n' '192.0.2.10 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
        );
        yield* fs.chmod(fakeKeyscan, 0o755);
        const originalPath = readPathEnv();
        writePathEnv(`${binDir}:${originalPath ?? ""}`);
        try {
          const inspection = yield* inspectSshConfigAlias("192.0.2.10", { homeDir, configRaw: "" });
          assert.isTrue(inspection.ok);
          assert.isFalse(inspection.userExplicit);
          assert.equal(inspection.target.username, systemUsername);
          const probed = yield* probeSshTarget({ host: "192.0.2.10" }, { homeDir });
          assert.equal(probed.kind, "cloud-ide");
          assert.equal(probed.port, 8089);
          assert.equal(probed.suggestedUsername, "root");
        } finally {
          writePathEnv(originalPath);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("evaluates Match user and Included Port 22 when resolving SSH config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      const sshDir = path.join(homeDir, ".ssh");
      const includeDir = path.join(sshDir, "config.d");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(includeDir, { recursive: true });
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in\n  *-G*)\n    case "$*" in\n      *"root@devbox"*) printf 'hostname 192.0.2.10\\nport 22\\nuser root\\nproxyjump none\\nproxycommand none\\n';;\n      *"alice@devbox"*) printf 'hostname 192.0.2.10\\nport 22\\nuser alice\\nproxyjump none\\nproxycommand none\\n';;\n      *) printf 'hostname 192.0.2.10\\nport 22\\nuser alice\\nproxyjump none\\nproxycommand none\\n';;\n    esac;;\n  *) exit 1;;\nesac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const keyscanLog = path.join(homeDir, "keyscan.log");
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${keyscanLog}'\nprintf '%s\\n' '192.0.2.10 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Include config.d/*.conf\nMatch user root\n  User root\n",
      );
      yield* fs.writeFileString(path.join(includeDir, "ports.conf"), "Host devbox\n  Port 22\n");
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const configRaw = yield* fs.readFileString(path.join(sshDir, "config"));
        const plain = yield* inspectSshConfigAlias("devbox", { homeDir, configRaw });
        assert.isTrue(plain.ok);
        assert.isFalse(plain.userExplicit);
        assert.notEqual(plain.target.username, "root");
        const inspection = yield* inspectSshConfigAlias("devbox", {
          homeDir,
          username: "root",
          configRaw,
        });
        assert.isTrue(inspection.ok);
        assert.isTrue(inspection.portExplicit);
        assert.isTrue(inspection.userExplicit);
        const nonMatching = yield* inspectSshConfigAlias("devbox", {
          homeDir,
          username: "alice",
          configRaw: "Match user bob\n  Port 2222\n",
        });
        assert.isFalse(nonMatching.portExplicit);
        const probed = yield* probeSshTarget({ host: "devbox", username: "root" }, { homeDir });
        assert.equal(probed.kind, "standard");
        assert.equal(probed.port, 22);
        assert.equal(probed.suggestedUsername, "root");
        const log = yield* fs.readFileString(keyscanLog);
        assert.include(log, "-p 22");
        assert.notInclude(log, "-p 8089");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Username, "alice"),
    ),
  );

  it.effect("re-evaluates Match user root routing after inferring root on port 8089", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      const sshDir = path.join(homeDir, ".ssh");
      const systemUsername = NodeOS.userInfo().username;
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const sshLog = path.join(homeDir, "ssh.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\nP=""\nPREV=""\nfor ARG in "$@"; do\n  if [ "$PREV" = "-p" ]; then P="$ARG"; fi\n  PREV="$ARG"\ndone\ncase "$*" in\n  *-G*)\n    case "$*" in\n      *"root@devbox"*)\n        if [ -z "$P" ]; then P=22; fi\n        printf 'hostname 192.0.2.20\\nport %s\\nuser root\\nproxyjump bastion\\nproxycommand none\\n' "$P";;\n      *)\n        if [ -z "$P" ]; then P=22; fi\n        printf 'hostname 192.0.2.10\\nport %s\\nuser ${systemUsername}\\nproxyjump none\\nproxycommand none\\n' "$P";;\n    esac;;\n  *) exit 1;;\nesac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' '[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test'\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host devbox\n  HostName 192.0.2.10\nMatch user root\n  HostName 192.0.2.20\n  ProxyJump bastion\n",
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "devbox" }, { homeDir });
        assert.isTrue(probed.usesSshConfigProxy);
        assert.equal(probed.host, "192.0.2.20");
        assert.equal(probed.suggestedUsername, "root");
        assert.equal(probed.sshConfigAlias, "devbox");
        const log = yield* fs.readFileString(sshLog);
        assert.include(log, "root@devbox");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-probes Match user root's configured Port after inferring root on 8089", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const sshLog = path.join(homeDir, "ssh.log");
      const keyscanLog = path.join(homeDir, "keyscan.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\nP=""\nPREV=""\nfor ARG in "$@"; do\n  if [ "$PREV" = "-p" ]; then P="$ARG"; fi\n  PREV="$ARG"\ndone\ncase "$*" in\n  *" true"*) exit 1;;\n  *-G*)\n    case "$*" in\n      *"root@devbox"*)\n        if [ -z "$P" ]; then P=2222; fi\n        printf 'hostname 192.0.2.10\\nport %s\\nuser root\\nproxyjump none\\nproxycommand none\\n' "$P";;\n      *)\n        if [ -z "$P" ]; then P=22; fi\n        printf 'hostname 192.0.2.10\\nport %s\\nuser alice\\nproxyjump none\\nproxycommand none\\n' "$P";;\n    esac;;\n  *) exit 1;;\nesac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(
        fakeKeyscan,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${keyscanLog}'\ncase "$*" in\n  *"-p 8089"*) printf '%s\\n' '[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test';;\n  *"-p 2222"*) printf '%s\\n' '[192.0.2.10]:2222 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test';;\n  *) exit 1;;\nesac\n`,
      );
      yield* fs.chmod(fakeKeyscan, 0o755);
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Host devbox\n  HostName 192.0.2.10\nMatch user root\n  Port 2222\n",
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probed = yield* probeSshTarget({ host: "devbox" }, { homeDir });
        assert.equal(probed.host, "192.0.2.10");
        assert.equal(probed.port, 2222);
        assert.equal(probed.kind, "standard");
        assert.equal(probed.suggestedUsername, "root");
        const keyscan = yield* fs.readFileString(keyscanLog);
        assert.include(keyscan, "-p 2222");
        const sshLines = (yield* fs.readFileString(sshLog)).split("\n");
        const rootResolutionLines = sshLines.filter((line) => line.includes("root@devbox"));
        assert.isTrue(rootResolutionLines.length > 0);
        assert.isFalse(
          rootResolutionLines.some((line) => line.includes("-p 8089")),
          "the root re-check must not override Match user root's configured Port",
        );
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Username, "alice"),
    ),
  );

  it.effect("forbids direct scans and key installs when ssh -G cannot resolve the target", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(path.join(sshDir, "id_ed25519"), "placeholder");
      yield* fs.writeFileString(
        path.join(sshDir, "id_ed25519.pub"),
        `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const keyscanMarker = path.join(homeDir, "keyscan-called");
      const sshLog = path.join(homeDir, "ssh.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\ncase "$*" in *-G*) printf 'bad config\\n' >&2; exit 255;; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(fakeKeyscan, `#!/bin/sh\ntouch '${keyscanMarker}'\nexit 1\n`);
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const probeFailure = yield* probeSshTarget({ host: "devbox", port: 22 }, { homeDir }).pipe(
          Effect.flip,
        );
        assert.include(probeFailure.message, "t3_ssh_error:ssh_config_resolve_failed");
        assert.isFalse(yield* fs.exists(keyscanMarker));
        const installFailure = yield* installSshPublicKey(
          {
            host: "devbox",
            port: 22,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: false,
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(installFailure.message, "t3_ssh_error:ssh_config_resolve_failed");
        const log = yield* fs.readFileString(sshLog);
        assert.notInclude(log, "true");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("still rejects direct key installs for a proxy connection alias", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "bin");
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(path.join(sshDir, "id_ed25519"), "placeholder");
      yield* fs.writeFileString(
        path.join(sshDir, "id_ed25519.pub"),
        `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const sshLog = path.join(homeDir, "ssh.log");
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\ncase "$*" in *" true"*) exit 0;; *-G*) case "$*" in *proxy-alias*) PJJ="bastion";; *) PJJ="none";; esac; printf 'hostname 192.0.2.10\\nport 22\\nuser root\\nproxyjump %s\\nproxycommand none\\n' "$PJJ";; *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const proxyFailure = yield* installSshPublicKey(
          {
            host: "192.0.2.10",
            port: 22,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: false,
            connectionAlias: "proxy-alias",
          },
          { homeDir },
        ).pipe(Effect.flip);
        assert.include(proxyFailure.message, "proxy");
        const direct = yield* installSshPublicKey(
          {
            host: "192.0.2.10",
            port: 22,
            username: "root",
            password: Redacted.make("secret"),
            writeSshConfig: false,
            connectionAlias: "192.0.2.10",
          },
          { homeDir },
        );
        assert.equal(direct.status, "added");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
