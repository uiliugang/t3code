import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  ATTACHMENT_TRANSFER_CHUNK_BYTES,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlResult,
  AttachmentReadChunkInput,
  AttachmentReadChunkResult,
  AttachmentWriteChunkInput,
  WorkspaceFileReadChunkInput,
} from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_CHUNKS,
  SkillBlobAbortTransferInput,
  SkillBlobReadChunkInput,
  SkillBlobWriteChunkInput,
  SkillCliExportInput,
  SkillClientSyncApplyInput,
  SkillId,
  SkillReadPackageFileInput,
  SkillResolveConflictInput,
  SkillTransferId,
  SkillUpdatePolicyOrScopeInput,
  TagClientSyncApplyInput,
  TagId,
  TagName,
  TrimmedNonEmptyString,
} from "./index.ts";
import { RequirementIssueError } from "./issues.ts";
import { WorkItemCreateMcmPlanInput } from "./workItem.ts";

const decodeIssueError = Schema.decodeUnknownSync(RequirementIssueError);
const encodeIssueError = Schema.encodeSync(RequirementIssueError);
const decodeReadChunk = Schema.decodeSync(AttachmentReadChunkResult);
const decodeReadRange = Schema.decodeSync(AttachmentReadChunkInput);
const decodeWorkspaceRange = Schema.decodeUnknownExit(WorkspaceFileReadChunkInput);
const decodeCreateMcmPlanInput = Schema.decodeUnknownSync(WorkItemCreateMcmPlanInput);

