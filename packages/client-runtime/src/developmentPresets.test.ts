import { describe, expect, it } from "vite-plus/test";
import { mSource } from "gt-i18n";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  WorkspaceRootId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  capturePreset,
  exportPresetToPhone,
  importPresetFromDesktop,
  presetProjectKey,
  makeAppliedPreset,
  presetBaseRefByRootId,
  presetDraftContent,
  restorePresetText,
  presetIssues,
  presetMissingBranch,
  presetNeedsConfirmation,
  presetNewWorktreeBranches,
  presetRootKey,
  presetSelection,
  presetWorktreeBranches,
  verifyPresetWorkspace,
  withPresetRootBranch,
  type PresetTarget,
} from "./developmentPresets.ts";

const instanceId = ProviderInstanceId.make("codex");
const environmentId = EnvironmentId.make("E2");
const model: ServerProviderModel = {
  slug: "M",
  name: "M",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        type: "select",
        label: "Reasoning effort",
        options: [{ id: "high", label: "High" }],
      },
    ],
  },
};
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: IsoDateTime.make("2026-12-01T00:00:00Z"),
  models: [model],
  slashCommands: [],
  skills: [],
};
const target: PresetTarget = {
  connected: true,
  canOperate: true,
  canWrite: true,
  settings: { ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: false },
  policy: undefined,
  provider,
  projectId: ProjectId.make("p"),
  skills: [
    { name: "K1", path: "/k1", enabled: true },
    { name: "K2", path: "/k2", enabled: true },
  ],
};
const source = {
  id: "review",
  environmentId,
  selection: {
    instanceId,
    model: "M",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "agent_mode", value: "unrestricted" },
    ],
  },
  model,
  runtimeMode: "approval-required",
  interactionMode: "plan",
  workspace: "worktree",
  newWorktreeBase: "release",
  startFromOrigin: false,
} as const;
const preset = { ...capturePreset(source), skills: ["K1", "K2"], prompt: "检查风险\n  列出证据" };

