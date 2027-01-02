import { BrowserTestLogLimit, type BrowserTestRun, type BrowserTestStep } from "@t3tools/contracts";
import {
  interpolateTest,
  recordedAddress,
  sensitiveValue,
  sensitiveField,
} from "@t3tools/shared/browserTest";
import type { Browser, Locator, Request } from "playwright-core";
import {
  browserTestStepSensitive,
  isSensitiveBrowserTest,
  sanitizeBrowserTestDefinition,
} from "./browserTestRedaction.ts";

type Log = NonNullable<BrowserTestRun["logs"]>[number];
type Progress = Pick<BrowserTestRun, "build" | "page" | "status" | "reason" | "actual"> & {
  logs: ReadonlyArray<Log>;
};
const navigationStatus = (status: number): Extract<Log, { kind: "navigation" }>["status"] =>
  status >= 500
    ? "5xx"
    : status >= 400
      ? "4xx"
      : status >= 300
        ? "3xx"
        : status >= 200
          ? "2xx"
          : status >= 100
            ? "1xx"
            : "failed";
const consoleLevel = (type: string): Extract<Log, { kind: "console" }>["level"] =>
  type === "error"
    ? "error"
    : type === "warning" || type === "warn"
      ? "warn"
      : type === "info"
        ? "info"
        : type === "debug" || type === "verbose"
          ? "debug"
          : type === "log"
            ? "log"
            : "other";
const operationOutcome = (
  status: Progress["status"],
): Extract<Log, { kind: "operation" }>["outcome"] => {
  switch (status) {
    case "running":
    case "passed":
    case "unchecked":
      return "ok";
    case "assertion":
    case "action":
    case "environment":
    case "blocked":
    case "unknown":
      return status;
    default:
      return "unknown";
  }
};

