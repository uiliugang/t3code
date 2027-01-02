import {
  AuthSessionId,
  type AuthEnvironmentScope,
  type IncidentAction,
  IncidentCommit,
  IncidentError,
  IncidentEvent,
  type IncidentFailureReason,
  type IncidentQuery,
  type IncidentReport,
  type IncidentRound,
  IncidentRule,
  IncidentScan,
  type IncidentSnapshot,
  IncidentSummary,
  type IncidentSite,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as IncidentLog from "./IncidentLog.ts";
import * as IncidentRepair from "./IncidentRepair.ts";
import {
  DEFAULT_OBSERVATION_MS,
  IncidentPolicy,
  needsVerification,
  observe,
  permissions,
  reportReason,
  retryAllowed,
  ruleWindow,
  safeSessionLink,
  sameTarget,
  type RepairConfig,
} from "./incidentPolicy.ts";

const State = Schema.Struct({
  owner: Schema.NullOr(AuthSessionId),
  enabledAt: Schema.NullOr(Schema.Int),
  lastSuccess: Schema.NullOr(Schema.Int),
  rules: Schema.Array(IncidentRule),
  scans: Schema.Array(IncidentScan),
  incidents: Schema.Array(IncidentSummary),
});
type State = typeof State.Type;
const empty: State = {
  owner: null,
  enabledAt: null,
  lastSuccess: null,
  rules: [],
  scans: [],
  incidents: [],
};
const isCommit = Schema.is(IncidentCommit);
const isIncidentError = Schema.is(IncidentError);
const encodeState = Schema.encodeEffect(Schema.fromJsonString(State));
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(IncidentEvent));
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(State));
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(IncidentEvent));
const decodePolicy = Schema.decodeUnknownEffect(Schema.fromJsonString(IncidentPolicy));
const denied = new IncidentError({ reason: "denied" });
const stale = new IncidentError({ reason: "stale" });
const storage = (error: unknown) =>
  isIncidentError(error) ? error : new IncidentError({ reason: "storage" });
const interval = 15 * 60_000;
type Caller = {
  readonly sessionId: AuthSessionId;
  readonly scopes: readonly AuthEnvironmentScope[];
};
type Scan = typeof IncidentScan.Type;

function unverified(item: IncidentSummary, round: IncidentRound) {
  return latest(item, {
    ...round,
    ...(round.report.pr?.state === "merged" && !round.deployment
      ? { pending: "unverified" as const }
      : {}),
    gap: "unverified",
    observedFrom: null,
    passedAt: null,
  });
}
function scanned(state: State, scan: Scan): State {
  return {
    ...state,
    incidents:
      scan.status === "complete"
        ? state.incidents
        : state.incidents.map((item) => {
            const round = item.rounds.at(-1);
            if (!round) return item;
            if (scan.status === "revoked") return unverified(item, round);
            if (round.recurrence || !round.deployment) return item;
            return latest(item, { ...round, gap: "coverage", observedFrom: null, passedAt: null });
          }),
    scans: [scan, ...state.scans.slice(0, 95)],
    lastSuccess: scan.status === "complete" ? scan.until : state.lastSuccess,
  };
}
function stopped(state: State, now: number, status: "disabled" | "revoked"): State {
  return scanned(
    {
      ...state,
      owner: null,
      enabledAt: null,
      rules: state.rules.map((r) => ({ ...r, enabledAt: null })),
    },
    { from: state.scans[0]?.until ?? state.enabledAt ?? now, until: now, manual: false, status },
  );
}
function updated(state: State, item: IncidentSummary): State {
  return { ...state, incidents: [item, ...state.incidents.filter((i) => i.key !== item.key)] };
}
function latest(item: IncidentSummary, round: IncidentRound): IncidentSummary {
  return { ...item, rounds: [...item.rounds.slice(0, -1), round] };
}
function reported(
  round: IncidentRound,
  report: IncidentReport | null,
  fallback?: IncidentFailureReason,
): IncidentRound {
  const prior = round.report.pr;
  const priorSession = round.report.session;
  if (
    !report ||
    (priorSession === "completed" && report.session !== "completed") ||
    (!["unknown", "running", "approval"].includes(priorSession) &&
      ["unknown", "running", "approval"].includes(report.session)) ||
    (prior && prior.number !== report.pr?.number) ||
    (prior?.state === "merged" &&
      (report.pr?.state !== "merged" ||
        (prior.merge !== null && prior.merge !== report.pr.merge) ||
        (prior.mergedAt !== null && prior.mergedAt !== report.pr.mergedAt))) ||
    (report.pr?.mergedAt != null && report.pr.mergedAt < round.started)
  ) {
    const reason = reportReason(round.report) ?? fallback ?? null;
    const link = safeSessionLink(round.report.sessionUrl);
    return {
      ...round,
      syncFailed: true,
      report: {
        ...round.report,
        ...(reason !== null || round.report.reason !== undefined ? { reason } : {}),
        ...(link !== null || round.report.sessionUrl !== undefined ? { sessionUrl: link } : {}),
      },
    };
  }
  const reason = reportReason(report);
  const link = safeSessionLink(report.sessionUrl);
  return {
    ...round,
    report: {
      ...report,
      ...(reason !== null || report.reason !== undefined ? { reason } : {}),
      ...(link !== null || report.sessionUrl !== undefined ? { sessionUrl: link } : {}),
    },
    syncFailed: false,
  };
}
function references(config: RepairConfig, site: IncidentSite) {
  return config.references?.filter((ref) => ref.site === site).map((ref) => ref.number) ?? [];
}