describe("WebSocket RPC contracts", () => {
  it("requires provider management and browser control for quota sign-in", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.usageLimitLogin, undefined)).toEqual([
      AuthProvidersManageScope,
      AuthSettingsWriteScope,
      AuthOrchestrationReadScope,
      AuthPreviewOperateScope,
    ]);
  });

  it("preserves the private DaXiang login tab while accepting legacy void responses", () => {
    const schema = WsRpcGroup.requests.get(WS_METHODS.daxiangApprovalMutate)!.successSchema;
    const tab = { threadId: "private-browser:login", tabId: "tab" };
    expect(Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(tab))).toEqual(tab);
    expect(Schema.encodeSync(schema)(undefined)).toBeUndefined();
  });

  it("requires preview permissions only to open the built-in DaXiang browser", () => {
    const method = WS_METHODS.daxiangApprovalMutate;
    expect(clientRpcRequiredScopes(method, { type: "open_browser_login" })).toEqual([
      AuthSettingsWriteScope,
      AuthOrchestrationReadScope,
      AuthPreviewOperateScope,
    ]);
    expect(clientRpcRequiredScopes(method, { type: "login" })).toEqual([AuthSettingsWriteScope]);
  });

  it("keeps shipped requirement clients and servers on the same wire contract", () => {
    const target = { provider: "github", projectId: "project" };
    for (const [wire, current, payload] of [
      [
        "issues.list",
        WS_METHODS.requirementIssuesList,
        { ...target, assignee: "me", query: "", page: 1 },
      ],
      [
        "issues.create",
        WS_METHODS.requirementIssuesCreate,
        {
          ...target,
          type: "REQUIREMENT",
          subtype: "",
          title: "Fix",
          body: "",
          fields: {},
          assignees: [],
        },
      ],
      [
        "issues.setState",
        WS_METHODS.requirementIssuesSetState,
        { ...target, id: "42", state: "done" },
      ],
    ] as const) {
      expect(current).toBe(wire);
      const decodePayload = Schema.decodeUnknownSync(WsRpcGroup.requests.get(wire)!.payloadSchema);
      expect(decodePayload(payload)).toEqual(payload);
    }
    const failure = { _tag: "IssueError", operation: "create", reason: "validation" };
    expect(encodeIssueError(decodeIssueError(failure))).toEqual(failure);
  });
  it("requires both permissions for delivery writes without blocking local task updates", () => {
    const both = [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
    expect(clientRpcRequiredScopes(WS_METHODS.workItemsCreateIssue, undefined)).toEqual(both);
    expect(clientRpcRequiredScopes(WS_METHODS.workItemsRefreshDelivery, undefined)).toEqual(both);
    expect(clientRpcRequiredScopes(WS_METHODS.workItemsCreateMcmPlan, undefined)).toEqual(both);
    for (const type of ["confirm_scope", "completion_state", "reopen_delivery", "skip_release"])
      expect(clientRpcRequiredScopes(WS_METHODS.workItemsMutate, { type })).toEqual(both);
    expect(clientRpcRequiredScopes(WS_METHODS.workItemsMutate, { type: "move" })).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.workItemsAssociateIssue, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    const createMcmPlan = WsRpcGroup.requests.get(WS_METHODS.workItemsCreateMcmPlan);
    expect(createMcmPlan).toBeDefined();
    expect(createMcmPlan!.payloadSchema).toBe(WorkItemCreateMcmPlanInput);
    expect(decodeCreateMcmPlanInput({ id: "item-1" })).toEqual({ id: "item-1" });
  });
  it("bounds attachment bytes on the JSON wire and permits a zero-length metadata read", () => {
    const payload = { attachmentId: "pending-1", offset: 0 };
    const decode = Schema.decodeUnknownExit(AttachmentWriteChunkInput);
    const encode = Schema.encodeSync(AttachmentWriteChunkInput);
    const data = Uint8Array.of(0, 128, 255);
    expect(encode({ ...payload, data })).toEqual({ ...payload, data: "AID/" });
    expect(decodeReadChunk({ totalBytes: 3, data: "AID/" }).data).toEqual(data);
    const largest = "AAAA".repeat(ATTACHMENT_TRANSFER_CHUNK_BYTES / 3);
    expect(Exit.isSuccess(decode({ ...payload, data: largest }))).toBe(true);
    for (const invalid of ["", "*!?!", largest + "AA=="])
      expect(Exit.isFailure(decode({ ...payload, data: invalid }))).toBe(true);
    const metadata = { ...payload, length: 0 };
    expect(decodeReadRange(metadata)).toEqual(metadata);
    expect(clientRpcRequiredScopes(WS_METHODS.attachmentsReadChunk, metadata)).toEqual([
      AuthOrchestrationReadScope,
    ]);
    const range = { offset: 10, length: 0, revision: "v1" };
    const draft = { _tag: "draft-workspace-file", cwd: "/repo", path: "notes.txt" };
    expect(Exit.isSuccess(decodeWorkspaceRange({ ...range, resource: draft }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeWorkspaceRange({
          ...range,
          resource: { _tag: "attachment", attachmentId: "pending-1" },
        }),
      ),
    ).toBe(true);
    expect(
      clientRpcRequiredScopes(WS_METHODS.assetsReadWorkspaceChunk, { ...range, resource: draft }),
    ).toEqual([AuthFilesystemReadScope]);
    for (const method of [WS_METHODS.attachmentsBeginUpload, WS_METHODS.attachmentsWriteChunk])
      expect(clientRpcRequiredScopes(method, undefined)).toEqual([AuthOrchestrationOperateScope]);
  });
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });
});

describe("Bot router issue-create RPC", () => {
  it("requires a source-control write and orchestration for a confirmed proposal", () => {
    expect(WsRpcGroup.requests.get(WS_METHODS.botRouterConfirmIssueCreate)).toBeDefined();
    expect(
      clientRpcRequiredScopes(WS_METHODS.botRouterConfirmIssueCreate, { itemId: "inbox-1" }),
    ).toEqual([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]);
  });
});

describe("Bot router pre-triage RPC", () => {
  it("needs only orchestration, because every triage action stays local", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.botRouterActOnTriage);
    expect(rpc).toBeDefined();
    expect(rpc?.payloadSchema).toBeDefined();
    expect(
      clientRpcRequiredScopes(WS_METHODS.botRouterActOnTriage, {
        itemId: "triage:1",
        action: "start_lane",
      }),
    ).toEqual([AuthOrchestrationOperateScope]);
    if (rpc === undefined) return;
    const decode = Schema.decodeUnknownExit(rpc.payloadSchema);
    expect(Exit.isSuccess(decode({ itemId: "triage:1", action: "clarify" }))).toBe(true);
    expect(Exit.isSuccess(decode({ itemId: "triage:1", action: "publish" }))).toBe(false);
  });
});

