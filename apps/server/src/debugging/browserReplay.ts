import {
  type RuntimeDebugSession,
  RuntimeDebugError,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type { AuthSessionId } from "@t3tools/contracts";
import { sanitize } from "./debugPlan.ts";

const truncated = "[truncated]\n";
const selectionLimit = 2000;

export function readSelection(href: string, selector: string) {
  return `(() => {
    if (location.href !== ${JSON.stringify(href)}) return null;
    const text = document.querySelector(${JSON.stringify(selector)})?.innerText;
    return text?.length > ${selectionLimit} ? ${JSON.stringify(truncated)} + text.slice(0,${selectionLimit}) : text;
  })()`;
}
const blocked = new RuntimeDebugError({
  message:
    "Browser unavailable. Check project browser access, open the exact target URL in this thread and release control, or reproduce manually.",
});

export function browserSteps(command: string) {
  const steps = command
    .trim()
    .split("\n")
    .map((row) => {
      const match = /^(click|type|wait|read) ([.#][\w-]{1,80})(?: (.{1,120}))?$/.exec(row.trim());
      if (!match || !!match[3] !== (match[1] === "type") || sanitize(row) !== row) return null;
      return { action: match[1]!, selector: match[2]!, text: match[3] };
    });
  if (steps.length > 12 || steps.includes(null) || steps.at(-1)?.action !== "read") return null;
  return steps.filter((step) => step !== null);
}

export const makeBrowserReplay = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sessions = yield* SessionStore.SessionStore;
  return Effect.fn("RuntimeDebug.browserReplay")(function* (
    s: RuntimeDebugSession,
    owner: AuthSessionId,
    command: string,
  ) {
    const steps = browserSteps(command);
    if (
      !steps ||
      !URL.canParse(s.target) ||
      !/^https?:\/\//i.test(s.target) ||
      s.target.includes("[REDACTED]")
    )
      return yield* blocked;
    const target = new URL(s.target);
    if (target.username || target.password || target.search || target.hash) return yield* blocked;
    const environmentId = yield* environment.getEnvironmentId;
    const issuedAt = yield* Clock.currentTimeMillis;
    const scope: McpThreadInvocationScope = {
      environmentId,
      capabilities: new Set(["preview"]),
      thread: {
        threadId: s.threadId,
        providerSessionId: "debug-" + s.id,
        providerInstanceId: s.model.instanceId,
      },
      client: undefined,
      issuedAt,
      requestNamespace: s.id,
    };
    const authorize = Effect.fn("RuntimeDebug.authorizeBrowser")(function* (cleanup = false) {
      const current = yield* settings.getSettings;
      if (
        (!cleanup && !current.runtimeDebugEnabled) ||
        !resolveProjectSettings(current, s.projectId).settings.enableAgentBrowserAccess ||
        !(yield* sessions.isSessionActive(owner))
      )
        return yield* blocked;
    });
    yield* authorize();
    const initial = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "status",
      input: {},
    });
    const tabId = initial.tabId;
    if (
      !tabId ||
      !initial.available ||
      initial.url !== target.href ||
      initial.control?.owner === "human"
    )
      return yield* blocked;
    const plan = s.plan;
    const evidence: string[] = [];
    const key = plan ? "T3_DEBUG_" + plan.id : "";
    const evaluate = Effect.fn("RuntimeDebug.evaluate")(function* (
      expression: string,
      cleanup = false,
    ) {
      yield* authorize(cleanup);
      return yield* broker.invoke<unknown>({
        scope,
        tabId,
        operation: "evaluate",
        timeoutMs: 3000,
        input: { expression },
      });
    });
    let installed = false;
    const reproduce = Effect.gen(function* () {
      if (plan) {
        const ready = yield* evaluate(browserCollector(key, target.href, plan.deadline));
        if (ready !== true) return yield* blocked;
        installed = true;
      }
      for (const [index, step] of steps.entries()) {
        yield* authorize();
        const status: PreviewAutomationStatus = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          tabId,
          input: {},
        });
        if (
          status.tabId !== tabId ||
          status.url !== target.href ||
          status.control?.owner === "human" ||
          status.dialog ||
          status.loadError
        )
          return yield* new RuntimeDebugError({
            message:
              "Target changed or browser control lost at step " +
              (index + 1) +
              ". Continue manually.",
          });
        const selector = step.selector;
        const result = yield* broker
          .invoke<unknown>({
            scope,
            tabId,
            timeoutMs: 10000,
            operation:
              step.action === "read"
                ? "evaluate"
                : step.action === "wait"
                  ? "waitFor"
                  : step.action === "type"
                    ? "type"
                    : "click",
            input:
              step.action === "read"
                ? {
                    expression: readSelection(target.href, selector),
                  }
                : step.action === "type"
                  ? { selector, text: step.text, clear: true }
                  : { selector },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new RuntimeDebugError({
                  cause,
                  message:
                    "Browser operation blocked at step " + (index + 1) + ". Continue manually.",
                }),
            ),
          );
        if (step.action === "read") {
          if (typeof result !== "string") return yield* blocked;
          evidence.push(selector + " → " + sanitize(result, selectionLimit + truncated.length));
        }
      }
      if (plan) {
        const entries = yield* evaluate(`globalThis["${key}"]?.take()`);
        if (typeof entries !== "string") return yield* blocked;
        installed = false;
        evidence.push(sanitize(entries, 8000));
      }
      return sanitize(evidence.join("\n"));
    });
    if (!plan) return yield* reproduce;
    return yield* reproduce.pipe(
      Effect.timeout("30 seconds"),
      Effect.ensuring(
        Effect.suspend(() =>
          installed
            ? evaluate(`globalThis["${key}"]?.clear()`, true).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    );
  });
});

// A disconnected host may never receive the final clear. The page also expires the sink itself.
export function browserCollector(key: string, url: string, deadline: number) {
  return `(() => {
    const key=${JSON.stringify(key)};
    if (location.href!==${JSON.stringify(url)} || Object.hasOwn(globalThis,key)) return false;
    const stop=Math.min(Date.now()+30000,${deadline});
    const rows=[];
    let incomplete=false;
    const sink={
      push(row){
        if(Date.now()>=stop || typeof row!=="string") return;
        if(rows.length>=32 || row.length>512) incomplete=true;
        if(rows.length<32) rows.push(row.slice(0,512));
      },
      take(){ const text=(incomplete ? ${JSON.stringify(truncated)} : "")+rows.join("\\n"); sink.clear(); return text; },
      clear(){ rows.length=0; if(globalThis[key]===sink) delete globalThis[key]; }
    };
    globalThis[key]=sink;
    setTimeout(sink.clear,Math.max(0,stop-Date.now()));
    return true;
  })()`;
}
