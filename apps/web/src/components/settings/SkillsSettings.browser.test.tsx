import {
  DEFAULT_CLIENT_SETTINGS,
  type DiscoveredSkill,
  type ManagedSkill,
  type SkillInspect,
  type SkillInspection,
  type SkillMutation,
  type SkillSnapshot,
  type SkillTarget,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AddSource, DiscoveredSkillRow, InstallDialog, SkillRow, Targets } from "./SkillsSettings";

import "../../index.css";

it("selects and clears all enabled physical locations and reflects partial selection", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const targets: SkillTarget[] = [
    { id: "claude", label: "Claude", directory: "/claude" },
    { id: "claude-alias", label: "Claude alias", directory: "/claude" },
    { id: "codex", label: "Codex", directory: "/codex" },
    { id: "unavailable", label: "Unavailable", directory: "/disabled", enabled: false },
  ];
  function Locations({ disabled = false, items = targets }) {
    const [selected, setSelected] = useState(["claude", "unavailable"]);
    return (
      <Targets targets={items} selected={selected} onChange={setSelected} disabled={disabled} />
    );
  }
  await using screen = await render(<Locations />);
  const all = screen.getByRole("checkbox", { name: "Select all locations" });
  const claude = screen.getByRole("checkbox", { name: "Claude, Claude alias" });
  const codex = screen.getByRole("checkbox", { name: "Codex", exact: true });
  await expect.element(all).toHaveAttribute("aria-checked", "mixed");
  await expect.element(screen.getByText("1 locations selected")).toBeVisible();
  await expect
    .element(screen.getByRole("checkbox", { name: "Unavailable" }))
    .not.toBeInTheDocument();

  await userEvent.click(all);
  await expect.element(all).toBeChecked();
  await expect.element(claude).toBeChecked();
  await expect.element(codex).toBeChecked();
  await expect.element(screen.getByText("2 locations selected")).toBeVisible();
  await userEvent.click(codex);
  await expect.element(all).toHaveAttribute("aria-checked", "mixed");
  await userEvent.click(all);
  await expect.element(all).toBeChecked();
  await userEvent.click(all);
  await expect.element(all).not.toBeChecked();
  await expect.element(claude).not.toBeChecked();
  await expect.element(codex).not.toBeChecked();
  await expect.element(screen.getByText("0 locations selected")).toBeVisible();

  await screen.rerender(<Locations disabled />);
  await expect.element(all).toBeDisabled();
  await screen.rerender(<Locations items={[]} />);
  await expect.element(all).toBeDisabled();
  await screen.rerender(
    <Locations items={targets.map((target) => ({ ...target, enabled: true }))} />,
  );
  await expect.element(screen.getByRole("checkbox", { name: "Unavailable" })).toBeChecked();
  await expect.element(all).toHaveAttribute("aria-checked", "mixed");
});

it("requires a new installer selection when Meituan is disabled during source editing", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const mutate = vi.fn<(input: SkillMutation) => Promise<boolean>>().mockResolvedValue(true);
  await using screen = await render(<AddSource mutate={mutate} disabled={false} meituanEnabled />);
  const name = screen.getByRole("textbox", { name: "New source label" });
  const installer = screen.getByRole("combobox", { name: "Installer type" });
  const submit = screen.getByRole("button", { name: "Add source" });
  await userEvent.fill(name, "Team source");
  await userEvent.click(installer);
  await userEvent.click(page.getByRole("option", { name: "Meituan mtskills" }));
  await expect.element(installer).toHaveTextContent("Meituan mtskills");
  await expect.element(submit).toBeEnabled();

  await screen.rerender(<AddSource mutate={mutate} disabled={false} meituanEnabled={false} />);
  await expect.element(submit).toBeDisabled();
  await expect.element(installer).toHaveTextContent("Choose source");
  await expect.element(name).toHaveValue("Team source");
  expect(mutate).not.toHaveBeenCalled();

  await screen.rerender(<AddSource mutate={mutate} disabled={false} meituanEnabled />);
  await expect.element(installer).toHaveTextContent("Meituan mtskills");
  await expect.element(submit).toBeEnabled();
  await screen.rerender(<AddSource mutate={mutate} disabled={false} meituanEnabled={false} />);
  await expect.element(submit).toBeDisabled();

  await userEvent.click(installer);
  await expect
    .element(page.getByRole("option", { name: "Meituan mtskills" }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByRole("option", { name: "Local directory" }));
  await userEvent.click(submit);
  expect(mutate).toHaveBeenCalledWith({
    type: "source.save",
    source: {
      id: expect.any(String),
      label: "Team source",
      kind: "local",
      enabled: true,
      executable: "",
      registry: "",
    },
  });
});

