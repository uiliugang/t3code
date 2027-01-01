import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ProviderInteractionMode,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerSettings,
  type ManagedPolicySummary,
  type ProviderRuntimeModeLimit,
} from "@t3tools/contracts";
import {
  createModelSelection,
  getModelSelectionStringOptionValue,
  modelSelectionsEqual,
} from "@t3tools/shared/model";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import { managedRuntimeModeDenial, providerRuntimeModeLimitMessage } from "./contractLabels.ts";
import { findUserInvocableProviderSkill } from "./providerSkills.ts";

export const DevelopmentPreset = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  project: Schema.NullOr(Schema.String),
  environmentId: Schema.NullOr(EnvironmentId),
  instanceId: ProviderInstanceId,
  model: Schema.String,
  effort: Schema.NullOr(Schema.String),
  interactionMode: ProviderInteractionMode,
  runtimeMode: RuntimeMode,
  workspace: Schema.Literals(["local", "worktree"]),
  branch: Schema.String,
  startFromOrigin: Schema.Boolean,
  skills: Schema.Array(Schema.String),
  prompt: Schema.String,
});
export type DevelopmentPreset = typeof DevelopmentPreset.Type;
export const DevelopmentPresets = Schema.Array(DevelopmentPreset);

export function presetProjectKey(environmentId: EnvironmentId, projectId: ProjectId) {
  return JSON.stringify([environmentId, projectId]);
}

export function presetEffort(model: ServerProviderModel | undefined) {
  const descriptor = model?.capabilities?.optionDescriptors?.find(
    (d) => d.id === "reasoningEffort" || (d.type === "select" && d.role === "reasoning"),
  );
  return descriptor?.type === "select" ? descriptor : undefined;
}

export function presetSelection(preset: DevelopmentPreset, model: ServerProviderModel | undefined) {
  const descriptor = presetEffort(model);
  return createModelSelection(
    preset.instanceId,
    preset.model,
    descriptor && preset.effort !== null ? [{ id: descriptor.id, value: preset.effort }] : [],
  );
}

// Deliberately whitelist reusable fields. The source prompt, cwd and other provider options can contain secrets.
export function capturePreset(input: {
  id: string;
  environmentId: EnvironmentId | null;
  selection: ModelSelection;
  model: ServerProviderModel | undefined;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  workspace: "local" | "worktree";
  newWorktreeBase: string | null;
  startFromOrigin: boolean;
}): DevelopmentPreset {
  const effort = presetEffort(input.model);
  return {
    id: input.id,
    name: "",
    project: null,
    environmentId: input.environmentId,
    instanceId: input.selection.instanceId,
    model: input.selection.model,
    effort: effort
      ? (getModelSelectionStringOptionValue(input.selection, effort.id) ?? null)
      : null,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    workspace: input.workspace,
    branch: input.workspace === "worktree" ? (input.newWorktreeBase ?? "") : "",
    startFromOrigin:
      input.workspace === "worktree" && input.newWorktreeBase !== null && input.startFromOrigin,
    skills: [],
    prompt: "",
  };
}

export function presetNameIssue(
  preset: DevelopmentPreset,
  presets: readonly DevelopmentPreset[],
  m: M,
) {
  const name = preset.name.trim();
  if (!name) return m(msg("Enter a preset name."));
  if (
    presets.some(
      (item) => item.id !== preset.id && item.project === preset.project && item.name === name,
    )
  )
    return m(msg("A preset with this name already exists in this scope."));
  return null;
}

export function presetHasSkill(text: string, name: string) {
  return (
    text.split(/\s+/).some((word) => word === `$${name}` || word === `/${name}`) ||
    Array.from(text.matchAll(SKILL_MENTION_PATTERN)).some((match) => match[2] === name)
  );
}

type PresetSkillInsertion = Pick<AppliedPreset, "insertedSkills" | "skillSeparators">;

export function presetDraftContent(
  text: string,
  hasContext: boolean,
  preset: Pick<DevelopmentPreset, "prompt" | "skills">,
  previous?: PresetSkillInsertion,
) {
  const body = text.length === 0 && !hasContext ? preset.prompt : text;
  const retained = previous?.insertedSkills.filter((name) => presetHasSkill(text, name)) ?? [];
  const added = [...new Set(preset.skills)].filter((name) => !presetHasSkill(body, name));
  const skillSeparators = { ...previous?.skillSeparators };
  let result = body;
  for (const [index, name] of added.entries()) {
    const separator = index > 0 ? " " : body && !/\s$/.test(body) ? "\n" : "";
    result += separator + `$${name}`;
    skillSeparators[name] = separator;
  }
  return { text: result, insertedSkills: [...retained, ...added], skillSeparators };
}

