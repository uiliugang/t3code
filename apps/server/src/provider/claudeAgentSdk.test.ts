import { assert, it } from "vite-plus/test";

import { makeClaudeAgentSdkLoader } from "./claudeAgentSdk.ts";

const sdk = { query: () => undefined } as never;

it("shares one import across concurrent callers", async () => {
  let imports = 0;
  const load = makeClaudeAgentSdkLoader(async () => {
    imports += 1;
    return sdk;
  });

  const [first, second] = await Promise.all([load(), load()]);

  assert.equal(imports, 1);
  assert.equal(first, sdk);
  assert.equal(second, sdk);
});

it("retries after a failed import instead of caching the rejection", async () => {
  let imports = 0;
  const load = makeClaudeAgentSdkLoader(async () => {
    imports += 1;
    if (imports === 1) throw new Error("sdk unavailable");
    return sdk;
  });

  let rejected = false;
  try {
    await load();
  } catch (error) {
    rejected = error instanceof Error && /sdk unavailable/.test(error.message);
  }
  assert.isTrue(rejected);
  assert.equal(await load(), sdk);
  assert.equal(imports, 2);
});
