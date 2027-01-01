import type { BrowserTestDraft, BrowserTestRun, BrowserTestVersion } from "@t3tools/contracts";

const parameter = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;
export const sensitiveField =
  /password|passwd|secret|token|credential|api[-_]?key|authorization|one-time-code|sessionid|密码|令牌/i;
export const sensitiveValue =
  /bearer\s+|(?:token|secret|password|api[-_]?key)\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]{10,}|[A-Za-z0-9_-]{40,}/i;
export const browserTestOrigin = (value: string) => {
  const url = URL.parse(value);
  return url && /^https?:$/.test(url.protocol) && !url.username && !url.password
    ? url.origin
    : null;
};

export function recordedAddress(value: string) {
  const url = URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol)) return "";
  return (
    url.origin +
    url.pathname.replace(/\/[^/]+/g, (part) =>
      sensitiveValue.test(part) ? "/{{SECRET_PATH}}" : part,
    )
  );
}

const validationMessages = {
  parameter: (number: number) =>
    `Parameter ${number}: use a unique name and a secret placeholder for credentials.`,
  missing: (where: string, name: string) => `${where}: missing parameter ${name}.`,
  literal: (where: string) => `${where}: invalid placeholder or sensitive literal.`,
  address: (where: string) =>
    `${where}: use a same-site HTTP(S) URL without credentials, query or fragment.`,
  start: "Start",
  empty: "Add a step.",
  step: (number: number) => `Step ${number}`,
  selector: (where: string) => `${where}: provide a safe selector.`,
  secret: (where: string) => `${where}: use a secret parameter.`,
};

export function browserTestProblems(test: BrowserTestDraft, messages = validationMessages) {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const [index, p] of test.parameters.entries()) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(p.name) ||
      names.has(p.name) ||
      (p.kind !== "default" && p.value) ||
      (p.kind !== "secret" && sensitiveField.test(p.name)) ||
      sensitiveValue.test(p.value)
    ) {
      problems.push(messages.parameter(index + 1));
    }
    names.add(p.name);
  }
  const check = (where: string, value: string) => {
    const rest = value.replace(parameter, (_, name: string) => {
      if (!names.has(name)) problems.push(messages.missing(where, name));
      return "param";
    });
    if (/\{\{|\}\}/.test(rest) || sensitiveValue.test(rest)) problems.push(messages.literal(where));
  };
  const origin = browserTestOrigin(test.start);
  const address = (where: string, url: string) => {
    check(where, url);
    if (!origin || browserTestOrigin(url) !== origin || /[?#]/.test(url))
      problems.push(messages.address(where));
  };
  address(messages.start, test.start);
  if (!test.steps.length) problems.push(messages.empty);
  for (const [index, s] of test.steps.entries()) {
    const where = messages.step(index + 1);
    if (s.kind === "navigate") address(where, s.target);
    else if (s.kind !== "reload" && (!s.target.trim() || sensitiveValue.test(s.target)))
      problems.push(messages.selector(where));
    if (s.kind === "click" && s.value) address(where, s.value);
    else check(where, s.value);
    if (
      ["fill", "select", "value", "text"].includes(s.kind) &&
      sensitiveField.test(s.target) &&
      !test.parameters.some((p) => p.kind === "secret" && s.value === "{{" + p.name + "}}")
    )
      problems.push(messages.secret(where));
  }
  return [...new Set(problems)];
}
export function browserTestValues(test: BrowserTestDraft, input: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    test.parameters.map((p) => [
      p.name,
      Object.hasOwn(input, p.name) ? (input[p.name] ?? "") : p.value,
    ]),
  );
}
export function interpolateTest(value: string, values: Readonly<Record<string, string>>) {
  return value.replace(parameter, (_, name: string) => values[name] ?? "");
}
export function browserTestReport(run: BrowserTestRun, environment: string) {
  return [
    `${run.test.name} v${run.test.version} · ${run.status} · ${run.runId}`,
    `${environment} · ${run.origin} · ${run.build || "unknown build"} · ${run.source} ${run.actor}`,
    `${run.test.start} · ${JSON.stringify(run.parameters)}`,
    ...run.test.steps.map(
      (s, i) =>
        `${i + 1}. ${i < run.completed ? "✓" : i === run.completed && run.reason ? "×" : "–"} ${s.kind} ${s.target} ${interpolateTest(s.value, run.parameters)}`,
    ),
    run.actual !== undefined ? `Actual: ${run.actual}` : "",
    run.page,
    run.reason,
    "Screenshot and console omitted because they may contain credentials.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function exportBrowserTest(test: BrowserTestVersion) {
  const problems = browserTestProblems(test);
  if (problems.length) throw new Error(problems.join("\n"));
  return `// npm i -D @playwright/test && npx playwright install chromium
// Set T3_ORIGIN to the authorized deployment and T3_<name> for each parameter.
// npx playwright test browser.spec.js
const { test, expect } = require("@playwright/test");
const spec = ${JSON.stringify(test, null, 2)};
test.use({ serviceWorkers:"block", trace:"off", screenshot:"off", video:"off" });
test(spec.name, async ({page,context}) => {
  const origin = process.env.T3_ORIGIN || new URL(spec.start).origin;
  if (!/^https?:/.test(origin) || new URL(origin).origin !== origin) throw Error("Invalid origin");
  const values = {};
  for (const p of spec.parameters) {
    values[p.name] = process.env["T3_"+p.name] ?? p.value;
    if (!values[p.name] && p.kind !== "default") throw Error("Missing "+p.name);
  }
  const resolve = value => value.replace(/\\{\\{(\\w+)\\}\\}/g, (_,name)=>values[name]);
  const address = value => origin + new URL(resolve(value)).pathname;
  const timeout = spec.timeout * 1000;
  test.setTimeout(timeout * (spec.steps.length+2)*2);
  page.setDefaultTimeout(timeout);
  let blocked = false;
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.username || url.password) {
      blocked = true;
      return route.abort();
    }
    const response = await route.fetch({maxRedirects:0,timeout});
    if (response.status() >= 300 && response.status() < 400 && response.status() !== 304) {
      blocked = true;
      return route.abort();
    }
    return route.fulfill({response});
  });
  const healthy = response => { if (!response?.ok()) throw Error("Page unavailable"); };
  healthy(await page.goto(address(spec.start)));
  let checked = false;
  for (const s of spec.steps) {
    if (blocked) throw Error("Outside approved site or redirect");
    const value = resolve(s.value);
    if (s.kind === "navigate") healthy(await page.goto(address(s.target)));
    else if (s.kind === "reload") healthy(await page.reload());
    else {
      const el = page.locator("css="+s.target);
      if (s.kind === "click") {
        await el.click();
        if (value) await page.waitForURL(address(value), {timeout});
      } else if (s.kind === "fill") await el.fill(value);
      else if (s.kind === "select") await el.selectOption({value});
      else {
        checked = true;
        await expect(el).toBeVisible({timeout});
        if (s.kind === "text") await expect.poll(async()=> (await el.innerText()).trim(),{timeout}).toBe(value.trim());
        else if (s.kind === "value") await expect(el).toHaveValue(value,{timeout});
        else if (s.kind !== "visible") throw Error("Unsupported check");
      }
    }
  }
  if (blocked || !checked) throw Error(blocked ? "Blocked request" : "No checks");
});
`;
}
