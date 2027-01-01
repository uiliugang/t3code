// oxlint-disable-next-line effecttsgo/node-builtin-import -- Playwright needs a loopback HTTP fixture with real redirects.
import * as NodeHttp from "node:http";
import type { BrowserTestRun } from "@t3tools/contracts";
import { chromium } from "playwright-core";
import { expect, it } from "vite-plus/test";
import { beginTestRecording } from "./BrowserTestRecorder.ts";
import { replayPage } from "./BrowserTestReplay.ts";
import { exportBrowserTest } from "@t3tools/shared/browserTest";

it("records only the selected page, masks credentials and checks the actual value after a real reload", async () => {
  let persistent = true;
  let submissions = 0;
  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/submit") submissions++;
    if (req.url === "/leave") {
      res.writeHead(302, { Location: "https://other.invalid/private" }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "X-Build-Id": persistent ? "H1" : "H2" });
    res.end(`<button id="theme" onclick="localStorage.setItem('theme','dark')">Dark</button>
 <select id="mode"><option value="light">Light</option><option value="dark">Dark</option></select>
 <input id="note" oninput="document.querySelector('#echo').textContent=this.value">
 <div id="echo"></div>
 <input id="pass" type="password"><button id="send" onclick="fetch('/submit')">Submit</button>
 <script>if(${persistent})document.querySelector("select").value=localStorage.getItem('theme')||'light'</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  const origin = "http://127.0.0.1:" + address.port;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(origin + "/?token=fake-credential");
    const recorder = await beginTestRecording(page);
    await page.click("#theme");
    await page.reload();
    await recorder.read("pick");
    await page.click("#send");
    expect((await recorder.read("poll")).recording?.picked).toContain("send");
    await recorder.read("resume");
    await recorder.read("pick");
    await page.click("#mode");
    const picked = (await recorder.read("poll")).recording?.picked;
    expect(picked).toContain("mode");
    await recorder.read("resume");
    await page.fill("#pass", "fake-credential");
    await recorder.stop();
    const capture = (await recorder.read("poll")).recording!;
    expect(JSON.stringify(capture)).not.toContain("fake-credential");
    expect(capture.steps.map((s) => s.kind)).toEqual(["click", "reload", "fill"]);
    expect(capture.steps.at(-1)?.value).toBe("{{SECRET}}");
    expect(submissions).toBe(0);
    const run: BrowserTestRun = {
      runId: "1",
      source: "manual",
      origin,
      actor: "human",
      started: 0,
      build: "",
      requested: "",
      attempt: 1,
      status: "queued",
      reason: "",
      completed: 0,
      page: "",
      parameters: {},
      test: {
        id: "t",
        name: "theme",
        version: 1,
        start: capture.start,
        parameters: [],
        timeout: 1,
        steps: [...capture.steps.slice(0, 2), { kind: "value", target: "#mode", value: "dark" }],
      },
    };
    expect(exportBrowserTest(run.test)).not.toContain("fake-credential");
    for (const keep of [true, false]) {
      persistent = keep;
      const step = await replayPage(browser, run, {});
      expect((await step()).status).toBe("running");
      for (const action of run.test.steps.slice(0, 2))
        expect((await step(action)).status).toBe("running");
      const result = await step(run.test.steps[2]);
      expect(result).toMatchObject(
        keep
          ? { status: "running", build: "H1" }
          : { status: "assertion", actual: "light", build: "H2" },
      );
    }
    const stale = await replayPage(browser, { ...run, requested: "H1" }, {});
    expect((await stale()).status).toBe("blocked");
    const redirected = await replayPage(browser, run, {});
    expect(
      (await redirected({ kind: "navigate", target: origin + "/leave", value: "" })).status,
    ).toBe("blocked");
    const secret = "fake-secret-value-456";
    const sensitive: BrowserTestRun = {
      ...run,
      runId: "2",
      test: {
        ...run.test,
        start: origin + "/reset/{{token}}",
        parameters: [
          { name: "token", kind: "secret", value: "" },
          { name: "pw", kind: "secret", value: "" },
        ],
        steps: [
          { kind: "fill", target: "#note", value: "{{pw}}" },
          { kind: "fill", target: "#pass", value: "{{pw}}" },
          { kind: "text", target: "#echo", value: "different" },
        ],
      },
    };
    const sensitiveStep = await replayPage(browser, sensitive, { token: secret, pw: secret });
    const opened = await sensitiveStep();
    expect(opened).toMatchObject({ status: "running", page: origin });
    expect(JSON.stringify(opened)).not.toContain(secret);
    expect((await sensitiveStep(sensitive.test.steps[0])).status).toBe("running");
    expect((await sensitiveStep(sensitive.test.steps[1])).status).toBe("running");
    const failed = await sensitiveStep(sensitive.test.steps[2]);
    expect(failed).toMatchObject({ status: "assertion", actual: "[redacted]", page: origin });
    expect(JSON.stringify(failed)).not.toContain(secret);
  } finally {
    await browser.close();
    server.close();
  }
});
