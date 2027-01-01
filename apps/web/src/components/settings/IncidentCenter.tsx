import { useAtomValue } from "@effect/atom-react";
import {
  type AuthSessionId,
  type EnvironmentId,
  type IncidentAction,
  type IncidentRule,
  type IncidentSite,
  type IncidentRound,
  type IncidentSnapshot,
  type IncidentTarget,
  incidentSites,
  IncidentSite as Sites,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Select, SelectTrigger, SelectValue, SelectItem, SelectPopup } from "../ui/select";
import { SettingsSection } from "./settingsLayout";

function time(ms: number | null) {
  return ms === null ? "–" : new Date(ms).toLocaleString();
}

function Target({ target }: { target: IncidentTarget }) {
  const gt = useGT();
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p data-privacy="project">
        {target.repository} · {target.branch} · {target.base}
      </p>
      <p>
        {target.model} · {target.account}
      </p>
      <p>{gt`A private session can edit and test a separate worktree. Pushing and opening a PR require approval. No merge or release. Model costs are unknown.`}</p>
    </div>
  );
}

type Change = (action: IncidentAction) => Promise<void>;
function Conditions({ rule }: { rule: IncidentRule }) {
  const gt = useGT();
  return (
    <p>
      {rule.site} ·{" "}
      {gt`${{ count: rule.count }} occurrences within ${{ minutes: rule.minutes }} minutes`} ·{" "}
      {rule.recurrence ? gt`Includes recurrences` : gt`First repair only`}
    </p>
  );
}

