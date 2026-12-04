import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { setPrivacyModeEnabled } from "../privacy/privacyMode";
import { RootRouteErrorView } from "./__root";

const SECRET_ERROR = "TOP SECRET ERROR in thread/private-thread";
const SECRET_PATH = "/private-project/private-thread";

function ThrowingRootView(): never {
  throw new Error(SECRET_ERROR);
}

// The root route's errorComponent renders outside RootRouteBranch, so a failing route must not
// be able to bypass the mask.
async function renderFailedRoot() {
  const router = createRouter({
    routeTree: createRootRoute({
      component: ThrowingRootView,
      errorComponent: RootRouteErrorView,
    }),
    history: createMemoryHistory({ initialEntries: [SECRET_PATH] }),
    disableGlobalCatchBoundary: true,
  });
  return render(<RouterProvider router={router} />, { router: false });
}

it("renders only the safe privacy view when a route errors while masked", async () => {
  using _privacy = {
    [Symbol.dispose]() {
      setPrivacyModeEnabled(false);
    },
  };
  setPrivacyModeEnabled(true);

  await using screen = await renderFailedRoot();

  await expect.element(screen.getByText("Privacy mode")).toBeVisible();
  await expect.element(screen.getByText("No sessions are available.")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Exit privacy mode" }).first())
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("TOP SECRET");
  expect(screen.container.textContent).not.toContain(SECRET_PATH);
});

it("still reports the error when privacy mode is off", async () => {
  await using screen = await renderFailedRoot();

  await expect.element(screen.getByText("Something went wrong.")).toBeVisible();
  expect(screen.container.textContent).toContain(SECRET_ERROR);
  expect(screen.container.textContent).toContain(SECRET_PATH);
});