export function presetAccessLabel(mode: RuntimeMode, m: M) {
  switch (mode) {
    case "approval-required":
      return m(msg("Ask before commands and file changes."));
    case "auto-accept-edits":
      return m(msg("Auto-approve edits, ask before other actions."));
    case "auto":
      return m(msg("Supported providers approve routine actions; others still ask."));
    case "full-access":
      return m(msg("Allow commands and edits without prompts."));
  }
}

export function presetNeedsConfirmation(
  previous: RuntimeMode,
  next: RuntimeMode,
  targetChanged: boolean,
) {
  return isRuntimeModeAbove(next, previous) || (targetChanged && next !== "approval-required");
}

export interface PresetTarget {
  connected: boolean;
  canOperate: boolean;
  canWrite: boolean;
  projectId: ProjectId | null;
  settings: ServerSettings | undefined;
  policy: ManagedPolicySummary | undefined;
  provider: ServerProvider | undefined;
  skills: readonly ServerProviderSkill[];
}

export function presetIssues(preset: DevelopmentPreset, target: PresetTarget, m: M) {
  const issues: string[] = [];
  const { provider, projectId, settings } = target;
  if (!target.connected || !projectId || !settings)
    return [
      m(msg("Unable to verify this environment and project. Check the connection and access.")),
    ];
  if (!target.canOperate) issues.push(m(msg("You do not have permission to start tasks here.")));
  if (preset.workspace === "worktree") {
    if (!target.canWrite)
      issues.push(m(msg("You do not have permission to create worktrees here.")));
    if (
      preset.branch &&
      resolveProjectSettings(settings, projectId).settings.newWorktreesMainBranchOnly &&
      !isMainOrMasterBranch(preset.branch, "origin")
    ) {
      issues.push(m(msg`Base branch ${{ branch: preset.branch }} is not allowed in this project.`));
    }
    if (!preset.branch.trim()) issues.push(m(msg("Enter a base branch for the new worktree.")));
  }
  const denial = managedRuntimeModeDenial(target.policy, preset.runtimeMode, m);
  if (denial) issues.push(denial);
  const instance = preset.instanceId;
  if (!provider || provider.instanceId !== instance) {
    issues.push(m(msg`Provider instance ${{ instance }} is missing.`));
    return issues;
  }
  if (
    !resolveProjectProviderInstanceEnabled(settings, projectId, instance) ||
    !provider.enabled ||
    !provider.installed ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.auth.status === "unauthenticated" ||
    provider.availability === "unavailable"
  ) {
    issues.push(m(msg`Provider instance ${{ instance }} is disabled or unavailable.`));
  }
  const model = provider.models.find((model) => model.slug === preset.model);
  if (!model)
    issues.push(m(msg`Model ${{ model: preset.model }} is missing from ${{ instance }}.`));
  else if (
    preset.effort !== null &&
    !presetEffort(model)?.options.some((o) => o.id === preset.effort)
  ) {
    issues.push(m(msg`Reasoning effort ${{ effort: preset.effort }} is unavailable.`));
  }
  if (provider.showInteractionModeToggle === false && preset.interactionMode === "plan")
    issues.push(m(msg("Plan mode is unavailable.")));
  if (
    provider.supportedRuntimeModes?.length &&
    !provider.supportedRuntimeModes.includes(preset.runtimeMode)
  ) {
    issues.push(m(msg`Permission mode ${{ mode: preset.runtimeMode }} is unsupported.`));
  }
  for (const name of new Set(preset.skills)) {
    if (!findUserInvocableProviderSkill(target.skills, name)) {
      issues.push(
        target.skills.some((s) => s.name === name) || provider.skills.some((s) => s.name === name)
          ? m(msg`Skill ${{ name }} is disabled or unavailable here.`)
          : m(msg`Skill ${{ name }} is missing.`),
      );
    }
  }
  return issues;
}

