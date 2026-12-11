import { CustomModelSetting, TrimmedString, makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export interface AcpModelNameTransform {
  readonly modelNamePattern: string;
  readonly modelNameReplacement: string;
}

export const MAX_ACP_MODEL_NAME_PATTERN_LENGTH = 256;
export const MAX_ACP_MODEL_NAME_REPLACEMENT_LENGTH = 128;
export const MAX_ACP_MODEL_NAME_INPUT_LENGTH = 512;
const MAX_REGEX_NULLABLE_OPTIONALS = 8;
const MAX_REGEX_VARIABLE_REPEATS = 3;

// The body branch starts only with an escape, a character class, or a non-delimiter, so the
// alternatives never overlap and the matcher cannot backtrack exponentially. Every unescaped `/`
// therefore ends the pattern, and flags are letters only.
const REGEX_LITERAL_PATTERN = /^\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+)\/([a-zA-Z]*)$/;

interface Quantifier {
  readonly kind: "repeat" | "optional";
  readonly end: number;
  readonly lowerBound: number;
  /** `null` means unbounded (`{m,}`). */
  readonly upperBound: number | null;
}

/** Reads a quantifier at `start`, consuming a trailing lazy `?`; treats an invalid `{...}` as none. */
function readQuantifier(source: string, start: number): Quantifier | null {
  const consumeLazy = (end: number) => (source[end] === "?" ? end + 1 : end);
  const ch = source[start];
  if (ch === "*") {
    return { kind: "repeat", end: consumeLazy(start + 1), lowerBound: 0, upperBound: null };
  }
  if (ch === "+") {
    return { kind: "repeat", end: consumeLazy(start + 1), lowerBound: 1, upperBound: null };
  }
  if (ch === "?") {
    return { kind: "optional", end: consumeLazy(start + 1), lowerBound: 0, upperBound: 1 };
  }
  if (ch !== "{") return null;
  const match = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(start));
  if (match === null) return null;
  const lowerBound = Number(match[1]);
  const hasComma = match[2] !== undefined;
  const upperBound = !hasComma ? lowerBound : match[3] === "" ? null : Number(match[3]);
  // `{0,1}` repeats at most once, like `?`; anything that can run twice or more is a repeat.
  const kind: Quantifier["kind"] = upperBound === null || upperBound > 1 ? "repeat" : "optional";
  return { kind, end: consumeLazy(start + match[0].length), lowerBound, upperBound };
}

const exceedsRepeatBound = (quantifier: Quantifier) =>
  quantifier.lowerBound > 100 || (quantifier.upperBound !== null && quantifier.upperBound > 100);

/** An optional quantifier that can also match the empty string: `?` and `{0,1}`, not `{1}`. */
const isNullableOptional = (quantifier: Quantifier) =>
  quantifier.kind === "optional" && quantifier.lowerBound === 0 && quantifier.upperBound === 1;

/** A repeat that can match a variable number of characters; fixed counts like `{2}` cannot backtrack. */
const isVariableRepeat = (quantifier: Quantifier) =>
  quantifier.kind === "repeat" &&
  (quantifier.upperBound === null || quantifier.upperBound !== quantifier.lowerBound);

/**
 * Rejects patterns that can backtrack catastrophically or are needlessly risky: backreferences,
 * nested or branched repeat quantifiers, and repeat counts over 100. This is a static scan, not a
 * grammar, so it walks characters while skipping escapes and character classes.
 */
