import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
  IncidentCommit,
  type IncidentEvent,
  type IncidentRound,
  type IncidentRule,
  IncidentSite,
  IncidentTarget,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const IncidentPolicy = Schema.Struct({
  environment: Schema.String,
  grants: Schema.Array(
    Schema.Struct({
      session: AuthSessionId,
      manage: Schema.Boolean,
      repository: Schema.Boolean,
      repair: Schema.Boolean,
      pullRequests: Schema.Boolean,
    }),
  ),
  repair: Schema.optionalKey(
    Schema.Struct({
      target: IncidentTarget,
      checkout: Schema.String,
      runner: Schema.String,
      goodBuild: Schema.optionalKey(IncidentCommit),
      references: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            site: IncidentSite,
            number: Schema.Int.check(Schema.isGreaterThan(0)),
          }),
        ),
      ),
    }),
  ),
});
export type IncidentPolicy = typeof IncidentPolicy.Type;
export type RepairConfig = NonNullable<IncidentPolicy["repair"]>;

export function permissions(
  policy: IncidentPolicy,
  session: AuthSessionId,
  scopes: readonly AuthEnvironmentScope[],
) {
  const grant = policy.grants.find((g) => g.session === session);
  if (!grant || !scopes.includes(AuthDiagnosticsReadScope)) return null;
  const manage = grant.manage && scopes.includes(AuthEnvironmentMaintainScope);
  const repository = grant.repository && scopes.includes(AuthFilesystemReadScope);
  const repair =
    manage &&
    repository &&
    grant.repair &&
    grant.pullRequests &&
    scopes.includes(AuthOrchestrationOperateScope) &&
    scopes.includes(AuthFilesystemWriteScope) &&
    scopes.includes(AuthSourceControlWriteScope);
  return { manage, repository, repair, pullRequests: repository && grant.pullRequests };
}

export function sameTarget(a: IncidentTarget | undefined, b: IncidentTarget) {
  return (
    a?.repository === b.repository &&
    a.branch === b.branch &&
    a.base === b.base &&
    a.account === b.account &&
    a.model === b.model
  );
}

export function retryAllowed(round: IncidentRound) {
  const { session, pr } = round.report;
  if (round.syncFailed || ["unknown", "running", "approval"].includes(session)) return false;
  return !pr || pr.state === "closed" || round.recurrence !== null;
}

export function ruleWindow(
  rule: IncidentRule,
  events: readonly IncidentEvent[],
  previous?: IncidentRound,
) {
  if (
    rule.enabledAt === null ||
    (previous && (!previous.recurrence || !rule.recurrence || !retryAllowed(previous)))
  )
    return null;
  const since = Math.max(rule.enabledAt, previous?.recurrence?.at ?? 0);
  const fresh = events.filter((event) => event.at >= since);
  if (!fresh.length) return null;
  const times = fresh.map((event) => event.at);
  const duration = rule.minutes * 60_000;
  return {
    start: Math.max(since, Math.min(...times) - duration),
    end: Math.max(...times),
    duration,
    ids: fresh.map((event) => event.id),
  };
}

export function observe(
  round: IncidentRound,
  input: {
    now: number;
    runtime: string | null;
    startedAt: number;
    completeFrom: number | null;
    single: boolean;
    events: readonly IncidentEvent[];
    contains: ReadonlyMap<string, boolean | null>;
  },
): IncidentRound {
  const pr = round.report.pr;
  if (pr?.state !== "merged" || !pr.merge || pr.mergedAt === null || round.recurrence) return round;
  const { runtime, startedAt, now, contains, single, completeFrom } = input;
  const included = runtime ? contains.get(runtime) : null;
  const eligible = included && startedAt >= pr.mergedAt && startedAt <= now;
  const deployment =
    round.deployment ?? (runtime && eligible ? { build: runtime, at: startedAt } : null);
  const events = deployment ? input.events.filter((e) => e.at >= deployment.at && e.at <= now) : [];
  const recurrence = events.find((e) => e.build && contains.get(e.build)) ?? null;
  if (recurrence) return { ...round, deployment, recurrence };
  const gap = !single
    ? "mixed"
    : included === false
      ? "rollback"
      : !eligible || events.some((e) => !e.build || contains.get(e.build) == null)
        ? "unverified"
        : events.some((e) => e.build && !contains.get(e.build))
          ? "mixed"
          : completeFrom === null
            ? "coverage"
            : null;
  if (!deployment || gap || completeFrom === null) {
    return { ...round, deployment, gap, observedFrom: null, passedAt: null };
  }
  const observedFrom = Math.max(deployment.at, startedAt, round.observedFrom ?? completeFrom);
  const passedAt = now - observedFrom >= 86_400_000 ? (round.passedAt ?? now) : null;
  return { ...round, deployment, observedFrom, passedAt, gap: null };
}
