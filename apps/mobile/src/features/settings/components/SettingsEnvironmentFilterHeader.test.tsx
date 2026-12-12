import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { MenuPopupItems } from "../../../components/ui/MenuPopup.android";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../../components/ui/menuActionItems";
import { useSettingsEnvironmentMenu } from "./SettingsEnvironmentFilterHeader";

const scope = vi.hoisted(() => ({
  selectedIds: null as ReadonlySet<string> | null,
  selectedProjectKey: null as string | null,
  selectAll: vi.fn(),
  selectProject: vi.fn(),
  toggleEnvironment: vi.fn(),
}));
const sharedName = "A deliberately long environment and repository name";

vi.mock("../settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    ...scope,
    availableTargets: [
      { environmentId: "local", label: "Mac", serverConfig: null },
      {
        environmentId: "remote",
        label: sharedName,
        serverConfig: null,
        displayUrl: "https://remote",
      },
      { environmentId: "test", label: "Test", serverConfig: null },
    ],
    selectableProjectGroups: [
      { key: "active", label: "Repository", archived: false },
      { key: "archived", label: sharedName, archived: true },
    ],
  }),
}));
vi.mock("../../../components/EnvironmentMachineSymbol", () => ({
  ENVIRONMENT_MACHINE_SYMBOLS: { server: "server.rack" },
}));
vi.mock("../../../components/ui/NativeThemeHost.android", () => ({ NativeThemeHost: null }));
vi.mock("../../../components/ui/AppSymbol.android", () => ({
  isAppSymbolName: () => true,
  SymbolView: ({ name }: { name: string }) => <i>{name}</i>,
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, iconSize: 24, menuItemHeight: 48 }),
}));
vi.mock("../appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 16 },
    fontFamilies: {},
    themeVariables: {},
  }),
}));
vi.mock("react-native", () => ({ Pressable: ({ children }: { children: ReactNode }) => children }));
vi.mock("@expo/ui/jetpack-compose", () => {
  const Slot = ({ children }: { children: ReactNode }) => children;
  return {
    Box: () => <i data-check-slot="empty" />,
    Column: Slot,
    HorizontalDivider: () => <hr />,
    IconButton: ({ children }: { children: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    RNHostView: Slot,
    Row: Slot,
    DropdownMenu: Slot,
    DropdownMenuItem: Object.assign(
      ({
        children,
        modifiers,
      }: {
        children: ReactNode;
        modifiers: ReadonlyArray<{ contentDescription: string } | undefined>;
      }) => (
        <button type="button" data-description={modifiers.at(-1)?.contentDescription}>
          {children}
        </button>
      ),
      { LeadingIcon: Slot, TrailingIcon: Slot, Text: Slot },
    ),
    Text: ({ children, maxLines }: { children: ReactNode; maxLines?: number }) => (
      <span data-lines={maxLines}>{children}</span>
    ),
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  defaultMinSize: vi.fn(),
  padding: vi.fn(),
  semantics: (config: { contentDescription: string }) => config,
  size: vi.fn(),
  width: vi.fn(),
}));

function renderScope() {
  let menu: ReturnType<typeof useSettingsEnvironmentMenu> | undefined;
  function Probe() {
    menu = useSettingsEnvironmentMenu();
    return (
      <MenuPopupItems
        menuWidth={250}
        actions={menuActionsFromAppBarItems(menu.items)}
        title={menu.title}
        parent={null}
        onPress={() => {}}
        onBack={() => {}}
      />
    );
  }
  const html = renderToStaticMarkup(<Probe />);
  return { html, menu: menu! };
}

it("shows both settings groups at the same level with compact option rows", () => {
  scope.selectedIds = null;
  scope.selectedProjectKey = null;
  const { html } = renderScope();
  expect(html).toMatch(
    /Settings scope.*<span>Environments<\/span><button.*<span>Projects<\/span><button/,
  );
  expect(html.match(/<button/g)).toHaveLength(7);
  expect(html.match(new RegExp(`<span data-lines="1">${sharedName}</span>`, "g"))).toHaveLength(2);
  expect(html).toContain('<span data-lines="1">Archived</span>');
  expect(html).toContain('<span data-lines="1">https://remote</span>');
  expect(html).toContain(`data-description="${sharedName}, https://remote, selected"`);
  expect(html.match(/data-check-slot="empty"/g)).toHaveLength(2);
  expect(html).not.toContain("chevron.right");
});

it("projects are a single selection while the environment choices retain their own marks", () => {
  scope.selectedIds = new Set(["local", "remote"]);
  scope.selectedProjectKey = "archived";
  const { html, menu } = renderScope();
  expect(html).toContain(`data-description="${sharedName}, Archived, selected"`);
  const selected = menuActionsFromAppBarItems(menu.items).map((group) =>
    group.subactions?.filter((action) => action.state === "on").map((action) => action.id),
  );
  expect(selected).toEqual([["environment:local", "environment:remote"], ["project:archived"]]);
  findAppBarMenuItem(menu.items, "environment:remote")?.onPress();
  findAppBarMenuItem(menu.items, "project:archived")?.onPress();
  findAppBarMenuItem(menu.items, "all")?.onPress();
  findAppBarMenuItem(menu.items, "project:all")?.onPress();
  expect(scope.toggleEnvironment).toHaveBeenCalledWith("remote");
  expect(scope.selectProject.mock.calls).toEqual([["archived"], [null]]);
  expect(scope.selectAll).toHaveBeenCalledOnce();
});