function hasUnsafeRegexPattern(source: string): boolean {
  interface Frame {
    hasRepeat: boolean;
    hasAlternation: boolean;
    hasOptional: boolean;
  }
  const stack: Array<Frame> = [{ hasRepeat: false, hasAlternation: false, hasOptional: false }];
  const current = () => stack[stack.length - 1]!;
  const markRepeat = () => {
    current().hasRepeat = true;
  };
  // Global limits catch long flat chains (`a?a?…`, `.*.*.*.*`) that no single frame can see.
  let totalOptionals = 0;
  let variableRepeats = 0;
  const countOptional = () => {
    totalOptionals += 1;
    return totalOptionals > MAX_REGEX_NULLABLE_OPTIONALS;
  };
  const countVariableRepeat = () => {
    variableRepeats += 1;
    return variableRepeats > MAX_REGEX_VARIABLE_REPEATS;
  };
  const checkBounds = (quantifier: Quantifier) => {
    if (exceedsRepeatBound(quantifier)) return true;
    if (quantifier.kind === "repeat") {
      markRepeat();
      if (isVariableRepeat(quantifier) && countVariableRepeat()) return true;
    } else if (isNullableOptional(quantifier)) {
      current().hasOptional = true;
      if (countOptional()) return true;
    }
    return false;
  };

  let index = 0;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === "\\") {
      const next = source[index + 1];
      if (next !== undefined) {
        if (next >= "1" && next <= "9") return true;
        if (next === "k" && source[index + 2] === "<") return true;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "[") {
      index += 1;
      while (index < source.length && source[index] !== "]") {
        index += source[index] === "\\" ? 2 : 1;
      }
      index += 1;
      const quantifier = readQuantifier(source, index);
      if (quantifier !== null) {
        if (checkBounds(quantifier)) return true;
        index = quantifier.end;
      }
      continue;
    }
    if (ch === "(") {
      stack.push({ hasRepeat: false, hasAlternation: false, hasOptional: false });
      index += 1;
      // Group prefix syntax (`(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`, `(?i:`) puts a `?`
      // right after `(`. It is not a quantifier, so skip it before scanning the group body.
      if (source[index] === "?") index += 1;
      continue;
    }
    if (ch === ")") {
      // A `)` with no open group means the pattern cannot compile; never pop the root frame.
      if (stack.length <= 1) return true;
      const frame = stack.pop()!;
      index += 1;
      const quantifier = readQuantifier(source, index);
      // A plain or optional-quantified group is an atom: its nested hazards only matter once an
      // outer group repeats, and a top-level alternation alone is fine.
      const propagateToParent = () => {
        if (frame.hasRepeat) markRepeat();
        if (frame.hasAlternation) current().hasAlternation = true;
        if (frame.hasOptional) current().hasOptional = true;
      };
      if (quantifier === null) {
        propagateToParent();
        continue;
      }
      if (exceedsRepeatBound(quantifier)) return true;
      if (quantifier.kind === "repeat") {
        // A repeated group body that can match a position in more than one way explodes the
        // matcher, e.g. `(a?a)+` yields Fibonacci backtracking even with a single nullable
        // optional, so reject any inner repeat, alternation, or nullable optional.
        if (frame.hasRepeat || frame.hasAlternation || frame.hasOptional) {
          return true;
        }
        markRepeat();
        if (isVariableRepeat(quantifier) && countVariableRepeat()) return true;
      } else {
        propagateToParent();
        if (isNullableOptional(quantifier)) {
          current().hasOptional = true;
          if (countOptional()) return true;
        }
      }
      index = quantifier.end;
      continue;
    }
    if (ch === "|") {
      current().hasAlternation = true;
      index += 1;
      continue;
    }
    if (ch === "*" || ch === "+") {
      markRepeat();
      if (countVariableRepeat()) return true;
      index += 1;
      if (source[index] === "?") index += 1;
      continue;
    }
    if (ch === "?") {
      current().hasOptional = true;
      if (countOptional()) return true;
      index += 1;
      if (source[index] === "?") index += 1;
      continue;
    }
    if (ch === "{") {
      const quantifier = readQuantifier(source, index);
      if (quantifier !== null) {
        if (checkBounds(quantifier)) return true;
        index = quantifier.end;
        continue;
      }
    }
    index += 1;
  }
  return false;
}

function compileAcpModelNameRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_ACP_MODEL_NAME_PATTERN_LENGTH) return null;
  try {
    const literalMatch = REGEX_LITERAL_PATTERN.exec(trimmed);
    if (literalMatch !== null) {
      if (hasUnsafeRegexPattern(literalMatch[1]!)) return null;
      return new RegExp(literalMatch[1]!, literalMatch[2]!);
    }
    if (hasUnsafeRegexPattern(trimmed)) return null;
    return new RegExp(trimmed, "g");
  } catch {
    return null;
  }
}

export function makeAcpModelNameFormatter(
  transform?: AcpModelNameTransform,
): (name: string) => string {
  if (transform === undefined) return (name) => name;
  if (transform.modelNameReplacement.length > MAX_ACP_MODEL_NAME_REPLACEMENT_LENGTH) {
    return (name) => name;
  }
  const regex = compileAcpModelNameRegex(transform.modelNamePattern);
  if (regex === null) return (name) => name;
  return (name) => {
    if (name.length > MAX_ACP_MODEL_NAME_INPUT_LENGTH) return name;
    try {
      regex.lastIndex = 0;
      const replaced = name.replace(regex, transform.modelNameReplacement).trim();
      return replaced.length > 0 ? replaced : name;
    } catch {
      return name;
    }
  };
}

const ValidOptionalRegexString = TrimmedString.check(
  Schema.isMaxLength(MAX_ACP_MODEL_NAME_PATTERN_LENGTH),
  Schema.makeFilter(
    (value: string) =>
      value.length === 0 ||
      compileAcpModelNameRegex(value) !== null ||
      "Must be a valid JavaScript regular expression.",
  ),
);

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "ACP source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
        providerSettingsForm: {
          placeholder: "Registry default",
          clearWhenEmpty: "omit",
          layout: "stacked",
          font: "mono",
        },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    modelNamePattern: ValidOptionalRegexString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Model name regex",
        description:
          "Optional regex matched against discovered model names to rewrite them in the UI (model IDs stay unchanged). Supports plain patterns or /pattern/flags.",
        providerSettingsForm: {
          placeholder: "e.g. ^Fireworks:\\s*accounts/fireworks/models/",
          clearWhenEmpty: "omit",
          layout: "stacked",
          font: "mono",
        },
      }),
    ),
    modelNameReplacement: Schema.String.check(
      Schema.isMaxLength(MAX_ACP_MODEL_NAME_REPLACEMENT_LENGTH),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Model name replacement",
        description:
          "Replacement text for matches of Model name regex (supports $1, $2 capture groups). Leave empty to strip matched text.",
        providerSettingsForm: {
          placeholder: "Leave empty to strip",
          clearWhenEmpty: "omit",
          preserveWhitespace: true,
          layout: "stacked",
          font: "mono",
        },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [
      "source",
      "agentId",
      "commandPath",
      "authMethodId",
      "modelNamePattern",
      "modelNameReplacement",
    ],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;
