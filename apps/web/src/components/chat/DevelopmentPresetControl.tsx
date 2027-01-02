import { countPreparingComposerImages } from "./preparingComposerImages";
import { randomUUID } from "../../lib/utils";
import { useLayoutEffect, useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";
import {
  DevelopmentPresets,
  exportPresetToPhone,
  capturePreset,
  presetFields,
  presetIssues,
  presetNameIssue,
  presetNeedsConfirmation,
  presetProjectKey,
  presetSelection,
  presetAccessLabel,
  presetMissingBranch,
  presetNewWorktreeBranches,
  presetWorktreeBranches,
  withPresetRootBranch,
  type DevelopmentPreset,
} from "@t3tools/client-runtime/development-presets";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  composerTargetKey,
  composerDraftHasUserContent,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import {
  useDevelopmentPresets,
  developmentPresetsEnabled,
} from "../../hooks/useDevelopmentPresets";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings } from "../../hooks/useSettings";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useComposerEffectiveSkills } from "../../hooks/useComposerEffectiveSkills";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useProject } from "../../state/entities";
import {
  useEnvironment,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
  useEnvironments,
} from "../../state/environments";
import { buildAvailableAgentsCatalog, agentRefsMatch } from "../../lib/agentDraft";
import { useLinkedEnvironments, usePeerModelCatalog } from "../../state/peerLinks";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectTrigger, SelectItem, SelectPopup } from "../ui/select";
import { Checkbox } from "../ui/checkbox";
import { ComposerControl } from "./ComposerControl";
import {
  applyDraftPreset,
  checkPresetWorkspace,
  presetBoundContext,
  presetTargetRoots,
  restoreDraftPresets,
} from "./developmentPresetDraft";
import type { ThreadShell } from "../../types";

interface Source {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  draftId: DraftId | null;
  selection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  worktree: boolean;
  disabled: boolean;
  multiple: boolean;
  activeThreadShell?: ThreadShell | null;
  workspaceCwd?: string | null;
}

