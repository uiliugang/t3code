import {
  OrchestratorMcpFailure,
  WorkItem,
  WorkItemVerificationSummary,
  WorkItemCommandInput,
  WorkItemListInput,
  WorkItemListResult,
  WorkItemMutationResult,
  BranchIssueRef,
  ThreadId,
  WorkItemParticipant,
  WorkItemIssueInput,
  WorkItemIssueResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as WorkItems from "../../../work-items/WorkItemService.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as DeliveryAutomation from "../../../work-items/DeliveryAutomationService.ts";

const dependencies = [
  Invocation.McpInvocationContext,
  Threads.ThreadManagementService,
  WorkItems.WorkItemService,
];
const shared = { dependencies, failure: OrchestratorMcpFailure, failureMode: "return" as const };
const [create, update, start, stop, report] = WorkItemCommandInput.members;

export const WorkItemToolkit = Toolkit.make(
  Tool.make("work_item_issue", {
    ...shared,
    dependencies: [...dependencies, DeliveryAutomation.DeliveryAutomationService],
    description:
      "Issue side chats only: metadata reads fields; create links result; recover links uncertain URL. Never blindly retry; code stays read-only.",
    parameters: WorkItemIssueInput,
    success: WorkItemIssueResult,
  })
    .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients)
    .annotate(Tool.Destructive, true),
  Tool.make("work_item_link_issue", {
    ...shared,
    description:
      "Link an issue by canonical URL + expectedVersion. Keep source chats; never duplicate tasks.",
    parameters: WorkItemCommandInput.members[10].mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_associate_issue", {
    ...shared,
    description:
      "Associate this chat's delivery goal only (not references). Reuse its record; never duplicate cards.",
    parameters: Schema.Struct({
      issue: BranchIssueRef,
      threadId: Schema.optional(ThreadId),
      title: WorkItem.fields.title,
    }),
    success: Schema.Struct({
      ...WorkItem.fields,
      next: Schema.optional(Schema.String),
    }),
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_update_delivery_scope", {
    ...shared,
    description:
      "Record all required PRs and changed services (revision = MCM delivery PR URL). Invalidates confirmation; exclude replaced PRs; ask if uncertain.",
    parameters: WorkItemCommandInput.members[11].mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_confirm_delivery_scope", {
    ...shared,
    description:
      "Confirm complete scope with all required PRs/services; ask if uncertain. T3 tracks merges, prepares MCM plans, and closes only when delivered.",
    parameters: WorkItemCommandInput.members[12].mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_report_release", {
    ...shared,
    description:
      "Link MCM plan IDs (verified for service/env/PR; not deployment proof). Reuse plans on uncertain replies; does not authorize submit/approve/run.",
    parameters: WorkItemCommandInput.members[13].mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_report_delivery_exception", {
    ...shared,
    description:
      "Report verified rollback, reversal or missing delivery. Reopening needs confirmation.",
    parameters: WorkItemCommandInput.members[14].mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_list", {
    ...shared,
    description: "List project tasks and runs (yours by default).",
    parameters: WorkItemListInput.mapFields(Struct.omit(["issueUrls"])),
    success: WorkItemListResult,
  }).annotate(Tool.Readonly, true),
  Tool.make("work_item_verification_status", {
    ...shared,
    description: "Last verification status or null.",
    parameters: Schema.Struct({ id: WorkItem.fields.id }),
    success: Schema.NullOr(
      WorkItemVerificationSummary.mapFields(
        Struct.pick(["status", "attemptCount", "latestReasonCode", "stale"]),
      ),
    ),
  }).annotate(Tool.Readonly, true),
  Tool.make("work_item_get", {
    ...shared,
    description: "Read revision, criteria, sources and results.",
    parameters: Schema.Struct({
      id: WorkItem.fields.id,
      projectId: Schema.optional(WorkItem.fields.projectId),
    }),
    success: WorkItem,
  }).annotate(Tool.Readonly, true),
  Tool.make("work_item_create", {
    ...shared,
    description: "Create task without starting agents. Retry with same commandId.",
    parameters: create.mapFields(Struct.omit(["type", "images"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_update", {
    ...shared,
    description: "Edit future runs only. Keep scope and use expectedVersion.",
    parameters: update.mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_start", {
    ...shared,
    description:
      "Start participants with current specRevision (own thread/checkout; concurrent). Retry with same commandId.",
    parameters: start.mapFields(({ type: _type, participants: _participants, ...fields }) => ({
      ...fields,
      participants: Schema.Array(
        WorkItemParticipant.mapFields(Struct.omit(["sideChatOf", "readOnlyWorkspace"])),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    })),
    success: WorkItemMutationResult,
  })
    .annotate(Tool.Destructive, true)
    .annotate(Tool.OpenWorld, true),
  Tool.make("work_item_stop", {
    ...shared,
    description: "Stop executionId or task executions (not verified).",
    parameters: stop.mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("work_item_report", {
    ...shared,
    description:
      "Report progress, evidence and issues for your current specRevision. No acceptance.",
    parameters: report.mapFields(Struct.omit(["type"])),
    success: WorkItemMutationResult,
  })
    .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients)
    .annotate(Tool.Destructive, false),
  Tool.make("work_item_submit", {
    ...shared,
    description: "Submit for user review. Peers continue. Passing tests never imply acceptance.",
    parameters: report.mapFields(Struct.omit(["type", "submitted"])),
    success: WorkItemMutationResult,
  })
    .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients)
    .annotate(Tool.Destructive, false),
);
