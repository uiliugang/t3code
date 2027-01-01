import { describe, expect, it } from "vite-plus/test";
import { CommandNotificationLedger } from "./commandNotificationLedger";

describe("command notification ledger", () => {
  it("claims each execution at most once and forgets only the oldest entry", () => {
    const ledger = new CommandNotificationLedger(2);
    expect(ledger.has("first")).toBe(false);
    expect(ledger.claim("first")).toBe(true);
    expect(ledger.claim("first")).toBe(false);
    expect(ledger.has("first")).toBe(true);
    expect(ledger.claim("second")).toBe(true);
    expect(ledger.claim("third")).toBe(true);
    expect(ledger.has("first")).toBe(false);
    expect(ledger.has("second")).toBe(true);
    expect(ledger.claim("second")).toBe(false);
  });
});
