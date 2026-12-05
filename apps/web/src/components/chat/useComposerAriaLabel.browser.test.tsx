import "~/index.css";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerPromptEditorTiptap as ComposerPromptEditor } from "../ComposerPromptEditorTiptap";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { useComposerAriaLabel } from "./useComposerAriaLabel";

vi.mock(import("../../state/server"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await importOriginal()),
    primaryServerKeybindingsAtom: Atom.make(compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS)),
  };
});

function Harness({ title, draft }: { readonly title: string; readonly draft: string }) {
  const ariaLabel = useComposerAriaLabel({ title });
  const [prompt, setPrompt] = useState({ value: draft, cursor: draft.length });
  const editorRef = createRef<ComposerPromptEditorHandle>();
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={false}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      ariaLabel={ariaLabel}
      literalText
      onChange={(nextValue, nextCursor) => setPrompt({ value: nextValue, cursor: nextCursor })}
      onPaste={() => {}}
    />
  );
}

it("keeps the real thread title out of the composer label and leaves the draft intact", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(
    <Harness title="SENTINEL THREAD TITLE" draft="SENTINEL DRAFT TEXT" />,
  );

  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveAttribute("aria-label", "Message");
  expect(editor.element().getAttribute("aria-label")).not.toContain("SENTINEL THREAD TITLE");
  await expect.element(editor).toHaveTextContent("SENTINEL DRAFT TEXT");
});

it("names the thread in the composer label when privacy mode is off", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(false);
  await using screen = await render(<Harness title="Release notes" draft="Draft text" />);

  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveAttribute("aria-label", "Message Release notes");
});