it("does not replace the selected install source when it is disabled on another client", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const data: SkillSnapshot = {
    sources: [
      {
        id: "local",
        label: "Local import",
        kind: "local",
        enabled: true,
        executable: "",
        registry: "",
      },
      {
        id: "meituan",
        label: "Meituan Skills",
        kind: "mtskills",
        enabled: true,
        executable: "mtskills",
        registry: "",
      },
    ],
    skills: [],
    customTargets: [],
    targets: [],
    operation: null,
    lastFailure: null,
    discovered: [],
  };
  const mutate = vi.fn<(input: SkillMutation) => Promise<boolean>>().mockResolvedValue(true);
  const onClose = vi.fn();
  await using screen = await render(
    <InstallDialog data={data} mutate={mutate} onClose={onClose} />,
  );
  const source = page.getByRole("combobox", { name: "Skill source" });
  const location = page.getByRole("textbox", { name: "Skill location" });
  const submit = page.getByRole("button", { name: "Save to library" });
  await userEvent.click(source);
  await userEvent.click(page.getByRole("option", { name: "Meituan Skills" }));
  await userEvent.fill(location, "team-skill");
  await expect.element(submit).toBeEnabled();

  await screen.rerender(
    <InstallDialog
      data={{
        ...data,
        sources: data.sources.map((source) =>
          source.kind === "mtskills" ? { ...source, enabled: false } : source,
        ),
      }}
      mutate={mutate}
      onClose={onClose}
    />,
  );
  await expect.element(submit).toBeDisabled();
  await expect.element(source).toHaveTextContent("Choose source");
  await expect.element(location).toHaveValue("team-skill");
  expect(mutate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await screen.rerender(<InstallDialog data={data} mutate={mutate} onClose={onClose} />);
  await expect.element(source).toHaveTextContent("Meituan Skills");
  await expect.element(submit).toBeEnabled();
});

it("selects all enabled usage locations by default when installing and hides mtskills Market ID unless locator is mt", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const data: SkillSnapshot = {
    sources: [
      {
        id: "meituan",
        label: "Meituan Skills",
        kind: "mtskills",
        enabled: true,
        executable: "mtskills",
        registry: "",
      },
    ],
    skills: [],
    customTargets: [],
    targets: [
      { id: "directory:shared", label: "Shared skills", directory: "/shared", enabled: true },
      { id: "claude", label: "Claude", directory: "/claude", enabled: true },
      { id: "antigravity", label: "Antigravity", directory: "/gemini", enabled: true },
      { id: "disabled", label: "Disabled", directory: "/disabled", enabled: false },
    ],
    operation: null,
    lastFailure: null,
    discovered: [],
  };
  const mutate = vi.fn<(input: SkillMutation) => Promise<boolean>>().mockResolvedValue(true);
  const onClose = vi.fn();
  await using _screen = await render(
    <InstallDialog data={data} mutate={mutate} onClose={onClose} />,
  );
  await expect.element(page.getByText("3 locations selected")).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Skill name" })).not.toBeInTheDocument();
  await userEvent.fill(page.getByRole("textbox", { name: "Skill location" }), "mtcurl");
  await expect.element(page.getByRole("textbox", { name: "Skill name" })).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Install" }));
  expect(mutate).toHaveBeenCalledWith({
    type: "install",
    sourceId: "meituan",
    locator: "mtcurl",
    skill: "",
    targetIds: ["directory:shared", "claude", "antigravity"],
    bindingScope: "all",
  });
});