export async function replayPage(
  browser: Browser,
  run: BrowserTestRun,
  values: Readonly<Record<string, string>>,
) {
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  const page = await context.newPage();
  const test = sanitizeBrowserTestDefinition(run.test);
  const timeout = test.timeout * 1000;
  page.setDefaultTimeout(timeout);
  const resolve = (value: string) => interpolateTest(value, values);
  const address = (value: string) => run.origin + new URL(resolve(value)).pathname;
  const sensitiveRun = isSensitiveBrowserTest(run.test) || isSensitiveBrowserTest(test);
  let sensitive = sensitiveRun;
  const redact = (value: string) =>
    sensitive || sensitiveValue.test(value) || sensitiveField.test(value)
      ? "[redacted]"
      : value.slice(0, 256);
  let build = "";
  let blocked = "";
  let unavailable = "";
  const logs: Log[] = [];
  const record = (entry: Log) => {
    logs.push(entry);
    if (logs.length > BrowserTestLogLimit) logs.shift();
  };
  const result = (status: Progress["status"], reason = "", actual?: string): Progress => {
    record({ kind: "operation", outcome: operationOutcome(status) });
    return {
      build,
      status,
      reason,
      page: sensitive ? run.origin : recordedAddress(page.url()).slice(0, 2048),
      ...(actual === undefined ? {} : { actual: redact(actual) }),
      logs: logs.slice(),
    };
  };
  const mainNavigation = (request: Request) => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      return false;
    }
  };
  page.on("console", (message) => {
    record({ kind: "console", level: consoleLevel(message.type()) });
  });
  page.on("pageerror", () => {
    record({ kind: "exception" });
  });
  page.on("response", (response) => {
    if (mainNavigation(response.request()))
      record({ kind: "navigation", status: navigationStatus(response.status()) });
  });
  page.on("requestfailed", (request) => {
    if (mainNavigation(request)) record({ kind: "navigation", status: "failed" });
  });
  const healthy = () =>
    blocked
      ? result("blocked", blocked)
      : unavailable
        ? result("environment", unavailable)
        : undefined;
  page.on("dialog", (dialog) => {
    blocked = "Dialog requires human approval.";
    void dialog.dismiss().catch(() => undefined);
  });
  context.on("page", (child) => {
    blocked = "Additional tabs are outside this test.";
    void child.close().catch(() => undefined);
  });
  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (blocked || url.origin !== run.origin || url.username || url.password) {
      blocked = "Request outside the approved origin.";
      return route.abort();
    }
    try {
      // Playwright's continue() follows redirects without invoking the route again.
      const res = await route.fetch({ maxRedirects: 0, timeout });
      if (res.status() >= 300 && res.status() < 400 && res.status() !== 304) {
        blocked = "Redirect requires review.";
        return await route.abort();
      }
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        const headers = res.headers();
        const raw = headers["x-build-id"] ?? headers["x-commit-sha"] ?? "";
        const next = /^[\w.-]{1,128}$/.test(raw) ? raw : "";
        if (!res.ok())
          unavailable = [401, 403].includes(res.status())
            ? "Sign in required."
            : "Page unavailable.";
        if ((run.requested && next !== run.requested) || (build && next !== build)) {
          blocked = "Deployment missing or different. Verify X-Build-Id or X-Commit-Sha.";
          return await route.abort();
        }
        build = next;
      }
      await route.fulfill({ response: res });
    } catch {
      if (req.isNavigationRequest()) unavailable = "Navigation failed.";
      await route.abort().catch(() => undefined);
    }
  });
  const read = (el: Locator, kind: string) =>
    kind === "text"
      ? el.innerText({ timeout: 500 }).then((s) => s.trim())
      : el.inputValue({ timeout: 500 });
  return async (step?: BrowserTestStep): Promise<Progress> => {
    const failure = healthy();
    if (failure) return failure;
    if (step && browserTestStepSensitive(step, test)) sensitive = true;
    const check = step && ["visible", "value", "text"].includes(step.kind);
    let el: Locator | undefined;
    try {
      if (!step) await page.goto(address(test.start));
      else if (step.kind === "navigate") await page.goto(address(step.target));
      else if (step.kind === "reload") await page.reload();
      else {
        const value = resolve(step.value);
        el = page.locator("css=" + step.target);
        if (step.kind === "click") {
          await el.click();
          if (value)
            await page.waitForURL((url) => url.origin + url.pathname === address(step.value));
        } else if (step.kind === "fill") await el.fill(value);
        else if (step.kind === "select") await el.selectOption({ value });
        else {
          await el.waitFor({ state: "visible" });
          if (step.kind !== "visible") {
            const expected = step.kind === "text" ? value.trim() : value;
            if ((await read(el, step.kind)) !== expected) {
              await page.waitForFunction(
                `({ target, kind, expected }) => {
                  const elements = document.querySelectorAll(target);
                  const node = elements[0];
                  return (
                    elements.length === 1 &&
                    node instanceof HTMLElement &&
                    (kind === "text"
                      ? node.innerText.trim()
                      : "value" in node
                        ? node.value
                        : null) === expected
                  );
                }`,
                { target: step.target, kind: step.kind, expected },
                { timeout },
              );
              if (!(await el.isVisible()) || (await read(el, step.kind)) !== expected)
                throw new Error("Mismatch");
            }
          }
        }
      }
      if (new URL(page.url()).origin !== run.origin)
        blocked = "Navigation outside the approved site.";
      return healthy() ?? result("running");
    } catch {
      const problem = healthy();
      if (problem) return problem;
      if (page.isClosed() || !browser.isConnected())
        return result("unknown", "Browser disconnected. Check for side effects before retrying.");
      if (!el || !step) return result("environment", "Page load failed or timed out.");
      const count = await el.count().catch(() => -1);
      const status = check ? "assertion" : "action";
      if (count < 0) return result(status, "Invalid selector.");
      if (count === 0) return result(status, "Target not found.");
      if (count > 1) return result(status, "Multiple matches.");
      if (!(await el.isVisible().catch(() => false))) return result(status, "Target hidden.");
      if (check && step.kind !== "visible") {
        const actual = await read(el, step.kind).catch(() => undefined);
        return result(
          status,
          actual === undefined ? "Could not read the target." : "Mismatch.",
          actual,
        );
      }
      return result(status, "Operation failed or timed out.");
    }
  };
}