function Rules({
  data,
  change,
  manage,
}: {
  data: IncidentSnapshot;
  change: Change;
  manage: boolean;
}) {
  const gt = useGT();
  const [site, setSite] = useState<IncidentSite>("SessionStore.markConnected");
  const [count, setCount] = useState("3");
  const [minutes, setMinutes] = useState("30");
  const [recurrence, setRecurrence] = useState(false);
  const [edit, setEdit] = useState<string>();
  const target = data.target;
  const canEdit = manage && data.canRepair && data.enabledAt !== null;
  return (
    <details className="space-y-3">
      <summary className="cursor-pointer font-medium">
        {gt`Automatic repair rules`} · {data.rules.filter((r) => r.enabledAt !== null).length} /{" "}
        {data.rules.length}
      </summary>
      {data.rules.map((rule) => (
        <div key={rule.id} className="space-y-1">
          <Conditions rule={rule} />
          <Target target={rule.target} />
          <p>
            {rule.enabledAt === null ? gt`Disabled` : time(rule.enabledAt)} · {rule.author}
          </p>
          <div className="flex flex-wrap gap-2">
            {manage && rule.enabledAt !== null && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => change({ type: "disableRule", id: rule.id })}
              >{gt`Disable rule`}</Button>
            )}
            {canEdit && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setSite(rule.site);
                  setCount(String(rule.count));
                  setMinutes(String(rule.minutes));
                  setRecurrence(rule.recurrence);
                  setEdit(rule.id);
                }}
              >{gt`Edit rule`}</Button>
            )}
          </div>
        </div>
      ))}
      {!target && <p>{gt`No authorized repair target is available.`}</p>}
      {canEdit && target && (
        <form
          className="space-y-3 border-t pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const enabled =
              new FormData(
                event.currentTarget,
                event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null,
              ).get("enable") === "yes";
            void change({
              type: "rule",
              target,
              site,
              count: Number(count),
              minutes: Number(minutes),
              recurrence,
              enabled,
              ...(edit ? { id: edit } : {}),
            });
            setEdit(undefined);
          }}
        >
          <p>{edit ? gt`Replace rule` : gt`New rule`}</p>
          <Target target={target} />
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr]">
            <label>
              {gt`Failure location`}
              <Select<IncidentSite>
                value={site}
                onValueChange={(value) => {
                  if (value) setSite(value);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {Sites.literals
                    .filter((x) => x !== "unattributed")
                    .map((x) => (
                      <SelectItem key={x} value={x}>
                        {x}
                      </SelectItem>
                    ))}
                </SelectPopup>
              </Select>
            </label>
            <label>
              {gt`Occurrences`}
              <Input
                type="number"
                min={1}
                max={100}
                required
                value={count}
                onChange={(e) => setCount(e.target.value)}
              />
            </label>
            <label>
              {gt`Minutes`}
              <Input
                type="number"
                min={1}
                max={1440}
                required
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </label>
          </div>
          <label className="flex items-center gap-2">
            <Switch checked={recurrence} onCheckedChange={setRecurrence} />
            {gt`Allow automatic repair after confirmed recurrence`}
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="outline" size="sm">{gt`Save disabled`}</Button>
            <Button
              type="submit"
              name="enable"
              value="yes"
              size="sm"
            >{gt`Enable automatic repair`}</Button>
            {edit && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEdit(undefined)}
              >{gt`Cancel`}</Button>
            )}
          </div>
        </form>
      )}
    </details>
  );
}
function Session({
  round,
  change,
  incident,
}: {
  round: IncidentRound;
  change: Change | null;
  incident: string;
}) {
  const gt = useGT();
  const { pr, session, tests, revision, reason, sessionUrl } = round.report;
  const sessionHref =
    typeof sessionUrl === "string" &&
    ((sessionUrl.startsWith("/") && !sessionUrl.startsWith("//")) ||
      /^https?:\/\//i.test(sessionUrl))
      ? sessionUrl
      : null;
  const states = {
    unknown: gt`Launch unconfirmed`,
    running: gt`Running`,
    approval: gt`Waiting for approval`,
    completed: gt`Completed`,
    cancelled: gt`Canceled`,
    denied: gt`Approval denied`,
    failed: gt`Failed`,
    "not-started": gt`Not started`,
    "model-unavailable": gt`Model unavailable`,
    "worktree-failed": gt`Worktree preparation failed`,
    revoked: gt`Authorization withdrawn`,
  };
  const reasons: Record<string, string> = {
    "executor-unavailable": gt`Repair executor unavailable`,
    "model-unavailable": states["model-unavailable"],
    "repository-unapproved": gt`Repository not authorized`,
    "base-mismatch": gt`Base commit changed`,
    "worktree-failed": states["worktree-failed"],
    "tests-failed": gt`Tests failed`,
    "approval-denied": states.denied,
    cancelled: states.cancelled,
    "pr-closed": gt`Pull request closed without merging`,
    "receipt-unknown": gt`Launch receipt unconfirmed`,
    "sync-failed": gt`Status sync failed`,
    "rule-disabled": gt`Rule disabled`,
    "permission-revoked": states.revoked,
  };
  const gaps = {
    coverage: gt`Inspection gap`,
    mixed: gt`Instance coverage unconfirmed`,
    rollback: gt`Build excludes the fix`,
    unverified: gt`Build or access unverified`,
  };
  const pending = {
    "unknown-build": gt`Unknown build`,
    excluded: gt`Build excludes the fix`,
    unverified: gt`Build or access unverified`,
  };
  const prStates = {
    open: gt`Open`,
    closed: gt`Closed without merging`,
    merged: gt`Merged`,
    inaccessible: gt`Access denied`,
    "sync-failed": gt`Sync failed`,
  };
  return (
    <details className="space-y-2 border-t pt-2">
      <summary className="cursor-pointer font-medium">
        {gt`Repair session`} · {time(round.started)} · {states[session]} {pr && " #" + pr.number}
      </summary>
      <div data-privacy="title">
        {round.id} · {round.author} · {round.matches}
        {sessionHref && (
          <>
            {" · "}
            <a className="underline" target="_blank" rel="noreferrer" href={sessionHref}>
              {gt`Repair session`}
            </a>
          </>
        )}
      </div>
      {round.rule ? <Conditions rule={round.rule} /> : gt`Manual repair`}
      <Target target={round.target} />
      <p>
        {gt`Tests`} ·{" "}
        {
          {
            unknown: gt`Unverified`,
            passed: gt`Passed`,
            failed: gt`Failed`,
            partial: gt`Partially verified`,
          }[tests]
        }{" "}
        · {revision}
      </p>
      {round.syncFailed && <p className="text-warning-foreground">{gt`Sync failed`}</p>}
      {reason && Object.hasOwn(reasons, reason) && <p data-privacy="message">{reasons[reason]}</p>}
      {pr ? (
        <div>
          <a
            className="underline"
            target="_blank"
            rel="noreferrer"
            href={round.target.repository + "/pull/" + pr.number}
          >
            #{pr.number}
          </a>{" "}
          · {prStates[pr.state]} · {time(pr.mergedAt)} · {pr.merge}
        </div>
      ) : (
        gt`No PR recorded`
      )}
      {round.deployment && (
        <p>
          {gt`Deployed build`} · {round.deployment.build} · {time(round.deployment.at)}
        </p>
      )}
      {round.pending ? (
        <p className="text-warning-foreground">{pending[round.pending]}</p>
      ) : (
        round.gap && <p className="text-warning-foreground">{gaps[round.gap]}</p>
      )}
      {round.observedFrom !== null && (
        <p>
          {gt`Observation started`} · {time(round.observedFrom)} · {time(round.passedAt)}
        </p>
      )}
      {round.recurrence && (
        <p>
          {gt`Recurred`} · {time(round.recurrence.at)} · {round.recurrence.build} ·{" "}
          {round.recurrence.id}
        </p>
      )}
      {change && (
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="xs"
            onClick={() => change({ type: "sync", key: incident, round: round.id })}
          >{gt`Check session`}</Button>
          {["running", "approval", "unknown"].includes(session) && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => change({ type: "stop", key: incident, round: round.id })}
            >{gt`Stop session`}</Button>
          )}
        </div>
      )}
    </details>
  );
}

