import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { SshEnvironmentError } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import { chineseTestMessages } from "../../i18n/catalog.test-support";
import { formatSharedSshError } from "./sharedSshError";

describe("formatSharedSshError", () => {
  it("resolves translatable pairing errors in en and zh without raw error class prefixes", async () => {
    const error = new ConnectionBlockedError({
      reason: "permission",
      ...translatableDetail(
        msg`Could not mint a pairing code via ${{ host: "GM3Pro" }} (${{ cause: "Remote SSH server refused to issue a pairing credential." }}).`,
      ),
    });

    expect(formatSharedSshError(error, mSource)).toBe(
      "Could not mint a pairing code via GM3Pro (Remote SSH server refused to issue a pairing credential.).",
    );
    const zh = await chineseTestMessages();
    const localized = formatSharedSshError(error, zh);
    expect(localized).toBe(
      "无法通过 GM3Pro 签发配对码（Remote SSH server refused to issue a pairing credential.）。",
    );
    expect(localized).not.toContain("ConnectionBlockedError");
  });

  it("uses server TaggedError messages without class tags and falls back on unknown failures", async () => {
    const serverError = new SshEnvironmentError({
      reason: "bridge_disabled",
      message: "Bridge forwarding is disabled for this SSH host.",
    });
    expect(formatSharedSshError(serverError, mSource)).toBe(
      "Bridge forwarding is disabled for this SSH host.",
    );

    const zh = await chineseTestMessages();
    expect(formatSharedSshError(null, mSource)).toBe("An error occurred.");
    expect(formatSharedSshError(null, zh)).toBe("发生错误。");
  });
});
