import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SshPasswordField } from "./SshPasswordField";

function Harness() {
  const [target, setTarget] = useState<"A" | "B">("A");
  const [value, setValue] = useState("secret-password");
  return (
    <>
      <button type="button" onClick={() => setTarget("A")}>
        Target A
      </button>
      <button type="button" onClick={() => setTarget("B")}>
        Target B
      </button>
      <SshPasswordField
        value={value}
        onChange={setValue}
        disabled={false}
        resetKey={target}
        fieldLabel="Password"
        placeholder="Password input"
      />
    </>
  );
}

it("resets password visibility when switching A to B and back to A", async () => {
  await using _screen = await render(<Harness />);
  const input = page.getByPlaceholder("Password input");
  await expect.element(input).toHaveAttribute("type", "password");
  await userEvent.click(page.getByRole("button", { name: /password/i }));
  await expect.element(input).toHaveAttribute("type", "text");
  await userEvent.click(page.getByRole("button", { name: "Target B" }));
  await expect.element(input).toHaveAttribute("type", "password");
  await userEvent.click(page.getByRole("button", { name: "Target A" }));
  await expect.element(input).toHaveAttribute("type", "password");
});
