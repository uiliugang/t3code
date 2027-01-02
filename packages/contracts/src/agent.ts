import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AgentId = TrimmedNonEmptyString.check(Schema.isMaxLength(80)).pipe(
  Schema.brand("AgentId"),
);
export type AgentId = typeof AgentId.Type;

export const AgentRef = Schema.Struct({
  ownerEnvironmentId: EnvironmentId,
  agentId: AgentId,
});
export type AgentRef = typeof AgentRef.Type;

const ToolScopeNameList = Schema.Array(TrimmedNonEmptyString);

const normalizeScopeName = (name: string): string => name.trim().toLowerCase();

export const ToolScopeInherit = Schema.Struct({
  mode: Schema.Literal("inherit"),
  exclude: Schema.optionalKey(ToolScopeNameList),
  required: Schema.optionalKey(ToolScopeNameList),
}).check(
  Schema.makeFilter((scope) => {
    if (!scope.exclude?.length || !scope.required?.length) return true;
    const excluded = new Set(scope.exclude.map(normalizeScopeName));
    const conflict = scope.required.find((name) => excluded.has(normalizeScopeName(name)));
    return conflict === undefined ? true : `Required tool "${conflict}" cannot also be in exclude.`;
  }),
);
export type ToolScopeInherit = typeof ToolScopeInherit.Type;

export const ToolScopeAllowlist = Schema.Struct({
  mode: Schema.Literal("allowlist"),
  include: ToolScopeNameList,
  required: Schema.optionalKey(ToolScopeNameList),
}).check(
  Schema.makeFilter((scope) => {
    if (!scope.required?.length) return true;
    const included = new Set(scope.include.map(normalizeScopeName));
    const missing = scope.required.find((name) => !included.has(normalizeScopeName(name)));
    return missing === undefined
      ? true
      : `Required tool "${missing}" must be included in allowlist.`;
  }),
);
export type ToolScopeAllowlist = typeof ToolScopeAllowlist.Type;

export const ToolScope = Schema.Union([ToolScopeInherit, ToolScopeAllowlist]);
export type ToolScope = typeof ToolScope.Type;

export const AgentModelTargetWeight = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThan(0),
);

export const AgentModelTarget = Schema.Struct({
  environmentId: Schema.optionalKey(EnvironmentId),
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
  weight: Schema.optionalKey(AgentModelTargetWeight),
});
export type AgentModelTarget = typeof AgentModelTarget.Type;

export const AgentModelConfig = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("direct"),
    target: AgentModelTarget,
  }),
  Schema.Struct({
    kind: Schema.Literal("virtual"),
    virtualModelId: TrimmedNonEmptyString,
  }),
]);
export type AgentModelConfig = typeof AgentModelConfig.Type;

export const Agent = Schema.Struct({
  id: AgentId,
  slug: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32_000))),
  model: AgentModelConfig,
  skills: Schema.optionalKey(ToolScope),
  mcp: Schema.optionalKey(ToolScope),
});
export type Agent = typeof Agent.Type;

export const AgentSnapshot = Schema.Struct({
  ref: AgentRef,
  revision: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  instructions: Schema.optionalKey(Schema.String),
  skills: Schema.optionalKey(ToolScope),
  mcp: Schema.optionalKey(ToolScope),
  virtualModelId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AgentSnapshot = typeof AgentSnapshot.Type;

export const AgentsMap = Schema.Record(AgentId, Agent);
export type AgentsMap = typeof AgentsMap.Type;

export function agentSlug(agent: { readonly name: string; readonly slug?: string }): string {
  return (
    agent.slug ??
    agent.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
  );
}

export function computeAgentSnapshotRevision(input: {
  readonly name: string;
  readonly instructions?: string | undefined;
  readonly skills?: ToolScope | undefined;
  readonly mcp?: ToolScope | undefined;
  readonly virtualModelId?: string | undefined;
}): string {
  return canonicalJsonDigest({
    name: input.name,
    instructions: input.instructions,
    skills: input.skills,
    mcp: input.mcp,
    virtualModelId: input.virtualModelId,
  });
}
