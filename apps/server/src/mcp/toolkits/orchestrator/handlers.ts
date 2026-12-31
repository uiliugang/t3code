import {
  OrchestratorMcpFailure,
  type SkillAgentAction,
  type SkillAgentInspect,
  type SkillAgentMutation,
  type SkillCopySource,
  type SkillId,
  type SkillInspect,
  type SkillManagerError,
  type SkillSnapshot,
  type SkillSource,
  SkillSourceKind,
} from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as SkillManager from "../../../skills/SkillManager.ts";
import * as SkillSyncStore from "../../../skills/SkillSyncStore.ts";
import {
  captureSessionSkillServices,
  findExportOwnerSkillId,
  findExportOwnerSkillIdsOverlappingPath,
  hasForbiddenSkillMutationPayload,
  isAncestorOfInternalSkillStorage,
  isHardScopeGateFailure,
  isPropagationAllowedForEnv,
  isPropagationAllowedForLinkedPeer,
  isRelativeLocalSkillLocator,
  isUnrestrictedFullAccessCaller,
  looksLikeLocalSkillLocator,
  PROPAGATION_POLICY_UI_ONLY_MESSAGE,
  type ResolvedSessionSkills,
  resolveInternalSkillStorageTarget,
  resolveSessionSkills,
  type SessionSkillServices,
  type SkillExportLocation,
} from "../skills/sessionScope.ts";

const isSkillSourceKind = Schema.is(SkillSourceKind);

const mapSkillError = (error: SkillManagerError) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: error.diagnostics ? `${error.message} ${error.diagnostics}` : error.message,
  });
const skillInspectSource = (inspection: Extract<SkillAgentInspect, { type: "view" }>) => {
  if (inspection.id !== undefined) return { id: inspection.id } satisfies SkillCopySource;
  return { path: inspection.path ?? "" } satisfies SkillCopySource;
};
const toSkillInspect = (inspection: SkillAgentInspect): SkillInspect => {
  if (inspection.type !== "view") return inspection;
  return {
    type: "view",
    source: skillInspectSource(inspection),
    ...(inspection.file !== undefined ? { file: inspection.file } : {}),
    ...(inspection.startLine !== undefined ? { startLine: inspection.startLine } : {}),
    ...(inspection.maxLines !== undefined ? { maxLines: inspection.maxLines } : {}),
  };
};

function collectSnapshotExportLocations(
  snapshot: SkillSnapshot,
): ReadonlyArray<SkillExportLocation> {
  const locations: Array<SkillExportLocation> = [];
  for (const skill of snapshot.skills) {
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    for (const binding of skill.bindings) {
      locations.push({
        skillId,
        directory: binding.directory,
        entryName: binding.entryName ?? skill.name,
      });
    }
  }
  return locations;
}

function isManagedSkillVisibleInList(
  scope: McpInvocationContext.McpInvocationScope,
  resolved: ResolvedSessionSkills,
  rawSkillId: string,
): boolean {
  if (scope.thread !== undefined && resolved.thread?.deletedAt !== null) {
    return false;
  }
  const skillId = SkillSyncStore.legacySkillIdToSkillId(rawSkillId);
  const definition = resolved.definitionsById.get(skillId);
  if (scope.client?.linked === true) {
    if (
      definition === undefined ||
      !isPropagationAllowedForLinkedPeer(
        definition,
        resolved.environmentId,
        scope.client.peerEnvironmentId,
      )
    ) {
      return false;
    }
  }
  if (
    definition !== undefined &&
    !isPropagationAllowedForEnv(definition, resolved.environmentId, resolved.settings)
  ) {
    return false;
  }
  const effective = resolved.effectiveManagedById.get(skillId);
  const unrestrictedFullAccess = isUnrestrictedFullAccessCaller(scope, resolved.thread);
  if (scope.thread !== undefined) {
    if (isHardScopeGateFailure(effective?.disabledReason)) return false;
    if (!unrestrictedFullAccess && effective !== undefined && !effective.eligible) {
      return false;
    }
    return true;
  }
  if (!unrestrictedFullAccess) {
    if (isHardScopeGateFailure(effective?.disabledReason)) return false;
    if (effective !== undefined && !effective.eligible) return false;
  }
  return true;
}

