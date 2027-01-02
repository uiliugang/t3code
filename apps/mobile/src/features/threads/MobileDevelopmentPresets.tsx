import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useGT, useMessages } from "gt-react-native";
import { aesDecryptAsync, AESEncryptionKey, AESSealedData } from "expo-crypto";
import { AsyncResult, Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import {
  capturePreset,
  importPresetFromDesktop,
  presetFields,
  presetIssues,
  presetNameIssue,
  presetNeedsConfirmation,
  presetDraftContent,
  presetProjectKey,
  presetSelection,
  presetAccessLabel,
  presetMissingBranch,
  presetNewWorktreeBranches,
  presetWorktreeBranches,
  withPresetRootBranch,
  makeAppliedPreset,
  type DevelopmentPreset,
} from "@t3tools/client-runtime/development-presets";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useProject, useProjects } from "../../state/entities";
import {
  developmentPresetsEnabledAtom,
  mobilePreferencesAtom,
  saveMobilePreferences,
} from "../../state/preferences";
import {
  environmentSession,
  sessionHasScope,
  useEnvironmentScope,
  useEnvironmentSessionId,
} from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  environmentConnectedAtom,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import {
  applyMobilePresetDraft,
  composerDraftsAtom,
  composerDraftHasUserContent,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  automaticPresetProject,
  presetEditorEnvironments,
  resolvePresetProject,
} from "./new-task-project-selection";
import { useComposerEffectiveSkills } from "./useComposerEffectiveSkills";
import { checkMobileWorkspace } from "./mobilePresetSend";

function presetTargetAtom(
  projects: readonly EnvironmentProject[],
  selected: EnvironmentProject | null,
  environments: readonly { environmentId: EnvironmentId }[],
  preset: DevelopmentPreset | undefined,
) {
  return Atom.make((get) => {
    if (!preset || preset.environmentId !== null) {
      return resolvePresetProject(
        projects,
        selected,
        preset?.environmentId ?? selected?.environmentId ?? null,
      );
    }
    return automaticPresetProject(
      projects,
      selected,
      preset,
      environments,
      (id) => {
        if (!get(environmentConnectedAtom(id))) return null;
        const session = get(environmentSession.sessionStateAtom(id));
        if (
          !AsyncResult.isSuccess(session) ||
          !session.value.sessionId ||
          !sessionHasScope(session, AuthOrchestrationReadScope)
        )
          return null;
        const config = get(serverEnvironment.configValueAtom(id));
        return (
          config && {
            config,
            canOperate: sessionHasScope(session, AuthOrchestrationOperateScope),
            canWrite: sessionHasScope(session, AuthSourceControlWriteScope),
            alwaysOn: config.environment.alwaysOn,
          }
        );
      },
      (environmentId) => {
        const load = get(serverEnvironment.liveHostResources({ environmentId, input: {} }));
        return {
          pending: load._tag === "Initial",
          resources: load._tag === "Success" ? load.value : null,
          receivedAt: load._tag === "Success" ? load.timestamp : 0,
        };
      },
      Date.now(),
    );
  });
}

function usePresetTarget(
  projects: readonly EnvironmentProject[],
  selected: EnvironmentProject | null,
  environments: readonly { environmentId: EnvironmentId }[],
  preset: DevelopmentPreset | undefined,
  currentId: EnvironmentId | null,
) {
  const targetAtom = useMemo(
    () => presetTargetAtom(projects, selected, environments, preset),
    [projects, selected, environments, preset],
  );
  const target = useAtomValue(targetAtom);
  const { targetId, optionsId } = presetEditorEnvironments(
    preset?.environmentId ?? null,
    target,
    currentId,
  );
  const editorConfig = useEnvironmentServerConfig(optionsId);
  return {
    target,
    targetId,
    config: targetId ? editorConfig : null,
    editorProviders: editorConfig?.providers ?? [],
  };
}

