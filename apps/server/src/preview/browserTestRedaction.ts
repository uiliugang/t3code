import type {
  BrowserTestDraft,
  BrowserTestRule,
  BrowserTestRun,
  BrowserTestStep,
} from "@t3tools/contracts";
import {
  browserTestOrigin,
  recordedAddress,
  sensitiveField,
  sensitiveValue,
} from "@t3tools/shared/browserTest";

const parameterPattern = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;
const placeholderPattern = /\{\{[A-Za-z][A-Za-z0-9_]*\}\}/;

export const stripTestPlaceholders = (value: string) => value.replace(parameterPattern, "param");

const placeholderNames = (value: string) =>
  Array.from(value.matchAll(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g), (match) => match[1] ?? "");

const secretNamed = (test: Pick<BrowserTestDraft, "parameters">) =>
  new Set(
    test.parameters
      .filter(
        (parameter) =>
          parameter.kind === "secret" ||
          sensitiveField.test(parameter.name) ||
          sensitiveValue.test(stripTestPlaceholders(parameter.value)) ||
          sensitiveField.test(stripTestPlaceholders(parameter.value)),
      )
      .map((parameter) => parameter.name),
  );

const addressNeedsRedaction = (value: string, secretNames: ReadonlySet<string>) => {
  if (!value) return false;
  const stripped = stripTestPlaceholders(value);
  return (
    /[?#]/.test(value) ||
    /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value) ||
    sensitiveValue.test(stripped) ||
    sensitiveField.test(stripped) ||
    placeholderNames(value).some((name) => secretNames.has(name))
  );
};

export function browserTestStepSensitive(
  step: BrowserTestStep,
  test: Pick<BrowserTestDraft, "parameters">,
) {
  const secretNames = secretNamed(test);
  const target = stripTestPlaceholders(step.target);
  const value = stripTestPlaceholders(step.value);
  if (sensitiveField.test(target) || sensitiveValue.test(target)) return true;
  if (step.value.includes("{{SECRET}}") || sensitiveField.test(value) || sensitiveValue.test(value))
    return true;
  if (placeholderNames(step.value).some((name) => secretNames.has(name))) return true;
  return (
    (step.kind === "navigate" && addressNeedsRedaction(step.target, secretNames)) ||
    (step.kind === "click" && addressNeedsRedaction(step.value, secretNames))
  );
}

export function isSensitiveBrowserTest(test: BrowserTestDraft) {
  if (secretNamed(test).size > 0) return true;
  if (addressNeedsRedaction(test.start, secretNamed(test))) return true;
  return test.steps.some((step) => browserTestStepSensitive(step, test));
}