export function DevelopmentPresetControl(props: Source) {
  const [enabled] = useDevelopmentPresets();
  const applied = useComposerDraftStore((s) =>
    props.draftId ? s.getDraftSession(props.draftId)?.preset : undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- another tab can disable the experiment while a draft is open
  useLayoutEffect(() => {
    if (!enabled && applied) restoreDraftPresets();
  }, [enabled, applied]);
  return enabled ? <PresetTrigger key={props.draftId ?? props.projectId} {...props} /> : null;
}

function PresetTrigger(props: Source) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const host = usePrimaryEnvironmentId() ?? props.environmentId;
  const sessionId = useEnvironmentSessionId(host);
  const owner = JSON.stringify([host, sessionId]);
  const applied = useComposerDraftStore((s) =>
    props.draftId ? s.getDraftSession(props.draftId)?.preset : undefined,
  );
  const label = props.draftId ? gt`Choose preset` : gt`Save as preset`;
  return (
    <>
      <ComposerControl
        type="button"
        size="xs"
        data-composer-shortcut={props.draftId ? "composer.preset" : undefined}
        disabled={props.disabled}
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        <LayersIcon />
        <span data-privacy="title" className="hidden max-w-28 truncate sm:inline">
          {applied?.owner === owner
            ? applied.interactionMode === "plan"
              ? `${applied.name} · ${gt`Plan`}`
              : applied.name
            : props.draftId
              ? gt`Presets`
              : gt`Save as preset`}
        </span>
      </ComposerControl>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup>
            {sessionId ? (
              <PresetPicker
                key={JSON.stringify([owner, props.environmentId, props.projectId])}
                {...props}
                host={host}
                owner={owner}
                close={() => setOpen(false)}
              />
            ) : (
              <DialogHeader>
                <DialogTitle>{label}</DialogTitle>
                <DialogDescription>{gt`Connect to verify your identity before opening personal presets.`}</DialogDescription>
              </DialogHeader>
            )}
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function PresetPicker(props: Source & { host: EnvironmentId; owner: string; close: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const { draftId, environmentId, projectId, selection, owner, activeThreadShell, workspaceCwd } =
    props;
  const [presets, save] = useLocalStorage(
    `t3code:development-presets:${owner}`,
    [],
    DevelopmentPresets,
  );
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const session = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : null,
  );
  const draft = useComposerDraftStore((store) =>
    draftId ? store.getComposerDraft(draftId) : null,
  );
  const environments = useLogicalProjectEnvironments(
    project,
    false,
    true,
    session?.selectedProjectIds,
  );
  const { environments: hosts } = useEnvironments();
  const allProviders = useEnvironmentProviders();
  const current = allProviders
    .get(environmentId)
    ?.find((p) => p.instanceId === selection.instanceId);
  const sourceRoots = presetTargetRoots(environmentId, project, session?.selectedProjectIds);
  const sourceBranch =
    session?.envMode === "worktree" && !session.worktreePath ? session.branch : null;
  const source = capturePreset({
    id: "",
    environmentId: session?.environmentSelection === "auto" ? null : environmentId,
    selection,
    model: current?.models.find((model) => model.slug === selection.model),
    runtimeMode: props.runtimeMode,
    interactionMode: session?.interactionMode ?? props.interactionMode,
    workspace: session?.envMode ?? (props.worktree ? "worktree" : "local"),
    newWorktreeBase: sourceBranch,
    newWorktreeBranches: presetNewWorktreeBranches(sourceRoots, sourceBranch, session?.preset),
    startFromOrigin: session?.startFromOrigin ?? false,
    ...(session?.agentRef ? { agent: session.agentRef } : {}),
  });
  const projectKey = presetProjectKey(environmentId, projectId);
  const visible = presets.filter((item) => item.project === null || item.project === projectKey);
  const [editor, setEditor] = useState<{ preset: DevelopmentPreset; apply: boolean } | null>(() =>
    draftId ? null : { preset: { ...source, id: randomUUID() }, apply: false },
  );
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [transfer, setTransfer] = useState<{
    preset: DevelopmentPreset;
    data: string;
    key: string;
  } | null>(null);
  const [errors, setErrors] = useState<readonly string[]>([]);
  const [search, setSearch] = useState("");
  const currentRequest = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- late workspace reads must not write after a dialog closes or switches drafts
  useLayoutEffect(
    () => () => {
      currentRequest.current = null;
    },
    [],
  );
  const preset = editor?.preset ?? source;
  const weights = useClientSettings((s) => s.loadBalancingWeights);
  const candidates =
    editor && !preset.environmentId
      ? environments
          .filter(
            (env) =>
              env.projectId &&
              hosts.some(
                (h) => h.environmentId === env.environmentId && h.connection.phase === "connected",
              ) &&
              (weights[env.environmentId] ?? 50) > 0,
          )
          .map((e) => e.environmentId)
      : [];
  const balanced = useLoadBalancedEnvironment(candidates, weights);
  const targetId =
    preset.environmentId ??
    (candidates.length === 1 ? candidates[0] : balanced.environmentId) ??
    null;
  const target = environments.find((env) => env.environmentId === targetId);
  const ref = target?.projectId ? scopeProjectRef(target.environmentId, target.projectId) : null;
  const destination = useProject(ref);
  const targetRoots = targetId
    ? presetTargetRoots(targetId, destination, target?.selectedProjectIds)
    : undefined;
  const targetSession = useEnvironmentSessionId(targetId);
  const host = useEnvironment(targetId);
  const config = host?.serverConfig;
  const providers = targetId ? (allProviders.get(targetId) ?? []) : [];
  const provider = providers.find((p) => p.instanceId === preset.instanceId);
  const model = provider?.models.find((model) => model.slug === preset.model);
  const savedFromSession = !draftId && Boolean(activeThreadShell) && targetId === environmentId;
  const skills = useComposerEffectiveSkills({
    environmentId: targetId ?? environmentId,
    providerStatus: provider,
    cwd: savedFromSession
      ? (activeThreadShell?.worktreePath ?? workspaceCwd ?? destination?.workspaceRoot)
      : destination?.workspaceRoot,
    activeProjectId: destination?.id ?? null,
    activeThreadShell: savedFromSession ? (activeThreadShell ?? null) : null,
    draftId,
    serverSettings: config?.settings,
  });
  const canOperate = useEnvironmentScope(targetId, AuthOrchestrationOperateScope);
  const canWrite = useEnvironmentScope(targetId, AuthSourceControlWriteScope);
  const issues = presetIssues(
    preset,
    {
      connected: host?.connection.phase === "connected",
      projectId: destination?.id ?? null,
      settings: config?.settings,
      policy: config?.managedPolicy,
      provider,
      skills,
      canOperate,
      canWrite,
      roots: targetRoots,
    },
    m,
  );
  const bound = presetBoundContext(draft);
  if (editor?.apply && targetId !== environmentId && bound.length)
    issues.push(
      gt`Remove these attachments or references before moving the draft: ${{ names: bound.join(", ") }}`,
    );
  if (editor?.apply && session?.checkoutPullRequest)
    issues.push(gt`Choose a single project without a pending checkout before applying a preset.`);
  if (editor?.apply && session?.selectedProjectIds?.length) {
    if (!targetRoots || targetRoots.length < 2)
      issues.push(gt`Choose a matching multi-repository workspace in the target environment.`);
    if (target?.selectedProjectIds?.length && preset.workspace !== "worktree")
      issues.push(gt`Choose a new worktree for this group of repositories.`);
  }
  if (editor?.apply && !targetSession)
    issues.push(gt`Connect to verify your identity before opening personal presets.`);
  const needsConfirmation =
    editor?.apply &&
    presetNeedsConfirmation(
      props.runtimeMode,
      preset.runtimeMode,
      targetId !== environmentId ||
        selection.instanceId !== preset.instanceId ||
        (!!session?.preset &&
          (session.preset.environmentId !== targetId ||
            session.preset.targetSession !== targetSession ||
            session.preset.instanceId !== preset.instanceId ||
            presetNeedsConfirmation(session.preset.runtimeMode, preset.runtimeMode, false))),
    );
  const confirmation = JSON.stringify([
    targetId,
    targetSession,
    target?.projectId,
    preset.instanceId,
    props.runtimeMode,
    preset.runtimeMode,
  ]);
  const readLatest = useStableCallback(() => ({ confirmation, issues, disabled: props.disabled }));
  const choose = (next: typeof editor) => {
    currentRequest.current = null;
    setTransfer(null);
    setConfirmed(null);
    setEditor(next);
    setErrors([]);
    setSearch("");
    setPending(false);
  };
  const update = (patch: Partial<DevelopmentPreset>) => {
    if (!editor) return;
    currentRequest.current = null;
    setConfirmed(null);
    setPending(false);
    setErrors([]);
    setEditor({ ...editor, preset: { ...preset, ...patch } });
  };
  const scope = (item: DevelopmentPreset) =>
    item.project === null ? gt`Personal` : (project?.title ?? projectId);
  const prepareTransfer = async (item: DevelopmentPreset) => {
    if (!developmentPresetsEnabled() || props.disabled) return;
    const request = {};
    currentRequest.current = request;
    setPending(true);
    setErrors([]);
    const result = await exportPresetToPhone({ host: props.host, environmentId }, item).catch(
      () => null,
    );
    if (currentRequest.current !== request) return;
    setPending(false);
    if (result) setTransfer({ preset: item, ...result });
    else
      setErrors([gt`Could not encrypt this preset. Use the desktop app or a secure connection.`]);
  };
  const submit = async () => {
    if (!editor || pending || props.disabled || !developmentPresetsEnabled()) return;
    if (!editor.apply) {
      const problem = presetNameIssue(preset, presets, m);
      if (problem) {
        setErrors([problem]);
        return;
      }
      const item = {
        ...preset,
        name: preset.name.trim(),
        branch: preset.branch.trim(),
        ...(preset.branchesByRoot
          ? {
              branchesByRoot: Object.fromEntries(
                Object.entries(preset.branchesByRoot).map(([key, value]) => [key, value.trim()]),
              ),
            }
          : {}),
      };
      if (!item.model || presetMissingBranch(item, targetRoots)) {
        setErrors([gt`Choose a model and complete the workspace settings.`]);
        return;
      }
      save((items) => [...items.filter((old) => old.id !== item.id), item]);
      choose(null);
      return;
    }
    if (
      !targetSession ||
      !draftId ||
      !session ||
      session.promotedTo ||
      !ref ||
      !destination ||
      issues.length ||
      (needsConfirmation && confirmed !== confirmation)
    )
      return;
    const request = {};
    currentRequest.current = request;
    setPending(true);
    const problems = await checkPresetWorkspace(
      preset,
      ref,
      destination.workspaceRoot,
      m,
      targetRoots,
    );
    if (currentRequest.current !== request) return;
    setPending(false);
    const latest = readLatest();
    const store = useComposerDraftStore.getState();
    if (
      latest.confirmation !== confirmation ||
      latest.issues.length ||
      latest.disabled ||
      countPreparingComposerImages(composerTargetKey(draftId)) > 0 ||
      store.getDraftSession(draftId) !== session ||
      store.getComposerDraft(draftId) !== draft
    ) {
      setErrors([gt`The draft or target changed. Review the preset before sending.`]);
      return;
    }
    if (problems.length) {
      setErrors(problems);
      return;
    }
    applyDraftPreset(
      draftId,
      owner,
      ref,
      preset,
      presetSelection(preset, model),
      selection,
      props.runtimeMode,
      targetSession,
      session.selectedProjectIds ? target?.selectedProjectIds : undefined,
    );
    props.close();
  };
  const exporting =
    transfer && visible.some((item) => item.id === transfer.preset.id) ? transfer : null;
  const title = exporting
    ? gt`Transfer to phone`
    : editor?.apply
      ? gt`Apply preset`
      : editor
        ? gt`Save preset`
        : gt`Development presets`;
  const existing = presets.find((item) => item.id === preset.id);
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const peerCatalog = usePeerModelCatalog(environmentId, linkedEnvironments.size > 0);
  const availableAgents = buildAvailableAgentsCatalog({
    activeEnvironmentId: environmentId,
    environments: hosts,
    peerEnvironments: peerCatalog.environments,
  });
  const selectedAgentValue = preset.agent
    ? `${preset.agent.ownerEnvironmentId}\u0000${preset.agent.agentId}`
    : "";
  const selectedAgentEntry = preset.agent
    ? (availableAgents.find((entry) => agentRefsMatch(entry.ref, preset.agent)) ?? null)
    : null;
  const options = presetFields(preset, environments, providers, m);
  const rootBranches = presetWorktreeBranches(preset, targetRoots);
  const blocked =
    editor?.apply && (issues.length > 0 || (needsConfirmation && confirmed !== confirmation));
  const hasContent = composerDraftHasUserContent(draft) || Boolean(draft?.prompt);
  const available = skills
    .filter(isProviderSkillUserInvocable)
    .map((s) => s.name)
    .filter(
      (name) => !preset.skills.includes(name) && name.toLowerCase().includes(search.toLowerCase()),
    );
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription data-privacy="title">
          {existing
            ? `${existing.name} · ${scope(existing)}`
            : gt`Personal presets are saved on this device. Applying a preset does not send a message.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {exporting ? (
          <div className="grid gap-3 text-sm">
            <strong data-privacy="title">
              {exporting.preset.name} · {scope(exporting.preset)}
            </strong>
            <p>{gt`Copy the encrypted preset to your phone. Open Presets on the same server and choose Import from desktop. Enter the key separately. Anyone with both can read the preset and its prompt.`}</p>
            <Textarea
              readOnly
              rows={3}
              aria-label={gt`Encrypted preset`}
              value={exporting.data}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button
              variant="outline"
              onClick={() =>
                void navigator.clipboard.writeText(exporting.data).then(
                  () => setErrors([]),
                  () => setErrors([gt`Copy the encrypted text manually.`]),
                )
              }
            >{gt`Copy encrypted preset`}</Button>
            <details>
              <summary className="cursor-pointer">{gt`Show transfer key`}</summary>
              <code data-privacy="message" className="select-none break-words">
                {exporting.key.match(/.{4}/g)?.join(" ")}
              </code>
            </details>
            {errors.map((error) => (
              <p role="alert" key={error}>
                {error}
              </p>
            ))}
          </div>
        ) : !editor ? (
          <div className="grid gap-3">
            {errors.map((error) => (
              <p role="alert" key={error}>
                {error}
              </p>
            ))}
            {session?.preset && draftId ? (
              <Button
                variant="outline"
                onClick={() =>
                  choose({ apply: true, preset: { ...source, name: session.preset?.name ?? "" } })
                }
              >{gt`Review preset settings`}</Button>
            ) : null}
            {visible.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-[1_1_8rem]">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => choose({ preset: item, apply: !!draftId })}
                  >
                    <span data-privacy="title" className="truncate">
                      {item.name}
                    </span>
                  </Button>
                  <p data-privacy="project" className="truncate px-2 text-xs text-muted-foreground">
                    {scope(item)} · {item.model}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => choose({ preset: item, apply: false })}
                >{gt`Edit`}</Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending || props.disabled}
                  onClick={() => void prepareTransfer(item)}
                >{gt`Transfer to phone`}</Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => save((items) => items.filter((old) => old.id !== item.id))}
                >{gt`Delete`}</Button>
              </div>
            ))}
            <Button
              variant="outline"
              onClick={() =>
                choose({
                  preset: {
                    ...source,
                    id: randomUUID(),
                    ...(props.multiple ? { model: "", effort: null } : {}),
                  },
                  apply: false,
                })
              }
            >{gt`Save current settings as a preset`}</Button>
          </div>
        ) : (
          <div className="grid gap-4 text-sm">
            {!editor.apply ? (
              <div className="grid gap-2">
                <label data-privacy="title">
                  {gt`Name`}
                  <Input
                    value={preset.name}
                    onChange={(event) => update({ name: event.target.value })}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={preset.project !== null}
                    onCheckedChange={(value) => update({ project: value ? projectKey : null })}
                  />
                  <span data-privacy="project">{gt`Only in ${{ project: project?.title ?? projectId }}`}</span>
                </label>
              </div>
            ) : null}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {options.map((field) => (
                <div key={field.label} className="grid min-w-0 gap-1">
                  <span className="text-xs text-muted-foreground">{field.label}</span>
                  <Select
                    value={field.value}
                    onValueChange={(value) => {
                      if (value !== null) update(field.change(value));
                    }}
                  >
                    <SelectTrigger aria-label={field.label}>
                      <span data-privacy="project" className="truncate">
                        {field.options.find((o) => o.id === field.value)?.label ??
                          (field.value || gt`Choose…`)}
                      </span>
                    </SelectTrigger>
                    <SelectPopup>
                      {field.options.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ))}
            </div>
            {availableAgents.length > 0 || preset.agent ? (
              <div className="grid min-w-0 gap-1">
                <span className="text-xs text-muted-foreground">{gt`Agent (optional)`}</span>
                <Select
                  value={selectedAgentValue}
                  onValueChange={(value) => {
                    if (!value) {
                      const { agent: _removed, ...rest } = preset;
                      setEditor({ ...editor, preset: rest });
                      return;
                    }
                    const matched = availableAgents.find(
                      (entry) =>
                        `${entry.ref.ownerEnvironmentId}\u0000${entry.ref.agentId}` === value,
                    );
                    if (matched) update({ agent: matched.ref });
                  }}
                >
                  <SelectTrigger aria-label={gt`Associated agent`}>
                    <span className="truncate">
                      {selectedAgentEntry
                        ? selectedAgentEntry.isLocal
                          ? selectedAgentEntry.agent.name
                          : `${selectedAgentEntry.agent.name} (${selectedAgentEntry.ownerLabel})`
                        : preset.agent
                          ? preset.agent.agentId
                          : gt`None`}
                    </span>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`None`}</SelectItem>
                    {availableAgents.map((entry) => (
                      <SelectItem
                        key={`${entry.ref.ownerEnvironmentId}\u0000${entry.ref.agentId}`}
                        value={`${entry.ref.ownerEnvironmentId}\u0000${entry.ref.agentId}`}
                      >
                        {entry.isLocal
                          ? entry.agent.name
                          : `${entry.agent.name} (${entry.ownerLabel})`}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {preset.workspace === "worktree" ? (
              rootBranches.length > 0 ? (
                <div className="grid gap-2">
                  {rootBranches.map((entry) => (
                    <label key={entry.key} data-privacy="title">
                      {gt`Base branch`} · {entry.label}
                      <Input
                        value={entry.branch}
                        onChange={(event) =>
                          update(
                            withPresetRootBranch(
                              preset,
                              targetRoots,
                              entry.key,
                              event.target.value,
                            ),
                          )
                        }
                      />
                    </label>
                  ))}
                </div>
              ) : (
                <label data-privacy="title">
                  {gt`Base branch`}
                  <Input
                    value={preset.branch}
                    onChange={(e) => update({ branch: e.target.value })}
                  />
                </label>
              )
            ) : (
              <p className="text-xs text-muted-foreground">{gt`Base branch does not apply to the current checkout.`}</p>
            )}
            <div className="grid gap-2">
              <span>{gt`Skills`}</span>
              <div className="flex flex-wrap gap-1">
                {preset.skills.map((name) => (
                  <Button
                    key={name}
                    size="xs"
                    variant="secondary"
                    onClick={() => update({ skills: preset.skills.filter((s) => s !== name) })}
                  >
                    {name} ×
                  </Button>
                ))}
              </div>
              <Input
                placeholder={gt`Find skills`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
                {available.slice(0, 40).map((name) => (
                  <Button
                    key={name}
                    size="xs"
                    variant="outline"
                    onClick={() => update({ skills: [...preset.skills, name] })}
                  >
                    + {name}
                  </Button>
                ))}
              </div>
            </div>
            <label data-privacy="message">
              {gt`Prefill prompt`}
              <Textarea
                rows={4}
                value={preset.prompt}
                onChange={(e) => update({ prompt: e.target.value })}
              />
            </label>
            {editor.apply && preset.prompt ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span>
                  {hasContent
                    ? gt`Your draft will be kept. The preset prompt will be skipped.`
                    : gt`The prompt will fill the empty draft.`}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void navigator.clipboard.writeText(preset.prompt)}
                >{gt`Copy prompt`}</Button>
              </div>
            ) : null}
            <div className="grid gap-1 rounded-lg bg-muted p-3 text-xs">
              <strong data-privacy="project">
                {target?.label ?? targetId ?? gt`Automatic`} · {preset.instanceId}
              </strong>
              <span>
                {props.runtimeMode} → {preset.runtimeMode}
              </span>
              <span>{presetAccessLabel(preset.runtimeMode, m)}</span>
              {needsConfirmation && !issues.length ? (
                <label className="mt-1 flex items-center gap-2">
                  <Checkbox
                    checked={confirmed === confirmation}
                    onCheckedChange={(v) => setConfirmed(v ? confirmation : null)}
                  />
                  {gt`I approve these permissions for this draft.`}
                </label>
              ) : null}
              {[...issues, ...errors].map((issue) => (
                <p key={issue} role="alert" data-privacy="message" className="text-destructive">
                  {issue}
                </p>
              ))}
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button
          variant="outline"
          onClick={() => (editor || exporting ? choose(null) : props.close())}
        >
          {editor || exporting ? gt`Back` : gt`Cancel`}
        </Button>
        {editor ? (
          <Button disabled={pending || blocked || props.disabled} onClick={() => void submit()}>
            {pending ? gt`Checking…` : editor.apply ? gt`Apply` : gt`Save`}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