export function IncidentCenter({
  environmentId,
  session,
}: {
  environmentId: EnvironmentId;
  session: AuthSessionId;
}) {
  const gt = useGT();
  const [key, setKey] = useState<string>();
  const [before, setBefore] = useState<number>();
  const [confirm, setConfirm] = useState<Extract<IncidentAction, { type: "repair" }>>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const allowed = useAtomValue(serverEnvironment.changeIncidents.permissionAtom(environmentId));
  const execute = useAtomCommand(serverEnvironment.changeIncidents, { reportFailure: false });
  const query = useEnvironmentQuery(
    serverEnvironment.incidents({
      environmentId,
      input: { session, ...(key ? { key } : {}), ...(before ? { before } : {}) },
    }),
  );
  const data = query.isSuccess ? query.data : null;
  if (!data) return null;
  const item = data.incidents.find((i) => i.key === key);
  const enabled = data.enabledAt !== null;
  const manage = allowed && data.canManage && !busy;
  const scan = data.scans[0];
  const change = async (action: IncidentAction) => {
    setBusy(true);
    const result = await execute({ environmentId, input: action });
    setBusy(false);
    setFailed(result._tag !== "Success");
    setConfirm(undefined);
    query.refresh();
  };
  const refresh = async () => {
    if (manage && enabled && data.canRepair) {
      for (const entry of data.incidents) {
        const latest = entry.rounds.at(-1);
        if (latest?.report.session === "unknown" && latest.syncFailed) {
          await execute({
            environmentId,
            input: { type: "sync", key: entry.key, round: latest.id },
          });
        }
      }
    }
    query.refresh();
  };
  const statuses = {
    complete: gt`Complete`,
    partial: gt`Incomplete coverage`,
    failed: gt`Read failed`,
    disabled: gt`Disabled`,
    restart: gt`Restart gap`,
    revoked: gt`Authorization withdrawn`,
  };
  const decisions = {
    unmatched: gt`No matching rule`,
    inactive: gt`Rules inactive`,
    existing: gt`Existing repair`,
    denied: gt`Access denied`,
    review: gt`Needs verification`,
    started: gt`Repair requested`,
  };
  const pending = {
    "unknown-build": gt`Unknown build`,
    excluded: gt`Build excludes the fix`,
    unverified: gt`Build or access unverified`,
  };
  const active = item?.rounds.at(-1);
  const target = data.target;
  const retry =
    !active ||
    (!active.syncFailed &&
      !["unknown", "running", "approval"].includes(active.report.session) &&
      (!active.report.pr || active.report.pr.state === "closed" || !!active.recurrence));
  return (
    <SettingsSection
      title={gt`Developer · Incident center (experimental)`}
      headerAction={
        <Switch
          aria-label={gt`Inspect T3 runtime logs`}
          checked={enabled}
          disabled={!manage}
          onCheckedChange={(value) => change({ type: "toggle", enabled: value })}
        />
      }
    >
      <div className="space-y-4 px-4 py-4 text-xs leading-relaxed wrap-anywhere sm:px-5">
        <div className="space-y-1 text-muted-foreground">
          <p data-privacy="project">
            {environmentId} · {data.runtime ?? gt`Unknown build`}
          </p>
          <p>{gt`Inspects T3 server failure logs every 15 minutes. Only repairs use a model. Turning inspection off disables rules and leaves existing sessions running, which may still incur costs.`}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {manage && enabled && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => change({ type: "scan" })}
            >{gt`Inspect now`}</Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>{gt`Refresh`}</Button>
          <span>
            {gt`Last complete inspection`} · {time(data.lastSuccess)}
          </span>
        </div>
        {failed && (
          <p
            role="alert"
            className="text-destructive"
          >{gt`Request failed. Check your access and the current configuration.`}</p>
        )}
        {scan ? (
          <details>
            <summary className="cursor-pointer">
              {statuses[scan.status]} · {time(scan.from)} – {time(scan.until)}
            </summary>
            {data.scans.map((s) => (
              <p key={[s.from, s.until, s.status].join("-")}>
                {s.manual ? gt`Manual` : gt`Background`} · {statuses[s.status]} · {time(s.from)} –{" "}
                {time(s.until)}
              </p>
            ))}
          </details>
        ) : (
          gt`No inspections yet`
        )}
        <Rules data={data} change={change} manage={manage} />
        {item ? (
          <div className="space-y-3 border-t pt-3">
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setKey(undefined);
                setConfirm(undefined);
                setBefore(undefined);
              }}
            >{gt`Back to incidents`}</Button>
            <h3 className="font-medium">
              {item.site} · {incidentSites[item.site][1]} · {incidentSites[item.site][0]} ·{" "}
              {decisions[item.decision]}
            </h3>
            {manage &&
              enabled &&
              data.canRepair &&
              target &&
              retry &&
              item.site !== "unattributed" &&
              (confirm ? (
                <div className="space-y-2 rounded-lg border p-3">
                  <Target target={confirm.target} />
                  <p>{gt`Send the latest redacted occurrence, suspected commits and PR numbers to this model.`}</p>
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => change(confirm)}>{gt`Confirm repair`}</Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setConfirm(undefined)}
                    >{gt`Cancel`}</Button>
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  onClick={() =>
                    setConfirm({
                      type: "repair",
                      target,
                      key: item.key,
                      previous: active?.id ?? null,
                    })
                  }
                >
                  {active ? gt`Retry repair` : gt`Start repair`}
                </Button>
              ))}
            {item.rounds.toReversed().map((round) => (
              <Session
                key={round.id}
                round={round}
                incident={item.key}
                change={manage && data.canRepair && active?.id === round.id ? change : null}
              />
            ))}
            <p>{gt`Possible causes only. These commits changed the failure location in the compared range.`}</p>
            {target && data.comparedBuild ? (
              <p>
                {data.goodBuild} … {data.comparedBuild}{" "}
                {data.suspects.map((sha) => (
                  <a
                    key={sha}
                    className="underline"
                    href={target.repository + "/commit/" + sha}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {sha.slice(0, 10)}{" "}
                  </a>
                ))}
              </p>
            ) : (
              gt`Build mapping or repository access unavailable`
            )}
            {target && data.references.length > 0 && (
              <p>
                {gt`Reference PRs`}{" "}
                {data.references.map((n) => (
                  <a
                    key={n}
                    className="underline"
                    target="_blank"
                    rel="noreferrer"
                    href={target.repository + "/pull/" + n}
                  >
                    #{n}{" "}
                  </a>
                ))}
              </p>
            )}
            <p className="text-muted-foreground">{gt`Raw messages, stacks and trace attributes are withheld. Only partial trace metadata is retained.`}</p>
            {data.events.map((event) => (
              <div className="space-y-1 border-t pt-2" key={event.id}>
                <p>
                  {gt`Occurred`} · {time(event.at)} · {gt`Collected`} · {time(event.collected)}
                </p>
                <p data-privacy="message">
                  {event.id} · {event.version} · {event.build ?? gt`Unknown build`}
                </p>
                {event.trace ? (
                  <code>
                    {event.trace.traceId} / {event.trace.spanId} ← {event.trace.parent ?? "–"}
                  </code>
                ) : (
                  gt`No linked trace`
                )}
              </div>
            ))}
            {before && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setBefore(undefined)}
              >{gt`Latest occurrences`}</Button>
            )}
            {data.events.length === 25 && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setBefore(data.events.at(-1)?.cursor)}
              >{gt`Older occurrences`}</Button>
            )}
          </div>
        ) : (
          data.incidents.map((i) => {
            const r = i.rounds.at(-1);
            const status =
              r?.gap && (!r.pending || r.pending === "unverified")
                ? gt`Needs verification`
                : r?.recurrence
                  ? gt`Recurred`
                  : r?.report.pr?.state === "merged" && !r.deployment
                    ? gt`Merged, awaiting deployment`
                    : r?.passedAt
                      ? gt`Observation passed`
                      : r?.observedFrom != null
                        ? gt`Observing`
                        : r?.report.pr?.state === "merged"
                          ? gt`Merged, awaiting deployment`
                          : decisions[i.decision];
            return (
              <div
                key={i.key}
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
              >
                <div className="space-y-1">
                  <div className="font-medium">
                    {i.site} · {incidentSites[i.site][1]} × {i.count}
                  </div>
                  <div className="text-muted-foreground">
                    {time(i.first)} – {time(i.last)} · {i.versions.join(", ")}
                  </div>
                  <p>
                    {status}
                    {r?.pending ? <> · {pending[r.pending]}</> : null} ·{" "}
                    {r?.report.pr ? "#" + r.report.pr.number : r?.id}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setKey(i.key)}
                >{gt`View incident`}</Button>
              </div>
            );
          })
        )}
        {!item && !data.incidents.length && scan && (
          <p>
            {scan.status === "complete"
              ? gt`No incidents found`
              : gt`Insufficient coverage to assess incidents`}
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
