# macOS Code Signing (Nightly Only)

`.github/workflows/fork-release.yml` signs **Nightly** macOS builds (`T3 Code (Nightly).app` + `nightly-mac.yml` + `.zip` + standalone `t3` CLI) in this priority order:

1. **Apple Development (Recommended)** — configured via `MACOS_APPLE_DEV_P12_BASE64` + `MACOS_APPLE_DEV_P12_PASSWORD` (no committed `.cer` file required).
   - Issued by Apple WWDR CA with a stable `TeamIdentifier` (`OU`), so macOS `securityd` assigns a stable `teamid:<TeamID>` Keychain partition across upgrades and **stops prompting for the login Keychain password after every auto-update**.
   - Works with Squirrel.Mac (`electron-updater` native macOS updater), clears `com.apple.quarantine` on in-app updates, and survives annual certificate renewals without breaking auto-update.
   - Uses Apple's TSA timestamp without restricted entitlements or provisioning profiles (not subject to the 7-day iOS free provisioning profile limit).
2. **Self-signed fallback** — configured via `apps/desktop/certs/fork-macos-codesign.cer` + `MACOS_SELF_SIGNED_P12_BASE64` + `MACOS_SELF_SIGNED_P12_PASSWORD`.
   - Preserves Designated Requirement / TCC identity across updates, but because self-signed certificates carry no Apple `TeamIdentifier`, macOS `securityd` assigns a `cdhash:` Keychain partition that changes on every build and still prompts for Keychain access after updates.
3. **Ad-hoc fallback** — when neither is configured, Nightly releases fall back to ad-hoc DMG-only builds with `T3CODE_DESKTOP_DISABLE_UPDATE_FEED=true`.

**Stable releases do not use this path**: stable macOS builds keep ad-hoc signing without in-app automatic updates (`T3CODE_DESKTOP_DISABLE_UPDATE_FEED=true`).

## Recommended: Apple Development certificate (free Apple Account)

No paid Apple Developer Program membership is needed.

### 1. Create the certificate in Xcode

1. Sign in to `https://developer.apple.com/account` once with your Apple Account and accept the free Apple Developer Agreement if prompted.
2. Open **Xcode → Settings → Accounts**, add your Apple Account, select your **Personal Team**, click **Manage Certificates…**, click **+**, and choose **Apple Development**.
3. Verify the certificate carries your Team ID (`OU`) and Mac Development extension (`1.2.840.113635.100.6.1.12`):

```bash
security find-certificate -c "Apple Development:" -p \
  | openssl x509 -noout -subject -issuer -dates -text \
  | grep -E "Subject:|Issuer:|Not |1\.2\.840\.113635\.100\.6\.1\.12"
```

### 2. Export `.p12` and configure GitHub repository secrets

Export the `Apple Development: ...` certificate and its private key from **Keychain Access → login → My Certificates** to `~/.t3/secrets/macos-codesign/apple-dev.p12`, then upload it to GitHub Actions secrets:

```bash
read -rsp "Enter PKCS#12 export password: " P12_PASSWORD && echo

base64 < ~/.t3/secrets/macos-codesign/apple-dev.p12 | tr -d '\n' \
  | gh secret set MACOS_APPLE_DEV_P12_BASE64

printf '%s' "$P12_PASSWORD" \
  | gh secret set MACOS_APPLE_DEV_P12_PASSWORD

unset P12_PASSWORD
```

### 3. First upgrade onto the Apple Development Nightly build

Because `Apple Development` is not notarized, the **first** manual install from a browser-downloaded Nightly DMG requires clearing quarantine once:

```bash
xattr -dr com.apple.quarantine "/Applications/T3 Code (Nightly).app"
```

Approve `"t3code Safe Storage"` in Keychain (**Always Allow**) once on first launch. Every subsequent Nightly auto-update runs in place without needing `xattr` or re-entering your Keychain password.

---

## Legacy fallback: Self-signed code-signing certificate

If `MACOS_APPLE_DEV_P12_*` secrets are not set, CI falls back to `apps/desktop/certs/fork-macos-codesign.cer` + `MACOS_SELF_SIGNED_P12_BASE64` + `MACOS_SELF_SIGNED_P12_PASSWORD`.

```bash
mkdir -p ~/.t3/secrets/macos-codesign apps/desktop/certs
chmod 700 ~/.t3/secrets/macos-codesign

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -subj "/CN=T3 Code Fork Nightly" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=critical,codeSigning" \
  -keyout ~/.t3/secrets/macos-codesign/fork-macos-codesign.key \
  -out ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem

openssl x509 \
  -in ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem \
  -outform DER \
  -out apps/desktop/certs/fork-macos-codesign.cer

read -rsp "Enter PKCS#12 export password: " P12_PASSWORD && echo
openssl pkcs12 -legacy -export \
  -inkey ~/.t3/secrets/macos-codesign/fork-macos-codesign.key \
  -in ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem \
  -out ~/.t3/secrets/macos-codesign/fork-macos-codesign.p12 \
  -passout env:P12_PASSWORD

base64 < ~/.t3/secrets/macos-codesign/fork-macos-codesign.p12 | tr -d '\n' \
  | gh secret set MACOS_SELF_SIGNED_P12_BASE64
printf '%s' "$P12_PASSWORD" \
  | gh secret set MACOS_SELF_SIGNED_P12_PASSWORD
unset P12_PASSWORD
```