const sanitizeAddress = (
  value: string,
  rawLiterals: ReadonlySet<string>,
  markSecret: () => void,
) => {
  let current = value;
  for (const literal of rawLiterals) {
    if (literal && current.includes(literal)) {
      current = current.split(literal).join("{{SECRET}}");
    }
  }
  if (!current) return current;
  const stripped = stripTestPlaceholders(current);
  const path = stripped.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").split(/[?#]/)[0] ?? "";
  const pathSensitive = path.split("/").some((part) => sensitiveValue.test(part));
  const hasQueryOrCredentials =
    /[?#]/.test(current) || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(current);
  if (!pathSensitive && !hasQueryOrCredentials) {
    if (current.includes("{{SECRET}}")) markSecret();
    return current;
  }
  const placeholders: string[] = [];
  const marked = current.replace(placeholderPattern, (match) => {
    placeholders.push(match);
    return `__T3P${placeholders.length - 1}__`;
  });
  const restore = (part: string) =>
    part.replace(/__T3P(\d+)__/g, (_, index: string) => placeholders[Number(index)] ?? "");
  const url = URL.parse(marked);
  if (!url) {
    markSecret();
    return "{{SECRET}}";
  }
  const segments = url.pathname.split("/").map((part) => {
    const restored = restore(part);
    if (!sensitiveValue.test(stripTestPlaceholders(restored))) return restored;
    markSecret();
    return "{{SECRET}}";
  });
  if (sensitiveValue.test(stripTestPlaceholders(restore(url.username + url.password))))
    markSecret();
  const next = `${url.protocol}//${url.host}${segments.join("/")}`;
  if (next.includes("{{SECRET}}")) markSecret();
  return next;
};

export function sanitizeBrowserTestDefinition<T extends BrowserTestDraft>(test: T): T {
  const rawLiterals = new Set<string>();
  const sensitiveReferenced = new Set<string>();
  for (const parameter of test.parameters) {
    if (
      parameter.kind === "secret" ||
      sensitiveField.test(parameter.name) ||
      sensitiveValue.test(stripTestPlaceholders(parameter.value))
    ) {
      if (parameter.value) rawLiterals.add(parameter.value);
    }
  }
  for (const step of test.steps) {
    const targetSensitive = sensitiveField.test(stripTestPlaceholders(step.target));
    if (targetSensitive && step.value && !placeholderPattern.test(step.value))
      rawLiterals.add(step.value);
    if (targetSensitive) {
      for (const name of placeholderNames(step.value)) sensitiveReferenced.add(name);
    }
  }
  for (const parameter of test.parameters) {
    if (sensitiveReferenced.has(parameter.name) && parameter.value)
      rawLiterals.add(parameter.value);
  }
  let secretPlaceholderUsed = false;
  const markSecret = () => {
    secretPlaceholderUsed = true;
  };
  let parameters = test.parameters.map((parameter) => {
    const secret =
      parameter.kind === "secret" ||
      sensitiveReferenced.has(parameter.name) ||
      sensitiveField.test(parameter.name) ||
      sensitiveValue.test(stripTestPlaceholders(parameter.value)) ||
      rawLiterals.has(parameter.value);
    return secret ? { ...parameter, kind: "secret" as const, value: "" } : parameter;
  });
  const secretNames = new Set(
    parameters
      .filter((parameter) => parameter.kind === "secret")
      .map((parameter) => parameter.name),
  );
  const replaceValue = (value: string) => {
    let next = value;
    for (const literal of rawLiterals) {
      if (literal && next.includes(literal)) {
        next = next.split(literal).join("{{SECRET}}");
        markSecret();
      }
    }
    if (sensitiveValue.test(stripTestPlaceholders(next))) {
      markSecret();
      return "{{SECRET}}";
    }
    if (next.includes("{{SECRET}}")) markSecret();
    return next;
  };
  const steps = test.steps.map((step) => {
    let target = step.target;
    let value = step.value;
    if (step.kind === "navigate") target = sanitizeAddress(target, rawLiterals, markSecret);
    else target = replaceValue(target);
    if (step.kind === "click" && value) value = sanitizeAddress(value, rawLiterals, markSecret);
    else value = replaceValue(value);
    if (["fill", "select", "value", "text"].includes(step.kind)) {
      const targetSensitive = sensitiveField.test(stripTestPlaceholders(target));
      const referencesSecret = placeholderNames(value).some((name) => secretNames.has(name));
      if (targetSensitive && value && !referencesSecret) {
        value = "{{SECRET}}";
        markSecret();
      }
    }
    if (value.includes("{{SECRET}}")) markSecret();
    return { ...step, target, value };
  });
  const start = sanitizeAddress(test.start, rawLiterals, markSecret);
  if (start.includes("{{SECRET}}")) markSecret();
  if (secretPlaceholderUsed && !parameters.some((parameter) => parameter.name === "SECRET")) {
    parameters = [...parameters, { name: "SECRET", kind: "secret" as const, value: "" }];
  } else if (secretPlaceholderUsed) {
    parameters = parameters.map((parameter) =>
      parameter.name === "SECRET" && parameter.kind !== "secret"
        ? { ...parameter, kind: "secret" as const, value: "" }
        : parameter,
    );
  }
  return { ...test, start, parameters, steps };
}

const redactLiteral = (value: string, literals: ReadonlySet<string>) => {
  let next = value;
  for (const literal of literals) {
    if (literal && next.includes(literal)) next = next.split(literal).join("[redacted]");
  }
  return next;
};

export function redactBrowserTestRun(run: BrowserTestRun): BrowserTestRun {
  const original = run.test;
  const test = sanitizeBrowserTestDefinition(original);
  const secretNames = new Set([...secretNamed(original), ...secretNamed(test)]);
  const sensitive = isSensitiveBrowserTest(original) || isSensitiveBrowserTest(test);
  const literals = new Set<string>();
  for (const parameter of original.parameters) {
    if (secretNames.has(parameter.name) && parameter.value) literals.add(parameter.value);
  }
  for (const [name, value] of Object.entries(run.parameters)) {
    if (secretNames.has(name) && value) literals.add(value);
  }
  const parameters = Object.fromEntries(
    Object.entries(run.parameters).map(([name, value]) => {
      const valueStripped = stripTestPlaceholders(value);
      const redact =
        secretNames.has(name) ||
        sensitiveField.test(name) ||
        sensitiveValue.test(valueStripped) ||
        sensitiveField.test(valueStripped) ||
        literals.has(value);
      return [name, redact ? "[redacted]" : redactLiteral(value, literals)];
    }),
  );
  const origin =
    browserTestOrigin(run.origin) ?? run.origin.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1");
  const pageText = redactLiteral(run.page, literals);
  const pageSensitive =
    sensitive ||
    (literals.size > 0 && Array.from(literals).some((literal) => run.page.includes(literal))) ||
    sensitiveValue.test(stripTestPlaceholders(pageText)) ||
    sensitiveField.test(stripTestPlaceholders(pageText));
  const actualText = run.actual === undefined ? undefined : redactLiteral(run.actual, literals);
  const actualSensitive =
    actualText !== undefined &&
    (pageSensitive ||
      (literals.size > 0 && actualText !== run.actual) ||
      sensitiveValue.test(stripTestPlaceholders(actualText)) ||
      sensitiveField.test(stripTestPlaceholders(actualText)));
  const reason = redactLiteral(run.reason, literals);
  return {
    ...run,
    origin,
    test,
    parameters,
    reason: sensitiveValue.test(stripTestPlaceholders(reason)) ? "[redacted]" : reason,
    page: pageSensitive ? origin : recordedAddress(pageText).slice(0, 2048),
    ...(actualText === undefined ? {} : { actual: actualSensitive ? "[redacted]" : actualText }),
  };
}

export function redactBrowserTestRule(
  rule: BrowserTestRule,
  test?: Pick<BrowserTestDraft, "parameters">,
): BrowserTestRule {
  const secretNames = test === undefined ? new Set<string>() : secretNamed(test);
  const values = Object.fromEntries(
    Object.entries(rule.values).map(([name, value]) => {
      const stripped = stripTestPlaceholders(value);
      const redact =
        secretNames.has(name) ||
        sensitiveField.test(name) ||
        sensitiveValue.test(stripped) ||
        value === "[redacted]";
      return [name, redact ? "[redacted]" : value];
    }),
  );
  return {
    ...rule,
    origin:
      browserTestOrigin(rule.origin) ??
      rule.origin.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1"),
    values,
  };
}
