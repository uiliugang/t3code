#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".js": "application/javascript",
  ".hbc": "application/javascript",
  ".bundle": "application/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".txt": "text/plain",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".wasm": "application/wasm",
};

const SAFE_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_EXT = /^\.[A-Za-z0-9]{1,16}$/;

function sha256Base64Url(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("base64url");
}

function md5Hex(buffer) {
  return crypto.createHash("md5").update(buffer).digest("hex");
}

function normalizeExtension(rawExt, fallback) {
  if (!rawExt) return fallback;
  const trimmed = String(rawExt).trim().toLowerCase();
  const withDot = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
  if (!SAFE_EXT.test(withDot)) {
    throw new Error(`Unsupported asset extension: ${rawExt}`);
  }
  return withDot;
}

function contentTypeForExtension(ext) {
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function signExpoPayload(rawBody, privateKeyPem, keyId = "main", certificatePem) {
  const bytes = Buffer.from(rawBody, "utf8");
  const signature = crypto.sign("RSA-SHA256", bytes, privateKeyPem);
  if (certificatePem) {
    const valid = crypto.verify("RSA-SHA256", bytes, certificatePem, signature);
    if (!valid) {
      throw new Error(
        "Expo OTA signature verification failed against the configured certificate. Check EXPO_OTA_PRIVATE_KEY vs certificate.pem.",
      );
    }
  }
  return `sig="${signature.toString("base64")}", keyid="${keyId}", alg="rsa-v1_5-sha256"`;
}

function packAndroidOta({
  exportDir,
  expoConfig,
  runtimeVersion,
  assetBaseUrl,
  outDir,
  privateKeyPem,
  certificatePem,
  keyId = "main",
  updateId = crypto.randomUUID(),
  createdAt = new Date().toISOString(),
}) {
  if (!runtimeVersion || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion: ${runtimeVersion}`);
  }
  const normalizedBaseUrl = assetBaseUrl.replace(/\/+$/, "");
  const metadataPath = path.join(exportDir, "metadata.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  const androidMeta = metadata?.fileMetadata?.android;
  if (!androidMeta?.bundle) {
    throw new Error(`Missing fileMetadata.android.bundle in ${metadataPath}`);
  }

  const releaseAssetsDir = path.join(outDir, "release-assets");
  const envelopeDir = path.join(outDir, "envelope");
  fs.mkdirSync(releaseAssetsDir, { recursive: true });
  fs.mkdirSync(envelopeDir, { recursive: true });

  const bundleSourcePath = path.resolve(exportDir, androidMeta.bundle);
  const bundleBytes = fs.readFileSync(bundleSourcePath);
  const bundleExt = normalizeExtension(path.extname(bundleSourcePath), ".bundle");
  const bundleKey = md5Hex(bundleBytes);
  const bundleFilename = `ota-android-${bundleKey}${bundleExt}`;
  fs.writeFileSync(path.join(releaseAssetsDir, bundleFilename), bundleBytes);

  const launchAsset = {
    hash: sha256Base64Url(bundleBytes),
    key: bundleKey,
    contentType: "application/javascript",
    fileExtension: bundleExt,
    url: `${normalizedBaseUrl}/${bundleFilename}`,
  };

  const assets = [];
  const seenAssets = new Set();
  for (const entry of androidMeta.assets ?? []) {
    const assetPath = path.resolve(exportDir, entry.path);
    const bytes = fs.readFileSync(assetPath);
    const ext = normalizeExtension(entry.ext, "");
    const rawKey = path.basename(entry.path);
    const key = SAFE_KEY.test(rawKey) ? rawKey : md5Hex(bytes);
    const dedupeKey = `${key}${ext}`;
    if (seenAssets.has(dedupeKey)) continue;
    seenAssets.add(dedupeKey);

    const filename = `ota-asset-${key}${ext}`;
    fs.writeFileSync(path.join(releaseAssetsDir, filename), bytes);
    assets.push({
      hash: sha256Base64Url(bytes),
      key,
      contentType: contentTypeForExtension(ext),
      fileExtension: ext,
      url: `${normalizedBaseUrl}/${filename}`,
    });
  }

  const manifest = {
    id: updateId,
    createdAt,
    runtimeVersion,
    launchAsset,
    assets,
    metadata: {},
    extra: {
      expoClient: expoConfig,
    },
  };

  const rawBody = JSON.stringify(manifest);
  const signature = signExpoPayload(rawBody, privateKeyPem, keyId, certificatePem);
  const envelope = {
    kind: "manifest",
    updateId,
    signature,
    body: rawBody,
  };

  // Only the signed envelope is consumed (by the Cloudflare Worker); the raw
  // manifest travels inside envelope.body, so no separate manifest asset ships.
  const envelopeFilename = `expo-android-${runtimeVersion}.envelope.json`;
  fs.writeFileSync(
    path.join(envelopeDir, envelopeFilename),
    `${JSON.stringify(envelope, null, 2)}\n`,
  );

  return {
    updateId,
    runtimeVersion,
    assetCount: assets.length,
    envelopePath: path.join(envelopeDir, envelopeFilename),
  };
}

function packAndroidRollback({
  runtimeVersion,
  outDir,
  privateKeyPem,
  certificatePem,
  keyId = "main",
  commitTime = new Date().toISOString(),
}) {
  if (!runtimeVersion || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion: ${runtimeVersion}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const rawBody = JSON.stringify({
    type: "rollBackToEmbedded",
    parameters: { commitTime },
  });
  const signature = signExpoPayload(rawBody, privateKeyPem, keyId, certificatePem);
  const envelope = {
    kind: "rollback",
    signature,
    body: rawBody,
  };
  const envelopeFilename = `expo-android-${runtimeVersion}.envelope.json`;
  const envelopePath = path.join(outDir, envelopeFilename);
  fs.writeFileSync(envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
  return { runtimeVersion, envelopePath };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const privateKeyPem = args["private-key-file"]
    ? fs.readFileSync(args["private-key-file"], "utf8")
    : process.env.EXPO_OTA_PRIVATE_KEY;
  if (!privateKeyPem) {
    throw new Error("Missing EXPO_OTA_PRIVATE_KEY env var or --private-key-file.");
  }
  const certificatePem = args["cert-file"] ? fs.readFileSync(args["cert-file"], "utf8") : undefined;
  const keyId = args["key-id"] || "main";

  if (command === "pack") {
    const expoConfig = JSON.parse(fs.readFileSync(args["expo-config"], "utf8"));
    const result = packAndroidOta({
      exportDir: args["export-dir"],
      expoConfig,
      runtimeVersion: args["runtime-version"],
      assetBaseUrl: args["asset-base-url"],
      outDir: args["out-dir"],
      privateKeyPem,
      certificatePem,
      keyId,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === "rollback") {
    const result = packAndroidRollback({
      runtimeVersion: args["runtime-version"],
      outDir: args["out-dir"],
      privateKeyPem,
      certificatePem,
      keyId,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  throw new Error(`Unknown command "${command}". Expected "pack" or "rollback".`);
}

if (require.main === module) {
  main();
}

module.exports = {
  packAndroidOta,
  packAndroidRollback,
  signExpoPayload,
};