export async function verifyPresetWorkspace(
  preset: DevelopmentPreset,
  readBranch: (name: string) => Promise<boolean | null>,
  readLimits: () => Promise<readonly ProviderRuntimeModeLimit[] | null>,
  m: M,
) {
  const issues: string[] = [];
  const branch =
    preset.startFromOrigin && !preset.branch.startsWith("origin/")
      ? `origin/${preset.branch}`
      : preset.branch;
  const [exists, limits] = await Promise.all([
    preset.workspace === "worktree" && branch ? readBranch(branch) : true,
    readLimits(),
  ]);
  if (exists === null) issues.push(m(msg`Unable to verify branch ${{ branch }}.`));
  if (exists === false) issues.push(m(msg`Base branch ${{ branch }} is missing.`));
  if (limits === null) issues.push(m(msg("Unable to verify folder permissions.")));
  const denial = providerRuntimeModeLimitMessage(limits ?? undefined, preset.runtimeMode, m);
  if (denial) issues.push(denial);
  return issues;
}
const decodeInteraction = Schema.decodeUnknownSync(ProviderInteractionMode);
const decodeMode = Schema.decodeUnknownSync(RuntimeMode);

export interface PresetField {
  label: string;
  value: string;
  options: readonly { id: string; label: string }[];
  change: (id: string) => Partial<DevelopmentPreset>;
}

export function presetFields(
  preset: DevelopmentPreset,
  environments: readonly { environmentId: EnvironmentId; label: string }[],
  providers: readonly ServerProvider[],
  m: M,
): PresetField[] {
  const provider = providers.find((p) => p.instanceId === preset.instanceId);
  const model = provider?.models.find((model) => model.slug === preset.model);
  const effort = presetEffort(model);
  const fields: PresetField[] = [
    {
      label: m(msg("Environment")),
      value: preset.environmentId ?? "",
      options: [
        { id: "", label: m(msg("Automatic")) },
        ...environments.map((env) => ({ id: env.environmentId, label: env.label })),
      ],
      change: (id) => ({
        environmentId: environments.find((env) => env.environmentId === id)?.environmentId ?? null,
      }),
    },
    {
      label: m(msg("Provider instance")),
      value: preset.instanceId,
      options: providers.map((p) => ({
        id: p.instanceId,
        label: p.displayName ? `${p.displayName} (${p.instanceId})` : p.instanceId,
      })),
      change: (id) => ({ instanceId: ProviderInstanceId.make(id), model: "", effort: null }),
    },
    {
      label: m(msg("Model")),
      value: preset.model,
      options: provider?.models.map((model) => ({ id: model.slug, label: model.slug })) ?? [],
      change: (model) => ({ model, effort: null }),
    },
    {
      label: m(msg("Reasoning effort")),
      value: preset.effort ?? "",
      options: [
        { id: "", label: effort ? m(msg("Model default")) : m(msg("Not applicable")) },
        ...(effort?.options ?? []),
      ],
      change: (id) => ({ effort: id || null }),
    },
    {
      label: m(msg("Interaction mode")),
      value: preset.interactionMode,
      options: [
        { id: "default", label: m(msg("Default")) },
        { id: "plan", label: m(msg("Plan")) },
      ],
      change: (id) => ({ interactionMode: decodeInteraction(id) }),
    },
    {
      label: m(msg("Permissions")),
      value: preset.runtimeMode,
      options: RuntimeMode.literals.map((id) => ({ id, label: id })),
      change: (id) => ({ runtimeMode: decodeMode(id) }),
    },
    {
      label: m(msg("Workspace")),
      value: preset.workspace,
      options: [
        { id: "local", label: m(msg("Current checkout")) },
        { id: "worktree", label: m(msg("New worktree")) },
      ],
      change: (id) => ({
        workspace: id === "local" ? "local" : "worktree",
        branch: "",
        startFromOrigin: false,
      }),
    },
  ];
  if (preset.workspace === "worktree")
    fields.push({
      label: m(msg("Starting point")),
      value: preset.startFromOrigin ? "remote" : "local",
      options: [
        { id: "local", label: m(msg("Local branch")) },
        { id: "remote", label: m(msg("Remote branch")) },
      ],
      change: (id) => ({ startFromOrigin: id === "remote" }),
    });
  return fields;
}

