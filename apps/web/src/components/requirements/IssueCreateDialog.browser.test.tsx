import "~/index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { IssueCreateDialog } from "./IssueCreateDialog";

const state = vi.hoisted(() => ({
  create: vi.fn(),
  generateDraft: vi.fn(),
  generateDraftCommand: {
    permissionAtom: () => Atom.make(true),
  },
  metadata: vi.fn(),
  people: vi.fn(),
  sources: [
    { provider: "github", host: "forge.example.test", scope: "team/repo" },
    { provider: "github", host: "forge.example.test:8443", scope: "team/repo" },
  ] as ReadonlyArray<{ provider: "github" | "meituan"; host: string; scope: string }>,
  metadataResult: undefined as
    | {
        subtypes: ReadonlyArray<{ value: string; label: string }>;
        fields: ReadonlyArray<{
          variable: string;
          label: string;
          required: boolean;
          type: string;
          multiple: boolean;
          options: ReadonlyArray<{ value: string; label: string }>;
        }>;
      }
    | undefined,
  meituanMis: "",
}));
const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((_envId: unknown, selector: (settings: unknown) => unknown) =>
    selector({
      meituanIntegrationEnabled: true,
      meituanRequirementsEnabled: true,
      meituanSourceControlEnabled: true,
      sourceControlHosts: {
        meituan: state.meituanMis ? { mis: state.meituanMis } : {},
      },
    })) as never,
}));
vi.mock(import("../../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return {
    useUiLanguage: () => "en",
    useUiTranslation: () => translateUi.bind(null, "en"),
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((data: unknown) => ({ data })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === state.generateDraftCommand ? state.generateDraft : state.create) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => Atom.make({ workItemDraftGeneration: true })) as never,
      generateWorkItemDraft: state.generateDraftCommand as never,
    },
  };
});
vi.mock(import("../../state/sourceControl"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    sourceControlEnvironment: {
      ...actual.sourceControlEnvironment,
      issueSources: (() => [{ projectId, sources: state.sources }]) as never,
      issueMetadata: ((input: unknown) => {
        state.metadata(input);
        return state.metadataResult ?? null;
      }) as never,
      issuePeople: ((input: unknown) => {
        state.people(input);
        return null;
      }) as never,
      createIssue: { permissionAtom: () => Atom.make(true) } as never,
    },
  };
});
vi.mock(import("./DraftFillButton"), () => ({ DraftFillButton: () => <></> }));

function resetState() {
  state.create.mockReset();
  state.generateDraft.mockReset();
  state.metadata.mockReset();
  state.people.mockReset();
  state.metadataResult = undefined;
  state.meituanMis = "";
  state.sources = [
    { provider: "github", host: "forge.example.test", scope: "team/repo" },
    { provider: "github", host: "forge.example.test:8443", scope: "team/repo" },
  ];
}

it("uses the selected GitHub authority for requests and the newly created issue", async () => {
  resetState();
  const created = vi.fn();
  const issue = { id: "7", url: "https://forge.example.test:8443/team/repo/issues/7" };
  state.create.mockResolvedValue({ _tag: "Success", value: issue });
  await using screen = await render(
    <IssueCreateDialog
      environmentId={environmentId}
      provider="github"
      projects={[{ id: projectId, title: "Example" }]}
      close={vi.fn()}
      created={created}
    />,
  );
  await userEvent.click(screen.getByRole("combobox", { name: "GitHub repository" }));
  await userEvent.click(screen.getByRole("option", { name: "forge.example.test:8443/team/repo" }));
  await userEvent.fill(screen.getByRole("textbox", { name: /Title/ }), "Separate instances");
  await userEvent.click(screen.getByRole("button", { name: "Create issue" }));
  const selected = {
    environmentId,
    input: expect.objectContaining({ projectId, ...state.sources[1] }),
  };
  expect(state.metadata).toHaveBeenLastCalledWith(selected);
  expect(state.people).toHaveBeenLastCalledWith(selected);
  expect(state.create).toHaveBeenCalledWith(selected);
  expect(created).toHaveBeenCalledWith(issue, selected.input);
});

it("auto-fills from a thread and applies Meituan defaults on submit", async () => {
  resetState();
  state.meituanMis = "zhangsan";
  state.sources = [{ provider: "meituan", host: "mep.sankuai.com", scope: "space-1" }];
  state.metadataResult = {
    subtypes: [{ value: "PRODUCT_REQ", label: "Product Requirement" }],
    fields: [
      {
        variable: "customField13642",
        label: "Expected dev end",
        required: false,
        type: "date",
        multiple: false,
        options: [],
      },
    ],
  };
  state.generateDraft.mockResolvedValue({
    _tag: "Success",
    value: {
      title: "Auto-filled title",
      description: "Generated from conversation",
      constraints: ["Works for all providers"],
      acceptanceCriteria: ["Links automatically"],
    },
  });
  const issue = {
    id: "99",
    url: "https://mep.sankuai.com/ones/space-1/99",
    title: "Auto-filled title",
  };
  state.create.mockResolvedValue({ _tag: "Success", value: issue });
  const created = vi.fn();
  await using screen = await render(
    <IssueCreateDialog
      environmentId={environmentId}
      provider="meituan"
      projects={[{ id: projectId, title: "Example" }]}
      initialProjectId={projectId}
      threadId={threadId}
      autoFillFromThread
      lockProject
      close={vi.fn()}
      created={created}
    />,
  );
  await expect
    .element(screen.getByRole("textbox", { name: /Title/ }))
    .toHaveValue("Auto-filled title");
  expect(state.generateDraft).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, threadId },
  });
  await userEvent.click(screen.getByRole("button", { name: "Create issue" }));
  expect(state.create).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({
      projectId,
      provider: "meituan",
      scope: "space-1",
      subtype: "PRODUCT_REQ",
      title: "Auto-filled title",
      assignees: ["zhangsan"],
    }),
  });
  expect(created).toHaveBeenCalledWith(
    issue,
    expect.objectContaining({ projectId, provider: "meituan", scope: "space-1" }),
  );
});

it("keeps the form editable and does not clobber manual input while auto-fill is pending", async () => {
  resetState();
  state.sources = [{ provider: "meituan", host: "mep.sankuai.com", scope: "space-1" }];
  let resolveDraft!: (value: unknown) => void;
  state.generateDraft.mockReturnValue(
    new Promise((resolve) => {
      resolveDraft = resolve;
    }),
  );
  const created = vi.fn();
  const close = vi.fn();
  await using screen = await render(
    <IssueCreateDialog
      environmentId={environmentId}
      provider="meituan"
      projects={[{ id: projectId, title: "Example" }]}
      initialProjectId={projectId}
      threadId={threadId}
      autoFillFromThread
      lockProject
      close={close}
      created={created}
    />,
  );
  const title = screen.getByRole("textbox", { name: /Title/ });
  await expect.element(title).not.toBeDisabled();
  await userEvent.fill(title, "Manual title");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveDraft({
      _tag: "Success",
      value: {
        title: "Auto-filled title",
        description: "Generated from conversation",
        constraints: [],
        acceptanceCriteria: [],
      },
    });
    await Promise.resolve();
  });
  await expect.element(title).toHaveValue("Manual title");
});
