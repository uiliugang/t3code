import * as IncidentLog from "../diagnostics/IncidentLog.ts";
import {
  LinkedTaskUsage,
  type OrchestrationV2AppThread,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2StoredEvent,
  type OrchestratorMcpThreadWaitResult,
  type ServerSettings,
  type TaskBudgetChange,
  type TaskBudgetMetric,
  type TurnTokenUsage,
  TaskBudgetError,
  TaskBudgetLimits,
  TaskBudgetSnapshot,
  taskBudgetMetrics,
  taskBudgetValue,
  ThreadId,
  ProjectId,
} from "@t3tools/contracts";
import * as BigDecimal from "effect/BigDecimal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ServerSettingsService from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  createOverrideRateTable,
  lookupRate,
  priceUsage,
  type RateTable,
} from "../usage/usagePricing.ts";
import { OPEN_REMOTE_DELEGATED_TASK } from "./remoteDelegatedTask.ts";

const Budget = Schema.Struct({
  view: TaskBudgetSnapshot,
  elapsedMs: Schema.Number,
  runningSince: Schema.NullOr(Schema.Number),
  active: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      attempt: Schema.String,
      run: Schema.String,
      node: Schema.String,
      waiting: Schema.Array(Schema.String),
    }),
  ),
  missingTokens: Schema.Number,
  missingCosts: Schema.Number,
  remote: Schema.Array(Schema.String),
  pending: Schema.Array(Schema.String),
  pendingGrants: Schema.optionalKey(
    Schema.Array(Schema.Struct({ slot: Schema.String, id: Schema.String })),
  ),
  resumeAfterDrain: Schema.Boolean,
  blockedByFailure: Schema.Boolean,
  started: Schema.Boolean,
  linked: Schema.optionalKey(Schema.Boolean),
  ownerAdmission: Schema.optionalKey(Schema.Boolean),
  agentGrantIds: Schema.optionalKey(Schema.Array(Schema.String)),
  unattributedAgents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  completed: Schema.optionalKey(Schema.Boolean),
  grants: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        child: Schema.String,
        id: Schema.String,
        action: Schema.Literals(["agents", "retries"]),
        ownerId: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  ownershipVerified: Schema.optionalKey(Schema.Boolean),
  uncertainPending: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Budget = typeof Budget.Type;
const decodeBudget = Schema.decodeUnknownSync(Schema.fromJsonString(Budget));

const RequestUsage = Schema.Struct({
  model: Schema.String,
  node: Schema.String,
  tokens: Schema.Number,
  usd: Schema.Number,
  partial: Schema.Boolean,
  unpriced: Schema.Boolean,
  reported: Schema.Boolean,
});
const isTaskBudgetError = Schema.is(TaskBudgetError);
const isTaskBudgetLimits = Schema.is(TaskBudgetLimits);
const encodeBudget = Schema.encodeSync(Schema.fromJsonString(Budget));
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(RequestUsage));
const encodeRemote = Schema.encodeSync(Schema.fromJsonString(LinkedTaskUsage));
const decodeRemote = Schema.decodeUnknownSync(Schema.fromJsonString(LinkedTaskUsage));
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestUsage));

function projectDefaults(settings: ServerSettings, projectId: ProjectId) {
  return (
    settings.projectSettingsOverrides[projectId]?.defaultTaskBudget ?? settings.defaultTaskBudget
  );
}

const newMember = (threadId: ThreadId) => ({ threadId, tokens: 0, usd: 0 });

function initialBudget(
  threadId: ThreadId,
  projectId: ProjectId,
  title: string,
  defaults: TaskBudgetLimits,
  linked = false,
): Budget {
  return {
    elapsedMs: 0,
    runningSince: null,
    active: [],
    missingTokens: 0,
    missingCosts: 0,
    resumeAfterDrain: false,
    blockedByFailure: false,
    started: false,
    linked,
    ownershipVerified: true,
    uncertainPending: [],
    remote: [],
    pending: [],
    view: {
      threadId,
      projectId,
      title,
      defaults,
      currentDefaults: defaults,
      overrides: {},
      revision: 0,
      status: "open",
      uncertain: false,
      inFlight: 0,
      used: { tokens: 0, usd: 0, seconds: 0, agents: 0, retries: 0 },
      members: [newMember(threadId)],
      prices: [],
      incompleteCost: false,
      incompleteTokens: false,
      remotePending: false,
      noticeId: 0,
      exhausted: [],
      warning: [],
    },
  };
}

function evaluate(budget: Budget, now: number, confirmed = false): Budget {
  const view = budget.view;
  const limits = { ...view.defaults, ...view.overrides };
  const elapsedMs = budget.elapsedMs + Math.max(0, now - (budget.runningSince ?? now));
  const used = { ...view.used, seconds: Math.floor(elapsedMs / 1000) };
  const warning: TaskBudgetMetric[] = [];
  const exhausted: TaskBudgetMetric[] = [];
  let newNotice = false;
  for (const key of taskBudgetMetrics) {
    const limit = limits[key];
    if (limit == null) continue;
    const value = taskBudgetValue(used, key);
    if (value >= limit) {
      exhausted.push(key);
      if (limit > 0 && !view.exhausted.includes(key)) newNotice = true;
    } else if (value * 5 >= limit * 4) {
      warning.push(key);
      if (!view.warning.includes(key) && !view.exhausted.includes(key)) newNotice = true;
    }
  }
  const depleted = exhausted.some((key) => key !== "agents" && key !== "retries");
  const inFlight = budget.active.length + budget.remote.length;
  // A remote reservation whose start receipt is not back yet may already be consuming there.
  // Keeping it unresolved prevents an extension from lifting the pause before verification.
  const unresolved = inFlight + budget.pending.length;
  const resuming = confirmed || budget.resumeAfterDrain;
  const held = depleted || (view.status !== "open" && (!resuming || unresolved > 0));
  const status =
    view.status === "ended" ? "ended" : held ? (unresolved ? "draining" : "paused") : "open";
  return {
    ...budget,
    elapsedMs,
    runningSince:
      budget.active.some((entry) => !entry.waiting.length) || budget.remote.length ? now : null,
    resumeAfterDrain: resuming && !depleted && status === "draining",
    view: {
      ...view,
      used,
      warning,
      exhausted,
      inFlight,
      status,
      uncertain: budget.blockedByFailure || (budget.uncertainPending?.length ?? 0) > 0,
      remotePending: budget.remote.length > 0 || budget.pending.length > 0,
      incompleteTokens: budget.missingTokens > 0 || budget.pending.length > 0,
      incompleteCost: budget.missingCosts > 0 || budget.pending.length > 0,
      noticeId: view.noticeId + (newNotice && status !== "ended" ? 1 : 0),
    },
  };
}

function deadline(budget: Budget) {
  const { view, runningSince } = budget;
  const minutes = { ...view.defaults, ...view.overrides }.minutes;
  if (
    !minutes ||
    runningSince === null ||
    view.status === "ended" ||
    view.exhausted.includes("minutes")
  )
    return null;
  const threshold = view.warning.includes("minutes") ? 60_000 : 48_000;
  return runningSince + Math.max(0, minutes * threshold - budget.elapsedMs);
}

