import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { ROUTINE_ATTRIBUTE } from "@t3tools/shared/routineSpan";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";
import * as SkillPackages from "./SkillPackages.ts";

const zipTextEncoder = new TextEncoder();

function buildTestZip(entries: ReadonlyArray<{ readonly name: string; readonly content: string }>) {
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = zipTextEncoder.encode(entry.name);
    const data = zipTextEncoder.encode(entry.content);
    const compressed = new Uint8Array(NodeZlib.deflateRawSync(data));
    const crc = NodeZlib.crc32(data) >>> 0;
    const mode = (entry.name.endsWith("/") ? 0o040755 : 0o100644) << 16;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt32LE(mode >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.byteLength + nameBytes.byteLength + compressed.byteLength;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const eocdr = Buffer.alloc(22);
  eocdr.writeUInt32LE(0x06054b50, 0);
  eocdr.writeUInt16LE(entries.length, 8);
  eocdr.writeUInt16LE(entries.length, 10);
  eocdr.writeUInt32LE(centralSize, 12);
  eocdr.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocdr]);
}

function makeExitedHandle(code = 0, stdout = "", stderr = "") {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(zipTextEncoder.encode(stdout)) : Stream.empty,
    stderr: stderr ? Stream.make(zipTextEncoder.encode(stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

it.effect.each(["skills", "mtskills"] as const)(
  "prepares %s with the public or explicit enterprise registry",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${directory}/bin`);
      yield* fs.writeFileString(`${directory}/bin/npm`, "#!/bin/sh\n", { mode: 0o755 });
      const calls: ReadonlyArray<string>[] = [];
      yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        yield* packages.prepare({
          id: kind,
          label: kind,
          kind,
          enabled: true,
          executable: "",
          registry: "https://enterprise.example.test/",
        });
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: `${directory}/bin` }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            calls.push(command.args.map(String));
            expect(command.options.env?.npm_config_registry).toBe(
              "https://enterprise.example.test/",
            );
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }),
        ),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.includes("--registry=https://registry.npmjs.org/")).toBe(kind === "skills");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "installs a custom mtskills package using its supported noninteractive target-directory protocol",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const environment = yield* HostProcess.Environment;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mtskills-protocol-" });
      const script = `${directory}/installer.mjs`;
      // mtskills 9.6 accepts --sync-agents, but does not define the negated option.
      yield* fs.writeFileString(
        script,
        `#!/usr/bin/env -S node --conditions=private-installer
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
if (!process.execArgv.includes("--conditions=private-installer")) process.exit(4);
if (spawnSync("node", ["--version"]).status !== 0) process.exit(3);
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "target-dir": { type: "string" }, yes: { type: "boolean", short: "y" }, id: { type: "string" } } });
if (positionals[0] !== "i" || !values.yes || !values["target-dir"] || realpathSync(dirname(values["target-dir"])) !== realpathSync(process.cwd())) process.exit(2);
const target = join(values["target-dir"], "custom-skill");
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "SKILL.md"), "---\\nname: custom-skill\\ndescription: Custom installer package\\n---\\n");
writeFileSync(join(target, "resource.txt"), "bundled");
`,
      );
      yield* fs.chmod(script, 0o755);
      const staleBin = `${directory}/stale-bin`;
      yield* fs.makeDirectory(staleBin);
      yield* fs.writeFileString(`${staleBin}/node`, "#!/bin/sh\nexit 42\n");
      yield* fs.chmod(`${staleBin}/node`, 0o755);
      const runtime = `${directory}/Electron`;
      yield* fs.symlink(process.execPath, runtime);
      const isolatedEnv = { ...environment, PATH: staleBin };
      const result = yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        return yield* packages.fetch({
          source: {
            id: "custom",
            label: "Internal market",
            kind: "mtskills",
            enabled: true,
            executable: script,
            registry: "",
          },
          locator: "custom-skill",
          skill: "",
          staging: `${directory}/staging`,
        });
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, isolatedEnv),
        Effect.provideService(HostProcess.ExecutablePath, runtime),
      );
      expect(result.name).toBe("custom-skill");
      expect(yield* fs.readFileString(`${result.directory}/resource.txt`)).toBe("bundled");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("ignores runtime cache while still matching legacy digests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-runtime-cache-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/.cache`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: cached\ndescription: Cached skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/resource.txt`, "content");
    yield* fs.writeFileString(`${skill}/.cache/artifact.txt`, "runtime");
    yield* fs.writeFileString(`${skill}/.DS_Store`, "metadata");
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const current = yield* packages.inspect(skill);
      const legacy = yield* packages.inspect(skill, undefined, true);
      expect(current.files.map((file) => file.path).toSorted()).toEqual([
        "SKILL.md",
        "resource.txt",
      ]);
      expect(legacy.files.map((file) => file.path).toSorted()).toEqual([
        ".DS_Store",
        ".cache/artifact.txt",
        "SKILL.md",
        "resource.txt",
      ]);
      expect(current.digest).not.toBe(legacy.digest);
      expect(yield* packages.matchesDigest(current, legacy.digest)).toBe(true);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("fetchAll returns every valid local skill in one pass", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-fetch-all-" });
    const repository = `${directory}/repository`;
    for (const [name, description] of [
      ["alpha", "Alpha skill"],
      ["beta", "Beta skill"],
    ] as const) {
      yield* fs.makeDirectory(`${repository}/${name}`, { recursive: true });
      yield* fs.writeFileString(
        `${repository}/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${description}\n---\n`,
      );
    }
    // Nested template SKILL.md files are not installable skills.
    yield* fs.makeDirectory(`${repository}/templates/nested`, { recursive: true });
    yield* fs.writeFileString(`${repository}/templates/nested/SKILL.md`, "# Template\n");
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const source = {
        id: "local",
        label: "Local",
        kind: "local" as const,
        enabled: true,
        executable: "",
        registry: "",
      };
      const result = yield* packages.fetchAll({
        source,
        locator: repository,
        staging: `${directory}/staging`,
      });
      const root = yield* fs.realPath(repository);
      expect(result.root).toBe(root);
      expect(result.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
        "alpha",
        "beta",
      ]);
      expect(result.candidates.map((candidate) => candidate.directory).toSorted()).toEqual([
        `${root}/alpha`,
        `${root}/beta`,
      ]);

      const filtered = yield* packages.fetchAll({
        source,
        locator: repository,
        skill: "beta",
        staging: `${directory}/staging-filtered`,
      });
      expect(filtered.candidates.map((candidate) => candidate.name)).toEqual(["beta"]);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("fetchAll discovers multiple skills from one installer download", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fetch-all-installer-" });
    const script = `${directory}/installer.mjs`;
    yield* fs.writeFileString(
      script,
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = join(process.cwd(), ".agents", "skills");
for (const [name, description] of [["alpha", "Alpha skill"], ["beta", "Beta skill"]]) {
  const target = join(root, name);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "---\\nname: " + name + "\\ndescription: " + description + "\\n---\\n");
}
const template = join(root, "template");
mkdirSync(template, { recursive: true });
writeFileSync(join(template, "SKILL.md"), "# Template\\n");
`,
    );
    yield* fs.chmod(script, 0o755);
    const staging = `${directory}/staging`;
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const result = yield* packages.fetchAll({
        source: {
          id: "custom",
          label: "Custom",
          kind: "skills",
          enabled: true,
          executable: script,
          registry: "",
        },
        locator: "owner/repo",
        staging,
      });
      expect(result.root).toBe(yield* fs.realPath(`${staging}/.agents/skills`));
      expect(result.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
        "alpha",
        "beta",
      ]);
      for (const candidate of result.candidates) {
        const inspected = yield* packages.inspect(candidate.directory);
        expect(inspected.name).toBe(candidate.name);
        expect(inspected.description).toBe(candidate.description);
        expect(inspected.files.map((file) => file.path)).toContain("SKILL.md");
      }
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("preserves installer diagnostics without credentials or terminal escapes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-failure-" });
    const script = `${directory}/installer.mjs`;
    yield* fs.writeFileString(
      script,
      `#!/usr/bin/env node
console.error("\\u001b[31mERR_UNKNOWN_BUILTIN_MODULE: node:stream/promises\\u001b[0m");
console.error("https://user:password@example.com/repo?token=private Bearer private-token");
console.log("x".repeat(10000));
process.exit(1);
`,
    );
    yield* fs.chmod(script, 0o755);
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.diagnose({
        id: "custom",
        label: "Custom",
        kind: "skills",
        enabled: true,
        executable: script,
        registry: "",
      });
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("SkillManagerError");
      if (result.failure._tag !== "SkillManagerError") return;
      expect(result.failure.diagnostics).toContain(
        "ERR_UNKNOWN_BUILTIN_MODULE: node:stream/promises",
      );
      expect(result.failure.diagnostics).toContain("exit code 1");
      expect(result.failure.diagnostics).not.toMatch(/password|private|\u001b/);
      expect(result.failure.diagnostics!.length).toBeLessThanOrEqual(4100);
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("validates relative skill paths and pages text files by line", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-path-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/references`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: paged\ndescription: Paged skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/references/lines.txt`, "a\nb\nc\nd\n");
    yield* fs.writeFileString(`${directory}/outside.txt`, "outside");
    yield* fs.symlink(`${directory}/outside.txt`, `${skill}/references/escape.txt`);

    for (const path of [
      "",
      "/absolute.txt",
      "trailing/",
      "dir\\file.txt",
      "colon:name.txt",
      "nul\u0000name.txt",
      ".",
      "..",
      "./relative.txt",
      "empty//segment.txt",
    ])
      expect(SkillPackages.validateRelativeSkillPath(path), path).not.toBeNull();
    expect(SkillPackages.validateRelativeSkillPath("references/lines.txt")).toBeNull();
    expect(SkillPackages.validateRelativeSkillPath(".gitignore")).toBeNull();
    for (const path of [
      ".t3-release.json",
      ".T3-RELEASE.JSON",
      ".git/config",
      ".GIT/config",
      "node_modules/pkg/index.js",
      "NODE_MODULES/pkg/index.js",
      ".cache/artifact",
      ".CACHE/artifact",
      ".DS_Store",
      ".ds_store",
      ".DS_STORE",
      "references/__pycache__/module.pyc",
      "references/__PYCACHE__/module.PYC",
    ])
      expect(
        SkillPackages.validateRelativeSkillPath(path, { forbidReserved: true }),
        path,
      ).not.toBeNull();

    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      expect(yield* packages.readFileText(skill, "references/lines.txt")).toEqual({
        text: "a\nb\nc\nd\n",
        truncated: false,
      });
      expect(
        yield* packages.readFileText(skill, "references/lines.txt", {
          startLine: 2,
          maxLines: 2,
        }),
      ).toEqual({ text: "b\nc\n", truncated: true });
      expect(yield* packages.readFileText(skill, "references/lines.txt", { startLine: 4 })).toEqual(
        { text: "d\n", truncated: false },
      );

      const missing = yield* packages
        .readFileText(skill, "references/missing.txt")
        .pipe(Effect.result);
      expect(missing._tag).toBe("Failure");
      if (missing._tag === "Failure") expect(missing.failure.reason).toBe("not-found");
      const escaped = yield* packages
        .readFileText(skill, "references/escape.txt")
        .pipe(Effect.result);
      expect(escaped._tag).toBe("Failure");
      if (escaped._tag === "Failure") expect(escaped.failure.reason).toBe("invalid-package");
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("pages text files larger than the one-shot limit by line", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-paged-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/references`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: paged\ndescription: Paged skill\n---\n",
    );
    // 9000 lines of 32 bytes: over the one-shot limit but well under the paging ceiling.
    const line = (index: number) => `${String(index).padStart(4, "0")}${"z".repeat(27)}\n`;
    const content = Array.from({ length: 9000 }, (_, index) => line(index)).join("");
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(
      SkillPackages.MAX_SKILL_TEXT_FILE_BYTES,
    );
    yield* fs.writeFileString(`${skill}/references/long.txt`, content);

    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const read = (options?: { readonly startLine?: number; readonly maxLines?: number }) =>
        packages.readFileText(skill, "references/long.txt", options);
      expect(yield* read()).toEqual({ text: "", truncated: true });
      expect(yield* read({ startLine: 1, maxLines: 5 })).toEqual({
        text: Array.from({ length: 5 }, (_, index) => line(index)).join(""),
        truncated: true,
      });
      expect(yield* read({ startLine: 8999, maxLines: 2 })).toEqual({
        text: line(8998) + line(8999),
        truncated: false,
      });
      // The byte cap truncates on a line boundary instead of cutting a line in half.
      const capped = yield* read({ startLine: 1, maxLines: 9000 });
      expect(new TextEncoder().encode(capped.text).length).toBe(256 * 1024);
      expect(capped.text.endsWith("\n")).toBe(true);
      expect(capped.truncated).toBe(true);

      // A single line wider than the chunk limit still returns a valid UTF-8 prefix.
      const wideLine = "é".repeat(SkillPackages.MAX_SKILL_TEXT_FILE_BYTES);
      yield* fs.writeFileString(`${skill}/references/wide.txt`, wideLine);
      const wide = yield* packages.readFileText(skill, "references/wide.txt", {
        startLine: 1,
        maxLines: 1,
      });
      const wideBytes = new TextEncoder().encode(wide.text);
      expect(wide.text.length).toBeGreaterThan(0);
      expect(wideBytes.length).toBeLessThanOrEqual(SkillPackages.MAX_SKILL_TEXT_FILE_BYTES);
      expect(new TextDecoder("utf-8", { fatal: true }).decode(wideBytes)).toBe(wide.text);
      expect(wide.truncated).toBe(true);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("emits a single SkillPackages.discover span across nested directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-discover-span-" });
    const repository = `${directory}/repository`;
    yield* fs.makeDirectory(`${repository}/nested/group/alpha`, { recursive: true });
    yield* fs.makeDirectory(`${repository}/nested/empty/deep`, { recursive: true });
    yield* fs.writeFileString(
      `${repository}/nested/group/alpha/SKILL.md`,
      "---\nname: alpha\ndescription: Nested skill\n---\n",
    );
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.fetchAll({
        source: {
          id: "local",
          label: "Local",
          kind: "local",
          enabled: true,
          executable: "",
          registry: "",
        },
        locator: repository,
        staging: `${directory}/staging`,
      });
    }).pipe(
      Effect.withTracer(tracer),
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
    expect(result.candidates.map((candidate) => candidate.name)).toEqual(["alpha"]);
    const discoverSpans = spans.filter((span) => span.name === "SkillPackages.discover");
    expect(discoverSpans).toHaveLength(1);
    expect(discoverSpans[0]?.status._tag).toBe("Ended");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("emits a single SkillPackages.copy span across nested directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-copy-span-" });
    const skill = `${directory}/skill`;
    const destination = `${directory}/destination`;
    yield* fs.makeDirectory(`${skill}/references/nested/deep`, { recursive: true });
    yield* fs.makeDirectory(`${skill}/scripts/helpers`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: nested-copy\ndescription: Nested copy skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/references/nested/deep/guide.md`, "# Guide\n");
    yield* fs.writeFileString(`${skill}/scripts/helpers/run.sh`, "#!/bin/sh\necho ok\n");
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.inspect(skill, destination);
    }).pipe(
      Effect.withTracer(tracer),
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
    expect(result.files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "references/nested/deep/guide.md",
      "scripts/helpers/run.sh",
    ]);
    const copySpans = spans.filter((span) => span.name === "SkillPackages.copy");
    expect(copySpans).toHaveLength(1);
    expect(copySpans[0]?.status._tag).toBe("Ended");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("marks SkillPackages.metadata as a routine span", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-metadata-span-" });
    yield* fs.writeFileString(
      `${directory}/SKILL.md`,
      "---\nname: metadata-skill\ndescription: Metadata skill\n---\n",
    );
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const metadata = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.metadata(directory);
    }).pipe(
      Effect.withTracer(tracer),
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
    expect(metadata).toEqual({ name: "metadata-skill", description: "Metadata skill" });
    const metadataSpans = spans.filter((span) => span.name === "SkillPackages.metadata");
    expect(metadataSpans).toHaveLength(1);
    expect(metadataSpans[0]?.attributes.get(ROUTINE_ATTRIBUTE)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "fetches and diagnoses skillhub packages over bounded HTTP with cross-host redirect credential stripping",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skillhub-pkg-" });
      const zip = buildTestZip([
        {
          name: "weather-pro/SKILL.md",
          content:
            "---\nname: weather-pro\ndescription: SkillHub weather skill\nversion: 1.2.0\n---\n",
        },
        { name: "weather-pro/references/api.md", content: "# Weather API\n" },
      ]);
      const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> =
        [];
      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input, init) => {
        const url = String(input);
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        requests.push({ url, headers });
        if (url === "https://api.skillhub.cn/api/skills?pageSize=1") {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.skillhub.cn/api/v1/download?slug=weather-pro&version=1.2.0") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn.skillhub.example/packages/weather-pro-1.2.0.zip" },
          });
        }
        if (url === "https://cdn.skillhub.example/packages/weather-pro-1.2.0.zip") {
          return new Response(zip, { status: 200, headers: { "content-type": "application/zip" } });
        }
        return new Response("not found", { status: 404 });
      };

      const forbidSpawn = ChildProcessSpawner.make(() =>
        Effect.die("skillhub must not invoke npx, mtskills, or git"),
      );
      const source = {
        id: "skillhub",
        label: "Tencent SkillHub",
        kind: "skillhub" as const,
        enabled: true,
        executable: "",
        registry: "",
      };

      const pkg = yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        yield* packages.diagnose(source);
        return yield* packages.fetch({
          source,
          locator: "weather-pro@1.2.0",
          skill: "weather-pro",
          staging: `${directory}/staging`,
        });
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, { SKILLHUB_API_KEY: "sh-secret-token" }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, forbidSpawn),
        Effect.provideService(SkillMarketplaceArchive.MarketplaceHttpClient, { fetch: mockFetch }),
      );

      expect(pkg.name).toBe("weather-pro");
      expect(pkg.version).toBe("1.2.0");
      expect(pkg.files.map((file) => file.path).toSorted()).toEqual([
        "SKILL.md",
        "references/api.md",
      ]);
      expect(requests.map((req) => req.url)).toEqual([
        "https://api.skillhub.cn/api/skills?pageSize=1",
        "https://api.skillhub.cn/api/v1/download?slug=weather-pro&version=1.2.0",
        "https://cdn.skillhub.example/packages/weather-pro-1.2.0.zip",
      ]);
      expect(requests[0]?.headers["x-api-key"]).toBe("sh-secret-token");
      expect(requests[1]?.headers["x-api-key"]).toBe("sh-secret-token");
      expect(requests[2]?.headers["x-api-key"]).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("fetches and diagnoses clawhub packages with owner/slug resolution and bearer auth", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clawhub-pkg-" });
    const zip = buildTestZip([
      {
        name: "SKILL.md",
        content: "---\nname: claw-helper\ndescription: ClawHub helper skill\n---\n",
      },
      { name: "references/notes.md", content: "notes\n" },
    ]);
    const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
    const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      requests.push({ url, headers });
      if (url === "https://clawhub.ai/api/v1/skills?limit=1") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "https://clawhub.ai/api/v1/download?slug=claw-helper&version=2.0.0") {
        return new Response(zip, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const forbidSpawn = ChildProcessSpawner.make(() =>
      Effect.die("clawhub must not invoke npx, mtskills, or git"),
    );
    const source = {
      id: "clawhub",
      label: "ClawHub",
      kind: "clawhub" as const,
      enabled: true,
      executable: "",
      registry: "",
    };

    const pkg = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      yield* packages.diagnose(source);
      return yield* packages.fetch({
        source,
        locator: "openclaw/claw-helper@2.0.0",
        skill: "claw-helper",
        staging: `${directory}/staging`,
      });
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
      Effect.provideService(HostProcess.Environment, { CLAWHUB_TOKEN: "claw-bearer-secret" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, forbidSpawn),
      Effect.provideService(SkillMarketplaceArchive.MarketplaceHttpClient, { fetch: mockFetch }),
    );

    expect(pkg.name).toBe("claw-helper");
    expect(pkg.files.map((file) => file.path).toSorted()).toEqual([
      "SKILL.md",
      "references/notes.md",
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.headers.authorization).toBe("Bearer claw-bearer-secret");
    expect(requests[1]?.headers.authorization).toBe("Bearer claw-bearer-secret");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("fetches, fetchAlls, and diagnoses git sources with safe shallow clone flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-pkg-" });
    const invocations: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly gitPrompt: string | undefined;
    }> = [];

    const mockGitSpawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
      expect(command.command).not.toMatch(/npx|mtskills/i);
      const args = command.args.map(String);
      invocations.push({
        command: command.command,
        args,
        gitPrompt:
          command.options.env?.GIT_TERMINAL_PROMPT === undefined
            ? undefined
            : String(command.options.env.GIT_TERMINAL_PROMPT),
      });
      if (args.includes("--version")) {
        return Effect.succeed(makeExitedHandle(0, "git version 2.45.0\n"));
      }
      const dest = args.at(-1)!;
      return Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(dest, "skills", "alpha"), { recursive: true });
        yield* fs.makeDirectory(path.join(dest, "skills", "beta"), { recursive: true });
        yield* fs.writeFileString(
          path.join(dest, "skills", "alpha", "SKILL.md"),
          "---\nname: alpha\ndescription: Alpha from git\n---\n",
        );
        yield* fs.writeFileString(
          path.join(dest, "skills", "beta", "SKILL.md"),
          "---\nname: beta\ndescription: Beta from git\n---\n",
        );
        return makeExitedHandle(0);
      });
    });

    const source = {
      id: "team-git",
      label: "Team Git",
      kind: "git" as const,
      enabled: true,
      executable: "",
      registry: "",
    };

    const { fetched, all } = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      yield* packages.diagnose(source);
      const fetched = yield* packages.fetch({
        source,
        locator: "https://github.com/org/team-skills.git#v2.1.0",
        skill: "beta",
        staging: `${directory}/staging-single`,
      });
      const all = yield* packages.fetchAll({
        source,
        locator: "https://github.com/org/team-skills.git#v2.1.0",
        staging: `${directory}/staging-all`,
      });
      return { fetched, all };
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockGitSpawner),
    );

    expect(fetched.name).toBe("beta");
    expect(all.candidates.map((candidate) => candidate.name).toSorted()).toEqual(["alpha", "beta"]);
    expect(invocations).toHaveLength(3);
    expect(invocations[0]?.args).toEqual(["--version"]);
    expect(invocations[1]?.gitPrompt).toBe("0");
    expect(invocations[1]?.args.slice(0, -1)).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.ext.allow=never",
      "clone",
      "--depth",
      "1",
      "--no-recurse-submodules",
      "--single-branch",
      "--branch",
      "v2.1.0",
      "--",
      "https://github.com/org/team-skills.git",
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "fetches, fetchAlls, and diagnoses marketplace.json sources pointing to ZIP, GitHub, and relative git plugins",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-marketplace-pkg-" });
      const zipBytes = buildTestZip([
        {
          name: "zip-pack/SKILL.md",
          content: "---\nname: zip-pack\ndescription: Marketplace ZIP skill\n---\n",
        },
      ]);
      const manifestUrl = "https://market.example.test/.claude-plugin/marketplace.json";
      const manifestJson = {
        name: "example-market",
        plugins: [
          {
            name: "zip-pack",
            description: "ZIP entry",
            source: { source: "url", url: "https://cdn.example.test/zip-pack.zip" },
          },
          {
            name: "gh-pack",
            description: "GitHub entry",
            source: {
              source: "github",
              repo: "acme/skills",
              ref: "main",
              path: "./skills/gh-pack",
            },
          },
        ],
      };

      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(JSON.stringify(manifestJson), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://cdn.example.test/zip-pack.zip") {
          return new Response(zipBytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const spawnedCommands: Array<ReadonlyArray<string>> = [];
      const mockGitSpawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
        expect(command.command).not.toMatch(/npx|mtskills/i);
        const args = command.args.map(String);
        spawnedCommands.push(args);
        const urlArg = args.at(-2)!;
        const dest = args.at(-1)!;
        return Effect.gen(function* () {
          if (urlArg === "https://github.com/acme/skills.git") {
            yield* fs.makeDirectory(path.join(dest, "skills", "gh-pack"), { recursive: true });
            yield* fs.writeFileString(
              path.join(dest, "skills", "gh-pack", "SKILL.md"),
              "---\nname: gh-pack\ndescription: GitHub marketplace skill\n---\n",
            );
          } else if (urlArg === "https://git.example.test/team/marketplace.git") {
            yield* fs.makeDirectory(path.join(dest, ".claude-plugin"), { recursive: true });
            yield* fs.makeDirectory(path.join(dest, "plugins", "team-review"), { recursive: true });
            yield* fs.writeFileString(
              path.join(dest, ".claude-plugin", "marketplace.json"),
              JSON.stringify({
                name: "team-market",
                plugins: [{ name: "team-review", source: "./plugins/team-review" }],
              }),
            );
            yield* fs.writeFileString(
              path.join(dest, "plugins", "team-review", "SKILL.md"),
              "---\nname: team-review\ndescription: Relative git plugin\n---\n",
            );
          }
          return makeExitedHandle(0);
        });
      });

      const jsonSource = {
        id: "json-market",
        label: "JSON Market",
        kind: "marketplace" as const,
        enabled: true,
        executable: "",
        registry: manifestUrl,
      };

      const { zipPkg, ghPkg, allManifest, gitRelativePkg } = yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        yield* packages.diagnose(jsonSource);
        const zipPkg = yield* packages.fetch({
          source: jsonSource,
          locator: manifestUrl,
          skill: "zip-pack",
          staging: `${directory}/staging-zip`,
        });
        const ghPkg = yield* packages.fetch({
          source: jsonSource,
          locator: manifestUrl,
          skill: "gh-pack",
          staging: `${directory}/staging-gh`,
        });
        const allManifest = yield* packages.fetchAll({
          source: jsonSource,
          locator: manifestUrl,
          staging: `${directory}/staging-all`,
        });
        const gitRelativePkg = yield* packages.fetch({
          source: {
            id: "git-market",
            label: "Git Market",
            kind: "marketplace",
            enabled: true,
            executable: "",
            registry: "",
          },
          locator: "https://git.example.test/team/marketplace.git",
          skill: "team-review",
          staging: `${directory}/staging-git-rel`,
        });
        return { zipPkg, ghPkg, allManifest, gitRelativePkg };
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockGitSpawner),
        Effect.provideService(SkillMarketplaceArchive.MarketplaceHttpClient, { fetch: mockFetch }),
      );

      expect(zipPkg.name).toBe("zip-pack");
      expect(ghPkg.name).toBe("gh-pack");
      expect(allManifest.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
        "gh-pack",
        "zip-pack",
      ]);
      expect(gitRelativePkg.name).toBe("team-review");
      expect(spawnedCommands.every((args) => args.includes("clone"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "enforces marketplace HTTPS policy, precise multi-entry scanning, git registry locator resolution, and ref/registry validation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-marketplace-hardening-" });

      const zipBytes = buildTestZip([
        {
          name: "loopback-zip/SKILL.md",
          content: "---\nname: loopback-zip\ndescription: Loopback ZIP skill\n---\n",
        },
      ]);
      const fetchedUrls: Array<string> = [];
      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url === "https://market.example.test/downgrade.json") {
          return new Response(
            JSON.stringify({
              plugins: [
                {
                  name: "downgrade-zip",
                  source: { source: "url", url: "http://127.0.0.1:8787/loopback.zip" },
                },
                {
                  name: "redirect-downgrade",
                  source: { source: "url", url: "https://cdn.example.test/redirect-to-http.zip" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://cdn.example.test/redirect-to-http.zip") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:8787/loopback.zip" },
          });
        }
        if (url === "http://127.0.0.1:8787/marketplace.json") {
          return new Response(
            JSON.stringify({
              plugins: [
                {
                  name: "loopback-zip",
                  source: { source: "url", url: "http://127.0.0.1:8787/loopback.zip" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "http://127.0.0.1:8787/loopback.zip") {
          return new Response(zipBytes, { status: 200 });
        }
        if (url === "https://market.example.test/monorepo.json") {
          return new Response(
            JSON.stringify({
              plugins: [
                {
                  name: "declared-alpha",
                  source: {
                    source: "github",
                    repo: "acme/monorepo",
                    path: "./skills/declared-alpha",
                  },
                },
                {
                  name: "declared-alpha-duplicate",
                  source: {
                    source: "github",
                    repo: "acme/monorepo",
                    path: "./skills/declared-alpha",
                  },
                },
                {
                  name: "declared-beta",
                  source: {
                    source: "github",
                    repo: "acme/monorepo",
                    path: "./skills/declared-beta",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const mockGitSpawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
        const args = command.args.map(String);
        spawnedArgs.push(args);
        if (args.includes("--version")) {
          return Effect.succeed(makeExitedHandle(0, "git version 2.45.0\n"));
        }
        const urlArg = args.at(-2)!;
        const dest = args.at(-1)!;
        return Effect.gen(function* () {
          if (urlArg === "https://github.com/acme/monorepo.git") {
            for (const [subpath, name] of [
              ["skills/declared-alpha", "declared-alpha"],
              ["skills/declared-beta", "declared-beta"],
              ["skills/undeclared-secret", "undeclared-secret"],
            ] as const) {
              yield* fs.makeDirectory(path.join(dest, subpath), { recursive: true });
              yield* fs.writeFileString(
                path.join(dest, subpath, "SKILL.md"),
                `---\nname: ${name}\ndescription: ${name} skill\n---\n`,
              );
            }
          } else if (urlArg === "https://git.example.test/team/marketplace.git") {
            yield* fs.makeDirectory(path.join(dest, ".claude-plugin"), { recursive: true });
            yield* fs.makeDirectory(path.join(dest, "plugins", "team-review"), { recursive: true });
            yield* fs.makeDirectory(path.join(dest, "plugins", "other-skill"), { recursive: true });
            yield* fs.writeFileString(
              path.join(dest, ".claude-plugin", "marketplace.json"),
              JSON.stringify({
                name: "team-market",
                plugins: [
                  { name: "team-review", source: "./plugins/team-review" },
                  { name: "other-skill", source: "./plugins/other-skill" },
                ],
              }),
            );
            yield* fs.writeFileString(
              path.join(dest, "plugins", "team-review", "SKILL.md"),
              "---\nname: team-review\ndescription: Team review skill\n---\n",
            );
            yield* fs.writeFileString(
              path.join(dest, "plugins", "other-skill", "SKILL.md"),
              "---\nname: other-skill\ndescription: Other skill\n---\n",
            );
          }
          return makeExitedHandle(0);
        });
      });

      yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;

        // Major 1: remote plaintext HTTP marketplace.json is rejected in both diagnose and fetch.
        const remoteHttpSource = {
          id: "remote-http-market",
          label: "Remote HTTP Market",
          kind: "marketplace" as const,
          enabled: true,
          executable: "",
          registry: "http://market.example.test/.claude-plugin/marketplace.json",
        };
        const remoteDiag = yield* packages.diagnose(remoteHttpSource).pipe(Effect.result);
        expect(remoteDiag._tag).toBe("Failure");
        if (remoteDiag._tag === "Failure") {
          expect(remoteDiag.failure.reason).toBe("invalid-package");
          expect(remoteDiag.failure.operation).toBe("diagnose");
        }
        const remoteFetch = yield* packages
          .fetch({
            source: remoteHttpSource,
            locator: remoteHttpSource.registry,
            skill: "any",
            staging: `${directory}/staging-remote-http`,
          })
          .pipe(Effect.result);
        expect(remoteFetch._tag).toBe("Failure");
        if (remoteFetch._tag === "Failure") {
          expect(remoteFetch.failure.reason).toBe("invalid-package");
        }
        expect(fetchedUrls).not.toContain(remoteHttpSource.registry);

        // Major 1: HTTPS manifest blocks HTTP archive entries (even loopback) and HTTPS -> HTTP redirects.
        const httpsDowngradeSource = {
          id: "https-downgrade-market",
          label: "HTTPS Downgrade Market",
          kind: "marketplace" as const,
          enabled: true,
          executable: "",
          registry: "https://market.example.test/downgrade.json",
        };
        const skippedDowngrade = yield* packages
          .fetch({
            source: httpsDowngradeSource,
            locator: httpsDowngradeSource.registry,
            skill: "downgrade-zip",
            staging: `${directory}/staging-downgrade-direct`,
          })
          .pipe(Effect.result);
        expect(skippedDowngrade._tag).toBe("Failure");
        if (skippedDowngrade._tag === "Failure") {
          expect(skippedDowngrade.failure.reason).toBe("not-found");
        }
        const redirectDowngrade = yield* packages
          .fetch({
            source: httpsDowngradeSource,
            locator: httpsDowngradeSource.registry,
            skill: "redirect-downgrade",
            staging: `${directory}/staging-downgrade-redirect`,
          })
          .pipe(Effect.result);
        expect(redirectDowngrade._tag).toBe("Failure");
        if (redirectDowngrade._tag === "Failure") {
          expect(redirectDowngrade.failure.reason).toBe("invalid-package");
        }
        expect(fetchedUrls).not.toContain("http://127.0.0.1:8787/loopback.zip");

        // Major 1: local loopback HTTP manifest and loopback HTTP ZIP remain allowed for local dev/testing.
        const loopbackSource = {
          id: "loopback-market",
          label: "Loopback Market",
          kind: "marketplace" as const,
          enabled: true,
          executable: "",
          registry: "http://127.0.0.1:8787/marketplace.json",
        };
        yield* packages.diagnose(loopbackSource);
        const loopbackPkg = yield* packages.fetch({
          source: loopbackSource,
          locator: "loopback-zip",
          skill: "",
          staging: `${directory}/staging-loopback`,
        });
        expect(loopbackPkg.name).toBe("loopback-zip");

        // Major 2: multi-entry JSON marketplace fetchAll scans only returned entry subdirectories and deduplicates.
        const monorepoSource = {
          id: "monorepo-market",
          label: "Monorepo Market",
          kind: "marketplace" as const,
          enabled: true,
          executable: "",
          registry: "https://market.example.test/monorepo.json",
        };
        const monorepoAll = yield* packages.fetchAll({
          source: monorepoSource,
          locator: monorepoSource.registry,
          staging: `${directory}/staging-monorepo`,
        });
        expect(monorepoAll.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
          "declared-alpha",
          "declared-beta",
        ]);

        // Major 3: git-hosted marketplace resolves skill from locator when registry is the repo URL and skill is "".
        const gitRegistrySource = {
          id: "git-registry-market",
          label: "Git Registry Market",
          kind: "marketplace" as const,
          enabled: true,
          executable: "",
          registry: "https://git.example.test/team/marketplace.git",
        };
        const gitByLocatorPkg = yield* packages.fetch({
          source: gitRegistrySource,
          locator: "team-review",
          skill: "",
          staging: `${directory}/staging-git-by-locator`,
        });
        expect(gitByLocatorPkg.name).toBe("team-review");

        // Minor 2: explicit blank #ref fails with invalid-package on both git and marketplace sources.
        const spawnsBeforeBlankRef = spawnedArgs.length;
        const blankGitRef = yield* packages
          .fetch({
            source: {
              id: "git-blank",
              label: "Git Blank",
              kind: "git",
              enabled: true,
              executable: "",
              registry: "",
            },
            locator: "https://git.example.test/team/marketplace.git#   ",
            skill: "team-review",
            staging: `${directory}/staging-blank-git-ref`,
          })
          .pipe(Effect.result);
        expect(blankGitRef._tag).toBe("Failure");
        if (blankGitRef._tag === "Failure") {
          expect(blankGitRef.failure.reason).toBe("invalid-package");
        }

        const blankMarketRef = yield* packages
          .fetch({
            source: gitRegistrySource,
            locator: "https://git.example.test/team/marketplace.git#   ",
            skill: "team-review",
            staging: `${directory}/staging-blank-market-ref`,
          })
          .pipe(Effect.result);
        expect(blankMarketRef._tag).toBe("Failure");
        if (blankMarketRef._tag === "Failure") {
          expect(blankMarketRef.failure.reason).toBe("invalid-package");
        }
        expect(spawnedArgs).toHaveLength(spawnsBeforeBlankRef);

        // Minor 3: diagnose validates non-.json marketplace registries and rejects unsafe Git URLs or refs.
        const spawnsBeforeInvalidDiag = spawnedArgs.length;
        for (const badRegistry of [
          "file:///etc/passwd",
          "ext::sh -c id",
          "ssh://-oProxyCommand=id@host/repo.git",
          "https://git.example.test/team/marketplace.git#   ",
          "https://git.example.test/team/marketplace.git#--upload-pack=evil",
          "not-a-valid-registry",
        ]) {
          const invalidDiag = yield* packages
            .diagnose({
              id: "bad-git-market",
              label: "Bad Git Market",
              kind: "marketplace",
              enabled: true,
              executable: "",
              registry: badRegistry,
            })
            .pipe(Effect.result);
          expect(invalidDiag._tag, badRegistry).toBe("Failure");
          if (invalidDiag._tag === "Failure") {
            expect(invalidDiag.failure.operation, badRegistry).toBe("diagnose");
            expect(invalidDiag.failure.reason, badRegistry).toBe("invalid-package");
          }
        }
        expect(spawnedArgs).toHaveLength(spawnsBeforeInvalidDiag);

        // Valid git marketplace registry with ref succeeds diagnose.
        yield* packages.diagnose({
          ...gitRegistrySource,
          registry: "https://git.example.test/team/marketplace.git#main",
        });
        expect(spawnedArgs.at(-1)).toEqual(["--version"]);
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockGitSpawner),
        Effect.provideService(SkillMarketplaceArchive.MarketplaceHttpClient, { fetch: mockFetch }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
