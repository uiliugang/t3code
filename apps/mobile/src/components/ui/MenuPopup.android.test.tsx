import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { MenuPopupItems } from "./MenuPopup.android";

vi.mock("./NativeThemeHost.android", () => ({ NativeThemeHost: null }));
vi.mock("./AppSymbol.android", () => ({
  isAppSymbolName: () => true,
  SymbolView: ({ name, tintColorClassName }: { name: string; tintColorClassName?: string }) => (
    <i data-icon={name} data-tint={tintColorClassName} />
  ),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, iconSize: 24, menuItemHeight: 48 }),
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 16 },
    fontFamilies: {},
    themeVariables: { "--color-border-subtle": "#333333" },
  }),
}));
vi.mock("react-native", () => ({ Pressable: ({ children }: { children: ReactNode }) => children }));
vi.mock("@expo/ui/jetpack-compose", () => {
  const Slot = ({ children }: { children: ReactNode }) => children;
  return {
    Box: Slot,
    Column: Slot,
    DropdownMenu: Slot,
    DropdownMenuItem: Object.assign(
      ({ children }: { children: ReactNode }) => <div data-row="item">{children}</div>,
      { LeadingIcon: Slot, TrailingIcon: Slot, Text: Slot },
    ),
    HorizontalDivider: () => <hr />,
    IconButton: ({
      children,
      modifiers,
    }: {
      children: ReactNode;
      modifiers?: ReadonlyArray<{ contentDescription?: string } | undefined>;
    }) => (
      <button
        type="button"
        data-quick="true"
        data-description={modifiers?.find((entry) => entry?.contentDescription)?.contentDescription}
      >
        {children}
      </button>
    ),
    RNHostView: Slot,
    Row: ({ children }: { children: ReactNode }) => <div data-strip="quick">{children}</div>,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  defaultMinSize: vi.fn(),
  padding: vi.fn(),
  semantics: (config: { contentDescription: string }) => config,
  size: vi.fn(),
  width: vi.fn(),
}));

it("renders a horizontal quick-action strip and single dividers between inline sections", () => {
  const html = renderToStaticMarkup(
    <MenuPopupItems
      menuWidth={250}
      parent={null}
      onPress={() => {}}
      onBack={() => {}}
      actions={[
        {
          id: "quick-actions",
          title: "",
          displayInline: true,
          preferredElementSize: "small",
          subactions: [
            { id: "pin", title: "Pin", image: "pin" },
            { id: "rename", title: "Rename", image: "pencil" },
            { id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } },
          ],
        },
        {
          id: "empty-section",
          title: "",
          displayInline: true,
          subactions: [{ id: "hidden", title: "Hidden", attributes: { hidden: true } }],
        },
        {
          id: "primary-actions",
          title: "",
          displayInline: true,
          subactions: [
            { id: "settle", title: "Settle", image: "checkmark" },
            {
              id: "snooze",
              title: "Snooze",
              image: "clock",
              subactions: [{ id: "1h", title: "1h" }],
            },
          ],
        },
        {
          id: "more",
          title: "More",
          image: "ellipsis.circle",
          subactions: [{ id: "copy-id", title: "Copy thread ID" }],
        },
      ]}
    />,
  );

  expect(html).toContain('data-strip="quick"');
  expect(html).toContain('data-description="Pin"');
  expect(html).toContain('data-description="Rename"');
  expect(html).toContain('data-description="Delete"');
  expect(html).toContain('data-icon="trash" data-tint="accent-danger-foreground"');
  expect(html.match(/<hr\/>/g)).toHaveLength(2);
  expect(html.match(/data-row="item"/g)).toHaveLength(3);
  expect(html).not.toContain("Hidden");
});
