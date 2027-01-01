import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  type EnvironmentId,
  type WorkItem,
  type WorkItemParticipant,
  type VerificationApprovedSpec,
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
  type VerificationDraft,
} from "@t3tools/client-runtime/work-item";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment as rpc } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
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
      {inspection?.eligible && inspection.repository ? (
        <VerificationForm
          item={item}
          environmentId={environmentId}
          repository={inspection.repository}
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
            <p className="text-muted-foreground">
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
        value={value || ""}
        onChange={(event) => change(Number(event.target.value))}
      />
    </label>
  );
}

function CheckEditor({
  check,
  update,
  remove,
}: {
  check: VerificationDraft["checks"][number];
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

function VerificationForm({
  environmentId,
  item,
  repository,
  presets,
  presetError,
  approvedSpecs,
  onApproved,
  onRevoked,
}: Target & {
  repository: VerificationRepoTarget;
  presets: ReadonlyArray<VerificationProjectPreset>;
  presetError: string | null;
  approvedSpecs: ReadonlyArray<VerificationApprovedSpec>;
  onApproved: (entry: VerificationApprovedSpec) => void;
  onRevoked: (specHash: string) => void;
}) {
  const gt = useGT();
  const defaultName = gt`Tests`;
  const [draft, setDraft] = useState(() => verificationDefaults(defaultName));
  const [approval, setApproval] = useState<{
    readonly revoke: VerificationRevokeSpecInput;
    readonly spec: VerificationSpec;
  }>();
  const [pending, setBusy] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [source, setSource] = useState<VerificationProjectPreset | VerificationSuggestSpecResult>();
  const busy = pending || drafting;
  const [error, setError] = useState("");
  const models = useWorkItemModels(environmentId);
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
  const { checks, budget } = draft;
  const spec = buildVerificationSpec(repository, draft);
  const activeSpec = approval?.spec ?? spec;
  const change = (patch: Partial<VerificationDraft>) => setDraft({ ...draft, ...patch });
  const fillDraft = (next: VerificationProjectPreset | VerificationSuggestSpecResult) => {
    setApproval(undefined);
    setDraft(verificationDraftFromSpec("draft" in next ? next.draft : next));
    setSource(next);
    setDraftError("");
    setError("");
  };
  const requestSuggestion = async () => {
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
    if (approval) {
      await revokeEntry(approval.revoke);
      return;
    }
    if (!spec) return;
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
    if (!model || !approval) return;
    setBusy(true);
    setError("");
    const result = await start({
      environmentId,
      input: {
        workItemId: item.id,
        commandId: CommandId.make(randomUUID()),
        specRevision: item.specRevision,
        spec: approval.spec,
        participant: {
          assignment: "",
          interactionMode: "default",
          modelSelection: model.selection,
          runtimeMode,
          workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
        },
      },
    });
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
    setBusy(false);
  };
  return (
    <div className="space-y-3 text-xs">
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
                        <span className="text-xs text-muted-foreground">{preset.description}</span>
                      ) : null}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !canSuggest}
            onClick={() => void requestSuggestion()}
          >
            {drafting ? gt`Drafting checks…` : gt`Suggest checks with AI`}
          </Button>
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
          const sameRepository =
            entry.spec.repositories.length === 1 &&
            entry.spec.repositories[0]?.repoKey === repository.repoKey &&
            entry.spec.repositories[0]?.repoIdentity.kind === repository.repoIdentity.kind &&
            entry.spec.repositories[0]?.repoIdentity.canonicalId ===
              repository.repoIdentity.canonicalId &&
            !entry.spec.repositories[0]?.readOnly;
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
      <fieldset disabled={busy || !!approval} className="min-w-0 space-y-3">
        {checks.map((check) => (
          <CheckEditor
            key={check.id}
            check={check}
            update={(patch) =>
              change({
                checks: checks.map((row) => (row.id === check.id ? { ...row, ...patch } : row)),
              })
            }
            remove={
              checks.length > 1
                ? () => change({ checks: checks.filter((row) => row.id !== check.id) })
                : undefined
            }
          />
        ))}
        <Button
          size="sm"
          variant="outline"
          disabled={checks.length >= 8 || busy || !!approval}
          onClick={() =>
            change({
              checks: [...checks, newVerificationCheck(checks, defaultName)],
            })
          }
        >{gt`Add check`}</Button>
        <details className="space-y-2">
          <summary className="cursor-pointer font-medium">{gt`Protection and budget`}</summary>
          <label className="grid gap-1">
            {gt`Protected path patterns, one per line`}
            <Textarea
              data-privacy="message"
              rows={5}
              value={draft.protectedPaths}
              onChange={(event) => change({ protectedPaths: event.target.value })}
            />
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              disabled={busy || !!approval}
              checked={draft.protectBaselineTests}
              onCheckedChange={(protectBaselineTests) => change({ protectBaselineTests })}
            />
            {gt`Protect baseline tests`}
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              disabled={busy || !!approval}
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
      </fieldset>
      <p className="font-medium">{gt`Execution agent · independent worktree`}</p>
      <div className="flex flex-wrap gap-2">
        <WorkItemSelect
          label={gt`Agent model`}
          value={model?.value ?? ""}
          options={models}
          onChange={setSelection}
        />
        <AgentPermissions runtimeMode={runtimeMode} setRuntimeMode={setRuntimeMode} />
      </div>
      {!model ? <p>{gt`Configure an available provider before assigning agents.`}</p> : null}
      <p className="rounded-md bg-warning/10 p-2 text-warning-foreground">{gt`Commands run as the host user. Only approve commands for repositories you trust.`}</p>
      {!activeSpec && checks.every((check) => check.command.trim()) ? (
        <p role="alert">{gt`Check the names, relative directories, output limits and budget ranges.`}</p>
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
          disabled={busy || !canStart || !model || !approval}
          onClick={() => void launch()}
        >{gt`Start verified run`}</Button>
      </div>
    </div>
  );
}
