import { asRecord } from "../shared/values.ts";
import { browserApi } from "../shared/browserApi.ts";
import { ContentActionError, runContentAction } from "./actionRunner.ts";
import { installHumanDetector } from "./humanDetector.ts";
import { snapshotPage, type SnapshotOptions } from "./snapshotWalker.ts";

interface ContentFailure {
  readonly ok: false;
  readonly error: { readonly tag: string; readonly message: string; readonly detail?: unknown };
}

const failureOf = (error: unknown): ContentFailure => {
  if (error instanceof ContentActionError) {
    return {
      ok: false,
      error: {
        tag: error.tag,
        message: error.message,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
      },
    };
  }
  return {
    ok: false,
    error: {
      tag: "PreviewAutomationExecutionError",
      message: error instanceof Error ? error.message : String(error),
    },
  };
};

const respond = async (run: () => unknown | Promise<unknown>): Promise<unknown> => {
  try {
    return { ok: true, result: (await run()) ?? null };
  } catch (error) {
    return failureOf(error);
  }
};

const snapshotOptionsOf = (value: unknown): SnapshotOptions => {
  const input = asRecord(value) ?? {};
  const scope =
    input.scope === "viewport" || input.scope === "subtree" || input.scope === "full"
      ? input.scope
      : undefined;
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(typeof input.rootLocator === "string" ? { rootLocator: input.rootLocator } : {}),
    ...(typeof input.interactiveOnly === "boolean"
      ? { interactiveOnly: input.interactiveOnly }
      : {}),
    ...(typeof input.includeBoxes === "boolean" ? { includeBoxes: input.includeBoxes } : {}),
    ...(typeof input.includeVisibleText === "boolean"
      ? { includeVisibleText: input.includeVisibleText }
      : {}),
  };
};

const handleMessage = (raw: unknown): Promise<unknown> | undefined => {
  const message = asRecord(raw);
  if (message === null) return undefined;
  switch (message.type) {
    case "t3:snapshot":
      return respond(() => snapshotPage(snapshotOptionsOf(message.options)));
    case "t3:action": {
      const action = typeof message.action === "string" ? message.action : "";
      return respond(() => runContentAction(action, message.input));
    }
    case "t3:viewport":
      return Promise.resolve({
        ok: true,
        result: {
          width: Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1),
          height: Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1),
        },
      });
    case "t3:ping":
      return Promise.resolve({ ok: true, result: { ready: true } });
    default:
      return undefined;
  }
};

const install = (): void => {
  const marker = "__t3BrowserBridgeContent";
  const container = globalThis as Record<string, unknown>;
  if (container[marker] === true) return;
  container[marker] = true;

  const api = browserApi();
  api.runtime.onMessage.addListener((message) => handleMessage(message));

  const sendMessage = api.runtime.sendMessage;
  installHumanDetector(() => {
    if (sendMessage !== undefined) {
      void sendMessage.call(api.runtime, { type: "t3:humanInput" }).catch(() => undefined);
    }
  });
};

install();