export class IncidentCenter extends Context.Service<
  IncidentCenter,
  {
    readonly available: (caller: Caller) => Effect.Effect<boolean>;
    readonly read: (
      caller: Caller,
      query: IncidentQuery,
    ) => Effect.Effect<IncidentSnapshot | null, IncidentError>;
    readonly change: (caller: Caller, action: IncidentAction) => Effect.Effect<void, IncidentError>;
    readonly append: IncidentLog.IncidentLog["Service"]["append"];
  }
>()("t3/diagnostics/IncidentCenter") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const repair = yield* IncidentRepair.IncidentRepair;
  const file = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const policyPath = env.T3CODE_INCIDENT_POLICY;
  const runtime = isCommit(env.T3CODE_INCIDENT_BUILD) ? env.T3CODE_INCIDENT_BUILD : null;
  const single = env.T3CODE_INCIDENT_SINGLE_INSTANCE === "1";
  const environment = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const startedAt = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const uuid = random.uuidV4();
  const lock = (yield* Semaphore.make(1)).withPermits(1);
  let active: AuthSessionId | null = null;
  let missed = false;
  const preparing = new Set<string>();

  const access = Effect.fn("IncidentCenter.access")(
    function* (id: AuthSessionId, scopes?: readonly AuthEnvironmentScope[]) {
      if (!policyPath || !path.isAbsolute(policyPath)) return null;
      const policy = yield* file.readFileString(policyPath).pipe(Effect.flatMap(decodePolicy));
      if (policy.environment !== environment || !policy.grants.some((g) => g.session === id))
        return null;
      const row = Option.getOrNull(yield* sessions.getById({ sessionId: id }));
      if (
        !row ||
        row.subject === "mcp-client" ||
        row.revokedAt ||
        row.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis)
      )
        return null;
      const rights = permissions(
        policy,
        id,
        row.scopes.filter((s) => !scopes || scopes.includes(s)),
      );
      return rights
        ? {
            ...rights,
            config: rights.repository ? policy.repair : undefined,
            observationMs: policy.observationMs ?? DEFAULT_OBSERVATION_MS,
          }
        : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const load = Effect.fn("IncidentCenter.load")(function* () {
    const [row] = yield* sql<{
      state: string;
    }>`SELECT state FROM developer_incident_state WHERE environment=${environment}`;
    return row ? yield* decodeState(row.state) : empty;
  });
  const save = Effect.fn("IncidentCenter.save")(function* (state: State) {
    yield* sql`INSERT INTO developer_incident_state(environment,state) VALUES(${environment},${yield* encodeState(state)})
      ON CONFLICT(environment) DO UPDATE SET state=excluded.state`;
    active = state.owner;
  });

  const append = Effect.fnUntraced(
    function* (site: IncidentSite) {
      if (!active) return;
      if (!(yield* access(active))?.manage) {
        missed = true;
        return;
      }
      const at = yield* Clock.currentTimeMillis;
      const span = Option.getOrNull(yield* Effect.option(Effect.currentSpan));
      const trace =
        span && /^[0-9a-f]{32}$/.test(span.traceId) && /^[0-9a-f]{16}$/.test(span.spanId)
          ? {
              traceId: span.traceId,
              spanId: span.spanId,
              parent: Option.getOrNull(span.parent)?.spanId ?? null,
            }
          : null;
      const id = yield* uuid;
      const event: IncidentEvent = {
        id,
        site,
        at,
        version: packageJson.version,
        build: runtime,
        trace,
      };
      const key = site === "unattributed" ? id : site;
      yield* sql`INSERT OR IGNORE INTO developer_runtime_log(environment,id,incident,occurred,event)
      VALUES(${environment},${id},${key},${at},${yield* encodeEvent(event)})`;
    },
    Effect.catch(() =>
      Effect.sync(() => {
        missed = true;
      }),
    ),
  );

  const evidence = Effect.fn("IncidentCenter.evidence")(function* (key: string, before?: number) {
    const rows = yield* sql<{ event: string; collected: number; cursor: number }>`
      SELECT rowid AS cursor,event,collected FROM developer_runtime_log WHERE environment=${environment}
      AND incident=${key} AND collected IS NOT NULL AND rowid < ${before ?? Number.MAX_SAFE_INTEGER}
      ORDER BY rowid DESC LIMIT 25`;
    return yield* Effect.forEach(rows, (row) =>
      decodeEvent(row.event).pipe(
        Effect.map((event) => ({ ...event, collected: row.collected, cursor: row.cursor })),
      ),
    );
  });
  const read = Effect.fn("IncidentCenter.read")(function* (caller: Caller, query: IncidentQuery) {
    if (caller.sessionId !== query.session) return null;
    const rights = yield* access(caller.sessionId, caller.scopes);
    if (!rights) return null;
    const state = yield* load();
    const events = query.key ? yield* evidence(query.key, query.before) : [];
    const config = rights.config;
    const event = events[0];
    const suspects =
      config && event?.build ? yield* repair.suspects(config, event.site, event.build) : null;
    const incidents = state.incidents.map((item) => ({
      ...item,
      rounds: !rights.pullRequests ? [] : item.rounds.slice(query.key === item.key ? 0 : -1),
    }));
    return {
      enabledAt: state.enabledAt,
      lastSuccess: state.lastSuccess,
      scans: state.scans,
      incidents,
      events,
      runtime,
      rules: rights.repository ? state.rules : [],
      canManage: rights.manage,
      canRepair: rights.repair && !!config,
      target: config?.target ?? null,
      suspects: suspects ?? [],
      comparedBuild: suspects && event ? event.build : null,
      goodBuild: config?.goodBuild ?? null,
      references: config && event && rights.pullRequests ? references(config, event.site) : [],
    } satisfies IncidentSnapshot;
  }, Effect.mapError(storage));

  const dispatch = Effect.fn("IncidentCenter.dispatch")(function* (
    key: string,
    round: IncidentRound,
    config: RepairConfig,
    trigger?: IncidentEvent,
  ) {
    const event = trigger ?? (yield* evidence(key))[0];
    if (!event) return yield* stale;
    const suspects = event.build ? yield* repair.suspects(config, event.site, event.build) : null;
    const prepared = yield* repair.prepare(config, round.id);
    // Preparation can take seconds. Let a disable or revocation win before the one launch.
    yield* lock(
      Effect.gen(function* () {
        const state = yield* load();
        const item = state.incidents.find((i) => i.key === key);
        if (
          !item ||
          item.rounds.at(-1)?.id !== round.id ||
          item.rounds.at(-1)?.report.session !== "unknown"
        )
          return;
        const rights = yield* access(round.author);
        const rule = round.rule;
        const ownerAllowed =
          !!state.owner &&
          state.enabledAt !== null &&
          state.enabledAt <= round.started &&
          !!(yield* access(state.owner))?.manage;
        const permissionAllowed =
          ownerAllowed &&
          rights?.repair === true &&
          rights.config !== undefined &&
          sameTarget(rights.config.target, round.target) &&
          rights.config.runner === config.runner &&
          rights.config.checkout === config.checkout;
        const ruleAllowed =
          !rule ||
          state.rules.some(
            (r) => r.id === rule.id && r.enabledAt === rule.enabledAt && r.author === rule.author,
          );
        const allowed = permissionAllowed && ruleAllowed;
        if (!allowed || prepared !== "ready") {
          const reason: IncidentFailureReason = !allowed
            ? permissionAllowed
              ? "rule-disabled"
              : "permission-revoked"
            : prepared === "ready"
              ? "worktree-failed"
              : prepared;
          const failed = reported(
            round,
            { ...round.report, session: allowed ? "worktree-failed" : "revoked", reason },
            reason,
          );
          const decision: IncidentSummary["decision"] = !allowed
            ? permissionAllowed
              ? "inactive"
              : "denied"
            : item.decision;
          yield* save(updated(state, { ...latest(item, failed), decision }));
          return;
        }
        const result = yield* repair.invoke(config, {
          action: "start",
          key,
          environment,
          round,
          evidence: {
            event,
            suspects: suspects ?? [],
            references: references(config, item.site),
            previous: item.rounds.flatMap((r) => (r.report.pr ? [r.report.pr.number] : [])),
          },
        });
        yield* save(
          updated(
            state,
            latest(
              item,
              reported(
                round,
                result.report,
                result.unavailable ? "executor-unavailable" : "receipt-unknown",
              ),
            ),
          ),
        );
      }),
    );
  });

  const reserve = Effect.fn("IncidentCenter.reserve")(function* (
    state: State,
    item: IncidentSummary,
    author: AuthSessionId,
    config: RepairConfig,
    rule: IncidentRule | null,
    matches: number,
    trigger?: IncidentEvent,
  ) {
    const round: IncidentRound = {
      id: yield* uuid,
      author,
      rule,
      matches,
      started: yield* Clock.currentTimeMillis,
      target: config.target,
      report: { session: "unknown", tests: "unknown", revision: null, pr: null },
      syncFailed: false,
      deployment: null,
      observedFrom: null,
      passedAt: null,
      gap: null,
      recurrence: null,
    };
    yield* save(updated(state, { ...item, rounds: [...item.rounds, round], decision: "started" }));
    preparing.add(round.id);
    return dispatch(item.key, round, config, trigger).pipe(
      Effect.ensuring(Effect.sync(() => preparing.delete(round.id))),
    );
  });

  const reconcile = Effect.fn("IncidentCenter.reconcile")(function* (
    item: IncidentSummary,
    round: IncidentRound,
    events: readonly IncidentEvent[],
    scan: Scan,
  ) {
    if (preparing.has(round.id)) return item;
    const rights = yield* access(round.author);
    const config = rights?.config;
    if (!rights?.pullRequests || !config || config.target.repository !== round.target.repository) {
      return unverified(item, round);
    }
    let current = round;
    if (needsVerification(round)) {
      const result = yield* repair.invoke(config, {
        environment,
        key: item.key,
        round,
        action: "status",
      });
      current = reported(
        round,
        result.report,
        result.unavailable ? "executor-unavailable" : "sync-failed",
      );
    }
    const pr = current.report.pr;
    if (current.recurrence) return latest(item, { ...current, gap: null });
    if (pr?.state !== "merged") return latest(item, current);
    // A merge receipt can arrive after the first failure on the new build.
    const sinceDeployment =
      !current.deployment && startedAt >= (pr.mergedAt ?? Infinity)
        ? yield* sql<{ event: string }>`SELECT event FROM developer_runtime_log
        WHERE environment=${environment} AND incident=${item.key}
        AND occurred BETWEEN ${startedAt} AND ${scan.until} AND collected IS NOT NULL
        ORDER BY occurred LIMIT 1000`.pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeEvent(row.event))),
          )
        : events;
    const builds = new Set([runtime, ...sinceDeployment.map((e) => e.build)]);
    const contains = new Map<string, boolean | null>();
    for (const build of builds) {
      if (build && pr.merge) contains.set(build, yield* repair.contains(config, pr.merge, build));
    }
    return latest(
      item,
      observe(current, {
        runtime,
        startedAt,
        single,
        contains,
        events: sinceDeployment,
        now: scan.until,
        completeFrom:
          scan.status === "complete"
            ? scan.from
            : scan.status === "restart" && startedAt <= scan.until
              ? startedAt
              : null,
        windowMs: rights.observationMs,
      }),
    );
  });

  const collect = Effect.fn("IncidentCenter.collect")(function* (
    state: State,
    manual: boolean,
    now: number,
  ) {
    const from = Math.max(state.enabledAt ?? now, state.scans[0]?.until ?? 0);
    const rows = yield* sql<{
      id: string;
      incident: string;
      event: string;
    }>`SELECT id,incident,event FROM developer_runtime_log
      WHERE environment=${environment} AND collected IS NULL AND occurred <= ${now} ORDER BY rowid LIMIT 1001`;
    const grouped = new Map<string, IncidentEvent[]>();
    const scan: Scan = {
      from,
      until: now,
      manual,
      status:
        missed || rows.length > 1000 || now < from || now - Math.max(startedAt, from) > interval * 2
          ? "partial"
          : from < startedAt
            ? "restart"
            : "complete",
    };
    for (const row of rows.slice(0, 1000)) {
      const event = yield* decodeEvent(row.event);
      if (event.at < (state.enabledAt ?? now)) {
        yield* sql`DELETE FROM developer_runtime_log WHERE environment=${environment} AND id=${row.id}`;
        continue;
      }
      yield* sql`UPDATE developer_runtime_log SET collected=${now} WHERE environment=${environment} AND id=${row.id}`;
      const group = grouped.get(row.incident) ?? [];
      group.push(event);
      grouped.set(row.incident, group);
    }
    let next = scanned(state, scan);
    for (const [key, events] of grouped) {
      const prior = next.incidents.find((i) => i.key === key);
      const times = events.map((e) => e.at);
      next = updated(next, {
        key,
        site: events[0]!.site,
        count: (prior?.count ?? 0) + events.length,
        rounds: prior?.rounds ?? [],
        first: Math.min(prior?.first ?? now, ...times),
        last: Math.max(prior?.last ?? 0, ...times),
        versions: [...new Set([...(prior?.versions ?? []), ...events.map((e) => e.version)])],
        decision: prior?.decision ?? "unmatched",
      });
    }
    yield* save(next);
    return { next, grouped, scan };
  });

  const inspect = Effect.fn("IncidentCenter.inspect")(function* (manual: boolean) {
    const state = yield* load();
    if (!state.owner) return [];
    const now = yield* Clock.currentTimeMillis;
    if (!(yield* access(state.owner))?.manage) {
      yield* save(stopped(state, now, "revoked"));
      return [];
    }
    const batch = yield* sql.withTransaction(collect(state, manual, now)).pipe(
      Effect.catch(() =>
        save(
          scanned(state, {
            from: state.scans[0]?.until ?? state.enabledAt ?? now,
            until: now,
            manual,
            status: "failed",
          }),
        ).pipe(Effect.as(null)),
      ),
    );
    if (!batch) return [];
    missed = false;
    const jobs = [];
    for (const original of batch.next.incidents) {
      const events = batch.grouped.get(original.key) ?? [];
      const before = original.rounds.at(-1);
      const item = before ? yield* reconcile(original, before, events, batch.scan) : original;
      const fresh = yield* load();
      const prior = item.rounds.at(-1);
      if (events.length === 0) {
        if (prior) yield* save(updated(fresh, item));
        continue;
      }
      let decision: IncidentSummary["decision"] =
        item.site === "unattributed"
          ? "review"
          : prior && !retryAllowed(prior)
            ? "existing"
            : "inactive";
      if (decision === "inactive" && batch.scan.status === "complete") {
        for (const rule of fresh.rules) {
          if (rule.site !== item.site || rule.enabledAt === null) continue;
          decision = "unmatched";
          const window = ruleWindow(rule, events, prior);
          if (!window) continue;
          const history = sql`environment=${environment} AND incident=${item.key}
            AND collected IS NOT NULL AND occurred BETWEEN ${window.start} AND ${window.end}`;
          let verified = sql``;
          if (prior) {
            const merge = prior.report.pr?.merge;
            const rights = yield* access(prior.author);
            const config = rights?.config;
            if (
              !rights?.pullRequests ||
              !merge ||
              !config ||
              config.target.repository !== prior.target.repository
            )
              continue;
            const builds = yield* sql<{
              build: string | null;
            }>`SELECT DISTINCT json_extract(event,'$.build') AS build
              FROM developer_runtime_log WHERE ${history}`;
            const confirmed: string[] = [];
            for (const { build } of builds) {
              if (isCommit(build) && (yield* repair.contains(config, merge, build)))
                confirmed.push(build);
            }
            if (!confirmed.length) continue;
            verified = sql`AND json_extract(event,'$.build') IN ${sql.in(confirmed)}`;
          }
          // History contributes to each window, but only a new event may trigger a repair.
          const [match] = yield* sql<{ matches: number; id: string }>`
            SELECT id, matches FROM (
              SELECT id, occurred, COUNT(*) OVER (
                ORDER BY occurred RANGE BETWEEN ${window.duration} PRECEDING AND CURRENT ROW
              ) AS matches FROM developer_runtime_log WHERE ${history} ${verified}
            ) WHERE ${sql.in("id", window.ids)} ORDER BY matches DESC, occurred DESC LIMIT 1`;
          if (!match || match.matches < rule.count) continue;
          const rights = yield* access(rule.author);
          if (!rights?.repair || !rights.config || !sameTarget(rights.config.target, rule.target)) {
            decision = "denied";
            continue;
          }
          jobs.push(
            yield* reserve(
              fresh,
              item,
              rule.author,
              rights.config,
              rule,
              match.matches,
              events.find((e) => e.id === match.id),
            ),
          );
          decision = "started";
          break;
        }
      }
      if (decision !== "started") yield* save(updated(fresh, { ...item, decision }));
    }
    return jobs;
  });

  const change = Effect.fn("IncidentCenter.change")(
    function* (caller: Caller, action: IncidentAction) {
      const jobs = yield* lock(
        Effect.gen(function* () {
          const rights = yield* access(caller.sessionId, caller.scopes);
          if (!rights?.manage) return yield* denied;
          const state = yield* load();
          const now = yield* Clock.currentTimeMillis;
          if (action.type === "toggle") {
            if (action.enabled === !!state.owner) return [];
            yield* save(
              action.enabled
                ? { ...state, owner: caller.sessionId, enabledAt: now }
                : stopped(
                    {
                      ...state,
                      incidents: state.incidents.map((item) => {
                        const prior = item.rounds.at(-1);
                        return prior && preparing.has(prior.id)
                          ? latest(
                              item,
                              reported(
                                prior,
                                { ...prior.report, session: "revoked" },
                                "permission-revoked",
                              ),
                            )
                          : item;
                      }),
                    },
                    now,
                    "disabled",
                  ),
            );
            return [];
          }
          if (action.type === "disableRule") {
            yield* save({
              ...state,
              rules: state.rules.map((r) => (r.id === action.id ? { ...r, enabledAt: null } : r)),
            });
            return [];
          }
          if (action.type === "scan") return yield* inspect(true);
          const config = rights.config;
          if (!rights.repair || !config) return yield* denied;
          if (action.type === "rule") {
            if (
              !state.owner ||
              !sameTarget(config.target, action.target) ||
              action.site === "unattributed"
            )
              return yield* stale;
            const rules = state.rules.filter((r) => r.id !== action.id);
            if (rules.length >= 32 || (action.id && rules.length === state.rules.length))
              return yield* stale;
            const rule: IncidentRule = {
              id: yield* uuid,
              site: action.site,
              minutes: action.minutes,
              count: action.count,
              recurrence: action.recurrence,
              enabledAt: action.enabled ? now : null,
              author: caller.sessionId,
              target: config.target,
            };
            yield* save({ ...state, rules: [...rules, rule] });
            return [];
          }
          const item = state.incidents.find((i) => i.key === action.key);
          if (!item) return yield* stale;
          const prior = item.rounds.at(-1);
          if (action.type === "repair") {
            if (
              !state.owner ||
              !sameTarget(config.target, action.target) ||
              item.site === "unattributed"
            )
              return yield* stale;
            if ((prior?.id ?? null) !== action.previous || (prior && !retryAllowed(prior)))
              return [];
            return [yield* reserve(state, item, caller.sessionId, config, null, item.count)];
          }
          if (
            !prior ||
            preparing.has(prior.id) ||
            prior.id !== action.round ||
            prior.target.repository !== config.target.repository
          )
            return yield* stale;
          const result = yield* repair.invoke(config, {
            action: action.type === "sync" ? "status" : "stop",
            environment,
            round: prior,
            key: item.key,
          });
          yield* save(
            updated(
              state,
              latest(
                item,
                reported(
                  prior,
                  result.report,
                  result.unavailable ? "executor-unavailable" : "sync-failed",
                ),
              ),
            ),
          );
          return [];
        }),
      );
      for (const job of jobs) yield* job;
    },
    Effect.mapError(storage),
    Effect.uninterruptible,
  );

  if (policyPath && path.isAbsolute(policyPath)) {
    active = (yield* load().pipe(Effect.orElseSucceed(() => empty))).owner;
    yield* Effect.sleep(interval).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (!active) return;
          const jobs = yield* lock(inspect(false));
          for (const job of jobs) yield* job;
        }),
      ),
      Effect.catch(() =>
        Effect.sync(() => {
          missed = true;
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }
  const available = Effect.fn("IncidentCenter.available")(function* (caller: Caller) {
    return (yield* access(caller.sessionId, caller.scopes)) !== null;
  });
  return IncidentCenter.of({ available, read, change, append });
});
export const layer = Layer.effect(IncidentLog.IncidentLog, IncidentCenter).pipe(
  Layer.provideMerge(Layer.effect(IncidentCenter, make)),
  Layer.provide(AuthSessions.layer),
  Layer.provide(IncidentRepair.layer),
);
