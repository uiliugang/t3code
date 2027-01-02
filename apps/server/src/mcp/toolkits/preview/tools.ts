import * as BrowserTests from "../../../preview/BrowserTests.ts";
import {
  BrowserNavigationTarget,
  OrchestratorMcpFailure,
  ToolActivityIcon,
  PreviewAutomationActBatchResult,
  PreviewAutomationActInput,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationHandoffInput,
  PreviewAutomationHandoffResult,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationRunInput,
  PreviewAutomationRunResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotInput,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const presentationFields = { toolIcon: Schema.optional(ToolActivityIcon) };

const PreviewActionResult = Schema.Struct(presentationFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "Report tab state: owner, dialog, URL, title, loading and viewport. No tab (`tabId:null`): try `preview_open`. `tabs`: thread tabs; `profiles`: logins. Read any tab; act on yours or unclaimed tabs without human control.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewAutomationStatus,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// `url` already covers websites, so open only adds the dev-server target.
const EnvironmentPortTarget = BrowserNavigationTarget.members[1];

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Open/show a preview tab; dev server: use `target`, not `url`. `open=false`: background; `surface='panel'`: side panel (default `'auto'`). Reuses current tab unless `tabId` or `reuseExistingTab=false` (parallel subagents need `reuseExistingTab=false`, then their `tabId`).",
    parameters: PreviewAutomationOpenInput.mapFields(
      (fields) => ({ ...fields, target: Schema.optional(EnvironmentPortTarget) }),
      { unsafePreserveChecks: true },
    ),
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description:
      "Answer `preview_status` dialogs. HTTP sign-in is user-only; dismiss via `authChallengeId`.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate tab: `url` (website) or `target:{kind:'environment-port',port}` (dev server). Pass exactly one.",
    parameters: PreviewAutomationNavigateInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "Resize the chosen tab: {mode:'fill'}, {mode:'freeform',width,height}, or {mode:'preset',preset,orientation}. Changes CSS size only, not the user agent.",
    parameters: PreviewAutomationResizeInput,
    success: Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description: "Set tab `prefers-color-scheme`: 'dark', 'light', or 'system' (clears override).",
    parameters: PreviewAutomationSetColorSchemeInput,
    success: Schema.Struct({
      ...PreviewAutomationSetColorSchemeResult.fields,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Requested browser work only; never unasked edit checks or repeated turns. Works on user tabs. Returns state, elements, diagnostics, screenshot size. `locator='aria-ref=<ref>'` targets elements, even in frames; refs expire on navigation/snapshot/handoff. Prefer `interactiveOnly`/`diff`; large trees spill to `snapshotFilePath` with an interactive skeleton inline. Requested screenshot: `save=true`, embed ![alt](screenshotPath).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      scope: PreviewAutomationSnapshotInput.fields.scope,
      rootLocator: PreviewAutomationSnapshotInput.fields.rootLocator,
      interactiveOnly: PreviewAutomationSnapshotInput.fields.interactiveOnly,
      includeBoxes: PreviewAutomationSnapshotInput.fields.includeBoxes,
      includeVisibleText: PreviewAutomationSnapshotInput.fields.includeVisibleText,
      diagnosticsMode: PreviewAutomationSnapshotInput.fields.diagnosticsMode,
      diff: PreviewAutomationSnapshotInput.fields.diff,
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "Default false. True only to see the page.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description: "Write PNG, return `screenshotPath`.",
        }),
      ),
    }).check(
      Schema.makeFilter((input) => {
        if (input.rootLocator !== undefined && input.scope !== "subtree") {
          return "rootLocator requires scope 'subtree'.";
        }
        if (input.scope === "subtree" && input.rootLocator === undefined) {
          return "scope 'subtree' requires rootLocator.";
        }
        return true;
      }),
    ),
    success: Schema.Union([PreviewAutomationSnapshot, PreviewAutomationSnapshotMetadata]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Act on tab: one `action` or 1-12 `steps` (+ `waitFor`; stops on error/dialog). `after:'diff'|'status'` (+ `settleMs`) returns inline state. Use `locator='aria-ref=<ref>'` or `x`,`y`. `timeoutMs`:15000. click: `button`, `clickCount` 1-3. type: `text`, `clear`, `inputMode:'insert'|'keystrokes'`. hover. select: `values`. drag: `source`->`target`. upload: `paths`. press: `key`+`modifiers`. scroll: `deltaX`/`deltaY`.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationActBatchResult.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...presentationFields }),
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run page JavaScript; may change state. Returns `{value}` up to 64 KB. Your/unclaimed tab only; read user-driven tabs with `preview_snapshot`. Page writes require user request. Show results via `html_render`, never page tools.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description: "Wait until all locator, selector, text, and URL conditions match.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewRunTool = browserTool(
  Tool.make("preview_run", {
    description:
      "Run an async script on this tab. Await page methods: goto(url), snapshot(opts), click(target), hover(target), fill(target,text), press(key), select(target,values), scroll(opts), waitFor(opts), resize(input), setAppearance(colorScheme), url(), sleep(ms), eval(expression) for DOM, handoff(reason,kind). Targets accept aria-ref=<ref>. log(...) records progress. Return JSON. Logs + result ≤32 KB. Timeout 30000ms, max 120000.",
    parameters: PreviewAutomationRunInput,
    success: Schema.Struct({ ...PreviewAutomationRunResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Run browser script"),
);

const PreviewHandoffTool = browserTool(
  Tool.make("preview_handoff", {
    description:
      "Pause for user action in the tab (sign-in, CAPTCHA, approval); `reason` states what to do. Returns on resolution, cancel, or timeout (default 60000ms, max 300000).",
    parameters: PreviewAutomationHandoffInput,
    success: Schema.Struct({ ...PreviewAutomationHandoffResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Hand off browser control"),
);

const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description: "Start tab recording.",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingStatus.fields,
      maxSizeBytes: Schema.Int,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description: "Stop tab recording; returns local path (max 50 MiB).",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({ ...PreviewAutomationRecordingArtifact.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Stop browser recording"),
);

const PreviewTestTool = browserTool(
  Tool.make("preview_test", {
    description:
      "Replay an explicitly authorized browser test in this thread’s project. Require the exact test ID and version from the user. Reuse requestId on delivery retries. No edits or secret inputs.",
    parameters: Schema.Struct({
      id: Schema.String,
      version: Schema.Int,
      requestId: Schema.String.check(Schema.isMaxLength(128)),
    }),
    success: Schema.Struct({
      runId: Schema.String,
      status: Schema.String,
      reason: Schema.String,
      completed: Schema.Number,
      build: Schema.String,
    }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, BrowserTests.BrowserTests],
  }).annotate(Tool.Title, "Replay browser test"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewTestTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRunTool,
  PreviewHandoffTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewTestTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRunTool,
  PreviewHandoffTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