function Choice(props: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      accessibilityState={{ selected: props.active ?? false, disabled: !!props.disabled }}
      onPress={props.onPress}
      className={
        props.active
          ? "min-h-[48px] justify-center rounded-xl bg-accent px-3"
          : "min-h-[48px] justify-center rounded-xl bg-foreground/5 px-3 disabled:opacity-40"
      }
    >
      <Text className={props.active ? "text-sm text-accent-foreground" : "text-sm text-foreground"}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function MobileDevelopmentPresets({ disabled }: { disabled: boolean }) {
  const enabled = useAtomValue(developmentPresetsEnabledAtom);
  return enabled ? <PresetButton disabled={disabled} /> : null;
}
function PresetButton({ disabled }: { disabled: boolean }) {
  const gt = useGT();
  const flow = useNewTaskFlow();
  const [open, setOpen] = useState(false);
  const draft = useComposerDraft(flow.draftKey);
  const sessionId = useEnvironmentSessionId(flow.selectedEnvironmentId);
  const owner = JSON.stringify([flow.selectedEnvironmentId, sessionId]);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Choose preset`}
        disabled={disabled}
        onPress={() => setOpen(true)}
        className="min-h-[48px] min-w-[48px] max-w-24 items-center justify-center px-2"
      >
        <Text numberOfLines={1} className="text-sm text-foreground">
          {draft.preset?.targetSession === sessionId
            ? draft.preset.interactionMode === "plan"
              ? `${draft.preset.name} · ${gt`Plan`}`
              : draft.preset.name
            : gt`Presets`}
        </Text>
      </Pressable>
      {open ? (
        <Sheet fullHeight title={gt`Development presets`} onClose={() => setOpen(false)}>
          {sessionId && flow.draftKey && !disabled ? (
            <Picker
              key={JSON.stringify([flow.draftKey, owner, flow.selectedProject?.id])}
              owner={owner}
              draftKey={flow.draftKey}
              close={() => setOpen(false)}
            />
          ) : (
            <Text>{gt`Connect to verify your identity before opening personal presets.`}</Text>
          )}
        </Sheet>
      ) : null}
    </>
  );
}

function ImportPreset({
  project,
  cancel,
  review,
}: {
  project: EnvironmentProject;
  cancel: () => void;
  review: (item: DevelopmentPreset) => void;
}) {
  const gt = useGT();
  const [data, setData] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const submit = async () => {
    setBusy(true);
    setFailed(false);
    const item = await importPresetFromDesktop(
      data,
      key,
      project.environmentId,
      presetProjectKey(project.environmentId, project.id),
      uuidv4(),
      async (combined, secret) =>
        aesDecryptAsync(
          AESSealedData.fromCombined(combined),
          await AESEncryptionKey.import(secret),
        ),
    );
    setBusy(false);
    if (item) review(item);
    else setFailed(true);
  };
  return (
    <SheetScrollView contentContainerClassName="gap-4 p-4" keyboardShouldPersistTaps="handled">
      <Choice label={gt`Back`} onPress={cancel} disabled={busy} />
      <Text>{gt`On your desktop, choose Transfer to phone for a preset on this server. Review it before saving a new copy on this device.`}</Text>
      <TextInput
        className="min-h-24 max-h-40 rounded-lg bg-foreground/5 p-3"
        accessibilityLabel={gt`Encrypted preset`}
        placeholder={gt`Encrypted preset`}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
        editable={!busy}
        value={data}
        onChangeText={setData}
      />
      <TextInput
        className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
        accessibilityLabel={gt`Transfer key`}
        placeholder={gt`Transfer key`}
        secureTextEntry
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={key}
        onChangeText={setKey}
      />
      {failed ? (
        <Text className="text-red-500">{gt`Could not import this preset. Check the encrypted text, key, server and project.`}</Text>
      ) : null}
      <Choice
        label={gt`Review preset settings`}
        onPress={() => void submit()}
        disabled={!data || !key || busy}
      />
    </SheetScrollView>
  );
}

function Picker({
  owner,
  draftKey,
  close,
}: {
  owner: string;
  draftKey: string;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const flow = useNewTaskFlow();
  const project = flow.selectedProject;
  const draft = useComposerDraft(draftKey);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const presets = AsyncResult.isSuccess(preferences)
    ? (preferences.value.developmentPresets?.[owner] ?? [])
    : [];
  const [editor, setEditor] = useState<{ preset: DevelopmentPreset; apply: boolean } | null>(null);
  const [importing, setImporting] = useState(false);
  const [expanded, setExpanded] = useState("");
  const [search, setSearch] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const [errors, setErrors] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const active = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard pending checks when the native sheet closes
  useLayoutEffect(
    () => () => {
      active.current = null;
    },
    [],
  );
  const preset = editor?.preset;
  const environments = flow.environments.map((env) => ({
    environmentId: env.environmentId,
    label: env.environmentLabel,
  }));
  const { target, targetId, config, editorProviders } = usePresetTarget(
    flow.routeDraftProjects,
    project,
    flow.environments,
    preset,
    flow.selectedEnvironmentId,
  );
  const roots = target?.workspaceConfig?.roots;
  const targetSession = useEnvironmentSessionId(targetId);
  const runtime = useRemoteEnvironmentRuntime(targetId);
  const provider = config?.providers.find(
    (p) => p.instanceId === (preset?.instanceId ?? flow.selectedModel?.instanceId),
  );
  const model = provider?.models.find(
    (o) => o.slug === (preset?.model ?? flow.selectedModel?.model),
  );
  const skills = useComposerEffectiveSkills({
    environmentId: targetId,
    providerStatus: provider,
    cwd: target?.workspaceRoot,
    activeProjectId: target?.id ?? null,
    activeThreadShell: null,
    isDraft: true,
    draftKey,
    serverSettings: config?.settings,
  });
  const canOperate = useEnvironmentScope(targetId, AuthOrchestrationOperateScope);
  const canWrite = useEnvironmentScope(targetId, AuthSourceControlWriteScope);
  const issues = preset
    ? presetIssues(
        preset,
        {
          connected: runtime?.connectionState === "connected",
          projectId: target?.id ?? null,
          settings: config?.settings,
          policy: config?.managedPolicy,
          provider,
          skills,
          canOperate,
          canWrite,
          roots,
        },
        m,
      )
    : [];
  if (
    editor?.apply &&
    targetId &&
    targetId !== project?.environmentId &&
    (draft.attachments.length || draft.context?.records.length || flow.hasSecuredKeys)
  ) {
    const names = [
      ...draft.attachments.map((item) => item.name),
      ...(draft.context?.records.map((item) => item.label) ?? []),
      ...pastedSecretReferenceFiles(draft.text).map((file) => file.name),
    ];
    issues.push(
      gt`Remove these attachments or references before moving the draft: ${{ names: names.join(", ") }}`,
    );
  }
  if (editor?.apply && !target && runtime?.connectionState === "connected")
    issues.push(
      gt`No matching repository folder was found. Choose another project or environment.`,
    );
  if (editor?.apply && targetId && !targetSession)
    issues.push(gt`Connect to verify your identity before opening personal presets.`);
  if (editor?.apply && flow.pullRequestReference)
    issues.push(gt`Choose a single project without a pending checkout before applying a preset.`);
  const confirmation = JSON.stringify([
    targetId,
    targetSession,
    target?.id,
    preset?.instanceId,
    preset?.runtimeMode,
    flow.runtimeMode,
  ]);
  const readLatest = useStableCallback(() => ({ confirmation, issues }));
  if (!project || !flow.selectedModel) return null;
  const currentProject = presetProjectKey(project.environmentId, project.id);
  const choose = (value: typeof editor) => {
    active.current = null;
    setImporting(false);
    setEditor(value);
    setErrors([]);
    setBusy(false);
    setSearch("");
    setExpanded("");
    setConfirmed("");
  };
  const store = async (item: DevelopmentPreset, remove = false) => {
    const result = await save({
      transform: (current) => {
        const other = current.developmentPresets ?? {};
        const retained = (other[owner] ?? []).filter((p) => p.id !== item.id);
        return {
          developmentPresets: { ...other, [owner]: remove ? retained : [...retained, item] },
        };
      },
    });
    if (result._tag === "Success") choose(null);
  };
  if (importing) {
    return (
      <ImportPreset
        project={project}
        cancel={() => choose(null)}
        review={(item) => choose({ preset: item, apply: false })}
      />
    );
  }
  if (!editor || !preset) {
    const selection = flow.selectedModel;
    const current = () => {
      const currentBranch =
        flow.workspaceMode === "worktree" && !flow.selectedWorktreePath
          ? flow.selectedBranchName
          : null;
      return capturePreset({
        id: uuidv4(),
        environmentId: project.environmentId,
        selection,
        model,
        interactionMode: draft.interactionMode ?? "default",
        runtimeMode: flow.runtimeMode,
        workspace: flow.workspaceMode,
        newWorktreeBase: currentBranch,
        newWorktreeBranches: presetNewWorktreeBranches(
          project.workspaceConfig?.roots,
          currentBranch,
          draft.preset,
        ),
        startFromOrigin: flow.startFromOrigin,
      });
    };
    return (
      <SheetScrollView contentContainerClassName="gap-4 p-4" keyboardShouldPersistTaps="handled">
        <Text className="text-sm text-foreground-muted">{gt`Personal presets are saved on this device. Applying a preset does not send a message.`}</Text>
        {draft.preset ? (
          <Choice
            label={gt`Review preset settings`}
            onPress={() =>
              choose({ apply: true, preset: { ...current(), name: draft.preset?.name ?? "" } })
            }
          />
        ) : null}
        {presets
          .filter((item) => item.project === null || item.project === currentProject)
          .map((item) => (
            <View key={item.id} className="gap-2">
              <Choice
                label={`${item.name} · ${item.project ? project.title : gt`Personal`}`}
                onPress={() => choose({ preset: item, apply: true })}
              />
              <View className="flex-row gap-2">
                <Choice label={gt`Edit`} onPress={() => choose({ preset: item, apply: false })} />
                <Choice label={gt`Delete`} onPress={() => void store(item, true)} />
              </View>
            </View>
          ))}
        <Choice
          label={gt`Save current settings as a preset`}
          onPress={() =>
            choose({
              apply: false,
              preset: current(),
            })
          }
        />
        <Choice label={gt`Import from desktop`} onPress={() => setImporting(true)} />
      </SheetScrollView>
    );
  }
  const update = (patch: Partial<DevelopmentPreset>) => {
    choose({ ...editor, preset: { ...preset, ...patch } });
  };
  const needsConfirmation =
    editor.apply &&
    presetNeedsConfirmation(
      flow.runtimeMode,
      preset.runtimeMode,
      targetId !== project.environmentId ||
        preset.instanceId !== flow.selectedModel.instanceId ||
        (!!draft.preset &&
          (draft.preset.environmentId !== targetId ||
            draft.preset.targetSession !== targetSession ||
            draft.preset.instanceId !== preset.instanceId ||
            presetNeedsConfirmation(draft.preset.runtimeMode, preset.runtimeMode, false))),
    );
  const blocked =
    busy ||
    (editor.apply && (issues.length > 0 || (needsConfirmation && confirmation !== confirmed)));
  const submit = async () => {
    if (blocked || !appAtomRegistry.get(developmentPresetsEnabledAtom)) return;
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
      if (!item.model || presetMissingBranch(item, roots)) {
        setErrors([gt`Choose a model and complete the workspace settings.`]);
        return;
      }
      await store(item);
      return;
    }
    if (!target || !targetSession) return;
    const original = appAtomRegistry.get(composerDraftsAtom)[draftKey];
    if (!original || !original.project) return;
    const request = {};
    active.current = request;
    setBusy(true);
    const problems = await checkMobileWorkspace(preset, target, m);
    if (active.current !== request) return;
    setBusy(false);
    const latest = readLatest();
    if (
      !appAtomRegistry.get(developmentPresetsEnabledAtom) ||
      confirmation !== latest.confirmation ||
      latest.issues.length ||
      appAtomRegistry.get(composerDraftsAtom)[draftKey] !== original
    ) {
      setErrors([gt`The draft or target changed. Review the preset before sending.`]);
      return;
    }
    if (problems.length) {
      setErrors(problems);
      return;
    }
    const moving = target.environmentId !== project.environmentId;
    const projectChanged = moving || target.id !== project.id;
    const repositories =
      target.environmentId === project.environmentId && target.id === project.id
        ? original.workspaceSelection?.repositories
        : undefined;
    const content = presetDraftContent(
      original.text,
      composerDraftHasUserContent(original),
      preset,
      original.preset,
    );
    const { text } = content;
    const previous = original.preset?.previous ?? {
      project: original.project,
      modelSelection: original.modelSelection,
      runtimeMode: flow.runtimeMode,
      interactionMode: original.interactionMode,
      workspaceSelection: original.workspaceSelection,
      ...(original.botSupervision !== undefined ? { botSupervision: original.botSupervision } : {}),
      ...(original.initialScratchTagIds !== undefined
        ? { initialScratchTagIds: original.initialScratchTagIds }
        : {}),
    };
    const selection = presetSelection(preset, model);
    const applied = makeAppliedPreset(
      { ...preset, skills: [...new Set([...(original.preset?.skills ?? []), ...preset.skills])] },
      owner,
      target.environmentId,
      target.id,
      targetSession,
      content,
      selection,
    );
    applyMobilePresetDraft(draftKey, original, {
      ...original,
      preset: { ...applied, previous },
      text,
      modelSelection: selection,
      runtimeMode: preset.runtimeMode,
      interactionMode: preset.interactionMode,
      project: { ...original.project, environmentId: target.environmentId, projectId: target.id },
      ...(moving ? { botSupervision: undefined } : {}),
      ...(projectChanged ? { initialScratchTagIds: undefined } : {}),
      workspaceSelection: {
        mode: preset.workspace,
        worktreePath: null,
        branch: preset.workspace === "local" ? null : preset.branch,
        startFromOrigin: preset.workspace === "worktree" && preset.startFromOrigin,
        followsCurrentCheckout: preset.workspace === "local",
        ...(preset.workspace === "worktree" && repositories && repositories.length > 0
          ? { repositories }
          : {}),
      },
    });
    close();
  };
  const rootBranches = presetWorktreeBranches(preset, roots);
  const available = skills
    .filter(isProviderSkillUserInvocable)
    .map((s) => s.name)
    .filter(
      (name) => !preset.skills.includes(name) && name.toLowerCase().includes(search.toLowerCase()),
    );
  return (
    <SheetScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="gap-4 p-4"
    >
      <Choice label={gt`Back`} onPress={() => choose(null)} />
      {editor.apply ? (
        <Text className="text-lg font-t3-semibold">
          {preset.name} · {preset.project ? project.title : gt`Personal`}
        </Text>
      ) : (
        <>
          <TextInput
            className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
            accessibilityLabel={gt`Name`}
            placeholder={gt`Name`}
            value={preset.name}
            onChangeText={(name) => update({ name })}
          />
          <Choice
            active={!!preset.project}
            label={gt`Only in ${{ project: project.title }}`}
            onPress={() => update({ project: preset.project ? null : currentProject })}
          />
        </>
      )}
      {presetFields(preset, environments, editorProviders, m).map((field) => (
        <View key={field.label} className="gap-2">
          <Text className="text-sm text-foreground-muted">{field.label}</Text>
          <Choice
            label={
              field.options.find((o) => o.id === field.value)?.label ?? (field.value || gt`Choose…`)
            }
            onPress={() => setExpanded(expanded === field.label ? "" : field.label)}
          />
          {expanded === field.label
            ? field.options.map((option) => (
                <Choice
                  key={option.id}
                  label={option.label}
                  active={option.id === field.value}
                  onPress={() => update(field.change(option.id))}
                />
              ))
            : null}
        </View>
      ))}
      {preset.workspace === "worktree" ? (
        rootBranches.length > 0 ? (
          rootBranches.map((entry) => (
            <View key={entry.key} className="gap-2">
              <Text className="text-sm text-foreground-muted">
                {gt`Base branch`} · {entry.label}
              </Text>
              <TextInput
                className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
                accessibilityLabel={`${gt`Base branch`} · ${entry.label}`}
                placeholder={gt`Base branch`}
                value={entry.branch}
                autoCapitalize="none"
                onChangeText={(branch) =>
                  update(withPresetRootBranch(preset, roots, entry.key, branch))
                }
              />
            </View>
          ))
        ) : (
          <TextInput
            className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
            accessibilityLabel={gt`Base branch`}
            placeholder={gt`Base branch`}
            value={preset.branch}
            autoCapitalize="none"
            onChangeText={(branch) => update({ branch })}
          />
        )
      ) : (
        <Text>{gt`Base branch does not apply to the current checkout.`}</Text>
      )}
      <Text>{gt`Skills`}</Text>
      <View className="flex-row flex-wrap gap-2">
        {preset.skills.map((name) => (
          <Choice
            key={name}
            label={`${name} ×`}
            onPress={() => update({ skills: preset.skills.filter((s) => s !== name) })}
          />
        ))}
      </View>
      <TextInput
        className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
        value={search}
        accessibilityLabel={gt`Find skills`}
        placeholder={gt`Find skills`}
        onChangeText={setSearch}
      />
      <View className="flex-row flex-wrap gap-2">
        {available.slice(0, 12).map((name) => (
          <Choice
            key={name}
            label={`+ ${name}`}
            onPress={() => update({ skills: [...preset.skills, name] })}
          />
        ))}
      </View>
      <TextInput
        className="min-h-24 rounded-lg bg-foreground/5 p-3"
        accessibilityLabel={gt`Prefill prompt`}
        placeholder={gt`Prefill prompt`}
        multiline
        value={preset.prompt}
        onChangeText={(prompt) => update({ prompt })}
      />
      {editor.apply && preset.prompt ? (
        <Text>
          {composerDraftHasUserContent(draft) || draft.text
            ? gt`Your draft will be kept. The preset prompt will be skipped.`
            : gt`The prompt will fill the empty draft.`}
        </Text>
      ) : null}
      <Text>
        {environments.find((env) => env.environmentId === targetId)?.label ??
          targetId ??
          gt`Automatic`}{" "}
        · {preset.instanceId}
      </Text>
      <Text>
        {flow.runtimeMode} → {preset.runtimeMode}
      </Text>
      <Text>{presetAccessLabel(preset.runtimeMode, m)}</Text>
      {needsConfirmation && !issues.length ? (
        <Choice
          label={gt`I approve these permissions for this draft.`}
          active={confirmed === confirmation}
          onPress={() => setConfirmed(confirmed === confirmation ? "" : confirmation)}
        />
      ) : null}
      {[...issues, ...errors].map((issue) => (
        <Text key={issue} className="text-red-500">
          {issue}
        </Text>
      ))}
      <Choice
        disabled={blocked}
        active={!blocked}
        label={busy ? gt`Checking…` : editor.apply ? gt`Apply` : gt`Save`}
        onPress={() => void submit()}
      />
    </SheetScrollView>
  );
}

export function MobileThreadPresetSave({
  disabled,
  environmentId,
  thread,
}: {
  disabled: boolean;
  environmentId: EnvironmentId;
  thread: EnvironmentThreadShell;
}) {
  const enabled = useAtomValue(developmentPresetsEnabledAtom);
  return enabled ? (
    <ThreadPresetButton disabled={disabled} environmentId={environmentId} thread={thread} />
  ) : null;
}

function ThreadPresetButton({
  disabled,
  environmentId,
  thread,
}: {
  disabled: boolean;
  environmentId: EnvironmentId;
  thread: EnvironmentThreadShell;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const sessionId = useEnvironmentSessionId(environmentId);
  const owner = JSON.stringify([environmentId, sessionId]);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Save preset`}
        disabled={disabled}
        onPress={() => setOpen(true)}
        className="min-h-[48px] min-w-[48px] max-w-24 items-center justify-center px-1"
      >
        <Text numberOfLines={2} className="text-center text-sm text-foreground">
          {gt`Save preset`}
        </Text>
      </Pressable>
      {open ? (
        <Sheet fullHeight title={gt`Save preset`} onClose={() => setOpen(false)}>
          {sessionId ? (
            <ThreadPresetForm
              key={owner}
              owner={owner}
              environmentId={environmentId}
              thread={thread}
              close={() => setOpen(false)}
            />
          ) : (
            <Text>{gt`Connect to verify your identity before opening personal presets.`}</Text>
          )}
        </Sheet>
      ) : null}
    </>
  );
}