describe("development presets", () => {
  it("transfers only the selected preset and rejects another key, server or project", async () => {
    const desktop = { host: EnvironmentId.make("E1"), environmentId };
    const project = presetProjectKey(environmentId, ProjectId.make("p"));
    const scoped = { ...preset, name: "Review", project, environmentId: null };
    const sourceWithApproval = { ...scoped, approval: "secret" };
    const exported = await exportPresetToPhone(desktop, sourceWithApproval);
    const read = (
      key = exported.key,
      host = environmentId,
      scope = project,
      data = exported.data,
    ) =>
      importPresetFromDesktop(data, key, host, scope, "copy", async (combined, secret) => {
        const aes = await crypto.subtle.importKey("raw", secret.slice(), "AES-GCM", false, [
          "decrypt",
        ]);
        const bytes = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: combined.slice(0, 12) },
          aes,
          combined.slice(12),
        );
        return new Uint8Array(bytes);
      });
    expect(await read()).toEqual({ ...scoped, id: "copy" });
    expect(await read("0".repeat(32))).toBeNull();
    expect(await read(exported.key, desktop.host)).toBeNull();
    expect(await read(exported.key, environmentId, "another-project")).toBeNull();
    expect(await read(exported.key, environmentId, project, exported.data.slice(4))).toBeNull();
    const personal = await exportPresetToPhone(desktop, preset);
    expect(await read(personal.key, environmentId, project, personal.data)).toBeNull();
    expect(await read(personal.key, desktop.host, "another-project", personal.data)).toEqual({
      ...preset,
      id: "copy",
    });
  });

  it("copies only reasoning and never inherits an unreviewed agent mode or a checkout branch", () => {
    const copy = capturePreset({ ...source, newWorktreeBase: null });
    expect(copy.branch).toBe("");
    expect(copy.prompt).toBe("");
    expect(copy.skills).toEqual([]);
    expect(presetSelection(copy, model)).toEqual({
      instanceId,
      model: "M",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    expect(presetSelection({ ...copy, effort: null }, model)).toEqual({ instanceId, model: "M" });
  });
  it("decides prefill before adding skills and never overwrites text, whitespace, references or attachments", () => {
    expect(presetDraftContent("", false, preset).text).toBe("检查风险\n  列出证据\n$K1 $K2");
    expect(presetDraftContent("", true, preset).text).toBe("$K1 $K2");
    const spaces = presetDraftContent("   ", false, preset);
    expect(spaces.text).toBe("   $K1 $K2");
    expect(restorePresetText(spaces.text, spaces)).toBe("   ");
    const { text } = presetDraftContent("keep\n  $K3 $K1", false, preset);
    expect(text).toBe("keep\n  $K3 $K1\n$K2");
    expect(presetDraftContent(text, false, preset).text).toBe(text);
    expect(
      presetDraftContent(text, false, { ...preset, prompt: "replacement", skills: [] }).text,
    ).toBe(text);
  });
  it("removes only automatically inserted mentions across successive presets and intervening edits", () => {
    const first = presetDraftContent("keep $K3 $K1", false, preset);
    const second = presetDraftContent(
      first.text + " more",
      false,
      { ...preset, skills: ["K3", "K4"] },
      first,
    );
    expect(second.insertedSkills).toEqual(["K2", "K4"]);
    expect(restorePresetText(second.text + "，核对 $K40", second)).toBe(
      "keep $K3 $K1 more，核对 $K40",
    );
  });
  it("requires a fresh confirmation for new privileges or targets and rejects prohibited modes even in plan mode", () => {
    expect(presetNeedsConfirmation("approval-required", "auto-accept-edits", false)).toBe(true);
    expect(presetNeedsConfirmation("auto-accept-edits", "auto-accept-edits", true)).toBe(true);
    const blocked = presetIssues(
      { ...preset, runtimeMode: "auto-accept-edits" },
      {
        ...target,
        canOperate: false,
        canWrite: false,
        policy: {
          organization: "Org",
          lockedSettings: [],
          limits: { maxRuntimeMode: "approval-required" },
        },
        provider: { ...provider, supportedRuntimeModes: ["approval-required"] },
      },
      mSource,
    );
    expect(blocked.join(" ")).toMatch(/permission to start/);
    expect(blocked.join(" ")).toMatch(/permission to create/);
    expect(blocked.join(" ")).toContain("Org");
    expect(blocked.join(" ")).toContain("unsupported");
  });
  it("reports all known failures without substituting a same-name model or treating an offline host as missing", () => {
    expect(presetIssues(preset, target, mSource)).toEqual([]);
    expect(
      presetIssues(
        preset,
        { ...target, settings: { ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: true } },
        mSource,
      ).join(" "),
    ).toContain("release");
    const missing = presetIssues(
      preset,
      {
        ...target,
        provider: { ...provider, models: [] },
        skills: [{ name: "K2", path: "/k2", enabled: false }],
      },
      mSource,
    );
    expect(missing.join(" ")).toMatch(/Model M.*codex.*K1.*missing.*K2.*disabled/);
    expect(
      presetIssues(
        preset,
        { ...target, provider: { ...provider, instanceId: ProviderInstanceId.make("other") } },
        mSource,
      ).join(" "),
    ).toContain("instance codex");
    expect(presetIssues({ ...preset, effort: "ultra" }, target, mSource).join(" ")).toContain(
      "ultra",
    );
    expect(
      presetIssues(
        preset,
        { ...target, connected: false, provider: undefined, skills: [] },
        mSource,
      ),
    ).toEqual([expect.stringMatching(/Unable to verify/)]);
  });
  it("checks remote bases separately from local branches and fails closed on unverifiable permissions", async () => {
    const issues = await verifyPresetWorkspace(
      { ...preset, startFromOrigin: true },
      async (name) => name === "release",
      async () => null,
      mSource,
    );
    expect(issues.join(" ")).toMatch(/origin\/release.*Unable to verify/);
  });
  it("keeps a separate base branch for every repository and never substitutes another repository's branch", async () => {
    const roots = [
      {
        id: WorkspaceRootId.make("api"),
        alias: "api",
        sourcePath: "/work/api",
        defaultSelected: true,
        defaultBaseRef: "release",
      },
      {
        id: WorkspaceRootId.make("web"),
        alias: "web",
        sourcePath: "/work/web",
        defaultSelected: true,
        defaultBaseRef: "main",
      },
    ];
    const multi = capturePreset({
      ...source,
      newWorktreeBase: null,
      newWorktreeBranches: presetNewWorktreeBranches(roots, null),
    });
    expect(multi.branch).toBe("release");
    expect(
      presetWorktreeBranches(multi, roots).map(({ label, branch }) => [label, branch]),
    ).toEqual([
      ["api", "release"],
      ["web", "main"],
    ]);
    expect(presetBaseRefByRootId(multi, roots)).toEqual({ api: "release", web: "main" });
    const edited = withPresetRootBranch(multi, roots, presetRootKey("/work/web"), "develop");
    expect(presetWorktreeBranches(edited, roots).map((entry) => entry.branch)).toEqual([
      "release",
      "develop",
    ]);
    expect(presetBaseRefByRootId(edited, roots)).toEqual({ api: "release", web: "develop" });
    const applied = makeAppliedPreset(
      edited,
      "me",
      environmentId,
      target.projectId!,
      "session",
      { insertedSkills: [], skillSeparators: {} },
      presetSelection(edited, model),
    );
    expect(applied.branchesByRoot).toEqual(edited.branchesByRoot);
    const reviewed = capturePreset({
      ...source,
      newWorktreeBranches: presetNewWorktreeBranches(roots, edited.branch, applied),
    });
    expect(presetBaseRefByRootId(reviewed, roots)).toEqual({ api: "release", web: "develop" });
    expect(presetNewWorktreeBranches(roots, "main", applied)).toEqual(multi.branchesByRoot);

    const partial = {
      ...multi,
      branchesByRoot: {
        [presetRootKey("/work/api")]: "release",
        [presetRootKey("/work/web")]: "",
      },
    };
    expect(presetWorktreeBranches(partial, roots).map((entry) => entry.branch)).toEqual([
      "release",
      "",
    ]);
    expect(presetMissingBranch(partial, roots)).toBe(true);
    expect(presetBaseRefByRootId(partial, roots)).toBeUndefined();
    expect(presetIssues(partial, { ...target, roots }, mSource).join(" ")).toContain(
      "Enter a base branch for web.",
    );
    expect(
      presetIssues(
        edited,
        {
          ...target,
          roots,
          settings: { ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: true },
        },
        mSource,
      ).join(" "),
    ).toMatch(/release.*api.*develop.*web/);

    const seen: Array<readonly [string, string | undefined]> = [];
    const missing = await verifyPresetWorkspace(
      { ...edited, startFromOrigin: true },
      async (name, root) => {
        seen.push([name, root?.alias]);
        return root?.alias !== "web";
      },
      async () => [],
      mSource,
      roots,
    );
    expect(seen).toEqual(
      expect.arrayContaining([
        ["origin/release", "api"],
        ["origin/develop", "web"],
      ]),
    );
    expect(missing.join(" ")).toContain("origin/develop");
    expect(missing.join(" ")).toContain("web");
    expect(missing.join(" ")).not.toContain("api");
  });
});
