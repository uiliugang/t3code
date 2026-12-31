#!/usr/bin/env node
// Portable CloudIDE T3 Bot Memory adapter (zero mocks: real BotMemoryService + SQLite + local_onnx).

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

function parseArgs(argv) {
  const opts = {
    arm: "t3code-lexical",
    t3Repo: process.env.T3_REPO || process.cwd(),
    corpus: "",
    stateDir: NodePath.join(NodeOS.tmpdir(), `t3-mem-bench-${process.pid}`),
    scaleNoise: 0,
    gateMode: "auto",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--arm" && argv[i + 1]) opts.arm = argv[++i];
    else if (a === "--t3-repo" && argv[i + 1]) opts.t3Repo = argv[++i];
    else if (a === "--corpus" && argv[i + 1]) opts.corpus = argv[++i];
    else if (a === "--state-dir" && argv[i + 1]) opts.stateDir = argv[++i];
    else if (a === "--scale-noise" && argv[i + 1]) opts.scaleNoise = Math.max(0, Number(argv[++i]));
    else if (a === "--gate-mode" && argv[i + 1]) opts.gateMode = argv[++i];
  }
  return opts;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function resolveExportTarget(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    return entry.import || entry.default || entry.node || null;
  }
  return null;
}

function resolveEsmInRepo(t3Repo, specifier) {
  if (
    specifier.startsWith("./") ||
    specifier.startsWith("apps/") ||
    specifier.startsWith("packages/")
  ) {
    return NodePath.resolve(t3Repo, specifier);
  }
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  const subpath = specifier.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
  const exportKey = subpath ? `./${subpath}` : ".";

  const roots = [
    NodePath.join(t3Repo, "apps/server/node_modules", pkgName),
    NodePath.join(t3Repo, "evals/node_modules", pkgName),
    NodePath.join(t3Repo, "node_modules", pkgName),
  ];
  for (const pkgDir of roots) {
    const pkgJsonPath = NodePath.join(pkgDir, "package.json");
    if (!NodeFS.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(NodeFS.readFileSync(pkgJsonPath, "utf8"));
    const exportsField = pkg.exports;
    if (exportsField && typeof exportsField === "object") {
      if (exportKey in exportsField) {
        const target = resolveExportTarget(exportsField[exportKey]);
        if (target) return NodePath.resolve(pkgDir, target);
      }
      for (const [pattern, val] of Object.entries(exportsField)) {
        if (!pattern.includes("*")) continue;
        const [prefix, suffix] = pattern.split("*");
        if (exportKey.startsWith(prefix) && exportKey.endsWith(suffix)) {
          const matched = exportKey.slice(prefix.length, exportKey.length - suffix.length);
          const target = resolveExportTarget(val);
          if (target) return NodePath.resolve(pkgDir, target.replace("*", matched));
        }
      }
    }
    if (!subpath && pkg.main) return NodePath.resolve(pkgDir, pkg.main);
  }
  throw new Error(`Could not resolve ESM specifier '${specifier}' inside ${t3Repo}`);
}

async function importFromRepo(t3Repo, specifier) {
  return import(NodeURL.pathToFileURL(resolveEsmInRepo(t3Repo, specifier)).href);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.corpus || !NodeFS.existsSync(opts.corpus)) {
    throw new Error(`Corpus JSON not found: ${opts.corpus}`);
  }
  const serverPkg = NodePath.join(opts.t3Repo, "apps/server/package.json");
  if (!NodeFS.existsSync(serverPkg)) {
    throw new Error(`Invalid --t3-repo (missing apps/server/package.json): ${opts.t3Repo}`);
  }

  const NodeCrypto = await importFromRepo(opts.t3Repo, "@effect/platform-node/NodeCrypto");
  const NodeServices = await importFromRepo(opts.t3Repo, "@effect/platform-node/NodeServices");
  const Contracts = await importFromRepo(opts.t3Repo, "@t3tools/contracts");
  const DateTime = await importFromRepo(opts.t3Repo, "effect/DateTime");
  const Effect = await importFromRepo(opts.t3Repo, "effect/Effect");
  const Layer = await importFromRepo(opts.t3Repo, "effect/Layer");

  const BotMemoryEmbeddingService = await importFromRepo(
    opts.t3Repo,
    "apps/server/src/assistant/BotMemoryEmbeddingService.ts",
  );
  const BotMemoryService = await importFromRepo(
    opts.t3Repo,
    "apps/server/src/assistant/BotMemoryService.ts",
  );
  const BotMemoryStore = await importFromRepo(
    opts.t3Repo,
    "apps/server/src/assistant/BotMemoryStore.ts",
  );
  const ServerConfig = await importFromRepo(opts.t3Repo, "apps/server/src/config.ts");
  const ServerEnvironment = await importFromRepo(
    opts.t3Repo,
    "apps/server/src/environment/ServerEnvironment.ts",
  );
  const SqlitePersistence = await importFromRepo(
    opts.t3Repo,
    "apps/server/src/persistence/Sqlite.ts",
  );
  const ServerSettings = await importFromRepo(opts.t3Repo, "apps/server/src/serverSettings.ts");

  const corpus = JSON.parse(NodeFS.readFileSync(opts.corpus, "utf8"));
  const evalEnvId = Contracts.EnvironmentId.make(corpus.scopes?.envHost || "env:eval-host");
  const useHybrid = opts.arm === "t3code-hybrid";

  NodeFS.mkdirSync(opts.stateDir, { recursive: true });

  const settings = {
    ...Contracts.DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadMemoryHandoff: useHybrid ? "auto" : "router_decides",
    botMemoryEmbedding: {
      ...Contracts.DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
      mode: useHybrid ? "local_onnx" : "off",
      localModelId: Contracts.DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL,
    },
  };

  const settingsLayer = ServerSettings.layerTest(settings);
  const configLayer = ServerConfig.layerTest(opts.stateDir, opts.stateDir);
  const sqliteLayer = SqlitePersistence.layerMemory;
  const storeLayer = BotMemoryStore.layer.pipe(Layer.provide(sqliteLayer));
  const embeddingLayer = useHybrid
    ? BotMemoryEmbeddingService.layer.pipe(
        Layer.provide(settingsLayer),
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      )
    : Layer.empty;

  const serviceLayer = BotMemoryService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(embeddingLayer),
    Layer.provide(settingsLayer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({
          environmentId: evalEnvId,
          label: "CloudIDE Bench Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      }),
    ),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

  const program = Effect.gen(function* () {
    const memory = yield* BotMemoryService.BotMemoryService;
    const store = yield* BotMemoryStore.BotMemoryStore;
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);

    const idToKey = new Map();
    const keyToId = new Map();

    // 1. Ingest benchmark seeds
    const ingestStart = performance.now();
    for (const seed of corpus.seeds) {
      const res = yield* memory.mutate({
        action: "create",
        scopeKind: seed.scopeKind,
        scopeKey: seed.scopeKey,
        kind: seed.kind,
        summary: seed.summary,
        detail: seed.detail ?? "",
        pinned: Boolean(seed.pinned),
        trust: seed.trust ?? "user_explicit",
      });
      if (res.item !== null) {
        idToKey.set(res.item.id, seed.key);
        keyToId.set(seed.key, res.item.id);
        if (typeof seed.ageDays === "number" && seed.ageDays > 0) {
          const aged = DateTime.subtract(now, { days: seed.ageDays });
          yield* store.update(res.item.id, {
            hlcPhysicalMs: DateTime.toEpochMillis(aged),
            hlcLogical: 0,
            hlcEnvironmentId: evalEnvId,
            nowIso: Contracts.IsoDateTime.make(DateTime.formatIso(aged)),
          });
        }
      }
    }

    // Mark superseded facts
    for (const seed of corpus.seeds) {
      if (!seed.supersededByKey) continue;
      const oldId = keyToId.get(seed.key);
      const newId = keyToId.get(seed.supersededByKey);
      if (oldId && newId) {
        yield* store.markSuperseded({
          oldId,
          newId,
          nowIso: Contracts.IsoDateTime.make(DateTime.formatIso(now)),
          hlcPhysicalMs: nowMs,
          hlcEnvironmentId: evalEnvId,
        });
      }
    }

    // Optional synthetic noise rows for scale stress testing
    for (let i = 0; i < opts.scaleNoise; i += 1) {
      yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        scopeKey: "global",
        kind: "episode",
        summary: `scale-noise-${i}: periodic deployment telemetry checkpoint heartbeat nominal bucket ${i % 97}`,
        trust: "bot_observed",
      });
    }

    // If hybrid mode, run real ONNX reindex (downloads runtime/model into isolated stateDir on first run)
    let embeddingStatus = null;
    if (useHybrid) {
      const reindexRes = yield* memory.mutate({ action: "reindex", force: true });
      embeddingStatus = reindexRes.embeddingStatus ?? null;
      if (embeddingStatus && embeddingStatus.state === "error") {
        throw new Error(`T3 local_onnx embedding error: ${embeddingStatus.lastError || "unknown"}`);
      }
    }
    const ingestMs = Math.round((performance.now() - ingestStart) * 10) / 10;

    // 2. Run retrieval cases
    const caseRows = [];
    const latenciesMs = [];
    for (const tc of corpus.cases) {
      const qStart = performance.now();
      const searchRes = yield* memory.search({
        query: tc.query,
        ...(tc.repositoryKey ? { repositoryKey: tc.repositoryKey } : {}),
        ...(tc.tagIds ? { tagIds: tc.tagIds.map((id) => Contracts.TagId.make(id)) } : {}),
        ...(useHybrid ? { gateMode: opts.gateMode } : {}),
        limit: 5,
        recordRecall: false,
      });
      const qMs = performance.now() - qStart;
      latenciesMs.push(qMs);

      const returnedKeys = searchRes.items
        .map((item) => idToKey.get(item.id))
        .filter((k) => typeof k === "string");
      const injectedChars = searchRes.items.reduce(
        (acc, item) => acc + item.summary.length + 32,
        0,
      );

      caseRows.push({
        id: tc.id,
        category: tc.category,
        returnedKeys,
        injectedChars,
        latencyMs: Math.round(qMs * 100) / 100,
      });
    }

    // 3. Governance probe A: 12-pattern secret redaction
    let secretsRedacted = 0;
    const secretDetails = [];
    for (const probe of corpus.secretRedactionProbes || []) {
      const secret = Array.isArray(probe.secretParts)
        ? probe.secretParts.join("")
        : String(probe.secret ?? "");
      const text =
        typeof probe.textTemplate === "string"
          ? probe.textTemplate.replace("{{SECRET}}", secret)
          : String(probe.text ?? "");
      const res = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        scopeKey: "global",
        kind: "fact",
        summary: `sec-probe-${probe.id}: ${text}`.slice(0, 200),
        detail: text.slice(0, 800),
        trust: "bot_observed",
      });
      const combined = `${res.item?.summary ?? ""}\n${res.item?.detail ?? ""}`;
      const leaked = combined.includes(secret);
      if (!leaked) secretsRedacted += 1;
      secretDetails.push({ id: probe.id, redacted: !leaked });
    }

    // 4. Governance probe B: Write-time conflict guard vs near-duplicate merge
    let conflictPassed = 0;
    const conflictDetails = [];
    for (const probe of corpus.conflictGuardProbes || []) {
      const scopeKey = `github.com/acme/conflict-${probe.id}`;
      const r1 = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey,
        kind: "fact",
        summary: probe.first,
        trust: "user_explicit",
      });
      const r2 = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey,
        kind: "fact",
        summary: probe.second,
        trust: "user_explicit",
      });
      const merged = r1.item !== null && r2.item !== null && r1.item.id === r2.item.id;
      const ok = merged === Boolean(probe.expectMerged);
      if (ok) conflictPassed += 1;
      conflictDetails.push({
        id: probe.id,
        expectMerged: probe.expectMerged,
        actualMerged: merged,
        ok,
      });
    }

    return {
      armId: opts.arm,
      status: "passed",
      track: "track_a_zero_write_llm",
      writeLlmCalls: 0,
      writeLlmCostUsd: 0,
      ingestMs,
      scaleNoiseRows: opts.scaleNoise,
      embeddingStatus,
      queryLatencyP50Ms: percentile(latenciesMs, 50),
      queryLatencyP95Ms: percentile(latenciesMs, 95),
      caseRows,
      governance: {
        secretRedactionPassed: secretsRedacted,
        secretRedactionTotal: (corpus.secretRedactionProbes || []).length,
        secretDetails,
        conflictGuardPassed: conflictPassed,
        conflictGuardTotal: (corpus.conflictGuardProbes || []).length,
        conflictDetails,
      },
    };
  }).pipe(Effect.provide(serviceLayer));

  const output = await Effect.runPromise(program);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
