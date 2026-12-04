import { expect, it, vi } from "vite-plus/test";

import { setPrivacyModeEnabled } from "./privacy/privacyMode";
import { stubGlobal } from "../test/render";
import { presentDesktopNotification } from "./threadNotifications";

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  readonly close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

it("replaces a same-tag notification and never presents while privacy mode is on", () => {
  TestNotification.sent = [];
  using _notification = stubGlobal("Notification", TestNotification);
  using _privacy = {
    [Symbol.dispose]() {
      setPrivacyModeEnabled(false);
    },
  };

  const first = presentDesktopNotification("approval:env:1", "Approval needs attention", {
    body: "TOP SECRET APPROVAL",
  });
  expect(TestNotification.sent).toHaveLength(1);

  const second = presentDesktopNotification("approval:env:1", "Approval needs attention");
  expect(first?.close).toHaveBeenCalledOnce();
  expect(TestNotification.sent).toHaveLength(2);

  setPrivacyModeEnabled(true);
  expect(second?.close).toHaveBeenCalledOnce();

  expect(presentDesktopNotification("delivery:env:2", "Delivery needs attention")).toBeNull();
  expect(TestNotification.sent).toHaveLength(2);
});
