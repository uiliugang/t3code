import type { ToolScope } from "@t3tools/contracts";

export type ToolScopeKind = "skills" | "managedSkills" | "mcpServers";

export interface CompileToolScopeInput {
  readonly scope: ToolScope | undefined;
  readonly kind?: ToolScopeKind | undefined;
  readonly availableNames: ReadonlyArray<string>;
  readonly projectPermittedNames?: ReadonlyArray<string> | undefined;
  readonly threadResolvedNames?: ReadonlyArray<string> | undefined;
  readonly caseInsensitive?: boolean | undefined;
}

export interface CompiledToolScope {
  readonly allowedNames: ReadonlyArray<string>;
  readonly disabledNames: ReadonlyArray<string>;
  readonly missingRequired: ReadonlyArray<string>;
  readonly missingOptional: ReadonlyArray<string>;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function defaultCaseInsensitive(kind: ToolScopeKind | undefined): boolean {
  return kind !== "mcpServers";
}

function makeNormalizer(caseInsensitive: boolean): (name: string) => string {
  return caseInsensitive ? (name) => name.trim().toLowerCase() : (name) => name.trim();
}

function uniqueSorted(
  names: ReadonlyArray<string>,
  normalize: (name: string) => string,
): Array<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalize(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result.sort(compareStrings);
}

/**
 * Compiles a tool scope against available, project-permitted, and thread-resolved sets.
 * Enforces `effective = threadResolved ∩ projectPermitted ∩ agentPermitted`.
 * Strictly distinguishes `undefined`, `inherit`, and `allowlist` with `include: []`.
 */
export function compileToolScope(input: CompileToolScopeInput): CompiledToolScope {
  const caseInsensitive = input.caseInsensitive ?? defaultCaseInsensitive(input.kind);
  const normalize = makeNormalizer(caseInsensitive);

  const canonicalAvailable = uniqueSorted(input.availableNames, normalize);
  const projectPermittedSet = new Set(
    (input.projectPermittedNames ?? input.availableNames).map(normalize),
  );
  const threadResolvedSet = new Set(
    (input.threadResolvedNames ?? input.projectPermittedNames ?? input.availableNames).map(
      normalize,
    ),
  );

  const excludedSet =
    input.scope?.mode === "inherit" ? new Set((input.scope.exclude ?? []).map(normalize)) : null;
  const allowlistSet =
    input.scope?.mode === "allowlist" ? new Set(input.scope.include.map(normalize)) : null;

  const allowedNames: Array<string> = [];
  const disabledNames: Array<string> = [];
  const allowedKeys = new Set<string>();

  for (const name of canonicalAvailable) {
    const key = normalize(name);
    const agentPermitted =
      allowlistSet !== null
        ? allowlistSet.has(key)
        : excludedSet !== null
          ? !excludedSet.has(key)
          : true;
    if (agentPermitted && projectPermittedSet.has(key) && threadResolvedSet.has(key)) {
      allowedNames.push(name);
      allowedKeys.add(key);
    } else {
      disabledNames.push(name);
    }
  }

  const requiredNames = uniqueSorted(input.scope?.required ?? [], normalize);
  const requiredKeys = new Set(requiredNames.map(normalize));
  const missingRequired = requiredNames.filter((name) => !allowedKeys.has(normalize(name)));

  const missingOptional =
    input.scope?.mode === "allowlist"
      ? uniqueSorted(input.scope.include, normalize).filter((name) => {
          const key = normalize(name);
          return !requiredKeys.has(key) && !allowedKeys.has(key);
        })
      : [];

  return {
    allowedNames,
    disabledNames,
    missingRequired,
    missingOptional,
  };
}
