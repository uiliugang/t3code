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
  type IncidentReport,
  type IncidentRound,
  type IncidentRule,
  IncidentSite,
  IncidentTarget,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const IncidentPolicy = Schema.Struct({
  environment: Schema.String,
  observationMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 7 * 86_400_000 })),
  ),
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
export const DEFAULT_OBSERVATION_MS = 86_400_000;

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
  if (["unknown", "running", "approval"].includes(session)) return false;
  return !pr || pr.state === "closed" || round.recurrence !== null;
}

export function safeSessionLink(value: string | null | undefined) {
  if (!value || value.length > 2048) return null;
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return null;
  if (value.startsWith("/")) {
    if (value.startsWith("//")) return null;
    try {
      const parsed = new URL(value, "https://same-environment.invalid");
      return parsed.origin === "https://same-environment.invalid" &&
        !parsed.pathname.startsWith("//")
        ? parsed.pathname + parsed.search + parsed.hash
        : null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

export function reportReason(report: IncidentReport) {
  if (report.reason) return report.reason;
  if (report.session === "worktree-failed") return "worktree-failed";
  if (report.session === "model-unavailable") return "model-unavailable";
  if (report.session === "cancelled") return "cancelled";
  if (report.session === "denied") return "approval-denied";
  if (report.pr?.state === "closed") return "pr-closed";
  if (report.tests === "failed" || report.tests === "partial") return "tests-failed";
  return null;
}

export function needsVerification(round: IncidentRound) {
  if (round.recurrence) return false;
  const { session, pr } = round.report;
  if (pr?.state === "merged" && pr.merge && pr.mergedAt !== null && !round.syncFailed) return false;
  if (["unknown", "running", "approval"].includes(session)) return true;
  if (pr !== null) return ["open", "inaccessible", "sync-failed", "merged"].includes(pr.state);
  return ["completed", "denied", "failed"].includes(session);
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

function withoutPending(round: IncidentRound): IncidentRound {
  if (round.pending === undefined) return round;
  const { pending: _pending, ...rest } = round;
  return rest;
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
    windowMs?: number;
  },
): IncidentRound {
  const pr = round.report.pr;
  if (pr?.state !== "merged") return round;
  if (!pr.merge || pr.mergedAt === null) {
    if (round.recurrence) return round;
    return {
      ...round,
      gap: round.gap ?? "unverified",
      observedFrom: null,
      passedAt: null,
      pending: "unverified",
    };
  }
  if (round.recurrence) return round;
  const { runtime, startedAt, now, contains, single, completeFrom } = input;
  const windowMs = input.windowMs ?? DEFAULT_OBSERVATION_MS;
  const included = runtime ? (contains.get(runtime) ?? null) : null;
  const eligible = included === true && startedAt >= pr.mergedAt && startedAt <= now;
  const deployment =
    round.deployment ?? (eligible && runtime ? { build: runtime, at: startedAt } : null);
  if (!deployment) {
    const pending =
      runtime === null ? "unknown-build" : included === false ? "excluded" : "unverified";
    return {
      ...round,
      deployment: null,
      gap: pending === "excluded" ? null : "unverified",
      observedFrom: null,
      passedAt: null,
      pending,
    };
  }
  const events = input.events.filter((e) => e.at >= deployment.at && e.at <= now);
  const recurrence = events.find((e) => e.build && contains.get(e.build) === true) ?? null;
  if (recurrence) return { ...withoutPending(round), deployment, recurrence };
  const gap = !single
    ? "mixed"
    : included === false
      ? "rollback"
      : !eligible || events.some((e) => !e.build || contains.get(e.build) == null)
        ? "unverified"
        : events.some((e) => e.build && contains.get(e.build) === false)
          ? "mixed"
          : completeFrom === null
            ? "coverage"
            : null;
  if (gap || completeFrom === null) {
    return {
      ...withoutPending(round),
      deployment,
      gap: gap ?? "coverage",
      observedFrom: null,
      passedAt: null,
    };
  }
  const observedFrom = Math.max(deployment.at, startedAt, round.observedFrom ?? completeFrom);
  const passedAt = now - observedFrom >= windowMs ? (round.passedAt ?? now) : null;
  return { ...withoutPending(round), deployment, observedFrom, passedAt, gap: null };
}