describe("Skill & tag Client Bridge WS RPC contracts", () => {
  it("registers every skill sync/blob/file RPC and tags.syncApply with exact scopes and bounded schemas", () => {
    const skillManagedMethods = [
      WS_METHODS.skillsSyncSummary,
      WS_METHODS.skillsSyncApply,
      WS_METHODS.skillsUpdatePolicyOrScope,
      WS_METHODS.skillsResolveConflict,
      WS_METHODS.skillsSetCliExport,
      WS_METHODS.skillsBlobReadChunk,
      WS_METHODS.skillsBlobWriteChunk,
      WS_METHODS.skillsBlobAbortTransfer,
      WS_METHODS.skillsReadPackageFile,
      WS_METHODS.skillsMarketplaceCatalog,
      WS_METHODS.skillsMarketplaceSearch,
      WS_METHODS.skillsMarketplacePreview,
      WS_METHODS.skillsMarketplaceInstall,
    ] as const;

    expect(WS_METHODS.skillsMarketplaceCatalog).toBe("skills.marketplaceCatalog");
    expect(WS_METHODS.skillsMarketplaceSearch).toBe("skills.marketplaceSearch");
    expect(WS_METHODS.skillsMarketplacePreview).toBe("skills.marketplacePreview");
    expect(WS_METHODS.skillsMarketplaceInstall).toBe("skills.marketplaceInstall");

    expect(WsRpcGroup.requests.get(WS_METHODS.skillsSyncSubscribe)).toBeDefined();
    for (const method of skillManagedMethods) {
      expect(WsRpcGroup.requests.get(method), method).toBeDefined();
      expect(clientRpcRequiredScopes(method, undefined)).toEqual([AuthProvidersManageScope]);
    }

    expect(WsRpcGroup.requests.get(WS_METHODS.tagsSyncApply)).toBeDefined();
    expect(clientRpcRequiredScopes(WS_METHODS.tagsSyncApply, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);

    const envId = EnvironmentId.make("env-bridge-a");
    const skillId = SkillId.make("skill-demo");
    const now = IsoDateTime.make("2026-12-25T12:00:00.000Z");

    const decodeSyncApply = Schema.decodeUnknownExit(SkillClientSyncApplyInput);
    expect(
      Exit.isSuccess(
        decodeSyncApply({
          definitions: [],
          revocations: [
            {
              skillId,
              clock: { physicalMs: 100, logical: 0, environmentId: envId },
              revokedAt: now,
            },
          ],
          sourceEnvironmentId: envId,
          sourceBridgeOptedIn: true,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeSyncApply({ definitions: [] }))).toBe(true);

    const decodeUpdate = Schema.decodeUnknownExit(SkillUpdatePolicyOrScopeInput);
    expect(
      Exit.isSuccess(
        decodeUpdate({
          skillId,
          policy: "notify",
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          name: "Demo",
          description: "Updated",
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeUpdate({ skillId, name: "   " }))).toBe(true);

    const decodeResolve = Schema.decodeUnknownExit(SkillResolveConflictInput);
    expect(Exit.isSuccess(decodeResolve({ skillId, resolution: { mode: "publish-local" } }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decodeResolve({ skillId, resolution: { mode: "save-as-copy", newName: "demo-copy_1" } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeResolve({ skillId, resolution: { mode: "save-as-copy", newName: "../escape" } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeResolve({ skillId, resolution: { mode: "save-as-copy", newName: "a/b" } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeResolve({ skillId, resolution: { mode: "rollback", digest: "../bad" } }),
      ),
    ).toBe(true);

    const decodeCliExport = Schema.decodeUnknownExit(SkillCliExportInput);
    expect(
      Exit.isSuccess(
        decodeCliExport({ skillId, targetId: "claude", enabled: true, entryName: "demo" }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeCliExport({ skillId, targetId: "claude", enabled: true, entryName: "../bad" }),
      ),
    ).toBe(true);

    const decodeReadChunk = Schema.decodeUnknownExit(SkillBlobReadChunkInput);
    expect(Exit.isSuccess(decodeReadChunk({ skillId, digest: "digest-1", chunkIndex: 0 }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decodeReadChunk({ skillId, digest: "digest-1", chunkIndex: SKILL_BLOB_MAX_CHUNKS - 1 }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeReadChunk({ skillId, digest: "digest-1", chunkIndex: -1 }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decodeReadChunk({ skillId, digest: "digest-1", chunkIndex: SKILL_BLOB_MAX_CHUNKS }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeReadChunk({ skillId: "../escape", digest: "d", chunkIndex: 0 })),
    ).toBe(true);

    const decodeTransferId = Schema.decodeUnknownExit(SkillTransferId);
    expect(Exit.isSuccess(decodeTransferId("a".repeat(128)))).toBe(true);
    for (const badTransferId of ["../escape", "a/b", "a".repeat(129)]) {
      expect(Exit.isFailure(decodeTransferId(badTransferId))).toBe(true);
    }

    const decodeWriteChunk = Schema.decodeUnknownExit(SkillBlobWriteChunkInput);
    const validChunk = {
      skillId,
      digest: "digest-1",
      chunkIndex: 0,
      totalChunks: 2,
      totalBytes: 1024,
      dataBase64: "AAAA",
    };
    expect(Exit.isSuccess(decodeWriteChunk({ transferId: "tx-1", chunk: validChunk }))).toBe(true);
    expect(Exit.isFailure(decodeWriteChunk({ transferId: "   ", chunk: validChunk }))).toBe(true);
    for (const badTransferId of ["../escape", "a/b", "a".repeat(129)]) {
      expect(
        Exit.isFailure(decodeWriteChunk({ transferId: badTransferId, chunk: validChunk })),
      ).toBe(true);
    }
    expect(
      Exit.isFailure(
        decodeWriteChunk({
          transferId: "tx-1",
          chunk: { ...validChunk, totalChunks: SKILL_BLOB_MAX_CHUNKS + 1 },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWriteChunk({
          transferId: "tx-1",
          chunk: { ...validChunk, totalBytes: 0 },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWriteChunk({
          transferId: "tx-1",
          chunk: { ...validChunk, totalBytes: SKILL_BLOB_MAX_BYTES + 1 },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWriteChunk({
          transferId: "tx-1",
          chunk: { ...validChunk, chunkIndex: 2 },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWriteChunk({
          transferId: "tx-1",
          chunk: {
            ...validChunk,
            dataBase64: "A".repeat(SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH + 4),
          },
        }),
      ),
    ).toBe(true);

    const decodeAbort = Schema.decodeUnknownExit(SkillBlobAbortTransferInput);
    expect(Exit.isSuccess(decodeAbort({ transferId: "tx-1" }))).toBe(true);
    expect(Exit.isFailure(decodeAbort({ transferId: "" }))).toBe(true);
    for (const badTransferId of ["../escape", "a/b", "a".repeat(129)]) {
      expect(Exit.isFailure(decodeAbort({ transferId: badTransferId }))).toBe(true);
    }

    const decodeReadFile = Schema.decodeUnknownExit(SkillReadPackageFileInput);
    expect(
      Exit.isSuccess(
        decodeReadFile({
          skillId,
          digest: "digest-1",
          file: "SKILL.md",
          startLine: 1,
          maxLines: 200,
          maxBytes: 4096,
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeReadFile({ skillId, startLine: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeReadFile({ skillId, maxLines: 2001 }))).toBe(true);
    expect(Exit.isFailure(decodeReadFile({ skillId, maxBytes: 256 * 1024 + 1 }))).toBe(true);

    const decodeTagSyncApply = Schema.decodeUnknownExit(TagClientSyncApplyInput);
    const tagPayload = {
      payload: {
        tags: [
          {
            id: TagId.make("tag-1"),
            name: TagName.make("Core"),
            normalizedName: "core",
            color: "blue" as const,
            sortOrder: 0,
            pinnedAt: null,
            createdAt: now,
            updatedAt: now,
            updatedByEnvironmentId: envId,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [
          {
            repositoryKey: TrimmedNonEmptyString.make("github.com/org/repo"),
            tagId: TagId.make("tag-1"),
            updatedAt: now,
            updatedByEnvironmentId: envId,
            deletedAt: null,
          },
        ],
      },
      sourceEnvironmentId: envId,
    };
    expect(Exit.isSuccess(decodeTagSyncApply(tagPayload))).toBe(true);
  });
});