it("parses pasted CLI install commands and respects the auto-sync toggle and edit draft", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const data: SkillSnapshot = {
    sources: [
      {
        id: "local",
        label: "Local import",
        kind: "local",
        enabled: true,
        executable: "",
        registry: "",
      },
      {
        id: "community",
        label: "Git / HTTP",
        kind: "skills",
        enabled: true,
        executable: "",
        registry: "https://registry.npmjs.org",
      },
      {
        id: "meituan",
        label: "Meituan Skills",
        kind: "mtskills",
        enabled: true,
        executable: "mtskills",
        registry: "",
      },
    ],
    skills: [],
    customTargets: [],
    targets: [
      { id: "directory:shared", label: "Shared skills", directory: "/shared", enabled: true },
      { id: "claude", label: "Claude", directory: "/claude", enabled: true },
    ],
    operation: null,
    lastFailure: null,
    discovered: [],
  };
  const mutate = vi.fn<(input: SkillMutation) => Promise<boolean>>().mockResolvedValue(true);
  const onClose = vi.fn();
  await using _screen = await render(
    <InstallDialog data={data} mutate={mutate} onClose={onClose} />,
  );

  await userEvent.fill(
    page.getByRole("textbox", { name: "Skill location" }),
    "npx skills add vercel-labs/agent-skills --skill web-design-guidelines -y",
  );
  await expect.element(page.getByText("Parsed install command automatically.")).toBeVisible();
  await expect
    .element(page.getByRole("textbox", { name: "Skill location" }))
    .toHaveValue("vercel-labs/agent-skills");
  await expect
    .element(page.getByRole("textbox", { name: "Skill name" }))
    .toHaveValue("web-design-guidelines");
  await userEvent.click(page.getByRole("button", { name: "Install" }));
  expect(mutate).toHaveBeenCalledWith({
    type: "install",
    sourceId: "community",
    locator: "vercel-labs/agent-skills",
    skill: "web-design-guidelines",
    targetIds: ["directory:shared", "claude"],
    bindingScope: "all",
  });

  mutate.mockClear();
  await using _second = await render(
    <InstallDialog
      data={data}
      mutate={mutate}
      onClose={onClose}
      initialDraft={{
        type: "install",
        sourceId: "meituan",
        locator: "mt",
        skill: "999",
        targetIds: ["claude"],
        bindingScope: "selected",
      }}
    />,
  );
  await expect.element(page.getByRole("textbox", { name: "Skill location" })).toHaveValue("mt");
  await expect.element(page.getByRole("textbox", { name: "Skill name" })).toHaveValue("999");
  await userEvent.click(page.getByRole("button", { name: "Install" }));
  expect(mutate).toHaveBeenCalledWith({
    type: "install",
    sourceId: "meituan",
    locator: "mt",
    skill: "999",
    targetIds: ["claude"],
    bindingScope: "selected",
  });

  // Character-by-character typing does not rewrite mid-keystroke and parses cleanly on submit.
  mutate.mockClear();
  await using _third = await render(
    <InstallDialog data={data} mutate={mutate} onClose={onClose} />,
  );
  const input = page.getByRole("textbox", { name: "Skill location" });
  await userEvent.type(input, "mtskills i mt --id 456");
  await expect.element(input).toHaveValue("mtskills i mt --id 456");
  await userEvent.click(page.getByRole("button", { name: "Install" }));
  expect(mutate).toHaveBeenCalledWith({
    type: "install",
    sourceId: "meituan",
    locator: "mt",
    skill: "456",
    targetIds: ["directory:shared", "claude"],
    bindingScope: "all",
  });
});

