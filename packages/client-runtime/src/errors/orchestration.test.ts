import {
  CommandId,
  OrchestrationV2ThreadLaunchError,
  ProjectId,
  RequirementIssueError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { wasLaunchThreadIdTaken } from "./orchestration.ts";
import { errorDisplayMessage } from "./translatable.ts";

const launchError = (fields: { readonly threadIdTaken?: true } = {}) =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("command-1"),
    projectId: ProjectId.make("project-1"),
    message: "Failed to launch thread",
    ...fields,
  });

describe("wasLaunchThreadIdTaken", () => {
  it("recognizes a launch refused because its thread id is taken, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);
  });
});

describe("errorDisplayMessage", () => {
  it("resolves localized messages for RequirementIssueError across wire round trips", () => {
    const codec = Schema.toCodecJson(RequirementIssueError);
    const decode = (error: RequirementIssueError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));
    const seen: string[] = [];
    const resolve = ((entry: unknown) => {
      const text = String(entry);
      seen.push(text);
      return `zh:${text}`;
    }) as M;

    const unavailable = decode(
      new RequirementIssueError({ operation: "metadata", reason: "unavailable" }),
    );
    const discovery = decode(
      new RequirementIssueError({ operation: "discovery", reason: "unavailable" }),
    );

    expect(errorDisplayMessage(unavailable, resolve)).toBe(
      "zh:Could not access issues on this environment. Check the connection or try again.",
    );
    expect(errorDisplayMessage(discovery, resolve)).toBe(
      "zh:Could not discover issue sources for this repository. Check its issue associations or configure a source in Requirements settings.",
    );
    expect(seen).toHaveLength(2);
  });
});