const assertManagedSkillPermitted = Effect.fn("OrchestratorSkills.assertManagedSkillPermitted")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    resolved: ResolvedSessionSkills,
    rawSkillId: string,
    mode: "view" | "diff" | "manage",
  ) {
    if (scope.thread !== undefined && resolved.thread?.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Skill '${rawSkillId}' is not accessible because the calling thread is unavailable.`,
      });
    }
    const skillId = SkillSyncStore.legacySkillIdToSkillId(rawSkillId);
    const definition = resolved.definitionsById.get(skillId);
    if (scope.client?.linked === true) {
      if (
        definition === undefined ||
        !isPropagationAllowedForLinkedPeer(
          definition,
          resolved.environmentId,
          scope.client.peerEnvironmentId,
        )
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            mode === "manage"
              ? `Skill '${rawSkillId}' cannot be propagated to or managed by this linked peer. ${PROPAGATION_POLICY_UI_ONLY_MESSAGE}`
              : `Skill '${rawSkillId}' is restricted from access by this linked peer.`,
        });
      }
    }
    if (definition === undefined) return;

    if (!isPropagationAllowedForEnv(definition, resolved.environmentId, resolved.settings)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          mode === "manage"
            ? `Skill '${rawSkillId}' is not permitted by this environment's propagation policy. ${PROPAGATION_POLICY_UI_ONLY_MESSAGE}`
            : `Skill '${rawSkillId}' is restricted by propagation policy for this environment.`,
      });
    }

    const effective = resolved.effectiveManagedById.get(skillId);
    const unrestrictedFullAccess = isUnrestrictedFullAccessCaller(scope, resolved.thread);
    if (scope.thread !== undefined) {
      if (isHardScopeGateFailure(effective?.disabledReason)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Skill '${rawSkillId}' is outside the calling thread's authorized environment or tag scope.`,
        });
      }
      if (mode === "view" && effective !== undefined && !effective.eligible) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Skill '${rawSkillId}' is not eligible in the calling thread.`,
        });
      }
      return;
    }

    if (
      !unrestrictedFullAccess &&
      (isHardScopeGateFailure(effective?.disabledReason) ||
        (effective !== undefined && !effective.eligible))
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Skill '${rawSkillId}' is outside the caller's authorized scope.`,
      });
    }
  },
);

const assertSkillPathPermitted = Effect.fn("OrchestratorSkills.assertSkillPathPermitted")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    resolved: ResolvedSessionSkills,
    services: SessionSkillServices,
    rawPath: string,
    mode: "view" | "adopt",
    extraExports?: ReadonlyArray<SkillExportLocation>,
  ) {
    const internalTarget = yield* resolveInternalSkillStorageTarget(rawPath, services);
    if (internalTarget !== null) {
      if (mode === "adopt" || internalTarget.kind === "reserved") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Direct access to internal T3 managed skill storage paths is not allowed.",
        });
      }
      if (!resolved.definitionsById.has(internalTarget.skillId)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Direct access to unauthorized managed skill version directories is not allowed.",
        });
      }
      yield* assertManagedSkillPermitted(scope, resolved, internalTarget.skillId, "view");
    }

    const exportOwner = yield* findExportOwnerSkillId(
      rawPath,
      resolved.syncedState,
      services,
      extraExports,
    );
    if (exportOwner !== null) {
      if (!resolved.definitionsById.has(exportOwner)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Direct access to unauthorized managed skill export directories is not allowed.",
        });
      }
      yield* assertManagedSkillPermitted(
        scope,
        resolved,
        exportOwner,
        mode === "adopt" ? "manage" : "view",
      );
    }
  },
);