export const AppliedPreset = Schema.Struct({
  workspace: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["local", "worktree"]),
      branch: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.Boolean,
    }),
  ),
  effortOptionId: Schema.optionalKey(Schema.String),
  model: Schema.String,
  effort: Schema.NullOr(Schema.String),
  interactionMode: ProviderInteractionMode,
  targetSession: Schema.String,
  insertedSkills: Schema.Array(Schema.String),
  skillSeparators: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Literals(["", " ", "\n"])),
  ),
  name: Schema.String,
  owner: Schema.String,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  runtimeMode: RuntimeMode,
  skills: Schema.Array(Schema.String),
});
export type AppliedPreset = typeof AppliedPreset.Type;

export function makeAppliedPreset(
  preset: DevelopmentPreset,
  owner: string,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  targetSession: string,
  insertion: PresetSkillInsertion,
  selection: ModelSelection,
): AppliedPreset {
  return {
    workspace: {
      mode: preset.workspace,
      branch: preset.workspace === "worktree" ? preset.branch : null,
      startFromOrigin: preset.workspace === "worktree" && preset.startFromOrigin,
    },
    ...(selection.options?.[0] ? { effortOptionId: selection.options[0].id } : {}),
    name: preset.name,
    model: preset.model,
    effort: preset.effort,
    interactionMode: preset.interactionMode,
    targetSession,
    insertedSkills: insertion.insertedSkills,
    ...(insertion.skillSeparators ? { skillSeparators: insertion.skillSeparators } : {}),
    owner,
    environmentId,
    projectId,
    instanceId: preset.instanceId,
    runtimeMode: preset.runtimeMode,
    skills: preset.skills,
  };
}

// Once deleted, a skill typed again belongs to the user.
export function trackPresetSkills<T extends AppliedPreset>(preset: T, text: string): T {
  if (!preset.insertedSkills.length) return preset;
  const remaining = new Set(Array.from(text.matchAll(SKILL_MENTION_PATTERN), (match) => match[2]));
  const insertedSkills = preset.insertedSkills.filter((name) => remaining.has(name));
  return insertedSkills.length === preset.insertedSkills.length
    ? preset
    : { ...preset, insertedSkills };
}

export function restorePresetText(
  text: string,
  { insertedSkills, skillSeparators }: PresetSkillInsertion,
) {
  if (!insertedSkills.length) return text;
  const pending = new Set(insertedSkills);
  return text.replace(SKILL_MENTION_PATTERN, (token, prefix: string, name: string) => {
    if (!pending.delete(name)) return token;
    return prefix === skillSeparators?.[name] ? "" : prefix;
  });
}

export function restorePresetSettings(
  applied: AppliedPreset,
  before: {
    runtimeMode?: RuntimeMode | undefined;
    interactionMode?: ProviderInteractionMode | undefined;
  },
  current: {
    modelSelection: ModelSelection | undefined;
    runtimeMode: RuntimeMode | undefined;
    interactionMode: ProviderInteractionMode | undefined;
    workspace:
      | {
          mode: "local" | "worktree";
          branch: string | null;
          worktreePath: string | null;
          startFromOrigin?: boolean | undefined;
        }
      | undefined;
  },
) {
  const picked = createModelSelection(
    applied.instanceId,
    applied.model,
    applied.effort === null
      ? []
      : [{ id: applied.effortOptionId ?? "reasoningEffort", value: applied.effort }],
  );
  const workspace = current.workspace;
  const mode = current.runtimeMode ?? applied.runtimeMode;
  const previous = before.runtimeMode ?? "approval-required";
  return {
    restoreModel: !current.modelSelection || modelSelectionsEqual(picked, current.modelSelection),
    restoreWorkspace:
      !applied.workspace ||
      (!!workspace &&
        !workspace.worktreePath &&
        workspace.mode === applied.workspace.mode &&
        workspace.branch === applied.workspace.branch &&
        !!workspace.startFromOrigin === applied.workspace.startFromOrigin),
    runtimeMode:
      mode !== applied.runtimeMode
        ? mode
        : isRuntimeModeAbove(previous, mode)
          ? ("approval-required" as const)
          : previous,
    interactionMode:
      current.interactionMode && current.interactionMode !== applied.interactionMode
        ? current.interactionMode
        : (before.interactionMode ?? ("default" as const)),
  };
}
