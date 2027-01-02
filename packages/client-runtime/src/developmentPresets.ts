import {
  AgentRef,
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
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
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
  branchesByRoot: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  startFromOrigin: Schema.Boolean,
  skills: Schema.Array(Schema.String),
  prompt: Schema.String,
  agent: Schema.optionalKey(AgentRef),
});
export type DevelopmentPreset = typeof DevelopmentPreset.Type;
export const DevelopmentPresets = Schema.Array(DevelopmentPreset);

const PresetTransfer = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    host: EnvironmentId,
    preset: DevelopmentPreset,
  }),
);

const encodeTransfer = Schema.encodeSync(PresetTransfer);
const decodeTransfer = Schema.decodeSync(PresetTransfer);

export async function exportPresetToPhone(
  source: { host: EnvironmentId; environmentId: EnvironmentId },
  preset: DevelopmentPreset,
) {
  const host = preset.project === null ? source.host : source.environmentId;
  const plaintext = encodeTransfer({ version: 1, host, preset });
  const secret = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(encrypted), iv.length);
  return { data: Base64.encode(combined), key: Hex.encode(secret) };
}

export async function importPresetFromDesktop(
  data: string,
  key: string,
  host: EnvironmentId,
  project: string,
  newId: string,
  decrypt: (combined: Uint8Array, key: Uint8Array) => Promise<Uint8Array>,
): Promise<DevelopmentPreset | null> {
  const combined = Result.getOrNull(Base64.decode(data.trim()));
  const secret = Result.getOrNull(Hex.decode(key.replace(/\s/g, "")));
  if (!combined || combined.length <= 28 || secret?.length !== 16) return null;
  try {
    const bytes = await decrypt(combined, secret);
    const transfer = decodeTransfer(new TextDecoder().decode(bytes));
    const preset = transfer.preset;
    if (transfer.host !== host || (preset.project !== null && preset.project !== project))
      return null;
    return { ...preset, id: newId };
  } catch {
    return null;
  }
}

export function presetProjectKey(environmentId: EnvironmentId, projectId: ProjectId) {
  return JSON.stringify([environmentId, projectId]);
}

export interface PresetWorkspaceRoot {
  readonly id: string;
  readonly alias?: string | undefined;
  readonly sourcePath: string;
  readonly defaultSelected?: boolean | undefined;
  readonly defaultBaseRef?: string | undefined;
}

export interface PresetWorktreeBranchSource {
  readonly workspace: "local" | "worktree";
  readonly branch: string;
  readonly branchesByRoot?: Readonly<Record<string, string>> | undefined;
}

export interface PresetBranchTarget {
  readonly key: string;
  readonly label: string;
  readonly branch: string;
  readonly root: PresetWorkspaceRoot;
}

export function presetRootKey(sourcePath: string) {
  return normalizeProjectPathForComparison(sourcePath) || sourcePath.trim();
}

function presetWorkspaceRoots(
  roots: readonly PresetWorkspaceRoot[] | undefined,
): readonly PresetWorkspaceRoot[] {
  if (!roots?.length) return [];
  const selected = roots.filter((root) => root.defaultSelected !== false);
  return selected.length > 0 ? selected : roots;
}

export function presetNewWorktreeBranches(
  roots: readonly PresetWorkspaceRoot[] | undefined,
  fallbackBranch?: string | null,
  applied?: AppliedPreset | null,
): Readonly<Record<string, string>> | undefined {
  const selected = presetWorkspaceRoots(roots);
  if (selected.length < 2) return undefined;
  if (
    applied?.workspace?.mode === "worktree" &&
    applied.workspace.branch === fallbackBranch &&
    applied.branchesByRoot
  ) {
    return applied.branchesByRoot;
  }
  const fallback = fallbackBranch?.trim() ?? "";
  return Object.fromEntries(
    selected.map((root) => [
      presetRootKey(root.sourcePath),
      root.defaultBaseRef?.trim() || fallback,
    ]),
  );
}

export function presetWorktreeBranches(
  preset: PresetWorktreeBranchSource,
  roots: readonly PresetWorkspaceRoot[] | undefined,
): readonly PresetBranchTarget[] {
  if (preset.workspace !== "worktree") return [];
  const selected = presetWorkspaceRoots(roots);
  if (selected.length < 2) return [];
  const stored = preset.branchesByRoot;
  const perRoot = stored !== undefined && Object.keys(stored).length > 0;
  return selected.map((root) => {
    const key = presetRootKey(root.sourcePath);
    return {
      key,
      label: root.alias?.trim() || root.sourcePath,
      branch: (perRoot ? (stored[key] ?? "") : preset.branch).trim(),
      root,
    };
  });
}

export function withPresetRootBranch(
  preset: DevelopmentPreset,
  roots: readonly PresetWorkspaceRoot[] | undefined,
  key: string,
  branch: string,
): DevelopmentPreset {
  const current = Object.fromEntries(
    presetWorktreeBranches(preset, roots).map((entry) => [entry.key, entry.branch]),
  );
  const next = { ...current, [key]: branch };
  return {
    ...preset,
    branch: Object.values(next).find((value) => value.trim().length > 0) ?? "",
    branchesByRoot: next,
  };
}

