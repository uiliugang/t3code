const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { packAndroidOta, packAndroidRollback } = require("./mobile-ota-pack.cjs");

function makeRsaKeyPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

test("packs Expo Android export into signed Protocol v1 manifest and flat release assets", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-mobile-ota-pack-"));
  try {
    const exportDir = path.join(workDir, "dist-ota");
    const outDir = path.join(workDir, "out");
    fs.mkdirSync(path.join(exportDir, "_expo/static/js/android"), { recursive: true });
    fs.mkdirSync(path.join(exportDir, "assets"), { recursive: true });

    const bundleBytes = Buffer.from("hermes-bytecode-fixture", "utf8");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(exportDir, "_expo/static/js/android/index-abc.hbc"), bundleBytes);
    fs.writeFileSync(path.join(exportDir, "assets/deadbeef1234"), pngBytes);
    fs.writeFileSync(
      path.join(exportDir, "metadata.json"),
      JSON.stringify({
        version: 0,
        bundler: "metro",
        fileMetadata: {
          android: {
            bundle: "_expo/static/js/android/index-abc.hbc",
            assets: [
              { path: "assets/deadbeef1234", ext: "png" },
              { path: "assets/deadbeef1234", ext: "png" },
            ],
          },
        },
      }),
    );

    const { publicKey, privateKey } = makeRsaKeyPair();
    const runtimeVersion = "01de97134d4ba58767f79950cce7c48ef4871ae5";
    const result = packAndroidOta({
      exportDir,
      expoConfig: {
        name: "T3 Code",
        slug: "t3-code",
        version: "0.2.3",
        extra: { androidApkUpdateUrl: "https://ota.uiliugang.site/android/apk.json" },
      },
      runtimeVersion,
      assetBaseUrl: "https://github.com/uiliugang/t3code/releases/download/v0.2.3",
      outDir,
      privateKeyPem: privateKey,
      certificatePem: publicKey,
    });

    assert.equal(result.assetCount, 1);
    const envelope = JSON.parse(fs.readFileSync(result.envelopePath, "utf8"));
    assert.equal(envelope.kind, "manifest");
    assert.equal(envelope.updateId, result.updateId);

    const match = /^sig="([^"]+)", keyid="main", alg="rsa-v1_5-sha256"$/.exec(envelope.signature);
    assert.ok(match, `Unexpected signature format: ${envelope.signature}`);
    assert.equal(
      crypto.verify(
        "RSA-SHA256",
        Buffer.from(envelope.body, "utf8"),
        publicKey,
        Buffer.from(match[1], "base64"),
      ),
      true,
    );

    const manifest = JSON.parse(envelope.body);
    assert.equal(manifest.runtimeVersion, runtimeVersion);
    assert.equal(
      manifest.launchAsset.hash,
      crypto.createHash("sha256").update(bundleBytes).digest("base64url"),
    );
    assert.equal(manifest.launchAsset.fileExtension, ".hbc");
    assert.match(
      manifest.launchAsset.url,
      /^https:\/\/github\.com\/uiliugang\/t3code\/releases\/download\/v0\.2\.3\/ota-android-[a-f0-9]{32}\.hbc$/,
    );
    assert.equal(manifest.assets.length, 1);
    assert.equal(manifest.assets[0].fileExtension, ".png");
    assert.equal(manifest.assets[0].contentType, "image/png");
    assert.equal(
      manifest.assets[0].url,
      "https://github.com/uiliugang/t3code/releases/download/v0.2.3/ota-asset-deadbeef1234.png",
    );
    assert.equal(manifest.extra.expoClient.version, "0.2.3");
    assert.ok(fs.existsSync(path.join(outDir, "release-assets/ota-asset-deadbeef1234.png")));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("rejects mismatched private key and certificate", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-mobile-ota-mismatch-"));
  try {
    const a = makeRsaKeyPair();
    const b = makeRsaKeyPair();
    assert.throws(
      () =>
        packAndroidRollback({
          runtimeVersion: "01de97134d4ba58767f79950cce7c48ef4871ae5",
          outDir: workDir,
          privateKeyPem: a.privateKey,
          certificatePem: b.publicKey,
        }),
      /signature verification failed/i,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("creates a signed rollBackToEmbedded directive envelope", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-mobile-ota-rollback-"));
  try {
    const { publicKey, privateKey } = makeRsaKeyPair();
    const { envelopePath } = packAndroidRollback({
      runtimeVersion: "01de97134d4ba58767f79950cce7c48ef4871ae5",
      outDir: workDir,
      privateKeyPem: privateKey,
      certificatePem: publicKey,
    });
    const envelope = JSON.parse(fs.readFileSync(envelopePath, "utf8"));
    assert.equal(envelope.kind, "rollback");
    const directive = JSON.parse(envelope.body);
    assert.equal(directive.type, "rollBackToEmbedded");
    assert.equal(typeof directive.parameters.commitTime, "string");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