function ThreadPresetForm({
  owner,
  environmentId,
  thread,
  close,
}: {
  owner: string;
  environmentId: EnvironmentId;
  thread: EnvironmentThreadShell;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const project = useProject({ environmentId, projectId: thread.projectId });
  const sourceConfig = useEnvironmentServerConfig(environmentId);
  const { environments: environmentList } = useEnvironments();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const selection = thread.modelSelection;
  const [preset, setPreset] = useState<DevelopmentPreset>(() =>
    capturePreset({
      id: uuidv4(),
      environmentId,
      selection,
      model: sourceConfig?.providers
        .find((p) => p.instanceId === selection.instanceId)
        ?.models.find((item) => item.slug === selection.model),
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      workspace: thread.worktreePath ? "worktree" : "local",
      newWorktreeBase: null,
      newWorktreeBranches: presetNewWorktreeBranches(project?.workspaceConfig?.roots, null),
      startFromOrigin: false,
    }),
  );
  const { target, targetId, config, editorProviders } = usePresetTarget(
    useProjects(),
    project,
    environmentList,
    preset,
    environmentId,
  );
  const roots = target?.workspaceConfig?.roots;
  const provider = config?.providers.find((p) => p.instanceId === preset.instanceId);
  const sameEnvironment = targetId === environmentId;
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState("");
  const [errors, setErrors] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const presets = AsyncResult.isSuccess(preferences)
    ? (preferences.value.developmentPresets?.[owner] ?? [])
    : [];
  const skills = useComposerEffectiveSkills({
    environmentId: targetId,
    providerStatus: provider,
    cwd: (sameEnvironment ? thread.worktreePath : null) ?? target?.workspaceRoot,
    activeProjectId: target?.id ?? null,
    activeThreadShell: sameEnvironment ? thread : null,
    serverSettings: config?.settings,
  });
  const environments = environmentList.map((env) => ({
    environmentId: env.environmentId,
    label: env.label,
  }));
  const available = skills
    .filter(isProviderSkillUserInvocable)
    .map((skill) => skill.name)
    .filter(
      (name) => !preset.skills.includes(name) && name.toLowerCase().includes(search.toLowerCase()),
    );
  const rootBranches = presetWorktreeBranches(preset, roots);
  const currentProjectKey = project ? presetProjectKey(environmentId, project.id) : null;
  const update = (patch: Partial<DevelopmentPreset>) => {
    setErrors([]);
    setPreset((current) => ({ ...current, ...patch }));
  };
  const submit = async () => {
    if (busy || !appAtomRegistry.get(developmentPresetsEnabledAtom)) return;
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
    if (!item.model || presetMissingBranch(item, roots)) {
      setErrors([gt`Choose a model and complete the workspace settings.`]);
      return;
    }
    setBusy(true);
    const result = await save({
      transform: (current) => {
        const other = current.developmentPresets ?? {};
        const retained = (other[owner] ?? []).filter((old) => old.id !== item.id);
        return { developmentPresets: { ...other, [owner]: [...retained, item] } };
      },
    });
    setBusy(false);
    if (result._tag === "Success") close();
  };
  return (
    <SheetScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="gap-4 p-4"
    >
      <TextInput
        className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
        accessibilityLabel={gt`Name`}
        placeholder={gt`Name`}
        value={preset.name}
        onChangeText={(name) => update({ name })}
      />
      {currentProjectKey ? (
        <Choice
          active={!!preset.project}
          label={gt`Only in ${{ project: project?.title ?? thread.projectId }}`}
          onPress={() => update({ project: preset.project ? null : currentProjectKey })}
        />
      ) : null}
      {presetFields(preset, environments, editorProviders, m).map((field) => (
        <View key={field.label} className="gap-2">
          <Text className="text-sm text-foreground-muted">{field.label}</Text>
          <Choice
            label={
              field.options.find((option) => option.id === field.value)?.label ??
              (field.value || gt`Choose…`)
            }
            onPress={() => setExpanded(expanded === field.label ? "" : field.label)}
          />
          {expanded === field.label
            ? field.options.map((option) => (
                <Choice
                  key={option.id}
                  label={option.label}
                  active={option.id === field.value}
                  onPress={() => {
                    setErrors([]);
                    setPreset((current) => ({ ...current, ...field.change(option.id) }));
                  }}
                />
              ))
            : null}
        </View>
      ))}
      {preset.workspace === "worktree" ? (
        rootBranches.length > 0 ? (
          rootBranches.map((entry) => (
            <View key={entry.key} className="gap-2">
              <Text className="text-sm text-foreground-muted">
                {gt`Base branch`} · {entry.label}
              </Text>
              <TextInput
                className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
                accessibilityLabel={`${gt`Base branch`} · ${entry.label}`}
                placeholder={gt`Base branch`}
                value={entry.branch}
                autoCapitalize="none"
                onChangeText={(branch) => {
                  setErrors([]);
                  setPreset((current) => withPresetRootBranch(current, roots, entry.key, branch));
                }}
              />
            </View>
          ))
        ) : (
          <TextInput
            className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
            accessibilityLabel={gt`Base branch`}
            placeholder={gt`Base branch`}
            value={preset.branch}
            autoCapitalize="none"
            onChangeText={(branch) => update({ branch })}
          />
        )
      ) : (
        <Text>{gt`Base branch does not apply to the current checkout.`}</Text>
      )}
      <Text>{gt`Skills`}</Text>
      <View className="flex-row flex-wrap gap-2">
        {preset.skills.map((name) => (
          <Choice
            key={name}
            label={`${name} ×`}
            onPress={() => update({ skills: preset.skills.filter((skill) => skill !== name) })}
          />
        ))}
      </View>
      <TextInput
        className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
        value={search}
        accessibilityLabel={gt`Find skills`}
        placeholder={gt`Find skills`}
        onChangeText={setSearch}
      />
      <View className="flex-row flex-wrap gap-2">
        {available.slice(0, 12).map((name) => (
          <Choice
            key={name}
            label={`+ ${name}`}
            onPress={() => update({ skills: [...preset.skills, name] })}
          />
        ))}
      </View>
      <TextInput
        className="min-h-24 rounded-lg bg-foreground/5 p-3"
        accessibilityLabel={gt`Prefill prompt`}
        placeholder={gt`Prefill prompt`}
        multiline
        value={preset.prompt}
        onChangeText={(prompt) => update({ prompt })}
      />
      <Text>
        {gt`Personal presets are saved on this device. Applying a preset does not send a message.`}
      </Text>
      {errors.map((error) => (
        <Text key={error} className="text-red-500">
          {error}
        </Text>
      ))}
      <Choice
        disabled={busy}
        active={!busy}
        label={busy ? gt`Checking…` : gt`Save`}
        onPress={() => void submit()}
      />
      <Choice label={gt`Cancel`} onPress={close} />
    </SheetScrollView>
  );
}
