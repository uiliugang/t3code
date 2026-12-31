import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  VerificationRunId,
  WorkItemId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";

import { composeDelegatedTaskPrompt, makeSubagentChildThread } from "./subagentProjection.ts";

describe("makeSubagentChildThread", () => {
  it("strips the parent's delegatedContextSource so cold grandchildren never inherit it", () => {
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = {
      instanceId: providerInstanceId,
      model: "gpt-5.4",
    } satisfies ModelSelection;
    const parentThreadId = ThreadId.make("thread:warm-parent");
    const now = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");
    const parentThread: OrchestrationV2AppThread = {
      createdBy: "agent",
      creationSource: "mcp",
      id: parentThreadId,
      projectId: ProjectId.make("project:delegated-context-child"),
      title: "Warm-started parent",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: ProviderThreadId.make("provider-thread:warm-parent"),
      verificationRun: {
        workItemId: WorkItemId.make("work-item:1"),
        runId: VerificationRunId.make("run:1"),
      },
      delegatedContextSource: {
        mode: "fork_parent",
        sourceThreadId: ThreadId.make("thread:grandparent"),
        coveredRunOrdinals: { from: 1, to: 1 },
        selectedItems: 2,
        omittedItems: 0,
        tokenBudget: 8_000,
        sourceWasRunning: false,
      },
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: parentThreadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const child = makeSubagentChildThread({
      parentThread,
      childThreadId: ThreadId.make("thread:cold-grandchild"),
      parentNodeId: NodeId.make("node:delegated-task"),
      activeProviderThreadId: null,
      providerInstanceId,
      modelSelection,
      title: "Grandchild",
      now,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.isUndefined(child.delegatedContextSource);
    assert.isUndefined(child.verificationRun);
  });
});

describe("composeDelegatedTaskPrompt", () => {
  it.each([
    {
      name: "returns task unchanged when profile prompt is empty",
      profilePrompt: "   ",
      text: "Inspect auth.ts",
      expected: "Inspect auth.ts",
    },
    {
      name: "prepends profile instructions for ordinary tasks",
      profilePrompt: "Inspect carefully for bugs.",
      text: "Check auth.ts",
      expected: "Inspect carefully for bugs.\n\nCheck auth.ts",
    },
    {
      name: "keeps a leading slash command first",
      profilePrompt: "Inspect carefully for bugs.",
      text: "/review check auth.ts  ",
      expected: "/review check auth.ts\n\nInspect carefully for bugs.",
    },
    {
      name: "preserves a single Ultrathink prefix and deduplicates it from profile instructions",
      profilePrompt: "Ultrathink: Inspect carefully for bugs.",
      text: "Ultrathink:\nCheck auth.ts",
      expected: "Ultrathink:\nInspect carefully for bugs.\n\nCheck auth.ts",
    },
    {
      name: "keeps a leading slash command right after Ultrathink",
      profilePrompt: "Inspect carefully for bugs.",
      text: "Ultrathink: /review check auth.ts",
      expected: "Ultrathink:\n/review check auth.ts\n\nInspect carefully for bugs.",
    },
    {
      name: "returns task unchanged when stripping Ultrathink leaves profile prompt empty",
      profilePrompt: "Ultrathink:   ",
      text: "Ultrathink: Check auth.ts",
      expected: "Ultrathink: Check auth.ts",
    },
    {
      name: "replaces attachment-only bootstrap placeholders without leaking them",
      profilePrompt: "Inspect carefully for bugs.",
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      expected: "Inspect carefully for bugs.",
    },
    {
      name: "preserves Ultrathink around attachment-only bootstrap placeholders",
      profilePrompt: "Inspect carefully for bugs.",
      text: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
      expected: "Ultrathink:\nInspect carefully for bugs.",
    },
  ])("$name", ({ profilePrompt, text, expected }) => {
    assert.equal(composeDelegatedTaskPrompt(profilePrompt, text), expected);
  });
});