function denial({ view }: Budget, action?: TaskBudgetMetric) {
  if (view.status === "ended") return "This task has ended.";
  if (view.status !== "open") return "Task budget exhausted. Add budget to continue.";
  if (action && view.exhausted.includes(action)) {
    return action === "agents"
      ? "Task subagent limit reached."
      : "Task automatic retry limit reached.";
  }
  return null;
}

function bill(usage: TurnTokenUsage, model: string, rates: RateTable, overrides: RateTable) {
  const cachedInputTokens = usage.cachedInputTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const extra = (usage.otherUsage?.inputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0);
  const reportedCostUsd = usage.reportedCostUsd ?? null;
  const mixed = (usage.models?.length ?? 0) > 1;
  const record = {
    model,
    reportedCostUsd,
    speed: "standard" as const,
    totals: {
      uncachedInputTokens: Math.max(0, input - cachedInputTokens - cacheCreationTokens),
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens: output,
      reasoningTokens: usage.reasoningTokens ?? 0,
    },
  };
  const rate = overrides.get(model) ?? lookupRate(rates, model);
  const priced = priceUsage(rates, record, overrides);
  return {
    tokens: input + output + extra,
    usd: reportedCostUsd ?? (mixed ? 0 : priced.costUsd),
    reported: reportedCostUsd !== null,
    partial: usage.usageStatus !== "complete",
    unpriced:
      reportedCostUsd === null && (mixed || extra > 0 || !rate || usage.usageStatus !== "complete"),
    price:
      !rate || mixed || reportedCostUsd !== null
        ? undefined
        : {
            model,
            inputPerMillion: rate.inputCostPerToken * 1e6,
            outputPerMillion: rate.outputCostPerToken * 1e6,
            cacheReadPerMillion: rate.cacheReadCostPerToken * 1e6,
            cacheWritePerMillion: rate.cacheCreationCostPerToken * 1e6,
          },
  };
}

function updateUsd(total: number, previous: number, current: number) {
  if (previous === current) return total;
  const delta = BigDecimal.subtract(
    BigDecimal.fromNumberUnsafe(current),
    BigDecimal.fromNumberUnsafe(previous),
  );
  return BigDecimal.toNumberUnsafe(BigDecimal.sum(BigDecimal.fromNumberUnsafe(total), delta));
}

type RemoteChild = Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">;
const remoteRequest = (root: ThreadId, child: RemoteChild) =>
  "remote:" + JSON.stringify([root, child.environmentId, child.threadId]);
type BudgetRequest = NonNullable<OrchestratorMcpThreadWaitResult["budgetRequest"]>;
function withRemoteMember(view: TaskBudgetSnapshot, child: RemoteChild, usage: LinkedTaskUsage) {
  const match = (member: TaskBudgetSnapshot["members"][number]) =>
    member.environmentId === child.environmentId && member.threadId === child.threadId;
  const entry = {
    environmentId: child.environmentId,
    threadId: child.threadId,
    tokens: usage.tokens,
    usd: usage.usd,
  };
  return view.members.some(match)
    ? view.members.map((member) => (match(member) ? entry : member))
    : [...view.members, entry];
}
const unknownRemote = { tokens: 0, usd: 0, incompleteTokens: true, incompleteCost: true };
const retryRequest = (attempt: string, ordinal: number) => `retry:${ordinal}:${attempt}`;

interface Admission {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "title" | "lineage" | "delegatedFrom"
  >;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "ordinal" | "modelSelection" | "rootNodeId" | "userMessageId"
  >;
  readonly attempt: Pick<OrchestrationV2RunAttempt, "id" | "reason">;
  readonly automaticRetry: boolean;
  readonly retryOrdinal?: number;
}

export class TaskBudgets extends Context.Service<
  TaskBudgets,
  {
    readonly subscribe: (
      threadId?: ThreadId,
    ) => Stream.Stream<ReadonlyArray<TaskBudgetSnapshot>, TaskBudgetError>;
    readonly change: (
      input: TaskBudgetChange,
    ) => Effect.Effect<TaskBudgetSnapshot, TaskBudgetError>;
    readonly metered: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly check: (
      threadId: ThreadId,
      action?: "agents" | "retries",
      incomingUserTurn?: boolean,
      linkedSender?: OrchestrationV2LinkedSender,
    ) => Effect.Effect<string | null, TaskBudgetError>;
    readonly reserveRemote: (
      threadId: ThreadId,
      id: string,
      release?: boolean,
    ) => Effect.Effect<string | null, TaskBudgetError>;
    readonly reserveRemoteSlot: (
      threadId: ThreadId,
      id: string,
    ) => Effect.Effect<
      { readonly blocked: string | null; readonly existing: boolean; readonly tracked?: boolean },
      TaskBudgetError
    >;
    readonly markRemoteUncertain: (
      threadId: ThreadId,
      id: string,
    ) => Effect.Effect<void, TaskBudgetError>;
    readonly waitForAdmission: (
      threadId: ThreadId,
      decision: string | undefined,
    ) => Effect.Effect<BudgetRequest>;
    readonly admitRemote: (
      threadId: ThreadId,
      child: RemoteChild,
      request: BudgetRequest,
    ) => Effect.Effect<boolean, TaskBudgetError>;
    readonly linkedUsage: (
      threadId: ThreadId,
    ) => Effect.Effect<LinkedTaskUsage | undefined, TaskBudgetError>;
    readonly hasRemoteRetry: (
      threadId: ThreadId,
      child: RemoteChild,
    ) => Effect.Effect<boolean, TaskBudgetError>;
    readonly reportRemote: (
      threadId: ThreadId,
      child: RemoteChild,
      usage: LinkedTaskUsage,
      settledTaskId?: string,
    ) => Effect.Effect<void, TaskBudgetError>;
    readonly begin: (input: Admission) => Effect.Effect<string | null, TaskBudgetError>;
    readonly record: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<void, TaskBudgetError>;
    readonly resumptions: Stream.Stream<ReadonlyArray<ThreadId>>;
  }
>()("t3/orchestration-v2/TaskBudgets") {}

