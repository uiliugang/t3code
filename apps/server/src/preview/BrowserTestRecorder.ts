import { BrowserTestStep, type BrowserTestResult } from "@t3tools/contracts";
import { recordedAddress, sensitiveField, sensitiveValue } from "@t3tools/shared/browserTest";
import * as Schema from "effect/Schema";
import type { Page } from "playwright-core";

// Registered only in a named isolated world. Page scripts cannot call the binding or change pick mode.
const listener = String.raw`
(() => {
  if (top !== self || globalThis.recorder) return;
  const controller = new AbortController();
  const state = globalThis.recorder = { controller, pick:false, sensitive:false };
  const emit = (kind,target="",value="") => reportTestStep(JSON.stringify({kind,target,value}));
  const selector = element => {
    for (const attr of ["data-testid","id","name","aria-label","placeholder"]) {
      const value = element.getAttribute(attr);
      if (!value || value.length > 120 || /[A-Za-z0-9_-]{40,}/.test(value)) continue;
      const css = element.localName+"["+attr+'="'+CSS.escape(value)+'"]';
      if (document.querySelectorAll(css).length===1) return css;
    }
    if (element instanceof HTMLButtonElement && element.innerText.trim().length && element.innerText.trim().length<80 && !/[A-Za-z0-9_-]{30,}/.test(element.innerText)) {
      return "button:text-is("+JSON.stringify(element.innerText.trim())+")";
    }
    if (document.querySelectorAll(element.localName).length === 1) return element.localName;
    return "";
  };
  const handle = event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const element = event.target.closest("button,a,input,select,textarea,[role=button]") || event.target;
    if (state.pick) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type==="click") emit("pick", selector(element));
      return;
    }
    if (event.type==="click") {
      if (element instanceof HTMLSelectElement) return;
      if (element instanceof HTMLAnchorElement && element.target==="_blank") return emit("unsupported");
      emit("click", selector(element), element instanceof HTMLAnchorElement ? element.origin+element.pathname : "");
    }
    if (event.type!=="input") return;
    if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement)) return emit("unsupported");
    if (["radio","checkbox"].includes(element.type)) return;
    if (element.type==="file") return emit("unsupported");
    const secret=state.sensitive || element.type==="password" || /password|token|key|secret|one-time-code|密码|令牌/i.test([element.name,element.id,element.autocomplete,element.placeholder,element.getAttribute("aria-label")].join(" "));
    emit(element instanceof HTMLSelectElement?"select":"fill",selector(element),secret?"{{SECRET}}":element.value);
  };
  for (const type of ["pointerdown","mousedown","pointerup","mouseup","click","input"])
    addEventListener(type,handle,{capture:true,signal:controller.signal});
})();`;

const isStep = Schema.is(BrowserTestStep);
export async function beginTestRecording(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const worldName = "t3-browser-test";
  const steps: BrowserTestStep[] = [];
  const start = recordedAddress(page.url());
  let warning =
    page.url() === start
      ? undefined
      : "Query, fragment or credentials omitted. Review the address.";
  let last = start;
  let followed: BrowserTestStep | undefined;
  let picked: string | undefined;
  let sensitive = false;
  let picking = false;
  let stopped = false;
  const update = async (expression: string) => {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName,
    });
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      contextId: executionContextId,
    });
    if (result.exceptionDetails) throw new Error("Recording interrupted.");
  };
  const append = (step: BrowserTestStep) => {
    if (steps.length >= 100) {
      warning = "100 step limit reached. Later actions were omitted.";
      return;
    }
    const previous = steps.at(-1);
    if (
      (step.kind === "fill" || step.kind === "select") &&
      previous?.kind === step.kind &&
      previous.target === step.target
    )
      steps.pop();
    steps.push(step);
  };
  cdp.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (stopped || name !== "reportTestStep") return;
    if (payload.length > 8192) {
      warning = "Oversized input omitted.";
      return;
    }
    const raw: unknown = JSON.parse(payload);
    if (
      typeof raw === "object" &&
      raw &&
      "kind" in raw &&
      raw.kind === "pick" &&
      "target" in raw &&
      typeof raw.target === "string"
    ) {
      picked = sensitiveValue.test(raw.target) ? "" : raw.target;
      return;
    }
    if (!isStep(raw)) {
      warning = "Unsupported action or new tab. Complete the missing step manually.";
      return;
    }
    const target = sensitiveValue.test(raw.target) ? "" : raw.target;
    if (!target) warning = "No unique selector. Edit the highlighted step.";
    const value =
      raw.kind === "click"
        ? recordedAddress(raw.value)
        : sensitive || sensitiveField.test(target) || sensitiveValue.test(raw.value)
          ? "{{SECRET}}"
          : raw.value;
    append({ ...raw, target, value });
  });
  const navigation = (frame: ReturnType<Page["mainFrame"]>) => {
    if (stopped || frame !== page.mainFrame()) return;
    const address = recordedAddress(frame.url());
    if (address !== frame.url())
      warning = "Query, fragment or credentials omitted. Review the address.";
    const prev = steps.at(-1);
    if (prev?.kind === "click" && prev !== followed && prev.value === address) {
      last = address;
      followed = prev;
    } else {
      append(
        address === last
          ? { kind: "reload", target: "", value: "" }
          : { kind: "navigate", target: address, value: "" },
      );
      last = address;
    }
    if (picking || sensitive)
      void updateMode().catch(() => {
        warning = "Recording interrupted. Check the last step.";
      });
  };
  const updateMode = () =>
    update(
      `${listener}Object.assign(globalThis.recorder,{pick:${picking},sensitive:${sensitive}})`,
    );
  let identifier: string | undefined;
  const stop = async () => {
    page.off("framenavigated", navigation);
    if (identifier)
      await cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
        .catch(() => undefined);
    await update("globalThis.recorder?.controller.abort(); delete globalThis.recorder").catch(
      () => undefined,
    );
    stopped = true;
    await cdp.detach().catch(() => undefined);
  };
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Runtime.addBinding", {
      name: "reportTestStep",
      executionContextName: worldName,
    });
    identifier = (
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: listener, worldName })
    ).identifier;
    await update(listener);
    page.on("framenavigated", navigation);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    async read(operation: string): Promise<BrowserTestResult> {
      if (page.isClosed()) warning = "Tab closed. Check the last recorded step.";
      if (operation === "pick" || operation === "resume") {
        picking = operation === "pick";
        picked = undefined;
        await updateMode();
      } else if (operation === "sensitive" || operation === "normal") {
        sensitive = operation === "sensitive";
        await updateMode();
      }
      return {
        recording: {
          start,
          steps: [...steps],
          ...(picked === undefined ? {} : { picked }),
          ...(warning ? { warning } : {}),
        },
      };
    },
  };
}
