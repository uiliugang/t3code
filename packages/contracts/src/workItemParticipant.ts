import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const WorkItemParticipant = Schema.Struct({
  assignment: Schema.String.check(Schema.isMaxLength(16_000)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  sideChatOf: Schema.optional(ThreadId),
  readOnlyWorkspace: Schema.optional(Schema.Boolean),
});
export type WorkItemParticipant = typeof WorkItemParticipant.Type;
