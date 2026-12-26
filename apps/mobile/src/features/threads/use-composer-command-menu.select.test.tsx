import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({ uiLanguage: "en" })) };
});
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerContextImportsAtom: Atom.make({}).pipe(Atom.keepAlive),
    setComposerContextImporting: vi.fn(),
    getComposerDraftSnapshot: vi.fn(),
    setComposerDraftContext: vi.fn(),
    useComposerDraftSelection: () => null,
  };
});
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { readFile: vi.fn() } }));
vi.mock("../../state/skills", () => ({
  skillAtoms: {
    readPackageFile: {
      label: "read-package-file",
      run: vi.fn(),
    },
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: { label: "refresh-providers", run: () => Effect.succeed({ providers: [] }) },
  },
}));

import { useComposerCommandMenu } from "./use-composer-command-menu";
import { EnvironmentId, SkillId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { projectEnvironment } from "../../state/projects";
import { skillAtoms } from "../../state/skills";
import {
  getComposerDraftSnapshot,
  composerContextImportsAtom,
  setComposerContextImporting,
} from "../../state/use-composer-drafts";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

it.each([":", "$", ":range", ":timeout"])(
  "%s selects a skill without replacing a later selection",
  async (variant) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const prefix = variant === "$" ? "$" : ":";
    const draftMessage = `Please check ${prefix}verify`;
    const importFinished = Promise.withResolvers<void>();
    appAtomRegistry.set(composerContextImportsAtom, {});
    vi.mocked(setComposerContextImporting).mockImplementation((key, pending) => {
      appAtomRegistry.set(composerContextImportsAtom, pending ? { [key]: true } : {});
      if (!pending) importFinished.resolve();
    });
    vi.mocked(serverEnvironment.providersValueAtom).mockReturnValue(Atom.make(null));
    vi.mocked(getComposerDraftSnapshot).mockReturnValue({ text: draftMessage, attachments: [] });
    const file = Promise.withResolvers<void>();
    vi.mocked(projectEnvironment.readFile).mockReturnValue(
      Atom.make(
        Effect.promise(() => file.promise).pipe(
          Effect.as({
            relativePath: "/skills/verify/SKILL.md",
            contents: "---\nname: verify\n---\nRun checks.",
            truncated: false,
            byteLength: 43,
          }),
        ),
      ),
    );
    const onChangeDraftMessage = vi.fn();
    let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
    function Probe() {
      menu = useComposerCommandMenu({
        draftMessage,
        ownerKey: "draft",
        environmentId: EnvironmentId.make("env"),
        projectCwd: "/project",
        hasThread: true,
        hasCompactableConversation: false,
        selectedProviderStatus: {
          instanceId: "codex",
          driver: "codex",
          slashCommands: [],
          skills: [{ name: "verify", path: "/skills/verify/SKILL.md", enabled: true }],
        } as unknown as NonNullable<
          Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
        >,
        onChangeDraftMessage,
        onOpenModelPicker: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    const skill = menu?.items.find((item) => item.id === "skill:verify");
    if (!skill) throw new Error("Expected verify in the skill picker");
    if (variant === ":timeout") vi.useFakeTimers();
    await act(async () => menu?.onSelect(skill));
    expect(appAtomRegistry.get(composerContextImportsAtom).draft === true).toBe(prefix === ":");
    if (variant === ":range") {
      await act(async () => menu?.onSelectionChange({ start: 0, end: draftMessage.length }));
    }
    if (variant === ":timeout") {
      try {
        await act(async () => vi.advanceTimersByTimeAsync(15_000));
      } finally {
        vi.useRealTimers();
      }
      expect(appAtomRegistry.get(composerContextImportsAtom).draft).not.toBe(true);
    } else {
      await act(async () => {
        file.resolve();
        if (prefix === ":") await importFinished.promise;
      });
      expect(appAtomRegistry.get(composerContextImportsAtom).draft).not.toBe(true);
    }
    if (variant === ":range" || variant === ":timeout")
      expect(onChangeDraftMessage).not.toHaveBeenCalled();
    else {
      expect(onChangeDraftMessage).toHaveBeenCalledWith(
        prefix === ":" ? "Please check Run checks.\n" : "Please check $verify ",
      );
    }
    act(() => root.unmount());
  },
);

it("follows the selected command across edits only while it remains eligible", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  const onFreshSession = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ text = "fix this /mod" }: { text?: string }) {
    menu = useComposerCommandMenu({
      draftMessage: text,
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
      onFreshSession,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!menu || !model) throw new Error("Expected /model in the slash menu");
  const { onSelect } = menu;
  await act(async () => onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  await act(async () => onSelect(model, { text: "fix this /mod /clear", start: 20, end: 20 }));
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("fix this  /clear");
  await act(async () => onSelect(model, { text: "please fix this /mod", start: 0, end: 0 }));
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("please fix this ");
  await act(async () => onSelect(model, { text: "fix this /clear", start: 15, end: 15 }));
  await act(async () =>
    onSelect(model, { text: "fix this /mod fix this /mod", start: 14, end: 14 }),
  );
  expect(onOpenModelPicker).toHaveBeenCalledTimes(3);
  expect(onChangeDraftMessage).toHaveBeenCalledTimes(3);
  await act(async () => root.render(<Probe key="clear" text="/cl" />));
  const clear = menu.items.find((item) => item.id === "cmd:clear");
  if (!clear) throw new Error("Expected /clear in the slash menu");
  await act(async () => menu?.onSelect(clear, { text: "hello /cl", start: 9, end: 9 }));
  expect(onFreshSession).not.toHaveBeenCalled();
  expect(onChangeDraftMessage).toHaveBeenCalledTimes(3);
  act(() => root.unmount());
});

it.each([
  ["an image", { attachments: [{ id: "image-1" }] }],
  ["context", { context: { version: 1, records: [] } }],
])("/fork from the menu leaves a draft with %s alone, as sending /fork does", async (_, extra) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({
    text: "/fork",
    attachments: [],
    ...extra,
  } as unknown as ReturnType<typeof getComposerDraftSnapshot>);
  let consumed: boolean | undefined;
  const onForkLatest = vi.fn(async (consumeCommand: () => boolean) => {
    consumed = consumeCommand();
  });
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "/fork",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
      onForkLatest,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const fork = menu?.items.find((item) => item.id === "cmd:fork");
  if (!fork) throw new Error("Expected /fork in the slash menu");
  await act(async () => menu?.onSelect(fork));
  expect(consumed).toBe(false);
  act(() => root.unmount());
});

it("M1 & M3: supports Claude t3:<name> aliases, filters disabled managed slash commands, and expands :name managed skills via skills.readPackageFile without projectCwd", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const envId = EnvironmentId.make("env-mobile");
  const dcimSkillId = SkillId.make("sk-dcim");
  const blockedSkillId = SkillId.make("sk-blocked");
  const effectiveSkills = [
    {
      name: "t3:dcim",
      aliases: ["dcim"],
      description: "Rack triage",
      path: "managed://sk-dcim/dig-1/SKILL.md",
      scope: "personal",
      enabled: true,
      managedSkillId: dcimSkillId,
      managedDigest: "dig-1",
      managedOrigin: "managed" as const,
      managedDeliveryMode: "native-projection" as const,
    },
    {
      name: "t3:stale-export",
      aliases: ["stale-export"],
      description: "Disabled managed skill",
      path: "managed://sk-blocked/dig-2/SKILL.md",
      scope: "personal",
      enabled: false,
      managedSkillId: blockedSkillId,
      managedDigest: "dig-2",
      managedOrigin: "managed" as const,
      managedDeliveryMode: "native-projection" as const,
    },
  ];
  const claudeProvider = {
    instanceId: "claude-1",
    driver: "claudeAgent",
    slashCommands: [
      { name: "t3:dcim" },
      { name: "dcim" },
      { name: "t3:stale-export" },
      { name: "stale-export" },
      { name: "compact" },
    ],
    skills: [],
  } as unknown as NonNullable<
    Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
  >;

  vi.mocked(serverEnvironment.providersValueAtom).mockReturnValue(Atom.make(null));
  vi.mocked(projectEnvironment.readFile).mockClear();
  const readPackageRun = vi.mocked(skillAtoms.readPackageFile.run);
  readPackageRun.mockReset();
  readPackageRun.mockReturnValue(
    Effect.succeed({
      skillId: dcimSkillId,
      digest: "dig-1",
      file: "SKILL.md",
      directory: "/state/skills/versions/sk-dcim/dig-1",
      text: "---\nname: dcim\n---\nCheck rack alarms first.\n",
      truncated: false,
      files: ["SKILL.md"],
    }) as unknown as ReturnType<typeof skillAtoms.readPackageFile.run>,
  );

  const importFinished = Promise.withResolvers<void>();
  appAtomRegistry.set(composerContextImportsAtom, {});
  vi.mocked(setComposerContextImporting).mockImplementation((key, pending) => {
    appAtomRegistry.set(composerContextImportsAtom, pending ? { [key]: true } : {});
    if (!pending) importFinished.resolve();
  });

  const onChangeDraftMessage = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ text }: { readonly text: string }) {
    menu = useComposerCommandMenu({
      draftMessage: text,
      ownerKey: "scratch-draft",
      environmentId: envId,
      projectCwd: null,
      hasThread: true,
      hasCompactableConversation: true,
      selectedProviderStatus: claudeProvider,
      skills: effectiveSkills,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));

  // 1. Slash menu hides enabled aliases AND disabled managed export commands while keeping /compact and /skill:t3:dcim.
  await act(async () => root.render(<Probe text="/" />));
  const slashCommandIds = (menu?.items ?? []).map((item) => item.id);
  expect(slashCommandIds).toContain("pcmd:compact");
  expect(slashCommandIds).toContain("skill:t3:dcim");
  expect(slashCommandIds).not.toContain("pcmd:t3:dcim");
  expect(slashCommandIds).not.toContain("pcmd:dcim");
  expect(slashCommandIds).not.toContain("pcmd:t3:stale-export");
  expect(slashCommandIds).not.toContain("pcmd:stale-export");
  expect(slashCommandIds).not.toContain("skill:t3:stale-export");

  // 2. Typing `$dcim` matches `t3:dcim` via alias and inserts `$t3:dcim `.
  await act(async () => root.render(<Probe key="dollar" text="Run $dcim" />));
  const dollarItem = menu?.items.find((item) => item.id === "skill:t3:dcim");
  expect(dollarItem).toBeDefined();
  await act(async () => menu?.onSelect(dollarItem!));
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("Run $t3:dcim ");

  // 3. Typing `:dcim` with projectCwd = null expands via skills.readPackageFile (never projectEnvironment.readFile).
  const colonText = "Run :dcim";
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({ text: colonText, attachments: [] });
  await act(async () => root.render(<Probe key="colon" text={colonText} />));
  const colonItem = menu?.items.find((item) => item.id === "skill:t3:dcim");
  expect(colonItem).toBeDefined();
  await act(async () => {
    menu?.onSelect(colonItem!);
    await importFinished.promise;
  });

  expect(readPackageRun).toHaveBeenCalledWith(appAtomRegistry, {
    environmentId: envId,
    input: {
      skillId: dcimSkillId,
      digest: "dig-1",
      file: "SKILL.md",
    },
  });
  expect(projectEnvironment.readFile).not.toHaveBeenCalled();
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("Run Check rack alarms first.\n");

  act(() => root.unmount());
});