export function presetMissingBranch(
  preset: PresetWorktreeBranchSource,
  roots: readonly PresetWorkspaceRoot[] | undefined,
) {
  if (preset.workspace !== "worktree") return false;
  const branches = presetWorktreeBranches(preset, roots);
  if (branches.length > 0) return branches.some((entry) => !entry.branch);
  return !preset.branch.trim();
}

/** Per-root base refs for a multi-repository launch; incomplete branches are left out entirely. */
export function presetBaseRefByRootId(
  preset: PresetWorktreeBranchSource,
  roots: readonly PresetWorkspaceRoot[] | undefined,
): Readonly<Record<string, string>> | undefined {
  if (preset.workspace !== "worktree") return undefined;
  const selected = presetWorkspaceRoots(roots);
  if (selected.length < 2) return undefined;
  const entries = presetWorktreeBranches(preset, selected);
  if (entries.some((entry) => !entry.branch)) return undefined;
  const result: Record<string, string> = {};
  for (const entry of entries) result[entry.root.id] = entry.branch;
  return Object.keys(result).length > 0 ? result : undefined;
}

function presetEffort(model: ServerProviderModel | undefined) {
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
  newWorktreeBranches?: Readonly<Record<string, string>> | undefined;
  startFromOrigin: boolean;
  agent?: AgentRef | undefined;
}): DevelopmentPreset {
  const effort = presetEffort(input.model);
  const branches =
    input.workspace === "worktree" && input.newWorktreeBranches
      ? Object.fromEntries(
          Object.entries(input.newWorktreeBranches)
            .map(([key, value]) => [key.trim(), value.trim()] as const)
            .filter(([key, value]) => key.length > 0 && value.length > 0),
        )
      : undefined;
  const firstBranch = branches ? Object.values(branches)[0] : undefined;
  const branch =
    input.workspace === "worktree" ? input.newWorktreeBase?.trim() || firstBranch || "" : "";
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
    branch,
    ...(branches && Object.keys(branches).length > 0 ? { branchesByRoot: branches } : {}),
    startFromOrigin:
      input.workspace === "worktree" &&
      (input.newWorktreeBase !== null || Object.keys(branches ?? {}).length > 0) &&
      input.startFromOrigin,
    skills: [],
    prompt: "",
    ...(input.agent ? { agent: input.agent } : {}),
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
  roots?: readonly PresetWorkspaceRoot[] | undefined;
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
    const mainBranchOnly = resolveProjectSettings(settings, projectId).settings
      .newWorktreesMainBranchOnly;
    const rootBranches = presetWorktreeBranches(preset, target.roots);
    if (rootBranches.length > 0) {
      for (const entry of rootBranches) {
        if (!entry.branch) {
          issues.push(m(msg`Enter a base branch for ${{ repository: entry.label }}.`));
        } else if (mainBranchOnly && !isMainOrMasterBranch(entry.branch, "origin")) {
          issues.push(
            m(
              msg`Base branch ${{ branch: entry.branch }} is not allowed in ${{ repository: entry.label }}.`,
            ),
          );
        }
      }
    } else {
      if (preset.branch && mainBranchOnly && !isMainOrMasterBranch(preset.branch, "origin")) {
        issues.push(
          m(msg`Base branch ${{ branch: preset.branch }} is not allowed in this project.`),
        );
      }
      if (!preset.branch.trim()) issues.push(m(msg("Enter a base branch for the new worktree.")));
    }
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
  readBranch: (name: string, root?: PresetWorkspaceRoot) => Promise<boolean | null>,
  readLimits: () => Promise<readonly ProviderRuntimeModeLimit[] | null>,
  m: M,
  roots?: readonly PresetWorkspaceRoot[],
) {
  const issues: string[] = [];
  const remoteName = (branch: string) =>
    preset.startFromOrigin && !branch.startsWith("origin/") ? `origin/${branch}` : branch;
  const rootBranches = presetWorktreeBranches(preset, roots);
  const [branchIssues, limits] = await Promise.all([
    (async () => {
      const problems: string[] = [];
      if (rootBranches.length > 0) {
        const perRoot = await Promise.all(
          rootBranches.map(async (entry) => {
            if (!entry.branch) return [];
            const branch = remoteName(entry.branch);
            const exists = await readBranch(branch, entry.root);
            if (exists === null) {
              return [
                m(msg`Unable to verify branch ${{ branch }} in ${{ repository: entry.label }}.`),
              ];
            }
            if (exists === false) {
              return [
                m(msg`Base branch ${{ branch }} is missing in ${{ repository: entry.label }}.`),
              ];
            }
            return [];
          }),
        );
        problems.push(...perRoot.flat());
        return problems;
      }
      const branch = preset.workspace === "worktree" ? remoteName(preset.branch) : "";
      const exists = preset.workspace === "worktree" && branch ? await readBranch(branch) : true;
      if (exists === null) problems.push(m(msg`Unable to verify branch ${{ branch }}.`));
      if (exists === false) problems.push(m(msg`Base branch ${{ branch }} is missing.`));
      return problems;
    })(),
    readLimits(),
  ]);
  issues.push(...branchIssues);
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
        branchesByRoot: {},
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
  branchesByRoot: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
    ...(preset.workspace === "worktree" &&
    preset.branchesByRoot &&
    Object.keys(preset.branchesByRoot).length > 0
      ? { branchesByRoot: preset.branchesByRoot }
      : {}),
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