it("views single skill files inline and opens skill or usage locations in the file manager", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const open = vi
    .fn<(path: string, options?: { readonly reveal?: boolean }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const fileManager = {
    label: "Open in Finder",
    revealLabel: "Reveal in Finder",
    canReveal: true,
    open,
  };
  const inspect = vi
    .fn<(input: SkillInspect) => Promise<SkillInspection | null>>()
    .mockImplementation(async (input) => {
      if (input.type !== "view") return null;
      if (input.file === "references/guide.md") {
        return {
          name: "citadel",
          description: "Wiki helper",
          digest: "abcdef1234567890",
          candidateDigest: null,
          directory: "/Users/test/.t3/userdata/skills/working/citadel/v1",
          external: false,
          truncated: false,
          files: [
            { path: "SKILL.md", status: "unchanged", before: "", after: "" },
            {
              path: "references/guide.md",
              status: "unchanged",
              before: "",
              after: "# Reference content",
            },
          ],
        };
      }
      return {
        name: "citadel",
        description: "Wiki helper",
        digest: "abcdef1234567890",
        candidateDigest: null,
        directory: "/Users/test/.t3/userdata/skills/working/citadel/v1",
        external: false,
        truncated: false,
        files: [
          { path: "SKILL.md", status: "unchanged", before: "", after: "# Main SKILL.md" },
          { path: "references/guide.md", status: "unchanged", before: "", after: "" },
        ],
      };
    });
  const skill: ManagedSkill = {
    id: "citadel-id",
    name: "citadel",
    description: "Wiki helper",
    sourceId: "meituan",
    sourceLabel: "Meituan Skills",
    locator: "citadel",
    requestedSkill: "",
    versions: [{ digest: "abcdef1234567890", createdAt: "2026-12-07T00:00:00.000Z" }],
    activeDigest: "abcdef1234567890",
    availableDigest: null,
    bindings: [
      {
        id: "directory:shared",
        label: "Shared skills",
        directory: "/Users/test/.agents/skills",
        status: "linked",
      },
      {
        id: "claude",
        label: "Claude Code",
        directory: "/Users/test/.claude/skills",
        status: "missing",
      },
    ],
    backups: [
      {
        original: "/Users/test/.agents/skills/citadel",
        backup: "/Users/test/.t3/userdata/skills/backups/citadel-id/0",
      },
    ],
    policy: "automatic",
    status: "ready",
    failure: null,
    checkedAt: "2026-12-07T00:00:00.000Z",
  };
  const data: SkillSnapshot = {
    sources: [
      {
        id: "meituan",
        label: "Meituan Skills",
        kind: "mtskills",
        enabled: true,
        executable: "mtskills",
        registry: "",
      },
    ],
    skills: [skill],
    customTargets: [],
    targets: [],
    operation: null,
    lastFailure: null,
    discovered: [],
  };
  {
    await using rowScreen = await render(
      <SkillRow
        skill={skill}
        data={data}
        mutate={vi.fn().mockResolvedValue(true)}
        inspect={inspect}
        fileManager={fileManager}
        canManage
        selected={false}
        onSelect={vi.fn()}
      />,
    );
    await userEvent.click(rowScreen.getByRole("button", { name: "Details" }));
    await userEvent.click(rowScreen.getByRole("tab", { name: "Files" }));
    expect(inspect).toHaveBeenCalledWith({ type: "view", source: { id: "citadel-id" } });
    await expect.element(rowScreen.getByText("# Main SKILL.md")).toBeVisible();

    await userEvent.click(
      rowScreen.getByRole("button", {
        name: "Open in Finder: /Users/test/.t3/userdata/skills/working/citadel/v1",
      }),
    );
    expect(open).toHaveBeenCalledWith("/Users/test/.t3/userdata/skills/working/citadel/v1", {
      reveal: false,
    });

    await userEvent.click(rowScreen.getByRole("option", { name: "references/guide.md" }));
    expect(inspect).toHaveBeenCalledWith({
      type: "view",
      source: { id: "citadel-id" },
      file: "references/guide.md",
    });
    await expect.element(rowScreen.getByText("# Reference content")).toBeVisible();
    await userEvent.click(
      rowScreen.getByRole("button", {
        name: "Reveal in Finder: /Users/test/.t3/userdata/skills/working/citadel/v1/references/guide.md",
      }),
    );
    expect(open).toHaveBeenLastCalledWith(
      "/Users/test/.t3/userdata/skills/working/citadel/v1/references/guide.md",
      { reveal: true },
    );

    await userEvent.click(rowScreen.getByRole("tab", { name: "Usage locations" }));
    await userEvent.click(
      rowScreen.getByRole("button", {
        name: "Reveal in Finder: /Users/test/.agents/skills/citadel",
      }),
    );
    expect(open).toHaveBeenLastCalledWith("/Users/test/.agents/skills/citadel", { reveal: true });

    await userEvent.click(rowScreen.getByRole("button", { name: "More actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Open in Finder" }));
    expect(open).toHaveBeenLastCalledWith("/Users/test/.agents/skills/citadel");
  }

  open.mockClear();
  inspect.mockClear();
  const discovered: DiscoveredSkill = {
    name: "my-skill",
    description: "Discovered helper",
    provider: "Shared skills",
    path: "/Users/test/.agents/skills/my-skill/SKILL.md",
    external: false,
  };
  await using discoveredScreen = await render(
    <DiscoveredSkillRow
      skill={discovered}
      name="my-skill"
      inspect={inspect}
      fileManager={fileManager}
      canManage
      selected={false}
      onSelect={vi.fn()}
    />,
  );
  await userEvent.click(
    discoveredScreen.getByRole("button", {
      name: "Reveal in Finder: /Users/test/.agents/skills/my-skill/SKILL.md",
    }),
  );
  expect(open).toHaveBeenCalledWith("/Users/test/.agents/skills/my-skill/SKILL.md", {
    reveal: true,
  });

  await userEvent.click(discoveredScreen.getByRole("button", { name: "Details" }));
  expect(inspect).toHaveBeenCalledWith({
    type: "view",
    source: { path: "/Users/test/.agents/skills/my-skill/SKILL.md" },
  });
  await expect.element(discoveredScreen.getByText("# Main SKILL.md")).toBeVisible();
});
