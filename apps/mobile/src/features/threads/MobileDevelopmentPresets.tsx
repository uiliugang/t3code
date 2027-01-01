import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useGT, useMessages } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import {
  capturePreset,
  presetFields,
  presetIssues,
  presetNameIssue,
  presetNeedsConfirmation,
  presetDraftContent,
  presetProjectKey,
  presetSelection,
  presetAccessLabel,
  makeAppliedPreset,
  type DevelopmentPreset,
} from "@t3tools/client-runtime/development-presets";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { AuthOrchestrationOperateScope, AuthSourceControlWriteScope } from "@t3tools/contracts";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  developmentPresetsEnabledAtom,
  mobilePreferencesAtom,
  saveMobilePreferences,
} from "../../state/preferences";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import {
  applyMobilePresetDraft,
  composerDraftsAtom,
  composerDraftHasUserContent,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { resolvePresetProject } from "./new-task-project-selection";
import { useComposerEffectiveSkills } from "./useComposerEffectiveSkills";
import { checkMobileWorkspace } from "./mobilePresetSend";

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
              key={flow.draftKey + owner}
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
  const targetId = preset?.environmentId ?? flow.selectedEnvironmentId;
  const target = resolvePresetProject(flow.routeDraftProjects, project, targetId);
  const targetSession = useEnvironmentSessionId(targetId);
  const config = useEnvironmentServerConfig(targetId);
  const runtime = useRemoteEnvironmentRuntime(targetId);
  const providers = config?.providers ?? [];
  const provider = providers.find(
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
        },
        m,
      )
    : [];
  if (
    editor?.apply &&
    targetId !== project?.environmentId &&
    (draft.attachments.length || draft.context?.records.length || flow.hasSecuredKeys)
  ) {
    const names = [
      ...draft.attachments.map((item) => item.name),
      ...(draft.context?.records.map((item) => item.label) ?? []),
    ];
    issues.push(
      gt`Remove these attachments or references before moving the draft: ${{ names: names.join(", ") }}`,
    );
  }
  if (editor?.apply && !target && runtime?.connectionState === "connected")
    issues.push(
      gt`No matching repository folder was found. Choose another project or environment.`,
    );
  if (editor?.apply && !targetSession)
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
  if (!editor || !preset) {
    const selection = flow.selectedModel;
    const current = () =>
      capturePreset({
        id: uuidv4(),
        environmentId: project.environmentId,
        selection,
        model,
        interactionMode: draft.interactionMode ?? "default",
        runtimeMode: flow.runtimeMode,
        workspace: flow.workspaceMode,
        newWorktreeBase:
          flow.workspaceMode === "worktree" && !flow.selectedWorktreePath
            ? flow.selectedBranchName
            : null,
        startFromOrigin: flow.startFromOrigin,
      });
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
      if (!preset.model || (preset.workspace === "worktree" && !preset.branch.trim())) {
        setErrors([gt`Choose a model and complete the workspace settings.`]);
        return;
      }
      await store({ ...preset, name: preset.name.trim(), branch: preset.branch.trim() });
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
      ...(moving ? { botSupervision: undefined, initialScratchTagIds: undefined } : {}),
      workspaceSelection: {
        mode: preset.workspace,
        worktreePath: null,
        branch: preset.workspace === "local" ? null : preset.branch,
        startFromOrigin: preset.workspace === "worktree" && preset.startFromOrigin,
        followsCurrentCheckout: preset.workspace === "local",
      },
    });
    close();
  };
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
      {presetFields(preset, environments, providers, m).map((field) => (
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
        <TextInput
          className="min-h-[48px] rounded-lg bg-foreground/5 p-3"
          accessibilityLabel={gt`Base branch`}
          placeholder={gt`Base branch`}
          value={preset.branch}
          autoCapitalize="none"
          onChangeText={(branch) => update({ branch })}
        />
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
        {environments.find((env) => env.environmentId === targetId)?.label ?? targetId} ·{" "}
        {preset.instanceId}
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