const assertSkillLocatorPermitted = Effect.fn("OrchestratorSkills.assertSkillLocatorPermitted")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    resolved: ResolvedSessionSkills,
    services: SessionSkillServices,
    sourcesById: ReadonlyMap<string, SkillSource["kind"]>,
    sourceId: string,
    rawLocator: string,
    extraExports?: ReadonlyArray<SkillExportLocation>,
  ) {
    const trimmed = rawLocator.trim();
    if (trimmed.length === 0) return;

    const sourceKind = sourcesById.get(sourceId);
    const isLocalSource = sourceKind === "local" || sourceId === "local";
    if (!isLocalSource && !looksLikeLocalSkillLocator(trimmed)) {
      return;
    }
    if (!isLocalSource && isRelativeLocalSkillLocator(trimmed)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Relative local skill locators are not allowed for non-local skill sources.",
      });
    }

    const pathOptions = { includeStagingBase: !isLocalSource } as const;
    const internalTarget = yield* resolveInternalSkillStorageTarget(trimmed, services, pathOptions);
    if (internalTarget !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Skill locators cannot point inside T3 internal skill storage.",
      });
    }

    if (yield* isAncestorOfInternalSkillStorage(trimmed, services, pathOptions)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Skill locators cannot point to an ancestor directory of T3 internal skill storage.",
      });
    }

    const directExportOwner = yield* findExportOwnerSkillId(
      trimmed,
      resolved.syncedState,
      services,
      extraExports,
      pathOptions,
    );
    const overlappingExportOwners = yield* findExportOwnerSkillIdsOverlappingPath(
      trimmed,
      resolved.syncedState,
      services,
      extraExports,
      pathOptions,
    );
    const exportOwners = new Set<SkillId>(overlappingExportOwners);
    if (directExportOwner !== null) {
      exportOwners.add(directExportOwner);
    }

    for (const ownerSkillId of exportOwners) {
      if (!resolved.definitionsById.has(ownerSkillId)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Skill locators cannot target or span unauthorized managed skill export directories.",
        });
      }
      yield* assertManagedSkillPermitted(scope, resolved, ownerSkillId, "view");
    }
  },
);

const assertManageActionPermitted = Effect.fn("OrchestratorSkills.assertManageActionPermitted")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    resolved: ResolvedSessionSkills,
    services: SessionSkillServices,
    sourcesById: Map<string, SkillSource["kind"]>,
    extraExports: ReadonlyArray<SkillExportLocation>,
    action: SkillAgentAction,
  ) {
    if (hasForbiddenSkillMutationPayload(action)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: PROPAGATION_POLICY_UI_ONLY_MESSAGE,
      });
    }

    if (action.type === "source.save") {
      sourcesById.set(action.source.id, action.source.kind);
      return;
    }

    if (action.type === "install") {
      yield* assertSkillLocatorPermitted(
        scope,
        resolved,
        services,
        sourcesById,
        action.sourceId,
        action.locator,
        extraExports,
      );
      return;
    }

    if (action.type === "adopt") {
      yield* assertSkillPathPermitted(
        scope,
        resolved,
        services,
        action.path,
        "adopt",
        extraExports,
      );
      if (action.origin !== undefined) {
        yield* assertSkillLocatorPermitted(
          scope,
          resolved,
          services,
          sourcesById,
          action.origin.sourceId,
          action.origin.locator,
          extraExports,
        );
      }
      return;
    }

    if (action.type === "origin") {
      yield* assertManagedSkillPermitted(scope, resolved, action.id, "manage");
      yield* assertSkillLocatorPermitted(
        scope,
        resolved,
        services,
        sourcesById,
        action.sourceId,
        action.locator,
        extraExports,
      );
      return;
    }

    if (action.type === "target.save") {
      const internalTarget = yield* resolveInternalSkillStorageTarget(
        action.target.directory,
        services,
      );
      if (internalTarget !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Managed skill target directories cannot point inside T3 internal skill storage.",
        });
      }
      return;
    }

    if ("id" in action && typeof action.id === "string") {
      yield* assertManagedSkillPermitted(scope, resolved, action.id, "manage");
      if (action.type === "configure") {
        const skillId = SkillSyncStore.legacySkillIdToSkillId(action.id);
        const definition = resolved.definitionsById.get(skillId);
        const addsExternalBindings =
          action.bindingScope === "all" ||
          (action.targetIds !== undefined && action.targetIds.length > 0) ||
          action.locationChange?.mode === "add";
        if (definition?.scope.value.tags.mode === "selected" && addsExternalBindings) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Tag-scoped skills cannot be exported to external CLI directories via MCP. Adjust scope or export settings in the UI.",
          });
        }
      }
    }
  },
);

const assertManageMutationPermitted = Effect.fn("OrchestratorSkills.assertManageMutationPermitted")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    resolved: ResolvedSessionSkills,
    services: SessionSkillServices,
    snapshot: SkillSnapshot,
    operation: SkillAgentMutation,
  ) {
    if (hasForbiddenSkillMutationPayload(operation)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: PROPAGATION_POLICY_UI_ONLY_MESSAGE,
      });
    }
    const sourcesById = new Map<string, SkillSource["kind"]>(
      snapshot.sources.map((source) => [source.id, source.kind]),
    );
    const extraExports = collectSnapshotExportLocations(snapshot);
    const actions = operation.type === "batch" ? operation.operations : [operation];
    for (const action of actions) {
      yield* assertManageActionPermitted(
        scope,
        resolved,
        services,
        sourcesById,
        extraExports,
        action,
      );
    }
  },
);

