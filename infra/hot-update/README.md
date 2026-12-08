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
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -subj "/CN=T3 Code OTA" \
  -keyout ~/.t3/secrets/expo-ota-keys/ota-private-key.pem \
  -out apps/mobile/certs/fork-ota-certificate.pem
```

- Commit `apps/mobile/certs/fork-ota-certificate.pem`. `apps/mobile/.gitignore`
  whitelists it explicitly.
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
the repository variable, the certificate, and whether the current fingerprint
matches the latest `android-update.json`:

- `T3CODE_ANDROID_OTA_ENABLED` is `true`, the certificate is present, native code
  is unchanged, and `EXPO_OTA_PRIVATE_KEY` is present → sign and upload an OTA
  envelope; no APK is built.
- `T3CODE_ANDROID_OTA_ENABLED` is not `true`, the certificate or private key is
  missing, or native code changed → build a full signed APK. See
  [Disable OTA by default](#disable-ota-by-default-repository-variable).

Two `workflow_dispatch` inputs override the decision:

- `force_android_apk: true` — always build the full APK, even when the
  fingerprint is unchanged.
- `rollback_android_ota: true` — publish `rollBackToEmbedded` envelopes instead
  of building anything. It enumerates every `expo-android-*.envelope.json`
  currently in `hot-update-live`, signs a rollback for all active runtime
  versions (plus the checked-out source fingerprint), and uploads them with
  `--clobber`. A missing certificate or `EXPO_OTA_PRIVATE_KEY`, or
  `T3CODE_ANDROID_OTA_ENABLED` not set to `true`, fails the run instead of
  silently falling back to an APK build, so apps roll back to the bundle
  embedded in their installed APK.

## Disable OTA by default (repository variable)

The self-hosted OTA pipeline is gated behind the repository variable
`T3CODE_ANDROID_OTA_ENABLED`. Unless it is set to `true`, tagged releases
**always build the full signed APK and update through GitHub Releases**, even
when the certificate and `EXPO_OTA_PRIVATE_KEY` secret are configured. In that
state `rollback_android_ota` fails instead of publishing rollback directives,
and the prepare job explains the decision in the run summary.

This keeps all OTA infrastructure (workflow steps, `infra/hot-update/*`,
`.github/scripts/mobile-ota-pack.cjs`, and the certificate) in place while the
Cloudflare Worker is not yet deployed.

After deploying the Worker to `ota.uiliugang.site`, enable OTA from the GitHub
repository Variables:

```sh
gh variable set T3CODE_ANDROID_OTA_ENABLED --body true
```

or add `T3CODE_ANDROID_OTA_ENABLED = true` under Settings → Secrets and
variables → Actions → Variables. Setting it back to `false` (or deleting it)
disables OTA again without touching the certificate or the workflow.

## Tests

The Worker and packer tests run in CI and locally from the repository root:

```sh
vp test run infra/hot-update/worker.test.ts
node --test .github/scripts/mobile-ota-pack.test.cjs
```
