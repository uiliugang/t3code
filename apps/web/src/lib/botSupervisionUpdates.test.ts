import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { applyDraftBotSupervision, type DraftBotSupervisionDeps } from "./botSupervisionUpdates";

const ENV = "env:local" as EnvironmentId;
const THREAD = "thread:new" as ThreadId;

function settings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    botEnabled: true,
    botName: "Bot",
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    ...overrides,
  } as unknown as ServerSettings;
}

function deps(
  overrides: Partial<ServerSettings> = {},
  canWrite = true,
): {
  readonly value: DraftBotSupervisionDeps;
  readonly update: ReturnType<typeof vi.fn>;
} {
  const envSettings = settings(overrides);
  const update = vi.fn(async () => ({ _tag: "Success", value: envSettings }) as never);
  return {
    value: {
      readSettings: () => envSettings,
      readScope: () => canWrite,
      update: update as never,
    },
    update,
  };
}

describe("applyDraftBotSupervision", () => {
  it("does nothing when the draft has no explicit override", async () => {
    const { value, update } = deps();
    expect(await applyDraftBotSupervision(ENV, THREAD, undefined, value)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it("does nothing when the environment already matches the desired state", async () => {
    const supervised = deps({ botGlobalSupervision: true });
    expect(await applyDraftBotSupervision(ENV, THREAD, true, supervised.value)).toBeNull();
    expect(supervised.update).not.toHaveBeenCalled();

    const paused = deps({ botGlobalSupervision: false });
    expect(await applyDraftBotSupervision(ENV, THREAD, false, paused.value)).toBeNull();
    expect(paused.update).not.toHaveBeenCalled();
  });

  it("pauses when the draft turns supervision off against a supervised default", async () => {
    const { value, update } = deps({ botGlobalSupervision: true });
    const applied = await applyDraftBotSupervision(ENV, THREAD, false, value);
    expect(update).toHaveBeenCalledWith(ENV, THREAD, "pause");
    expect(applied?.botName).toBe("Bot");
  });

  it("resumes when the draft opts in against a paused default", async () => {
    const { value, update } = deps({ botGlobalSupervision: false });
    await applyDraftBotSupervision(ENV, THREAD, true, value);
    expect(update).toHaveBeenCalledWith(ENV, THREAD, "resume");
  });

  it("does nothing when Bot is disabled or the reader cannot write settings", async () => {
    const disabled = deps({ botEnabled: false, botGlobalSupervision: true });
    expect(await applyDraftBotSupervision(ENV, THREAD, false, disabled.value)).toBeNull();
    expect(disabled.update).not.toHaveBeenCalled();

    const readOnly = deps({ botGlobalSupervision: true }, false);
    expect(await applyDraftBotSupervision(ENV, THREAD, false, readOnly.value)).toBeNull();
    expect(readOnly.update).not.toHaveBeenCalled();
  });
});
