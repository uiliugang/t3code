# T3 Code Hot Update Worker

A Cloudflare Worker that serves the fork's self-hosted Expo Updates endpoints:

- `GET /expo/manifest` — proxies the signed envelope for the requesting
  `expo-platform` / `expo-runtime-version` from the `hot-update-live` GitHub
  release. A `204` means no update for that runtime version.
- `GET /android/apk.json` — proxies `android-update.json` from the latest GitHub
  release so the installed APK can discover new APKs.
- `GET /health` — liveness probe.

Envelopes are published by `.github/workflows/fork-release.yml`; the Worker never
signs anything. It only fetches, checks the envelope shape, and applies the Expo
v1 headers (`expo-protocol-version`, `expo-sfv-version`, `expo-signature`).

## Deploy

The Worker binds the custom domain `ota.uiliugang.site` through `wrangler.toml`:

```toml
routes = [{ pattern = "ota.uiliugang.site", custom_domain = true }]
```

Deploy from this directory after logging in to Cloudflare:

```sh
cd infra/hot-update
npx wrangler login       # once
npx wrangler deploy
```

`[vars]` in `wrangler.toml` control the source repository, the live release tag,
and the upstream cache TTL:

```toml
[vars]
GITHUB_REPO = "uiliugang/t3code"
LIVE_TAG = "hot-update-live"
CACHE_TTL_SECONDS = "60"
```

## Generate the OTA key pair

The app embeds a public certificate, while GitHub Actions signs updates with the
matching private key. Generate a long-lived RSA 2048 key pair and a self-signed
X.509 certificate:

```sh
mkdir -p ~/.t3/secrets/expo-ota-keys apps/mobile/certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -subj "/CN=T3 Code OTA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,digitalSignature,keyCertSign" \
  -addext "extendedKeyUsage=critical,codeSigning" \
  -addext "subjectKeyIdentifier=hash" \
  -keyout ~/.t3/secrets/expo-ota-keys/ota-private-key.pem \
  -out apps/mobile/certs/fork-ota-certificate.pem
```

The `-addext` flags are required, not cosmetic. `expo-updates` on Android only
accepts a code-signing certificate: `CertificateChain.isCodeSigningCertificate()`
checks for X509v3 Key Usage: Digital Signature and Extended Key Usage: Code
Signing (OID `1.3.6.1.5.5.7.3.3`). A certificate without them parses fine but
every OTA and rollback is rejected at install time.

- Commit `apps/mobile/certs/fork-ota-certificate.pem`. `apps/mobile/.gitignore`
  whitelists it explicitly.
- The certificate is valid for 3650 days. Installed apps verify updates against
  the certificate embedded in their APK, so renew before expiry and ship a new
  APK; replacing either the key pair or the certificate also requires a new APK.
- Store the private key as the `EXPO_OTA_PRIVATE_KEY` repository secret:

  ```sh
  gh secret set EXPO_OTA_PRIVATE_KEY < ~/.t3/secrets/expo-ota-keys/ota-private-key.pem
  ```

- Keep the private key outside the repository, in
  `~/.t3/secrets/expo-ota-keys`. Deleting it does not break installed apps, but
  no future OTA or rollback can be signed until it is restored.

Without the certificate, tagged releases fall back to a full APK build and the
prepare job says so in the run summary. Without the `EXPO_OTA_PRIVATE_KEY`
secret, tagged releases also fall back to a full APK build because no OTA
envelope can be signed.

## Release workflow controls

The `Fork macOS Linux and Android release` workflow chooses the Android mode from
the certificate and whether the current fingerprint matches the latest
`android-update.json`:

- Native code unchanged and `EXPO_OTA_PRIVATE_KEY` present → sign and upload an
  OTA envelope; no APK is built.
- Native code changed, or no certificate → build a full signed APK.

Two `workflow_dispatch` inputs override the decision:

- `force_android_apk: true` — always build the full APK, even when the
  fingerprint is unchanged.
- `rollback_android_ota: true` — publish `rollBackToEmbedded` envelopes instead
  of building anything. It enumerates every `expo-android-*.envelope.json`
  currently in `hot-update-live`, signs a rollback for all active runtime
  versions (plus the checked-out source fingerprint), and uploads them with
  `--clobber`. Missing certificate or `EXPO_OTA_PRIVATE_KEY` fails the run
  instead of silently falling back to an APK build, so apps roll back to the
  bundle embedded in their installed APK.

## Tests

The Worker and packer tests run in CI and locally from the repository root:

```sh
vp test run infra/hot-update/worker.test.ts
node --test .github/scripts/mobile-ota-pack.test.cjs
```