const makeHandlers = Effect.gen(function* () {
  const skillServices = yield* captureSessionSkillServices;

  return {
    list_managed_skills: McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* SkillManager.SkillManager;
        const snapshot = yield* service.snapshot.pipe(Effect.mapError(mapSkillError));
        const resolved = yield* resolveSessionSkills(skillServices, service, scope).pipe(
          Effect.mapError(mapSkillError),
        );

        const hiddenIds = new Set<string>();
        for (const [skillId] of resolved.definitionsById) {
          if (!isManagedSkillVisibleInList(scope, resolved, skillId)) {
            hiddenIds.add(skillId);
          }
        }
        const visibleSkills = snapshot.skills.filter((skill) => {
          const visible = isManagedSkillVisibleInList(scope, resolved, skill.id);
          if (!visible) {
            hiddenIds.add(skill.id);
            hiddenIds.add(SkillSyncStore.legacySkillIdToSkillId(skill.id));
          }
          return visible;
        });

        const isHiddenSkillId = (rawId: string): boolean => {
          const normalized = SkillSyncStore.legacySkillIdToSkillId(rawId);
          return (
            hiddenIds.has(rawId) ||
            hiddenIds.has(normalized) ||
            !isManagedSkillVisibleInList(scope, resolved, rawId)
          );
        };

        const sourcesById = new Map<string, SkillSource["kind"]>(
          snapshot.sources.map((source) => [source.id, source.kind]),
        );
        const extraExports = collectSnapshotExportLocations(snapshot);

        const isPathHiddenInList = Effect.fnUntraced(function* (
          rawPath: string,
          options?: {
            readonly includeAncestors?: boolean;
            readonly includeStagingBase?: boolean;
          },
        ): Effect.fn.Return<boolean> {
          const trimmed = rawPath.trim();
          if (trimmed.length === 0) return false;
          const pathOptions =
            options?.includeStagingBase === true ? { includeStagingBase: true } : undefined;
          const internalTarget = yield* resolveInternalSkillStorageTarget(
            trimmed,
            skillServices,
            pathOptions,
          );
          if (internalTarget !== null) return true;
          if (
            options?.includeAncestors === true &&
            (yield* isAncestorOfInternalSkillStorage(trimmed, skillServices, pathOptions))
          ) {
            return true;
          }
          const exportOwner = yield* findExportOwnerSkillId(
            trimmed,
            resolved.syncedState,
            skillServices,
            extraExports,
            pathOptions,
          );
          if (exportOwner !== null && !isManagedSkillVisibleInList(scope, resolved, exportOwner)) {
            return true;
          }
          if (options?.includeAncestors === true) {
            const overlapping = yield* findExportOwnerSkillIdsOverlappingPath(
              trimmed,
              resolved.syncedState,
              skillServices,
              extraExports,
              pathOptions,
            );
            if (
              overlapping.some((ownerId) => !isManagedSkillVisibleInList(scope, resolved, ownerId))
            ) {
              return true;
            }
          }
          return false;
        });

        const isLocalLocatorHidden = Effect.fnUntraced(function* (
          locator: string,
          sourceId: string | undefined,
          sourceKind: string | undefined,
          activeSources: ReadonlyMap<string, SkillSource["kind"]>,
        ): Effect.fn.Return<boolean> {
          const isExplicitLocalSource =
            sourceKind === "local" ||
            (sourceId !== undefined &&
              (activeSources.get(sourceId) === "local" || sourceId === "local"));
          const isLocal = isExplicitLocalSource || looksLikeLocalSkillLocator(locator);
          if (!isLocal) return false;
          if (!isExplicitLocalSource && isRelativeLocalSkillLocator(locator)) {
            return true;
          }
          return yield* isPathHiddenInList(locator, {
            includeAncestors: true,
            includeStagingBase: !isExplicitLocalSource,
          });
        });

        const doesJobPayloadTouchHidden = Effect.fnUntraced(function* (
          payload: unknown,
          isAction: boolean,
          activeSources: Map<string, SkillSource["kind"]>,
        ): Effect.fn.Return<boolean> {
          if (Array.isArray(payload)) {
            for (const entry of payload) {
              if (yield* doesJobPayloadTouchHidden(entry, isAction, activeSources)) return true;
            }
            return false;
          }
          if (typeof payload !== "object" || payload === null) return false;
          const record = payload as Record<string, unknown>;

          if (
            isAction &&
            record.type === "source.save" &&
            typeof record.source === "object" &&
            record.source !== null
          ) {
            const source = record.source as Record<string, unknown>;
            if (typeof source.id === "string" && isSkillSourceKind(source.kind)) {
              activeSources.set(source.id, source.kind);
            }
          }

          if (typeof record.skillId === "string" && isHiddenSkillId(record.skillId)) {
            return true;
          }
          if (
            isAction &&
            typeof record.id === "string" &&
            record.type !== "source.save" &&
            record.type !== "target.save" &&
            isHiddenSkillId(record.id)
          ) {
            return true;
          }
          if (typeof record.path === "string" && (yield* isPathHiddenInList(record.path))) {
            return true;
          }
          if (typeof record.directory === "string") {
            if (yield* isPathHiddenInList(record.directory)) {
              return true;
            }
            if (
              record.type === "copy" &&
              typeof record.name === "string" &&
              record.name.trim().length > 0
            ) {
              const copiedPath = Option.isSome(skillServices.path)
                ? skillServices.path.value.join(record.directory, record.name)
                : `${record.directory.replace(/[\\/]+$/, "")}/${record.name}`;
              if (yield* isPathHiddenInList(copiedPath)) {
                return true;
              }
            }
          }
          if (typeof record.evidence === "string" && (yield* isPathHiddenInList(record.evidence))) {
            return true;
          }
          if (typeof record.locator === "string") {
            const sourceId = typeof record.sourceId === "string" ? record.sourceId : undefined;
            const nestedSourceKind =
              typeof record.source === "object" &&
              record.source !== null &&
              typeof (record.source as Record<string, unknown>).kind === "string"
                ? String((record.source as Record<string, unknown>).kind)
                : undefined;
            if (
              yield* isLocalLocatorHidden(record.locator, sourceId, nestedSourceKind, activeSources)
            ) {
              return true;
            }
          }
          if (Array.isArray(record.operations)) {
            for (const subOp of record.operations) {
              if (yield* doesJobPayloadTouchHidden(subOp, true, activeSources)) return true;
            }
          }
          if (typeof record.origin === "object" && record.origin !== null) {
            if (yield* doesJobPayloadTouchHidden(record.origin, false, activeSources)) return true;
          }
          if (typeof record.target === "object" && record.target !== null) {
            if (yield* doesJobPayloadTouchHidden(record.target, false, activeSources)) return true;
          }
          if (
            typeof record.locationChange === "object" &&
            record.locationChange !== null &&
            Array.isArray((record.locationChange as Record<string, unknown>).directories)
          ) {
            for (const dir of (
              record.locationChange as { readonly directories: ReadonlyArray<unknown> }
            ).directories) {
              if (typeof dir === "string" && (yield* isPathHiddenInList(dir))) return true;
            }
          }
          return false;
        });

        let visibleJobs: typeof snapshot.jobs = undefined;
        if (snapshot.jobs !== undefined) {
          const keptJobs: Array<NonNullable<typeof snapshot.jobs>[number]> = [];
          for (const job of snapshot.jobs) {
            if (job.skillId !== undefined && isHiddenSkillId(job.skillId)) continue;
            if (yield* doesJobPayloadTouchHidden(job.input, true, new Map(sourcesById))) continue;
            keptJobs.push(job);
          }
          visibleJobs = keptJobs;
        }

        let visibleCopiedOrigins: typeof snapshot.copiedOrigins = undefined;
        if (snapshot.copiedOrigins !== undefined) {
          const keptOrigins: Array<NonNullable<typeof snapshot.copiedOrigins>[number]> = [];
          for (const entry of snapshot.copiedOrigins) {
            if (yield* isPathHiddenInList(entry.directory)) continue;
            if (
              entry.origin.evidence.length > 0 &&
              (yield* isPathHiddenInList(entry.origin.evidence))
            ) {
              continue;
            }
            if (
              yield* isLocalLocatorHidden(
                entry.origin.locator,
                entry.origin.sourceId,
                undefined,
                sourcesById,
              )
            ) {
              continue;
            }
            keptOrigins.push(entry);
          }
          visibleCopiedOrigins = keptOrigins;
        }

        const visibleDiscovered: Array<(typeof snapshot.discovered)[number]> = [];
        for (const item of snapshot.discovered) {
          const itemPaths = [
            item.path,
            ...(item.identity === undefined ? [] : [item.identity]),
            ...(item.paths ?? []),
            ...(item.origin === undefined || item.origin.evidence.length === 0
              ? []
              : [item.origin.evidence]),
          ];
          let hidden = false;
          for (const itemPath of itemPaths) {
            if (yield* isPathHiddenInList(itemPath)) {
              hidden = true;
              break;
            }
          }
          if (
            !hidden &&
            item.origin !== undefined &&
            (yield* isLocalLocatorHidden(
              item.origin.locator,
              item.origin.sourceId,
              undefined,
              sourcesById,
            ))
          ) {
            hidden = true;
          }
          if (!hidden) {
            visibleDiscovered.push(item);
          }
        }

        return {
          ...snapshot,
          skills: visibleSkills,
          discovered: visibleDiscovered,
          ...(visibleJobs === undefined ? {} : { jobs: visibleJobs }),
          ...(visibleCopiedOrigins === undefined ? {} : { copiedOrigins: visibleCopiedOrigins }),
        };
      }),
    ),
    inspect_skill: McpToolAccess.writesEnvironment(({ inspection }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* SkillManager.SkillManager;
        const resolved = yield* resolveSessionSkills(skillServices, service, scope).pipe(
          Effect.mapError(mapSkillError),
        );
        if (inspection.type === "view") {
          if (inspection.id !== undefined) {
            yield* assertManagedSkillPermitted(scope, resolved, inspection.id, "view");
          } else if (inspection.path !== undefined) {
            const snapshot = yield* service.snapshot.pipe(Effect.mapError(mapSkillError));
            yield* assertSkillPathPermitted(
              scope,
              resolved,
              skillServices,
              inspection.path,
              "view",
              collectSnapshotExportLocations(snapshot),
            );
          }
        } else if (inspection.type === "diff") {
          yield* assertManagedSkillPermitted(scope, resolved, inspection.id, "diff");
        } else {
          const snapshot = yield* service.snapshot.pipe(Effect.mapError(mapSkillError));
          yield* assertSkillPathPermitted(
            scope,
            resolved,
            skillServices,
            inspection.path,
            "adopt",
            collectSnapshotExportLocations(snapshot),
          );
        }
        return yield* service
          .inspect(toSkillInspect(inspection))
          .pipe(Effect.mapError(mapSkillError));
      }),
    ),
    manage_skills: McpToolAccess.writesEnvironment(({ operation }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* SkillManager.SkillManager;
        const snapshot = yield* service.snapshot.pipe(Effect.mapError(mapSkillError));
        const resolved = yield* resolveSessionSkills(skillServices, service, scope).pipe(
          Effect.mapError(mapSkillError),
        );
        yield* assertManageMutationPermitted(scope, resolved, skillServices, snapshot, operation);
        if (operation.type === "edit") {
          const result = yield* service.edit(operation).pipe(Effect.mapError(mapSkillError));
          return { queued: false, digest: result.digest };
        }
        yield* service.mutate(operation).pipe(Effect.mapError(mapSkillError));
        return { queued: true };
      }),
    ),
    orchestrator_capabilities: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, input);
      }),
    ),
    delegate_task: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.delegateTask(scope, input);
      }),
    ),
    task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.taskStatus(scope, taskId);
      }),
    ),
    task_cancel: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.cancelTask(scope, input);
      }),
    ),
    t3_workflow_stop: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const { threads } = yield* readCaller();
          return yield* threads.stopWorkflow(input).pipe(
            Effect.as({}),
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code:
                    cause.reason === "unavailable" || cause.reason === "stop-failed"
                      ? "orchestration_error"
                      : "invalid_request",
                  message: cause.message,
                }),
            ),
          );
        }),
    ),
    // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
    t3_background_wait: McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const { scope, threads } = yield* readCaller();
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
        return yield* threads
          .awaitBackgroundTasks({
            threadId: caller.thread.threadId,
            taskIds: input.taskIds,
            awaited: input.waiting ?? true,
            needsUserAction: input.needsUserAction === true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code:
                    cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                      ? "task_not_found"
                      : cause.reason === "unmatched" ||
                          cause.reason === "unsupported" ||
                          cause.reason === "user_action_unsupported"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: cause.message,
                }),
            ),
          );
      }),
    ),
    schedule_task: McpToolAccess.either(
      (input) => input.scheduledTaskId === undefined,
      McpToolAccess.startsThreads(
        () => ({}),
        ({ prompt, schedule, ...input }) =>
          Effect.gen(function* () {
            if (prompt === undefined || schedule === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "A new scheduled task needs `prompt` and `schedule`.",
              });
            }
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
          }),
        // A scheduled run starts long after its caller, with nothing to carry the link.
        { refused: "schedule tasks in this environment" },
      ),
      McpToolAccess.writes(
        ({
          scheduledTaskId,
          prompt,
          title,
          schedule,
          enabled,
          freshSession,
          bindToCurrentThread,
          sendMode,
          silentWhenNoOp,
        }) =>
          Effect.gen(function* () {
            if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.updateScheduledTask(scope, {
              scheduledTaskId,
              prompt,
              title,
              schedule,
              enabled,
              freshSession,
              bindToCurrentThread,
              sendMode,
              silentWhenNoOp,
            });
          }),
      ),
    ),
    list_scheduled_tasks: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listScheduledTasks(scope, input);
      }),
    ),
    delete_scheduled_task: McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.deleteScheduledTask(scope, input);
      }),
    ),
    request_secret: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.requestSecret(scope, input);
      }),
    ),
    create_threads: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.createThreads(scope, input);
      }),
    ),
    t3_thread_list: McpToolAccess.afterForwarding(
      McpToolAccess.readsHistory((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.listThreads(scope, input);
        }),
      ),
      (_input, _environmentId, listed) =>
        Effect.map(McpInvocationContext.McpInvocationContext, (scope) => ({
          ...listed,
          threads: listed.threads.map((thread) =>
            OrchestratorMcpService.threadListRowFor(scope, listed.projectId, thread),
          ),
        })),
    ),
    t3_thread_read: McpToolAccess.afterForwarding(
      McpToolAccess.readsHistory((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.readThread(scope, input);
        }),
      ),
      (input, _environmentId, read) =>
        Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
          OrchestratorMcpService.threadReadPageFor(scope, input, read),
        ),
    ),
    t3_thread_update: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
          return yield* service.update(scope, input);
        }),
    ),
    t3_thread_send: McpToolAccess.afterForwarding(
      McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.sendToThread(scope, input);
          }),
      ),
      // There the thread's parent is here, so only this side can make a follow-up a task.
      (input, environmentId, sent) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const remote = yield* RemoteDelegation.RemoteDelegation;
          return yield* remote.followUp(scope, environmentId, input, sent);
        }),
    ),
    t3_thread_wait: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.waitForThread(scope, input);
      }),
    ),
    t3_thread_handoff: McpToolAccess.writesThreads(
      () => [],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const handoff = yield* ThreadHandoff.ThreadHandoff;
          // An agent only asks: the user confirms in the thread and picks the machine.
          const proposed = yield* handoff
            .propose(scope, {
              environmentId: input.environmentId,
              projectId: input.projectId,
              continuationPrompt: input.continuationPrompt,
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code:
                      error.reason === "not_found"
                        ? "thread_not_found"
                        : error.reason === "refused"
                          ? "invalid_request"
                          : "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          return {
            state: "proposed" as const,
            environmentId: proposed.environmentId ?? null,
            label: proposed.label ?? null,
            message: `The user was asked to confirm the move${
              proposed.label === undefined ? "" : ` to ${proposed.label}`
            } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
          };
        }),
    ),
    t3_environment_links: McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const forwarding = yield* PeerForwarding.PeerForwarding;
        return yield* forwarding.links(scope);
      }),
    ),
    // A link lets every agent here reach the other environment, so it is an
    // environment setting: full access, and never for linked work.
    t3_environment_link: McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const requests = yield* PeerLinkRequests.PeerLinkRequests;
        return yield* requests.request(scope, input);
      }),
    ),
    t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
      Effect.gen(function* () {
        const links = yield* PeerLinks.PeerLinks;
        const result = yield* links
          .unlink(environmentId)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
        return { environmentId, ...result };
      }),
    ),
    t3_thread_interrupt: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.interruptThread(scope, input);
        }),
    ),
    t3_thread_force_stop: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.forceStopThread(scope, input);
        }),
    ),
  } satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, makeHandlers);