const storageError = (error: unknown) =>
  isTaskBudgetError(error) ? error : new TaskBudgetError({ reason: "storage" });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const pricing = Option.getOrUndefined(yield* Effect.serviceOption(UsageService.UsageService));
  const changes = yield* PubSub.sliding<TaskBudgetSnapshot["members"]>(256);
  const resumptions = yield* PubSub.unbounded<ReadonlyArray<ThreadId>>();
  const wakeTimer = yield* Queue.sliding<void>(1);
  let tracking = (yield* sql`SELECT 1 FROM task_budgets LIMIT 1`.pipe(Effect.orDie)).length > 0;
  let rates: RateTable = new Map();
  let overrides: RateTable = new Map();

  const read = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!tracking) return;
    const [row] = yield* sql<{ state: string }>`
      SELECT state FROM task_budget_members JOIN task_budgets USING(root_id) WHERE thread_id = ${threadId}
    `;
    return row && (yield* repair(row.state));
  });

  // A thread delegated from a linked environment belongs to its parent's budget. This
  // environment meters its subtree even when local budgets are off or its own project
  // defaults would otherwise apply.
  const isLinkedDelegated = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ linked: number }>`
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS thread
        WHERE thread.thread_id = ${threadId}
          AND thread.deleted_at IS NULL
          AND (
            CASE WHEN json_valid(thread.payload_json)
              THEN json_extract(thread.payload_json, '$.delegatedFrom') END IS NOT NULL
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads AS root
              WHERE root.thread_id = CASE WHEN json_valid(thread.payload_json)
                  THEN json_extract(thread.payload_json, '$.lineage.rootThreadId') END
                AND root.deleted_at IS NULL
                AND CASE WHEN json_valid(root.payload_json)
                  THEN json_extract(root.payload_json, '$.delegatedFrom') END IS NOT NULL
            )
          )
      ) THEN 1 ELSE 0 END AS linked
    `;
    return row?.linked === 1;
  });

  // Pre-upgrade delegated budgets were saved without linked, so their defaults may hold the
  // executor's project defaults. Recover linked from the persisted thread, drop those inherited
  // defaults, and keep the user's explicit overrides.
  const repair = Effect.fnUntraced(function* (state: string, persist = true) {
    const budget = decodeBudget(state);
    if (
      budget.ownershipVerified &&
      budget.linked !== undefined &&
      budget.uncertainPending !== undefined
    )
      return budget;
    let next = budget;
    // The previous decoder also wrote missing linked flags back as false.
    if (next.linked !== true) {
      const linked = yield* isLinkedDelegated(next.view.threadId);
      next = linked
        ? {
            ...next,
            linked: true,
            view: { ...next.view, defaults: {}, currentDefaults: {} },
          }
        : { ...next, linked: false };
    }
    // Reservations saved before uncertainty was recorded may already have reached the peer.
    if (next.uncertainPending === undefined) {
      next = { ...next, uncertainPending: [...next.pending] };
    }
    next = { ...next, ownershipVerified: true };
    if (persist) {
      yield* sql`
        UPDATE task_budgets SET state = ${encodeBudget(next)} WHERE root_id = ${next.view.threadId} AND state = ${state}
      `;
    }
    return next;
  });

  // Projection writes already hold the SQLite transaction. Admission and edits use the same writer.
  const save = Effect.fnUntraced(function* (previous: Budget, next: Budget, confirmed = false) {
    const now = yield* Clock.currentTimeMillis;
    const budget = evaluate(next, now, confirmed);
    const { view } = budget;
    const notice =
      !budget.completed &&
      view.status !== "ended" &&
      (view.noticeId > 0 || view.status !== "open") &&
      (view.warning.length > 0 || view.exhausted.length > 0 || view.status !== "open");
    yield* sql`
      INSERT INTO task_budgets (root_id,state,deadline,notice_at)
      VALUES (${view.threadId},${encodeBudget({
        ...budget,
        linked: budget.linked === true,
        uncertainPending: [...(budget.uncertainPending ?? [])],
      })},${deadline(budget)},${notice ? now : null})
      ON CONFLICT(root_id) DO UPDATE SET state = excluded.state,deadline = excluded.deadline,notice_at = excluded.notice_at
    `;
    if (!previous.started || previous.view.members.length !== view.members.length) {
      for (const member of view.members.slice(
        previous.started ? previous.view.members.length : 0,
      )) {
        if (member.environmentId !== undefined) continue;
        yield* sql`INSERT OR IGNORE INTO task_budget_members(thread_id,root_id) VALUES (${member.threadId},${view.threadId})`;
      }
    }
    tracking = true;
    yield* PubSub.publish(changes, view.members);
    if (deadline(previous) !== deadline(budget)) yield* Queue.offer(wakeTimer, undefined);
    if (previous.view.status !== "open" && view.status === "open" && !view.uncertain) {
      yield* PubSub.publish(
        resumptions,
        view.members
          .filter((member) => member.environmentId === undefined)
          .map((member) => member.threadId),
      );
    }
    return view;
  });

  const snapshot = Effect.fn("TaskBudgets.snapshot")(function* (
    threadId: ThreadId,
    preferences: ServerSettings,
  ) {
    const known = yield* read(threadId);
    if (known) {
      const current = evaluate(known, yield* Clock.currentTimeMillis);
      return {
        ...current,
        view: {
          ...current.view,
          currentDefaults:
            current.linked === true ? {} : projectDefaults(preferences, current.view.projectId),
        },
      };
    }
    if (!preferences.taskBudgetsEnabled) return;
    const [row] = yield* sql<{
      project_id: string;
      title: string;
      parent: string | null;
      started: number;
      delegated: number;
    }>`
      SELECT project_id,title,
        CASE WHEN json_extract(payload_json,'$.lineage.relationshipToParent') = 'subagent'
          THEN json_extract(payload_json,'$.lineage.parentThreadId') END AS parent,
        CASE WHEN json_extract(payload_json,'$.delegatedFrom') IS NOT NULL THEN 1 ELSE 0 END AS delegated,
        EXISTS(SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND json_extract(payload_json,'$.startedAt') IS NOT NULL) AS started
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `;
    if (!row) return;
    if (row.parent) return yield* read(ThreadId.make(row.parent));
    const projectId = ProjectId.make(row.project_id);
    const linked = row.delegated === 1;
    const defaults = linked ? {} : projectDefaults(preferences, projectId);
    const created = initialBudget(
      threadId,
      projectId,
      row.title,
      row.started ? {} : defaults,
      linked,
    );
    return {
      ...created,
      view: { ...created.view, currentDefaults: linked ? {} : defaults },
    };
  });

  const change = Effect.fn("TaskBudgets.change")(function* (input: TaskBudgetChange) {
    const preferences = yield* settings.getSettings;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* snapshot(input.threadId, preferences);
        if (!before) return yield* new TaskBudgetError({ reason: "missing" });
        const { action } = input;
        const view = before.view;
        if (view.status === "ended") return yield* new TaskBudgetError({ reason: "ended" });
        if (view.revision !== input.revision || input.threadId !== view.threadId)
          return yield* new TaskBudgetError({ reason: "stale" });
        if (!preferences.taskBudgetsEnabled && action.type !== "end" && action.type !== "release") {
          return yield* new TaskBudgetError({ reason: "disabled" });
        }
        const defaults = { ...view.defaults };
        let overrides = { ...view.overrides };
        switch (action.type) {
          case "release":
            for (const key of taskBudgetMetrics) overrides[key] = null;
            break;
          case "set":
            overrides = { ...action.overrides };
            for (const key of action.restore) {
              delete overrides[key];
              defaults[key] = view.currentDefaults[key] ?? null;
            }
            break;
          case "extend": {
            let changed = false;
            for (const key of taskBudgetMetrics) {
              const amount = action.amounts[key];
              if (amount === undefined) continue;
              const old = { ...defaults, ...overrides }[key];
              if (old == null || !amount || amount <= 0)
                return yield* new TaskBudgetError({ reason: "invalid" });
              overrides[key] =
                key === "usd" ? Math.round((old + amount) * 100) / 100 : old + amount;
              changed = true;
            }
            if (!changed || !isTaskBudgetLimits(overrides))
              return yield* new TaskBudgetError({ reason: "invalid" });
            break;
          }
        }
        return yield* save(
          before,
          {
            ...before,
            completed: false,
            ...(action.type === "release"
              ? {
                  pending: [],
                  pendingGrants: [],
                  uncertainPending: [],
                  grants: [],
                  unattributedAgents: {},
                }
              : {}),
            view: {
              ...view,
              defaults,
              overrides,
              revision: view.revision + 1,
              status: action.type === "end" ? "ended" : view.status,
            },
          },
          true,
        );
      }),
    );
  }, Effect.mapError(storageError));

  // Links are one-way. Wake the authenticated parent's long poll and accept an answer
  // only for this pending start. No SQLite transaction spans the round trip.
  const admissions = new Map<
    string,
    {
      root: ThreadId;
      request: BudgetRequest;
      answer: Deferred.Deferred<boolean>;
    }
  >();
  const requested = yield* PubSub.sliding<ThreadId>(256);
  const askOwner = Effect.fn("TaskBudgets.askOwner")(function* (
    root: ThreadId,
    action: BudgetRequest["action"],
    reserve = false,
    options: { id?: string; releaseGrantId?: string } = {},
  ) {
    const id = options.id ?? SecureRandom.uuidV4Unsafe();
    if (admissions.has(id)) return "Cannot verify the parent task budget.";
    const answer = yield* Deferred.make<boolean>();
    admissions.set(id, { root, request: { ...options, id, action, reserve }, answer });
    const allowed = yield* PubSub.publish(requested, root).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.timeoutOption("15 seconds"),
      Effect.ensuring(Effect.sync(() => admissions.delete(id))),
    );
    if (Option.isNone(allowed)) return "Cannot verify the parent task budget.";
    return allowed.value ? null : "Parent task budget exhausted.";
  });
  const waitForAdmission = Effect.fn("TaskBudgets.waitForAdmission")(function* (
    root: ThreadId,
    decision: string | undefined,
  ) {
    if (decision) {
      const [result, id] = decision.split(":");
      const entry = id && admissions.get(id);
      if (entry && entry.root === root && (result === "allow" || result === "deny")) {
        admissions.delete(id);
        yield* Deferred.succeed(entry.answer, result === "allow");
      }
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(requested);
        while (true) {
          for (const entry of admissions.values()) {
            if (entry.root === root) return entry.request;
          }
          yield* PubSub.take(subscription);
        }
      }),
    );
  });

  function actionFull(budget: Budget, action: "agents" | "retries") {
    const limit = { ...budget.view.defaults, ...budget.view.overrides }[action];
    let held = budget.grants?.filter((grant) => grant.action === action).length ?? 0;
    if (action === "agents") {
      for (const reported of Object.values(budget.unattributedAgents ?? {})) held -= reported;
    }
    return (
      limit != null &&
      budget.view.used[action] + held + (action === "agents" ? budget.pending.length : 0) >= limit
    );
  }

  function reconcileGrants(
    budget: Budget,
    child: string,
    receipt: {
      agents?: number;
      retries?: number;
      settled?: boolean;
      agentGrantIds?: readonly string[];
      releaseId?: string;
    },
  ) {
    if (!budget.grants?.length) return {};
    const consumed = new Set(receipt.agentGrantIds);
    const unattributedAgents = { ...budget.unattributedAgents };
    let agents = receipt.agents ?? 0;
    let retries = receipt.retries ?? 0;
    const forwarded: string[] = [];
    const grants = [];
    const pending = [];
    for (const grant of budget.grants) {
      if (grant.child !== child) {
        grants.push(grant);
      } else if (grant.action === "retries") {
        if (retries > 0) retries--;
        else if (!receipt.settled) grants.push(grant);
      } else if (grant.id !== receipt.releaseId) {
        if (agents > 0 && consumed.has(grant.id)) {
          agents--;
          if (grant.ownerId) forwarded.push(grant.ownerId);
        } else {
          pending.push(grant);
        }
      }
    }
    // A count-only peer cannot identify the launch. Keep every possible ID for a later
    // refusal, discounting the reported count until all remaining grants are accounted for.
    const reported = (unattributedAgents[child] ?? 0) + (receipt.agentGrantIds ? 0 : agents);
    if (reported >= pending.length) {
      delete unattributedAgents[child];
      for (const grant of pending) {
        if (grant.ownerId) forwarded.push(grant.ownerId);
      }
    } else {
      if (reported) unattributedAgents[child] = reported;
      grants.push(...pending);
    }
    return {
      grants,
      unattributedAgents,
      ...(forwarded.length
        ? { agentGrantIds: [...(budget.agentGrantIds ?? []), ...forwarded] }
        : {}),
    };
  }

  const admitRemote = Effect.fn("TaskBudgets.admitRemote")(function* (
    threadId: ThreadId,
    child: RemoteChild,
    request: BudgetRequest,
  ) {
    const parent = yield* read(threadId);
    if (!parent) return false;
    const root = parent.view.threadId;
    const key = remoteRequest(root, child);
    if (request.releaseGrantId) {
      if (request.action !== "agents" || request.reserve) return false;
      const matches = (grant: NonNullable<Budget["grants"]>[number]) =>
        grant.child === key && grant.id === request.releaseGrantId && grant.action === "agents";
      const grant = parent.grants?.find(matches);
      if (!grant) return true;
      if (
        grant.ownerId &&
        (yield* askOwner(root, "agents", false, { releaseGrantId: grant.ownerId }))
      )
        return false;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const known = yield* read(root);
          if (known?.grants?.some(matches))
            yield* save(known, {
              ...known,
              ...reconcileGrants(known, key, { releaseId: grant.id }),
            });
          return true;
        }),
      );
    }
    const previous = parent.grants?.find(
      (grant) => grant.child === key && grant.id === request.id && grant.action === "agents",
    );
    const ownerId =
      parent.ownerAdmission &&
      request.reserve &&
      (request.action === "agents" || request.action === "both")
        ? (previous?.ownerId ?? SecureRandom.uuidV4Unsafe())
        : undefined;
    if (
      parent.ownerAdmission &&
      (yield* askOwner(root, request.action, request.reserve, ownerId ? { id: ownerId } : {}))
    )
      return false;
    const allowed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* read(threadId);
        if (!known || denial(evaluate(known, yield* Clock.currentTimeMillis))) return false;
        const { action, id } = request;
        if (action === "turn") return true;
        const grants = known.grants ?? [];
        const actions = action === "both" ? (["agents", "retries"] as const) : [action];
        const needed = actions.filter(
          (metric) =>
            !grants.some(
              (grant) => grant.id === id && grant.child === key && grant.action === metric,
            ),
        );
        if (needed.some((metric) => actionFull(known, metric))) return false;
        if (request.reserve && needed.length) {
          yield* save(known, {
            ...known,
            grants: [
              ...grants,
              ...needed.map((metric) => ({
                id,
                action: metric,
                child: key,
                ...(ownerId && metric === "agents" ? { ownerId } : {}),
              })),
            ],
          });
        }
        return true;
      }),
    );
    if (!allowed && ownerId && !previous)
      yield* askOwner(root, "agents", false, { releaseGrantId: ownerId });
    return allowed;
  }, Effect.mapError(storageError));

  const drained = (budget: Budget) =>
    budget.started &&
    !budget.active.length &&
    !budget.remote.length &&
    !budget.pending.length &&
    !budget.grants?.length;

  // A fresh user message can take over a finished delegation. Peer follow-ups
  // have role "user" too, so require the persisted author, even after restart.
  const localTurn = Effect.fn("TaskBudgets.localTurn")(function* (
    threadId: ThreadId,
    run?: Admission["run"],
  ) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_messages AS message
      WHERE message.thread_id = ${threadId}
        AND ${
          run
            ? sql`message.message_id = ${run.userMessageId} AND message.run_id = ${run.id}`
            : sql`message.run_id IN (SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued')`
        }
        AND message.role = 'user' AND json_extract(message.payload_json, '$.createdBy') = 'user'
        LIMIT 1
    `;
    return rows.length > 0;
  });

  const check = Effect.fn("TaskBudgets.check")(function* (
    threadId: ThreadId,
    action?: "agents" | "retries",
    incomingUserTurn = false,
    linkedSender?: OrchestrationV2LinkedSender,
  ) {
    const known = yield* read(threadId);
    if (!known) return null;
    const blocked = denial(evaluate(known, yield* Clock.currentTimeMillis), action);
    if (blocked) return blocked;
    if (action && actionFull(known, action))
      return action === "agents"
        ? "Task subagent limit reached."
        : "Task automatic retry limit reached.";
    if (!known.ownerAdmission) return null;
    if (!action && threadId === known.view.threadId && drained(known)) {
      if (incomingUserTurn || (yield* localTurn(threadId))) return null;
      // The parent can start its next follower only after send returns a run id.
      // Admit the message here. begin still requires a grant before provider work.
      if (
        linkedSender &&
        (yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
          AND json_extract(payload_json, '$.delegatedFrom.budgetAdmission') = 1
          AND json_extract(payload_json, '$.delegatedFrom.environmentId') = ${linkedSender.environmentId}
          AND json_extract(payload_json, '$.delegatedFrom.threadId') = ${linkedSender.threadId}
        LIMIT 1
      `).length > 0
      )
        return null;
    }
    return yield* askOwner(known.view.threadId, action ?? "turn");
  }, Effect.mapError(storageError));

  const reserveRemoteSlot = Effect.fn("TaskBudgets.reserveRemoteSlot")(function* (
    threadId: ThreadId,
    id: string,
  ) {
    if (!tracking) return { blocked: null, existing: false };
    const parent = yield* read(threadId);
    const held = parent?.pendingGrants?.find((entry) => entry.slot === id);
    const grantId =
      held?.id ??
      (parent?.ownerAdmission && !parent.pending.includes(id)
        ? SecureRandom.uuidV4Unsafe()
        : undefined);
    if (parent?.ownerAdmission) {
      const blocked = yield* askOwner(
        parent.view.threadId,
        "agents",
        !!grantId,
        grantId ? { id: grantId } : {},
      );
      if (blocked) return { blocked, existing: parent.pending.includes(id) };
    }
    let acquired = false;
    const claim = yield* sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* read(threadId);
        if (!known) return { blocked: null, existing: false };
        const seen = known.pending.includes(id);
        const current = evaluate(known, yield* Clock.currentTimeMillis);
        const blocked = denial(current);
        if (blocked) return { blocked, existing: seen };
        if (seen) return { blocked: null, existing: true, tracked: true };
        if (held) return { blocked: "This reservation changed. Try again.", existing: false };
        const recorded = yield* sql`SELECT 1 FROM task_budget_requests WHERE id = ${"agent:" + id}`;
        if (recorded.length) return { blocked: null, existing: false, tracked: true };
        if (actionFull(current, "agents"))
          return { blocked: "Task subagent limit reached.", existing: false };
        yield* save(known, {
          ...current,
          pending: [...current.pending, id],
          ...(grantId
            ? { pendingGrants: [...(current.pendingGrants ?? []), { slot: id, id: grantId }] }
            : {}),
        });
        acquired = true;
        return { blocked: null, existing: false, tracked: true };
      }),
    );
    if (parent && grantId && !held && !acquired)
      yield* askOwner(parent.view.threadId, "agents", false, { releaseGrantId: grantId });
    return claim;
  }, Effect.mapError(storageError));

  const reserveRemote = Effect.fn("TaskBudgets.reserveRemote")(function* (
    threadId: ThreadId,
    id: string,
    release = false,
  ) {
    if (!tracking) return null;
    if (!release) return (yield* reserveRemoteSlot(threadId, id)).blocked;
    const parent = yield* read(threadId);
    if (!parent?.pending.includes(id)) return null;
    const grant = parent.pendingGrants?.find((entry) => entry.slot === id);
    // Keep the grant available for replay if its release acknowledgement is lost.
    if (grant) {
      const blocked = yield* askOwner(parent.view.threadId, "agents", false, {
        releaseGrantId: grant.id,
      });
      if (blocked) return blocked;
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* read(threadId);
        if (!known?.pending.includes(id)) return null;
        if (known.pendingGrants?.find((entry) => entry.slot === id)?.id !== grant?.id) return null;
        yield* save(known, {
          ...known,
          pending: known.pending.filter((key) => key !== id),
          pendingGrants: (known.pendingGrants ?? []).filter((entry) => entry.slot !== id),
          uncertainPending: (known.uncertainPending ?? []).filter((key) => key !== id),
        });
        return null;
      }),
    );
  }, Effect.mapError(storageError));

  const markRemoteUncertain = Effect.fn("TaskBudgets.markRemoteUncertain")(function* (
    threadId: ThreadId,
    id: string,
  ) {
    if (!tracking) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* read(threadId);
        if (!known) return;
        const uncertain = known.uncertainPending ?? [];
        if (!known.pending.includes(id) || uncertain.includes(id)) return;
        yield* save(known, { ...known, uncertainPending: [...uncertain, id] });
      }),
    );
  }, Effect.mapError(storageError));

  const linkedUsage = Effect.fn("TaskBudgets.linkedUsage")(function* (threadId: ThreadId) {
    const budget = yield* snapshot(threadId, yield* settings.getSettings);
    if (!budget) return;
    const { used, incompleteTokens, incompleteCost } = budget.view;
    return {
      tokens: used.tokens,
      usd: used.usd,
      incompleteTokens,
      incompleteCost,
      agents: used.agents,
      retries: used.retries,
      ...(Object.keys(budget.unattributedAgents ?? {}).length
        ? {}
        : { agentGrantIds: budget.agentGrantIds ?? [] }),
    };
  }, Effect.mapError(storageError));

  const hasRemoteRetry = Effect.fn("TaskBudgets.hasRemoteRetry")(function* (
    threadId: ThreadId,
    child: RemoteChild,
  ) {
    if (!tracking) return false;
    const budget = yield* read(threadId);
    if (!budget) return false;
    const key = remoteRequest(budget.view.threadId, child);
    return (
      budget.grants?.some((grant) => grant.child === key && grant.action === "retries") === true
    );
  }, Effect.mapError(storageError));

  const reportRemote = Effect.fn("TaskBudgets.reportRemote")(function* (
    threadId: ThreadId,
    child: RemoteChild,
    usage: LinkedTaskUsage,
    settledTaskId?: string,
  ) {
    if (!tracking) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* read(threadId);
        if (!before) return;
        const view = before.view;
        const request = remoteRequest(view.threadId, child);
        const [row] = yield* sql<{
          usage: string;
        }>`SELECT usage FROM task_budget_requests WHERE id=${request} AND root_id=${view.threadId}`;
        const last = row
          ? decodeRemote(row.usage)
          : {
              tokens: 0,
              usd: 0,
              incompleteTokens: false,
              incompleteCost: false,
              agents: 0,
              retries: 0,
            };
        const lastAgents = last.agents ?? 0;
        const lastRetries = last.retries ?? 0;
        // An older peer omits these optional fields; keep the last receipt's values so a higher
        // usage report is still accepted without recounting agents or retries.
        const agents = usage.agents ?? lastAgents;
        const retries = usage.retries ?? lastRetries;
        if (
          usage.tokens < last.tokens ||
          usage.usd < last.usd ||
          agents < lastAgents ||
          retries < lastRetries
        )
          return;
        // A terminal receipt can repeat the last counters when Stop won the race
        // between the owner's approval and the executor committing its retry.
        const settleRetries =
          settledTaskId !== undefined &&
          usage.retries !== undefined &&
          before.grants?.some((grant) => grant.child === request && grant.action === "retries") ===
            true &&
          !(yield* sql`
            SELECT 1 FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId} AND subagent_id != ${settledTaskId}
              AND ${sql.literal(OPEN_REMOTE_DELEGATED_TASK)} = 1
              AND json_extract(payload_json, '$.remoteChild.environmentId') = ${child.environmentId}
              AND json_extract(payload_json, '$.remoteChild.threadId') = ${child.threadId}
            LIMIT 1
          `).length;
        if (
          row &&
          !settleRetries &&
          view.members.some(
            (member) =>
              member.environmentId === child.environmentId && member.threadId === child.threadId,
          ) &&
          usage.tokens === last.tokens &&
          usage.usd === last.usd &&
          usage.incompleteTokens === last.incompleteTokens &&
          usage.incompleteCost === last.incompleteCost &&
          agents === lastAgents &&
          retries === lastRetries
        )
          return;
        const next = {
          tokens: usage.tokens,
          usd: usage.usd,
          incompleteTokens: usage.incompleteTokens,
          incompleteCost: usage.incompleteCost,
          agents,
          retries,
        };
        yield* sql`INSERT INTO task_budget_requests(id, root_id, usage) VALUES (${request},${view.threadId},${encodeRemote(next)})
        ON CONFLICT(id) DO UPDATE SET usage=excluded.usage`;
        yield* save(before, {
          ...before,
          ...reconcileGrants(before, request, {
            agents: agents - lastAgents,
            retries: retries - lastRetries,
            settled: settleRetries,
            ...(usage.agentGrantIds ? { agentGrantIds: usage.agentGrantIds } : {}),
          }),
          missingTokens:
            before.missingTokens + Number(usage.incompleteTokens) - Number(last.incompleteTokens),
          missingCosts:
            before.missingCosts + Number(usage.incompleteCost) - Number(last.incompleteCost),
          view: {
            ...view,
            members: withRemoteMember(view, child, usage),
            used: {
              ...view.used,
              agents: view.used.agents + Number(!row) + (agents - lastAgents),
              retries: view.used.retries + (retries - lastRetries),
              tokens: view.used.tokens + (usage.tokens - last.tokens),
              usd: updateUsd(view.used.usd, last.usd, usage.usd),
            },
          },
        });
      }),
    );
  }, Effect.mapError(storageError));

  const begin = Effect.fn("TaskBudgets.begin")(function* ({
    thread,
    run,
    attempt,
    automaticRetry,
    retryOrdinal,
  }: Admission) {
    const preferences = yield* settings.getSettings;
    const linked = thread.delegatedFrom != null;
    if (!tracking && !preferences.taskBudgetsEnabled && !linked) return null;
    const parent =
      thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    const retry = retryOrdinal !== undefined || automaticRetry || attempt.reason === "retry";
    if (pricing) rates = yield* pricing.cachedRates;
    overrides = createOverrideRateTable(preferences.usagePriceOverrides);
    const prior = (yield* read(thread.id)) ?? (parent ? yield* read(parent) : undefined);
    // delegatedFrom survives a local takeover. Only a new message from the
    // linked parent restores its authority, not a local wake-up or continuation.
    const from = thread.delegatedFrom;
    const ownerFollowUp =
      from?.budgetAdmission === true &&
      prior?.ownerAdmission === false &&
      !retry &&
      (yield* sql`
        SELECT 1 FROM orchestration_v2_projection_messages
        WHERE thread_id = ${thread.id} AND message_id = ${run.userMessageId} AND run_id = ${run.id}
          AND json_extract(payload_json, '$.linkedSender.environmentId') = ${from.environmentId}
          AND json_extract(payload_json, '$.linkedSender.threadId') = ${from.threadId}
        LIMIT 1
      `).length > 0;
    const managed = ownerFollowUp || (prior?.ownerAdmission ?? from?.budgetAdmission === true);
    const takeover =
      managed &&
      prior?.ownerAdmission === true &&
      prior.linked &&
      prior.view.threadId === thread.id &&
      !retry &&
      attempt.reason === "initial" &&
      drained(prior) &&
      (yield* localTurn(thread.id, run));
    const ownerAdmission = managed && !takeover;
    let agentGrantId: string | undefined;
    if (ownerAdmission) {
      if (prior) {
        const denied = denial(
          evaluate(prior, yield* Clock.currentTimeMillis),
          retry ? "retries" : undefined,
        );
        if (denied) return denied;
        if (
          retryOrdinal !== undefined &&
          !prior.active.some((entry) => entry.attempt === attempt.id)
        )
          return "This attempt is no longer active.";
        const requestId =
          retryOrdinal === undefined ? attempt.id : retryRequest(attempt.id, retryOrdinal);
        if ((yield* sql`SELECT 1 FROM task_budget_requests WHERE id = ${requestId}`).length)
          return "This request may already have started. Check its result before retrying.";
      }
      const child =
        parent &&
        !prior?.view.members.some(
          (member) => member.environmentId === undefined && member.threadId === thread.id,
        );
      if (child) agentGrantId = SecureRandom.uuidV4Unsafe();
      const blocked = yield* askOwner(
        prior?.view.threadId ?? thread.id,
        child ? (retry ? "both" : "agents") : retry ? "retries" : "turn",
        true,
        agentGrantId ? { id: agentGrantId } : {},
      );
      if (blocked) return blocked;
    }
    const admission = sql.withTransaction(
      Effect.gen(function* () {
        const known = (yield* read(thread.id)) ?? (parent ? yield* read(parent) : undefined);
        if (!known && ((!preferences.taskBudgetsEnabled && !linked) || parent)) return null;
        if (takeover && (!known || !drained(known))) return "Cannot verify the parent task budget.";
        if (!managed && known?.ownerAdmission) return "Cannot verify the parent task budget.";
        const defaults = linked ? {} : projectDefaults(preferences, thread.projectId);
        const before =
          known ??
          initialBudget(
            thread.id,
            thread.projectId,
            thread.title,
            run.ordinal > 1 ? {} : defaults,
            linked,
          );
        const current = evaluate(before, yield* Clock.currentTimeMillis);
        const view = current.view;
        const child = !view.members.some(
          (member) => member.environmentId === undefined && member.threadId === thread.id,
        );
        const reason =
          denial(current, child ? "agents" : undefined) ??
          (retry ? denial(current, "retries") : null);
        if (reason) return reason;
        if (child && actionFull(current, "agents")) return "Task subagent limit reached.";
        if (retry && actionFull(current, "retries")) return "Task automatic retry limit reached.";
        if (
          retryOrdinal !== undefined &&
          !current.active.some((entry) => entry.attempt === attempt.id)
        )
          return "This attempt is no longer active.";
        const requestId =
          retryOrdinal === undefined ? attempt.id : retryRequest(attempt.id, retryOrdinal);
        const request = {
          node: run.rootNodeId ?? "",
          model: run.modelSelection.model,
          tokens: 0,
          usd: 0,
          reported: false,
          partial: true,
          unpriced: true,
        };
        const inserted = yield* sql`
        INSERT OR IGNORE INTO task_budget_requests(id, root_id, usage)
        VALUES (${requestId}, ${view.threadId}, ${encodeRequest(request)}) RETURNING id
      `;
        if (!inserted.length)
          return "This request may already have started. Check its result before retrying.";
        yield* save(before, {
          ...current,
          started: true,
          ownerAdmission: !takeover && (ownerAdmission || current.ownerAdmission === true),
          ...(child && agentGrantId
            ? { agentGrantIds: [...(current.agentGrantIds ?? []), agentGrantId] }
            : {}),
          blockedByFailure: false,
          missingTokens: current.missingTokens + 1,
          missingCosts: current.missingCosts + 1,
          active:
            retryOrdinal !== undefined
              ? current.active
              : [
                  ...current.active,
                  {
                    threadId: thread.id,
                    attempt: attempt.id,
                    run: run.id,
                    node: request.node,
                    waiting: [],
                  },
                ],
          view: {
            ...view,
            members: child ? [...view.members, newMember(thread.id)] : view.members,
            used: {
              ...view.used,
              agents: view.used.agents + Number(child),
              retries: view.used.retries + Number(retry),
            },
          },
        });
        return null;
      }),
    );
    if (!agentGrantId) return yield* admission;
    const grantId = agentGrantId;
    const root = prior?.view.threadId ?? thread.id;
    // The local insert can lose a race after the owner reserved a slot. Check the
    // committed receipt even on interruption, before returning an unused grant.
    return yield* admission.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const final = yield* read(root);
          if (final && !final.agentGrantIds?.includes(grantId))
            yield* askOwner(root, "agents", false, { releaseGrantId: grantId });
        }).pipe(Effect.ignore),
      ),
    );
  }, Effect.mapError(storageError));

  // EventSink has projected the entire batch, including any queued successor or pending
  // delivery. Only the successful root can finish the task, never exhaustion on its own.
  const hasRemainingWork = Effect.fn("TaskBudgets.hasRemainingWork")(function* (root: ThreadId) {
    const rows = yield* sql`
      SELECT 1 FROM task_budget_members AS member
      WHERE member.root_id = ${root} AND (
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = member.thread_id
            AND run.status IN ('preparing','queued','starting','running','waiting'))
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          WHERE request.thread_id = member.thread_id AND request.status = 'pending')
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS agent
          WHERE agent.thread_id = member.thread_id
            AND (agent.status IN ('pending','running','waiting')
              OR agent.completion_delivery_state IN ('pending','claimed')))
      ) LIMIT 1
    `;
    return rows.length > 0;
  });

  const record = Effect.fn("TaskBudgets.record")(function* (
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    if (!tracking) return;
    for (const { event } of events) {
      const { threadId } = event;
      if (event.type === "provider-turn.updated") {
        const { runAttemptId, turnTokenUsage, nodeId } = event.payload;
        if (!runAttemptId || !turnTokenUsage || turnTokenUsage.localCommand) continue;
        // An adapter retry keeps the run attempt but starts a separate provider turn.
        const retryId = retryRequest(runAttemptId, event.payload.ordinal);
        const [row] = yield* sql<{
          id: string;
          usage: string;
        }>`SELECT id, usage FROM task_budget_requests WHERE id IN (${runAttemptId}, ${retryId})
          ORDER BY id = ${retryId} DESC LIMIT 1`;
        if (!row) continue;
        const last = decodeRequest(row.usage);
        if (last.node !== nodeId) continue;
        const before = yield* read(threadId);
        if (!before) continue;
        const model = turnTokenUsage.models?.[0] ?? event.payload.model ?? last.model;
        const { price, ...measured } = bill(turnTokenUsage, model, rates, overrides);
        if (measured.tokens < last.tokens || (!last.partial && measured.partial)) continue;
        const actual = {
          ...measured,
          model,
          node: nodeId,
          ...(last.reported && !measured.reported
            ? { usd: last.usd, reported: true, unpriced: false }
            : {}),
        };
        const delta = actual.tokens - last.tokens;
        const cost = actual.usd - last.usd;
        if (
          !delta &&
          !cost &&
          actual.partial === last.partial &&
          actual.unpriced === last.unpriced &&
          actual.reported === last.reported
        )
          continue;
        yield* sql`UPDATE task_budget_requests SET usage = ${encodeRequest(actual)} WHERE id = ${row.id}`;
        const view = before.view;
        const members = view.members.map((member) =>
          member.environmentId === undefined && member.threadId === threadId
            ? {
                ...member,
                tokens: member.tokens + delta,
                usd: updateUsd(member.usd, last.usd, actual.usd),
              }
            : member,
        );
        yield* save(before, {
          ...before,
          missingTokens: before.missingTokens + Number(actual.partial) - Number(last.partial),
          missingCosts: before.missingCosts + Number(actual.unpriced) - Number(last.unpriced),
          view: {
            ...view,
            members,
            prices:
              price && !view.prices.some((p) => p.model === model)
                ? [...view.prices.slice(-15), price]
                : view.prices,
            used: {
              ...view.used,
              tokens: view.used.tokens + delta,
              usd: updateUsd(view.used.usd, last.usd, actual.usd),
            },
          },
        });
      } else if (
        event.type === "run.updated" &&
        ["completed", "interrupted", "failed", "cancelled"].includes(event.payload.status)
      ) {
        const before = yield* read(threadId);
        if (!before) continue;
        const active = before.active.filter((entry) => entry.run !== event.payload.id);
        if (active.length === before.active.length) continue;
        const finished =
          event.payload.status === "completed" &&
          threadId === before.view.threadId &&
          !before.linked &&
          !before.blockedByFailure &&
          !active.length &&
          !before.remote.length &&
          !before.pending.length &&
          evaluate(before, yield* Clock.currentTimeMillis).view.status === "draining" &&
          !before.resumeAfterDrain &&
          !before.grants?.length &&
          !(yield* hasRemainingWork(threadId));
        yield* save(before, {
          ...before,
          completed: finished,
          active,
          blockedByFailure: before.blockedByFailure || event.payload.status !== "completed",
        });
      } else if (event.type === "runtime-request.updated") {
        const before = yield* read(threadId);
        if (!before || !before.active.some((entry) => entry.node === event.payload.nodeId))
          continue;
        yield* save(before, {
          ...before,
          active: before.active.map((entry) => {
            if (entry.node !== event.payload.nodeId) return entry;
            const waiting = entry.waiting.filter((id) => id !== event.payload.id);
            if (event.payload.status === "pending") waiting.push(event.payload.id);
            return { ...entry, waiting };
          }),
        });
      } else if (event.type === "subagent.updated") {
        const agent = event.payload;
        if (agent.origin !== "provider_native" && !agent.remoteChild) continue;
        const before = yield* read(threadId);
        if (!before) continue;
        const finished = ["completed", "cancelled", "failed", "interrupted"].includes(agent.status);
        const remote = before.remote.filter((id) => id !== agent.id);
        if (
          agent.remoteChild &&
          !finished &&
          (agent.status === "running" || agent.status === "waiting")
        )
          remote.push(agent.id);
        if (
          finished &&
          before.pending.includes(agent.id) &&
          !before.remote.includes(agent.id) &&
          agent.status === "cancelled"
        ) {
          yield* save(before, {
            ...before,
            pending: before.pending.filter((id) => id !== agent.id),
            pendingGrants: (before.pendingGrants ?? []).filter((entry) => entry.slot !== agent.id),
            uncertainPending: (before.uncertainPending ?? []).filter((id) => id !== agent.id),
          });
          continue;
        }
        if (
          !finished &&
          !remote.includes(agent.id) &&
          agent.status !== "running" &&
          agent.status !== "waiting"
        )
          continue;
        const inserted = yield* sql`
          INSERT OR IGNORE INTO task_budget_requests(id,root_id,usage)
          VALUES (${"agent:" + agent.id},${before.view.threadId},'{}') RETURNING id
        `;
        if (!inserted.length && before.remote.length === remote.length) continue;
        const view = before.view;
        // A follow-up has its own task and lifecycle, but the peer reports cumulative thread usage.
        const added =
          agent.remoteChild && inserted.length
            ? (yield* sql`INSERT OR IGNORE INTO task_budget_requests(id,root_id,usage)
              VALUES (${remoteRequest(view.threadId, agent.remoteChild)},${view.threadId},${encodeRemote(unknownRemote)}) RETURNING id`)
                .length
            : inserted.length;
        const grant = before.pendingGrants?.find((entry) => entry.slot === agent.id);
        yield* save(before, {
          ...before,
          remote,
          ...(grant && added ? { agentGrantIds: [...(before.agentGrantIds ?? []), grant.id] } : {}),
          pending: before.pending.filter((id) => id !== agent.id),
          pendingGrants: (before.pendingGrants ?? []).filter((entry) => entry.slot !== agent.id),
          uncertainPending: (before.uncertainPending ?? []).filter((id) => id !== agent.id),
          missingTokens: before.missingTokens + (agent.remoteChild ? added : 0),
          missingCosts: before.missingCosts + (agent.remoteChild ? added : 0),
          view: {
            ...view,
            members:
              agent.remoteChild && added
                ? withRemoteMember(view, agent.remoteChild, unknownRemote)
                : view.members,
            used: { ...view.used, agents: view.used.agents + added },
          },
        });
      }
    }
  }, Effect.mapError(storageError));

  const list = Effect.fn("TaskBudgets.list")(function* (threadId: ThreadId | undefined) {
    const preferences = yield* settings.getSettings;
    if (threadId) {
      const current = yield* snapshot(threadId, preferences);
      if (!current) return [];
      // Both clients use status and thresholds to display reminders. Keep the overage
      // editable in details while admission still checks the persisted paused budget.
      return current.completed
        ? [{ ...current.view, status: "open" as const, warning: [], exhausted: [] }]
        : [current.view];
    }
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ state: string }>`
      SELECT state FROM task_budgets WHERE notice_at IS NOT NULL ORDER BY notice_at DESC LIMIT 50
    `;
    return yield* Effect.forEach(rows, ({ state }) =>
      repair(state).pipe(Effect.map((budget) => evaluate(budget, now).view)),
    );
  }, Effect.mapError(storageError));

  const subscribe = (threadId?: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const preferences = yield* settings.subscribeChanges;
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter(
            (members) =>
              !threadId ||
              members.some(
                (member) => member.environmentId === undefined && member.threadId === threadId,
              ),
          ),
          Stream.merge(preferences),
        );
        return Stream.make(undefined).pipe(
          Stream.concat(updates),
          Stream.mapEffect(() => list(threadId)),
          Stream.changes,
        );
      }),
    );

  const tick = Effect.fn("TaskBudgets.tick")(function* () {
    const [row] = yield* sql<{ deadline: number }>`
      SELECT deadline FROM task_budgets WHERE deadline IS NOT NULL ORDER BY deadline LIMIT 1
    `;
    if (!row) return yield* Queue.take(wakeTimer);
    const delay = row.deadline - (yield* Clock.currentTimeMillis);
    if (delay > 0)
      return yield* Queue.take(wakeTimer).pipe(
        Effect.timeoutOrElse({ duration: delay, orElse: () => Effect.void }),
      );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const due = yield* sql<{ state: string }>`
        SELECT state FROM task_budgets WHERE deadline <= ${now} ORDER BY deadline LIMIT 32
      `;
        for (const { state } of due) {
          const before = yield* repair(state, false);
          yield* save(before, before);
        }
      }),
    );
  });
  yield* tick().pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Task budget timer failed", { cause }).pipe(
        Effect.andThen(IncidentLog.record("TaskBudgets.timer")),
        Effect.andThen(Effect.sleep("1 second")),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const metered = Effect.fn("TaskBudgets.metered")(function* (threadId: ThreadId) {
    if ((yield* settings.getSettings).taskBudgetsEnabled) return true;
    if (yield* read(threadId)) return true;
    return yield* isLinkedDelegated(threadId);
  }, Effect.orDie);

  return TaskBudgets.of({
    metered,
    waitForAdmission,
    admitRemote,
    check,
    reserveRemote,
    reserveRemoteSlot,
    markRemoteUncertain,
    linkedUsage,
    hasRemoteRetry,
    reportRemote,
    begin,
    record,
    change,
    subscribe,
    resumptions: Stream.fromPubSub(resumptions),
  });
});

export const layer = Layer.effect(TaskBudgets, make);
