import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  StyleSheet: { flatten: (style: unknown) => style ?? {} },
  View: (props: {
    readonly children?: ReactNode;
    readonly className?: string;
    readonly accessibilityElementsHidden?: boolean;
  }) => (
    <div
      className={props.className}
      data-accessibility-hidden={props.accessibilityElementsHidden === true ? "true" : undefined}
    >
      {props.children}
    </div>
  ),
}));

vi.mock("react-native-svg", () => ({
  __esModule: true,
  default: (props: {
    readonly children?: ReactNode;
    readonly width?: number;
    readonly height?: number;
    readonly viewBox?: string;
  }) => (
    <svg width={props.width} height={props.height} viewBox={props.viewBox}>
      {props.children}
    </svg>
  ),
  Circle: (props: {
    readonly stroke?: string;
    readonly strokeOpacity?: number;
    readonly strokeDasharray?: string;
    readonly strokeDashoffset?: number;
  }) => (
    <circle
      stroke={props.stroke}
      stroke-opacity={props.strokeOpacity}
      data-dasharray={props.strokeDasharray}
      data-dashoffset={props.strokeDashoffset}
    />
  ),
}));

vi.mock("uniwind", () => ({
  useResolveClassNames: (token: string) =>
    ({
      "text-foreground": { color: "#101010" },
      "text-danger-foreground": { color: "#ffffff" },
      "text-warning-foreground": { color: "#000000" },
      "text-primary": { color: "#3366ff" },
    })[token] ?? {},
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode; readonly className?: string }) => (
    <span className={props.className}>{props.children}</span>
  ),
}));

import {
  ProviderHeaderUsageBadge,
  formatProviderHeaderUsageAccessibility,
} from "./ProviderHeaderUsageBadge";

const quotaWindow = {
  id: "daily",
  kind: "other" as const,
  label: "Daily",
  labels: { "zh-CN": "日额度" },
  usedPercent: 68,
};

function render(node: ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(node));
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

function badgeContainer(container: HTMLElement) {
  return container.firstElementChild as HTMLElement;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ProviderHeaderUsageBadge", () => {
  it("renders nothing when no usage reading is known", () => {
    const { container, unmount } = render(<ProviderHeaderUsageBadge usage={{ remaining: null }} />);
    try {
      expect(container.innerHTML).toBe("");
    } finally {
      unmount();
    }
  });

  it("shows only the percentage for a native reading", () => {
    const { container, unmount } = render(<ProviderHeaderUsageBadge usage={{ remaining: 68 }} />);
    try {
      expect(container.textContent).toBe("68%");
      expect(badgeContainer(container).className).toContain("bg-grouped-card");
    } finally {
      unmount();
    }
  });

  it.each([
    [0, "bg-danger", "text-danger-foreground"],
    [10, "bg-danger", "text-danger-foreground"],
    [11, "bg-warning", "text-warning-foreground"],
    [30, "bg-warning", "text-warning-foreground"],
    [31, "bg-grouped-card", "text-foreground"],
    [68, "bg-grouped-card", "text-foreground"],
    [100, "bg-grouped-card", "text-foreground"],
  ])(
    "shows only %i%% with %s for a bound HTTP quota",
    (remaining, expectedClass, expectedTextClass) => {
      const { container, unmount } = render(
        <ProviderHeaderUsageBadge usage={{ remaining, quotaWindow }} />,
      );
      try {
        expect(badgeContainer(container).className).toContain(expectedClass);
        expect(container.querySelector("span")?.classList.contains(expectedTextClass)).toBe(true);
        expect(container.textContent).toBe(`${remaining}%`);
      } finally {
        unmount();
      }
    },
  );

  it("draws no progress arc at 0% but draws one once anything remains", () => {
    const empty = render(<ProviderHeaderUsageBadge usage={{ remaining: 0 }} />);
    try {
      expect(empty.container.querySelectorAll("circle[data-dasharray]")).toHaveLength(0);
    } finally {
      empty.unmount();
    }
    const partial = render(<ProviderHeaderUsageBadge usage={{ remaining: 68 }} />);
    try {
      const arc = partial.container.querySelector("circle[data-dasharray]");
      expect(arc).not.toBeNull();
      expect(arc?.getAttribute("stroke")).toBe("#3366ff");
    } finally {
      partial.unmount();
    }
  });

  it("hides itself from screen readers when a parent pressable announces the usage", () => {
    const { container, unmount } = render(
      <ProviderHeaderUsageBadge usage={{ remaining: 68 }} accessibilityHidden />,
    );
    try {
      expect(badgeContainer(container).getAttribute("data-accessibility-hidden")).toBe("true");
    } finally {
      unmount();
    }
  });
});

describe("formatProviderHeaderUsageAccessibility", () => {
  it("names the quota before the percentage when one supplied the reading", () => {
    expect(
      formatProviderHeaderUsageAccessibility({
        usage: { remaining: 32, quotaWindow },
        remainingText: "32% left",
        language: "zh-CN",
      }),
    ).toBe("日额度, 32% left");
  });

  it("announces only the percentage for a native allowance", () => {
    expect(
      formatProviderHeaderUsageAccessibility({
        usage: { remaining: 68 },
        remainingText: "68% left",
        language: "en",
      }),
    ).toBe("68% left");
  });
});
