import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type EnvironmentId,
  type WorkItem,
  type WorkItemParticipant,
  type VerificationApprovedSpec,
  type VerificationManagedServiceSpec,
  type VerificationProjectPreset,
  type VerificationSuggestSpecResult,
  type VerificationRepoTarget,
  type VerificationRevokeSpecInput,
  type VerificationSpec,
  type VerificationInspectProjectResult,
} from "@t3tools/contracts";
import {
  verificationDefaults,
  verificationDraftFromSpec,
  newVerificationCheck,
  buildVerificationSpec,
  prepareVerificationCommandRetry,
  type VerificationDraft,
} from "@t3tools/client-runtime/work-item";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { useTextGenerationTargets } from "../../textGenerators";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment as rpc } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { OptimizationEditor } from "./OptimizationEditor";
import { AgentPermissions, WorkItemSelect, useWorkItemModels } from "./WorkItemAgent";

type Target = { environmentId: EnvironmentId; item: WorkItem };

export function ConfigureVerification({ environmentId, item }: Target) {
  const gt = useGT();
  const inspect = useAtomCommand(rpc.verificationInspectProject);
  const allowed = useAtomValue(rpc.verificationInspectProject.permissionAtom(environmentId));
  const revoke = useAtomCommand(rpc.verificationRevokeSpec);
  const canRevoke = useAtomValue(rpc.verificationRevokeSpec.permissionAtom(environmentId));
  const [inspection, setInspection] = useState<VerificationInspectProjectResult>();
  const [pending, setPending] = useState(false);
  const [revokeError, setRevokeError] = useState("");
  const open = async () => {
    if (!allowed || pending) return;
    setPending(true);
    setRevokeError("");
    const response = await inspect({ environmentId, input: { projectId: item.projectId } });
    setPending(false);
    setInspection(
      response._tag === "Success"
        ? response.value
        : { eligible: false, repository: null, reason: String(squashAtomCommandFailure(response)) },
    );
  };
  const upsertApproved = (entry: VerificationApprovedSpec) =>
    setInspection((current) =>
      current
        ? {
            ...current,
            approvedSpecs: [
              entry,
              ...(current.approvedSpecs ?? []).filter((item) => item.specHash !== entry.specHash),
            ],
          }
        : current,
    );
  const removeApproved = (specHash: string) =>
    setInspection((current) =>
      current
        ? {
            ...current,
            approvedSpecs: (current.approvedSpecs ?? []).filter(
              (entry) => entry.specHash !== specHash,
            ),
          }
        : current,
    );
  const revokeSaved = async (entry: VerificationApprovedSpec) => {
    if (!canRevoke || pending) return;
    setPending(true);
    setRevokeError("");
    const result = await revoke({
      environmentId,
      input: {
        projectId: entry.projectId,
        repoIdentitiesHash: entry.repoIdentitiesHash,
        digestVersion: entry.digestVersion,
        specHash: entry.specHash,
      },
    });
    setPending(false);
    if (result._tag === "Success") removeApproved(entry.specHash);
    else setRevokeError(String(squashAtomCommandFailure(result)));
  };
  return (
    <div className="space-y-3">
      <Button
        size="sm"
        variant="outline"
        disabled={!allowed || pending}
        onClick={() => (inspection?.eligible ? setInspection(undefined) : void open())}
      >
        {inspection?.eligible
          ? gt`Close configuration`
          : pending
            ? gt`Checking project…`
            : gt`Configure verified run`}
      </Button>
      {inspection?.ineligibleRepositories?.map((repo) => (
        <p key={repo.repoKey} className="break-all text-muted-foreground" data-privacy="project">
          {repo.repoKey} · {repo.reason}
        </p>
      ))}
      {inspection?.eligible && (inspection.repository || inspection.repositories?.length) ? (
        <VerificationForm
          item={item}
          environmentId={environmentId}
          repositories={inspection.repositories ?? [inspection.repository!]}
          supportsCombined={inspection.repositories !== undefined}
          supportsRepoParticipants={inspection.supportsRepoParticipants === true}
          supportsOptimization={inspection.supportsOptimization === true}
          supportsBlindReview={inspection.supportsBlindReview === true}
          presets={inspection.presets ?? []}
          presetError={inspection.presetError ?? null}
          approvedSpecs={inspection.approvedSpecs ?? []}
          onApproved={upsertApproved}
          onRevoked={removeApproved}
        />
      ) : (
        <>
          {inspection?.reason ? (
            <p role="status" data-privacy="message">
              {inspection.reason}
            </p>
          ) : null}
          {revokeError ? (
            <p role="alert" data-privacy="message" className="break-words text-destructive">
              {revokeError}
            </p>
          ) : null}
          {(inspection?.approvedSpecs?.length ?? 0) > 0 ? (
            <ApprovedSpecsList
              approvedSpecs={inspection!.approvedSpecs!}
              busy={pending}
              canRevoke={canRevoke}
              onRevoke={(entry) => void revokeSaved(entry)}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function ApprovedSpecsList({
  approvedSpecs,
  busy,
  canRevoke,
  onSelect,
  onRevoke,
}: {
  approvedSpecs: ReadonlyArray<VerificationApprovedSpec>;
  busy: boolean;
  canRevoke: boolean;
  onSelect?: (entry: VerificationApprovedSpec) => void;
  onRevoke: (entry: VerificationApprovedSpec) => void;
}) {
  const gt = useGT();
  if (!approvedSpecs.length) return null;
  return (
    <div className="space-y-2 border-l-2 border-border pl-3">
      <p className="font-medium">{gt`Approved specifications`}</p>
      {approvedSpecs.map((entry) => (
        <div key={entry.specHash} className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p data-privacy="message" className="truncate font-mono">
              {entry.spec.checks.map((c) => c.command).join(" && ")}
            </p>
            {entry.spec.blindReview?.enabled ? (
              <p data-privacy="message" className="truncate">
                {gt`Blind review model`} · {entry.spec.blindReview.modelSelection.model}
              </p>
            ) : null}
            <p className="text-muted-foreground">
              {entry.spec.optimization ? <>{gt`Optimize a metric`} · </> : null}
              <code>{entry.specHash.slice(0, 12)}</code> ·{" "}
              {new Date(entry.approvedAt).toLocaleString()}
            </p>
          </div>
          <div className="flex shrink-0 gap-1">
            {onSelect ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSelect(entry)}>
                {gt`Use`}
              </Button>
            ) : null}
            {canRevoke ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onRevoke(entry)}>
                {gt`Revoke approval`}
              </Button>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function NumericField({
  label,
  value,
  min,
  max,
  change,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  change: (n: number) => void;
}) {
  return (
    <label className="grid gap-1">
      {label}
      <Input
        size="sm"
        type="number"
        min={min}
        max={max}
        value={min === 0 ? value : value || ""}
        onChange={(event) => change(Number(event.target.value))}
      />
    </label>
  );
}

function RepositorySelect({
  repositories,
  value,
  disabled,
  update,
  combined,
}: {
  repositories: ReadonlyArray<VerificationRepoTarget>;
  value: string | null;
  disabled: boolean;
  update: (repoKey: string | null) => void;
  combined: boolean;
}) {
  const gt = useGT();
  return (
    <div data-privacy="project" className="min-w-0">
      <WorkItemSelect
        label={gt`Target repository`}
        value={value ?? ""}
        options={[
          ...repositories.map(({ repoKey }) => ({ value: repoKey, label: repoKey })),
          ...(combined ? [{ value: "", label: gt`Combined root` }] : []),
        ]}
        disabled={disabled}
        onChange={(repoKey) => update(repoKey || null)}
      />
    </div>
  );
}

function CheckEditor({
  check,
  repositories,
  disabled,
  update,
  remove,
}: {
  check: VerificationDraft["checks"][number];
  repositories: ReadonlyArray<VerificationRepoTarget> | undefined;
  disabled: boolean;
  update: (patch: Partial<typeof check>) => void;
  remove: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 border-l-2 border-border pl-3">
      <div className="flex items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1">
          {gt`Check name`}
          <Input
            size="sm"
            data-privacy="message"
            value={check.name}
            maxLength={200}
            onChange={(event) => update({ name: event.target.value })}
          />
        </label>
        {remove ? (
          <Button size="sm" variant="ghost" onClick={remove}>{gt`Remove check`}</Button>
        ) : null}
      </div>
      {repositories ? (
        <RepositorySelect
          repositories={repositories}
          disabled={disabled}
          value={check.repoKey === undefined ? (repositories[0]?.repoKey ?? null) : check.repoKey}
          update={(repoKey) => update({ repoKey })}
          combined
        />
      ) : null}
      <label className="grid gap-1">
        {gt`Command`}
        <Textarea
          size="compact"
          data-privacy="message"
          value={check.command}
          maxLength={4096}
          onChange={(event) => update({ command: event.target.value })}
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1">
          {gt`Relative directory (optional)`}
          <Input
            size="sm"
            data-privacy="message"
            value={check.cwd}
            maxLength={512}
            onChange={(event) => update({ cwd: event.target.value })}
          />
        </label>
        <NumericField
          label={gt`Timeout (seconds)`}
          min={5}
          max={1800}
          value={check.timeoutSeconds}
          change={(timeoutSeconds) => update({ timeoutSeconds })}
        />
      </div>
      <details className="space-y-2">
        <summary className="cursor-pointer">{gt`Output guards`}</summary>
        <p className="text-muted-foreground">{gt`One literal per line, up to four per field.`}</p>
        <label className="grid gap-1">
          {gt`Must contain`}
          <Textarea
            data-privacy="message"
            value={check.mustContain}
            onChange={(event) => update({ mustContain: event.target.value })}
          />
        </label>
        <label className="grid gap-1">
          {gt`Must not contain`}
          <Textarea
            data-privacy="message"
            value={check.mustNotContain}
            onChange={(event) => update({ mustNotContain: event.target.value })}
          />
        </label>
      </details>
    </div>
  );
}

function ServiceEditor({
  service,
  repositories,
  disabled,
  update,
  remove,
}: {
  service: VerificationManagedServiceSpec;
  repositories: ReadonlyArray<VerificationRepoTarget>;
  disabled: boolean;
  update: (patch: Partial<VerificationManagedServiceSpec>) => void;
  remove: () => void;
}) {
  const gt = useGT();
  const { readiness } = service;
  return (
    <div className="space-y-2 border-l-2 border-border pl-3">
      <div className="grid grid-cols-2 gap-2">
        <label className="grid min-w-0 gap-1">
          {gt`Service name`}
          <Input
            size="sm"
            data-privacy="message"
            value={service.name}
            maxLength={200}
            onChange={(e) => update({ name: e.target.value })}
          />
        </label>
        <label className="grid min-w-0 gap-1">
          {gt`Service ID`}
          <Input
            size="sm"
            data-privacy="message"
            value={service.id}
            maxLength={128}
            onChange={(e) => update({ id: e.target.value })}
          />
        </label>
      </div>
      <RepositorySelect
        repositories={repositories}
        value={service.repoKey}
        disabled={disabled}
        combined={false}
        update={(repoKey) => {
          if (repoKey) update({ repoKey });
        }}
      />
      <label className="grid gap-1">
        {gt`Command`}
        <Textarea
          size="compact"
          data-privacy="message"
          value={service.command}
          maxLength={4096}
          onChange={(e) => update({ command: e.target.value })}
        />
      </label>
      <p
        data-privacy="message"
        className="break-all text-muted-foreground"
      >{gt`Listen on the port in ${{ variable: "T3_VERIFY_PORT_" + service.id.toUpperCase() }}.`}</p>
      <label className="grid gap-1">
        {gt`Relative directory (optional)`}
        <Input
          size="sm"
          data-privacy="message"
          value={service.cwd ?? ""}
          maxLength={512}
          onChange={(e) => update({ cwd: e.target.value })}
        />
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <WorkItemSelect
          label={gt`Readiness probe`}
          disabled={disabled}
          value={readiness.type}
          options={[
            { value: "tcp", label: "TCP" },
            { value: "http", label: "HTTP" },
          ]}
          onChange={(type) =>
            update({
              readiness:
                type === "http"
                  ? { type, path: "/", portOffset: readiness.portOffset }
                  : { type: "tcp", portOffset: readiness.portOffset },
            })
          }
        />
        {readiness.type === "http" ? (
          <label className="grid min-w-0 flex-1 gap-1">
            {gt`HTTP path`}
            <Input
              size="sm"
              data-privacy="message"
              value={readiness.path}
              onChange={(e) => update({ readiness: { ...readiness, path: e.target.value } })}
            />
          </label>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NumericField
          label={gt`Port offset (0–19)`}
          min={0}
          max={19}
          value={readiness.portOffset}
          change={(portOffset) => update({ readiness: { ...readiness, portOffset } })}
        />
        <NumericField
          label={gt`Startup timeout (seconds)`}
          min={5}
          max={120}
          value={service.startupTimeoutSeconds}
          change={(startupTimeoutSeconds) => update({ startupTimeoutSeconds })}
        />
      </div>
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={remove}
      >{gt`Remove service`}</Button>
    </div>
  );
}

function VerificationForm({
  environmentId,
  item,
  repositories,
  supportsCombined,
  supportsRepoParticipants,
  supportsOptimization,
  supportsBlindReview,
  presets,
  presetError,
  approvedSpecs,
  onApproved,
  onRevoked,
}: Target & {
  repositories: ReadonlyArray<VerificationRepoTarget>;
  supportsCombined: boolean;
  supportsRepoParticipants: boolean;
  supportsOptimization: boolean;
  supportsBlindReview: boolean;
  presets: ReadonlyArray<VerificationProjectPreset>;
  presetError: string | null;
  approvedSpecs: ReadonlyArray<VerificationApprovedSpec>;
  onApproved: (entry: VerificationApprovedSpec) => void;
  onRevoked: (specHash: string) => void;
}) {
  const gt = useGT();
  const defaultName = gt`Tests`;
  const [selected, setSelected] = useState<ReadonlyArray<VerificationRepoTarget>>(() =>
    repositories.slice(0, 32).map(({ repoKey, repoIdentity }) => ({ repoKey, repoIdentity })),
  );
  const [draft, setDraft] = useState(() => verificationDefaults(defaultName));
  const [scope, setScope] = useState("");
  const [approval, setApproval] = useState<{
    readonly revoke: VerificationRevokeSpecInput;
    readonly spec: VerificationSpec;
  }>();
  const [pending, setBusy] = useState(false);
  const startRetries = useRef(new Map<string, CommandId>());
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [source, setSource] = useState<VerificationProjectPreset | VerificationSuggestSpecResult>();
  const busy = pending || drafting;
  const [error, setError] = useState("");
  const models = useWorkItemModels(environmentId);
  const parallel = useAtomValue(rpc.configValueAtom(environmentId))?.environment.capabilities
    .verificationParallelTracks;
  const [strategy, setStrategy] = useState("single");
  const [extras, setExtras] = useState([""]);
  const [reviewEnabled, setReviewEnabled] = useState(false);
  const [selection, setSelection] = useState("");
  const model = models.find((entry) => entry.value === (selection || models[0]?.value));
  const [runtimeMode, setRuntimeMode] =
    useState<WorkItemParticipant["runtimeMode"]>("approval-required");
  const approve = useAtomCommand(rpc.verificationApproveSpec);
  const revoke = useAtomCommand(rpc.verificationRevokeSpec);
  const start = useAtomCommand(rpc.verificationStart);
  const suggest = useAtomCommand(rpc.verificationSuggestSpec);
  const canSuggest = useAtomValue(rpc.verificationSuggestSpec.permissionAtom(environmentId));
  const canApprove = useAtomValue(rpc.verificationApproveSpec.permissionAtom(environmentId));
  const canRevoke = useAtomValue(rpc.verificationRevokeSpec.permissionAtom(environmentId));
  const canStart = useAtomValue(rpc.verificationStart.permissionAtom(environmentId));
  const { checks, budget, services } = draft;
  const disabled = busy || !!approval;
  const multiple = repositories.length > 1;
  const singleRoot = repositories.length === 1 && repositories[0]?.repoKey === ".";
  const [reviewModel, setReviewModel] = useState<ModelSelection>();
  const [reviewTimeout, setReviewTimeout] = useState(180);
  const settings = useAtomValue(rpc.settingsValueAtom(environmentId)) ?? DEFAULT_SERVER_SETTINGS;
  const targets = useTextGenerationTargets({
    environmentId: reviewEnabled ? environmentId : null,
    projectId: item.projectId,
    settings,
    providers: [],
    selections: [reviewModel],
  });
  const reviewModels = targets.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      value: JSON.stringify([provider.instanceId, model.slug]),
      label: `${provider.displayName ?? provider.driver} · ${model.name}`,
      selection: { instanceId: provider.instanceId, model: model.slug },
    })),
  );
  const selectedReview = reviewModels.find(
    ({ selection }) =>
      selection.instanceId === reviewModel?.instanceId && selection.model === reviewModel.model,
  );
  const baseSpec = buildVerificationSpec(selected, draft);
  const spec =
    !reviewEnabled || draft.optimization
      ? baseSpec
      : baseSpec &&
          supportsBlindReview &&
          selectedReview &&
          reviewModel &&
          Number.isInteger(reviewTimeout) &&
          reviewTimeout >= 30 &&
          reviewTimeout <= 600
        ? {
            ...baseSpec,
            blindReview: {
              enabled: true,
              modelSelection: reviewModel,
              timeoutSeconds: reviewTimeout,
            },
          }
        : null;
  const activeSpec = approval?.spec ?? spec;
  const [split, setSplit] = useState(false);
  const [agents, setAgents] = useState(new Map<string, { model?: string; assignment?: string }>());
  const writable = (approval?.spec.repositories ?? selected).filter((r) => !r.readOnly);
  const canSplit =
    supportsRepoParticipants && !activeSpec?.optimization && !reviewEnabled && writable.length > 1;
  const useTracks = canSplit && split;
  const canRace = parallel && !reviewEnabled && !activeSpec?.optimization && !useTracks;
  const additional =
    canRace && strategy !== "single"
      ? extras.map(
          (value, index) =>
            models.find((entry) => entry.value === value) ?? models[index + 1] ?? models[0],
        )
      : [];
  const assignments = writable.map(({ repoKey }) => {
    const agent = agents.get(repoKey);
    return {
      repoKey,
      assignment: agent?.assignment ?? "",
      model: agent?.model ? models.find((entry) => entry.value === agent.model) : model,
    };
  });
  const missingModel = useTracks ? assignments.some((a) => !a.model) : !model;
  const change = (patch: Partial<VerificationDraft>) => setDraft({ ...draft, ...patch });
  const fillDraft = (next: VerificationProjectPreset | VerificationSuggestSpecResult) => {
    setApproval(undefined);
    setDraft(verificationDraftFromSpec("draft" in next ? next.draft : next));
    setReviewEnabled(false);
    setReviewModel(undefined);
    setReviewTimeout(180);
    setScope("");
    setSource(next);
    setDraftError("");
    setError("");
  };
  const requestSuggestion = async () => {
    if (!canSuggest || drafting) return;
    setDrafting(true);
    setDraftError("");
    const response = await suggest({
      environmentId,
      input: { projectId: item.projectId, workItemId: item.id },
    });
    setDrafting(false);
    if (response._tag === "Success") fillDraft(response.value);
    else setDraftError(String(squashAtomCommandFailure(response)));
  };
  const revokeEntry = async (entry: VerificationRevokeSpecInput) => {
    if (!canRevoke || busy) return;
    setBusy(true);
    setError("");
    const result = await revoke({ environmentId, input: entry });
    if (result._tag === "Success") {
      if (approval?.revoke.specHash === entry.specHash) setApproval(undefined);
      onRevoked(entry.specHash);
    } else setError(String(squashAtomCommandFailure(result)));
    setBusy(false);
  };
  const authorize = async () => {
    if (busy) return;
    if (approval) {
      if (!canRevoke) return;
      await revokeEntry(approval.revoke);
      return;
    }
    if (!spec || !canApprove) return;
    setBusy(true);
    setError("");
    const result = await approve({ environmentId, input: { projectId: item.projectId, spec } });
    if (result._tag === "Success") {
      const { projectId, repoIdentitiesHash, digestVersion, specHash, approvedAt } = result.value;
      setApproval({
        revoke: { projectId, repoIdentitiesHash, digestVersion, specHash },
        spec,
      });
      onApproved({ projectId, repoIdentitiesHash, digestVersion, specHash, spec, approvedAt });
    } else setError(String(squashAtomCommandFailure(result)));
    setBusy(false);
  };
  const launch = async () => {
    if (
      busy ||
      !canStart ||
      !model ||
      !approval ||
      missingModel ||
      additional.length >= approval.spec.budget.maxAttempts
    )
      return;
    const participant: WorkItemParticipant = {
      assignment: "",
      interactionMode: "default",
      modelSelection: model.selection,
      runtimeMode,
      workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
    };
    const payload = {
      workItemId: item.id,
      specRevision: item.specRevision,
      spec: approval.spec,
      ...(useTracks
        ? {
            repoParticipants: Object.fromEntries(
              assignments.map((agent) => [
                agent.repoKey,
                {
                  ...participant,
                  assignment: agent.assignment,
                  modelSelection: agent.model!.selection,
                },
              ]),
            ),
          }
        : additional.length
          ? {
              tracks: {
                strategy:
                  strategy === "first_pass" ? ("first_pass" as const) : ("all_complete" as const),
                participants: [
                  participant,
                  ...additional.map((entry) => ({
                    ...participant,
                    modelSelection: entry!.selection,
                  })),
                ],
              },
            }
          : { participant }),
    };
    const { key, commandId } = prepareVerificationCommandRetry(
      startRetries.current,
      JSON.stringify(["start", environmentId, payload]),
      CommandId.make(randomUUID()),
    );
    setBusy(true);
    setError("");
    const result = await start({
      environmentId,
      input: { ...payload, commandId },
    });
    if (!(result._tag === "Failure" && isAtomCommandOutcomeUnknown(result)))
      startRetries.current.delete(key);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
    setBusy(false);
  };
  return (
    <div className="space-y-3 text-xs">
      {!multiple && (singleRoot || presets.length > 0 || presetError) ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {presets.length > 0 ? (
              <Select<string | null>
                value={null}
                disabled={busy}
                onValueChange={(id) => {
                  const preset = presets.find((entry) => entry.id === id);
                  if (preset) fillDraft(preset);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Preset templates`}>
                  <SelectValue placeholder={gt`Preset templates`} />
                </SelectTrigger>
                <SelectPopup>
                  {presets.map((preset) => (
                    <SelectItem key={preset.id} value={preset.id}>
                      <span
                        data-privacy="message"
                        className="grid max-w-64 gap-1 whitespace-normal break-words"
                      >
                        {preset.name}
                        {preset.description ? (
                          <span className="text-xs text-muted-foreground">
                            {preset.description}
                          </span>
                        ) : null}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {singleRoot ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !canSuggest}
                onClick={() => void requestSuggestion()}
              >
                {drafting ? gt`Drafting checks…` : gt`Suggest checks with AI`}
              </Button>
            ) : null}
          </div>
          {checks.some((check) => check.command.trim()) ? (
            <p className="text-muted-foreground">{gt`Applying a template or AI suggestion replaces the current configuration.`}</p>
          ) : null}
          {presetError ? (
            <p
              role="alert"
              data-privacy="message"
              className="break-words rounded-md bg-warning/10 p-2 text-warning-foreground"
            >
              {presetError}
            </p>
          ) : null}
          {source && !approval ? (
            <div role="status" className="space-y-1 break-words">
              {"draft" in source ? (
                <>
                  <p className="font-medium">{gt`AI suggestion. Review the commands before approving.`}</p>
                  <p data-privacy="message">{source.rationale}</p>
                  {source.detectedSources.length ? (
                    <p data-privacy="message" className="text-muted-foreground">
                      {gt`Sources: ${{ files: source.detectedSources.join(", ") }}`}
                    </p>
                  ) : null}
                </>
              ) : (
                <p data-privacy="message" className="font-medium">
                  {gt`From t3.json: ${{ name: source.name }}. Review the commands before approving.`}
                </p>
              )}
            </div>
          ) : null}
          {draftError ? (
            <p role="alert" data-privacy="message" className="break-words text-destructive">
              {draftError}
            </p>
          ) : null}
        </div>
      ) : null}
      <ApprovedSpecsList
        approvedSpecs={approvedSpecs.filter(
          (entry) => entry.specHash !== approval?.revoke.specHash,
        )}
        busy={busy}
        canRevoke={canRevoke}
        onSelect={(entry) => {
          setSource(undefined);
          setDraftError("");
          setError("");
          setDraft(verificationDraftFromSpec(entry.spec));
          setReviewEnabled(entry.spec.blindReview?.enabled === true);
          if (entry.spec.blindReview?.enabled) setStrategy("single");
          setReviewModel(entry.spec.blindReview?.modelSelection);
          setReviewTimeout(entry.spec.blindReview?.timeoutSeconds ?? 180);
          setScope("");
          const sameRepository = entry.spec.repositories.every((target) =>
            repositories.some(
              (repo) =>
                repo.repoKey === target.repoKey &&
                repo.repoIdentity.kind === target.repoIdentity.kind &&
                repo.repoIdentity.canonicalId === target.repoIdentity.canonicalId,
            ),
          );
          if (sameRepository) setSelected(entry.spec.repositories);
          setApproval(
            sameRepository
              ? {
                  revoke: {
                    projectId: entry.projectId,
                    repoIdentitiesHash: entry.repoIdentitiesHash,
                    digestVersion: entry.digestVersion,
                    specHash: entry.specHash,
                  },
                  spec: entry.spec,
                }
              : undefined,
          );
        }}
        onRevoke={(entry) =>
          void revokeEntry({
            projectId: entry.projectId,
            repoIdentitiesHash: entry.repoIdentitiesHash,
            digestVersion: entry.digestVersion,
            specHash: entry.specHash,
          })
        }
      />
      <fieldset disabled={disabled} className="min-w-0 space-y-3">
        {multiple ? (
          <div className="space-y-2">
            <p className="font-medium">{gt`Target repositories`}</p>
            {repositories.map(({ repoKey, repoIdentity }) => {
              const target = selected.find((r) => r.repoKey === repoKey);
              return (
                <div key={repoKey} className="flex flex-wrap items-start gap-2">
                  <label className="flex min-w-0 flex-1 items-start gap-2">
                    <Checkbox
                      checked={!!target}
                      disabled={disabled || (!target && selected.length >= 32)}
                      onCheckedChange={(checked) => {
                        setSelected(
                          checked
                            ? [...selected, { repoKey, repoIdentity }]
                            : selected.filter((r) => r.repoKey !== repoKey),
                        );
                        if (!checked && scope === repoKey) setScope("");
                      }}
                    />
                    <span data-privacy="project" className="min-w-0 break-all">
                      <strong>{repoKey}</strong>
                      <span className="block text-muted-foreground">
                        {repoIdentity.canonicalId}
                      </span>
                    </span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={!!target?.readOnly}
                      disabled={disabled || !target}
                      onCheckedChange={(readOnly) => {
                        setSelected(
                          selected.map((r) => (r.repoKey === repoKey ? { ...r, readOnly } : r)),
                        );
                        if (readOnly && scope === repoKey) setScope("");
                      }}
                    />
                    {gt`Read only`}
                  </label>
                </div>
              );
            })}
            {!selected.some((repo) => !repo.readOnly) ? (
              <p role="alert">{gt`Select at least one writable repository.`}</p>
            ) : null}
          </div>
        ) : null}
        {checks.map((check) => (
          <CheckEditor
            key={check.id}
            check={check}
            disabled={disabled}
            repositories={supportsCombined ? selected : undefined}
            update={(patch) =>
              change({
                checks: checks.map((row) => (row.id === check.id ? { ...row, ...patch } : row)),
              })
            }
            remove={
              checks.length > 1
                ? () =>
                    change({
                      checks: checks.filter((row) => row.id !== check.id),
                      ...(draft.optimization?.metricCheckId === check.id
                        ? { optimization: undefined }
                        : {}),
                    })
                : undefined
            }
          />
        ))}
        <Button
          size="sm"
          variant="outline"
          disabled={checks.length >= 8 || disabled}
          onClick={() =>
            change({
              checks: [...checks, newVerificationCheck(checks, defaultName)],
            })
          }
        >{gt`Add check`}</Button>
        {supportsOptimization ? (
          <OptimizationEditor
            checks={checks}
            disabled={disabled}
            value={draft.optimization}
            onChange={(optimization) => change({ optimization })}
          />
        ) : null}
        {supportsCombined ? (
          <details className="space-y-2">
            <summary className="cursor-pointer font-medium">
              {gt`Managed services`} ({services.length}/4)
            </summary>
            <p className="text-muted-foreground">{gt`Services start before the first combined check. Use a unique ID and port offset for each service.`}</p>
            {services.map((service, index) => (
              <ServiceEditor
                key={service.rowKey}
                service={service}
                repositories={selected}
                disabled={disabled}
                update={(patch) =>
                  change({
                    services: services.map((s, i) => (i === index ? { ...s, ...patch } : s)),
                  })
                }
                remove={() => change({ services: services.filter((_, i) => i !== index) })}
              />
            ))}
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || services.length >= 4 || !selected.length}
              onClick={() => {
                const offset = [0, 1, 2, 3].find(
                  (n) => !services.some((s) => s.readiness.portOffset === n),
                )!;
                change({
                  services: [
                    ...services,
                    {
                      rowKey: randomUUID(),
                      id: "service_" + (offset + 1),
                      name: gt`Service ${{ number: offset + 1 }}`,
                      repoKey: selected[0]!.repoKey,
                      command: "",
                      startupTimeoutSeconds: 30,
                      readiness: { type: "tcp", portOffset: offset },
                    },
                  ],
                });
              }}
            >{gt`Add service`}</Button>
          </details>
        ) : null}
        <details className="space-y-2">
          <summary className="cursor-pointer font-medium">{gt`Protection and budget`}</summary>
          {multiple ? (
            <div data-privacy="project">
              <WorkItemSelect
                label={gt`Protect paths in`}
                value={scope}
                disabled={disabled}
                options={[
                  { value: "", label: gt`All writable repositories` },
                  ...selected
                    .filter((r) => !r.readOnly)
                    .map((r) => ({ value: r.repoKey, label: r.repoKey })),
                ]}
                onChange={setScope}
              />
            </div>
          ) : null}
          <label className="grid gap-1">
            {gt`Protected path patterns, one per line`}
            <Textarea
              data-privacy="message"
              rows={5}
              value={scope ? (draft.repositoryPatterns.get(scope) ?? "") : draft.protectedPaths}
              onChange={(event) =>
                change(
                  scope
                    ? {
                        repositoryPatterns: new Map(draft.repositoryPatterns).set(
                          scope,
                          event.target.value,
                        ),
                      }
                    : { protectedPaths: event.target.value },
                )
              }
            />
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              disabled={disabled}
              checked={draft.protectBaselineTests}
              onCheckedChange={(protectBaselineTests) => change({ protectBaselineTests })}
            />
            {gt`Protect baseline tests`}
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              disabled={disabled}
              checked={draft.requireChanges}
              onCheckedChange={(requireChanges) => change({ requireChanges })}
            />
            {gt`Require changes`}
          </label>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ["maxAttempts", gt`Max attempts`, 1, 20],
                ["attemptTimeoutMinutes", gt`Minutes per attempt`, 2, 60],
                ["maxWallMinutes", gt`Total minutes`, 5, 480],
                ["maxConsecutiveFailures", gt`Consecutive failures`, 1, 10],
              ] as const
            ).map(([field, label, min, max]) => (
              <NumericField
                key={field}
                label={label}
                min={min}
                max={max}
                value={budget[field]}
                change={(value) => change({ budget: { ...budget, [field]: value } })}
              />
            ))}
          </div>
        </details>
        {supportsBlindReview && !draft.optimization ? (
          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <Checkbox
                checked={reviewEnabled}
                disabled={disabled}
                onCheckedChange={(enabled) => {
                  setReviewEnabled(enabled);
                  if (enabled) setStrategy("single");
                }}
              />
              {gt`Enable independent blind review`}
            </label>
            {reviewEnabled ? (
              <>
                <p className="text-muted-foreground">{gt`The selected text generator receives the requirements, diff and check results. It has no tools or chat history.`}</p>
                {reviewModels.length ? (
                  <div data-privacy="message">
                    <WorkItemSelect
                      label={gt`Blind review model`}
                      value={selectedReview?.value ?? ""}
                      options={reviewModels}
                      disabled={disabled}
                      onChange={(value) =>
                        setReviewModel(
                          reviewModels.find((option) => option.value === value)?.selection,
                        )
                      }
                    />
                  </div>
                ) : (
                  <p>{gt`Configure a text generator in Settings → Providers for blind review.`}</p>
                )}
                <NumericField
                  label={gt`Blind review timeout (seconds)`}
                  min={30}
                  max={600}
                  value={reviewTimeout}
                  change={setReviewTimeout}
                />
              </>
            ) : null}
          </div>
        ) : null}
      </fieldset>
      {canSplit ? (
        <label className="flex items-center gap-2">
          <Checkbox checked={split} disabled={busy} onCheckedChange={setSplit} />
          {gt`Assign one agent per writable repository`}
        </label>
      ) : null}
      {useTracks ? (
        assignments.map((agent) => {
          const update = (patch: { model?: string; assignment?: string }) =>
            setAgents(
              new Map(agents).set(agent.repoKey, { ...agents.get(agent.repoKey), ...patch }),
            );
          return (
            <fieldset
              key={agent.repoKey}
              className="min-w-0 space-y-2 border-l-2 border-border pl-3"
              disabled={busy}
            >
              <legend data-privacy="project" className="break-all font-medium">
                {agent.repoKey}
              </legend>
              <WorkItemSelect
                label={gt`Agent model`}
                value={agent.model?.value ?? ""}
                options={models}
                onChange={(model) => update({ model })}
              />
              <label className="block space-y-1">
                <span>{gt`Assignment`}</span>
                <Textarea
                  data-privacy="message"
                  rows={2}
                  maxLength={16000}
                  value={agent.assignment}
                  onChange={(event) => update({ assignment: event.target.value })}
                />
              </label>
            </fieldset>
          );
        })
      ) : (
        <p className="font-medium">{gt`Execution agent · independent worktree`}</p>
      )}
      {canRace ? (
        <WorkItemSelect
          label={gt`Verification strategy`}
          value={strategy}
          onChange={setStrategy}
          disabled={busy}
          options={[
            { value: "single", label: gt`Single agent` },
            { value: "first_pass", label: gt`Stop at the first pass` },
            { value: "all_complete", label: gt`Wait for all tracks and choose` },
          ]}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {!useTracks ? (
          <WorkItemSelect
            label={gt`Agent model`}
            value={model?.value ?? ""}
            options={models}
            onChange={setSelection}
          />
        ) : null}
        <AgentPermissions runtimeMode={runtimeMode} setRuntimeMode={setRuntimeMode} />
      </div>
      {missingModel ? <p>{gt`Configure an available provider before assigning agents.`}</p> : null}
      {additional.length && model ? (
        <div className="space-y-2">
          {additional.map((entry, index) => {
            const label = String.fromCharCode(66 + index);
            return (
              <WorkItemSelect
                key={label}
                label={gt`Track ${{ label }}`}
                options={models}
                value={entry?.value ?? ""}
                disabled={busy}
                onChange={(value) =>
                  setExtras(extras.map((prior, i) => (i === index ? value : prior)))
                }
              />
            );
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || extras.length >= 3}
              onClick={() => setExtras([...extras, ""])}
            >{gt`Add track`}</Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || extras.length <= 1}
              onClick={() => setExtras(extras.slice(0, -1))}
            >{gt`Remove track`}</Button>
          </div>
          <p>{gt`All tracks share the attempt and time limits.`}</p>
          {additional.length >= budget.maxAttempts ? (
            <p role="alert">{gt`Allow at least one attempt per track.`}</p>
          ) : null}
        </div>
      ) : null}
      <p className="rounded-md bg-warning/10 p-2 text-warning-foreground">{gt`Commands run as the host user. Only approve commands for repositories you trust.`}</p>
      {!activeSpec && !baseSpec && checks.every((check) => check.command.trim()) ? (
        <p role="alert">{gt`Check repository targets, directories, service settings and limits. Services require a combined check.`}</p>
      ) : null}
      {error ? (
        <p role="alert" data-privacy="message" className="break-words text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || (approval ? !canRevoke : !spec || !canApprove)}
          onClick={() => void authorize()}
        >
          {approval ? gt`Revoke approval` : gt`Approve specification`}
        </Button>
        <Button
          size="sm"
          disabled={
            busy ||
            !canStart ||
            missingModel ||
            !approval ||
            additional.length >= budget.maxAttempts
          }
          onClick={() => void launch()}
        >{gt`Start verified run`}</Button>
      </div>
    </div>
  );
}
