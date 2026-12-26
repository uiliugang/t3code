import {
  resolveDraftProjectSelection,
  workspaceCreateInput,
} from "@t3tools/client-runtime/operations/create-workspace";
import {
  orderPickerEnvironments,
  resolveTagQuickStartAction,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  ProjectId,
  type TagId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { useEffect, useRef } from "react";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { waitForProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type {
  PickerSubmissionResult,
  RepositoryScopePickerEnvironment,
} from "./RepositoryScopePickerSheet";

export interface TagPickerLaunchState {
  readonly initialTagFilter: TagId | null;
  readonly initialSelectedKeys: ReadonlyArray<string>;
}

export function useTagQuickStart(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly tagRegistry: MergedTagRegistry;
  readonly environments: ReadonlyArray<RepositoryScopePickerEnvironment>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onOpenPicker: (launch: TagPickerLaunchState) => void;
  readonly onResolved: (result: PickerSubmissionResult) => void;
}) {
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const groupAttempts = useRef(new Map<string, { projectId: ProjectId; commandId: CommandId }>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks hook mount/unmount across StrictMode & Fast Refresh so in-flight RPC continuations skip stale UI callbacks
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  return (tagId: TagId, options?: { readonly forcePicker?: boolean }) => {
    const orderedEnvironments = orderPickerEnvironments(
      input.environments,
      input.selectedEnvironmentId,
    );
    const environmentLabelsById = new Map(
      orderedEnvironments.map((env) => [env.environmentId, env.label] as const),
    );
    const connectedEnvironmentIds = new Set(
      orderedEnvironments.filter((env) => env.connected).map((env) => env.environmentId),
    );
    const action = resolveTagQuickStartAction({
      tagId,
      projects: input.projects,
      tagRegistry: input.tagRegistry,
      environmentLabelsById,
      environmentScope: input.selectedEnvironmentId ?? "all",
      preferredEnvironmentId: input.selectedEnvironmentId,
      availableEnvironmentIds: orderedEnvironments.map((env) => env.environmentId),
      connectedEnvironmentIds,
      forcePicker: options?.forcePicker,
    });

    if (action.kind === "open-picker") {
      input.onOpenPicker({
        initialTagFilter: action.initialTagFilter,
        initialSelectedKeys: action.initialSelectedKeys,
      });
      return;
    }

    if (action.kind === "start-repositories" && action.projects.length === 1) {
      const project = action.projects[0]!;
      input.onResolved({
        kind: "single-repo",
        environmentId: project.environmentId,
        project,
        initialScratchTagIds: null,
      });
      return;
    }

    if (pendingRef.current) return;

    if (action.kind === "start-scratch") {
      const targetConfig = appAtomRegistry.get(
        serverEnvironment.configValueAtom(action.targetEnvironmentId),
      );
      if (
        !connectedEnvironmentIds.has(action.targetEnvironmentId) ||
        targetConfig?.environment.capabilities.repositoryTags !== true
      ) {
        input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
        return;
      }
      pendingRef.current = true;
      void openScratch({ environmentId: action.targetEnvironmentId, input: {} })
        .then((result) => {
          pendingRef.current = false;
          if (!mountedRef.current) return;
          if (result._tag === "Success") {
            input.onResolved({
              kind: "scratch",
              environmentId: action.targetEnvironmentId,
              project: result.value,
              initialScratchTagIds: action.initialScratchTagIds,
            });
            return;
          }
          input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
        })
        .catch(() => {
          pendingRef.current = false;
          if (!mountedRef.current) return;
          input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
        });
      return;
    }

    const targetServerConfig = appAtomRegistry.get(
      serverEnvironment.configValueAtom(action.targetEnvironmentId),
    );
    if (
      !connectedEnvironmentIds.has(action.targetEnvironmentId) ||
      targetServerConfig?.environment.capabilities.multiRepositoryWorkspaces !== true ||
      !readEnvironmentScope(action.targetEnvironmentId, AuthOrchestrationOperateScope)
    ) {
      input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
      return;
    }

    const sortedRoots = [...action.projects].sort((left, right) =>
      normalizeProjectPathForComparison(left.workspaceRoot).localeCompare(
        normalizeProjectPathForComparison(right.workspaceRoot),
      ),
    );
    const envProjects = input.projects.filter(
      (candidate) => candidate.environmentId === action.targetEnvironmentId,
    );
    const resolvedExisting = resolveDraftProjectSelection(sortedRoots, envProjects);
    if (resolvedExisting?.kind === "existing-group") {
      input.onResolved({
        kind: "multi-repo",
        environmentId: action.targetEnvironmentId,
        project: resolvedExisting.project,
        initialScratchTagIds: null,
      });
      return;
    }

    if (resolvedExisting?.kind !== "adhoc-group" || resolvedExisting.flattened.roots.length < 2) {
      input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
      return;
    }

    const attemptKey = JSON.stringify([
      action.targetEnvironmentId,
      sortedRoots.map((root) => normalizeProjectPathForComparison(root.workspaceRoot)),
    ]);
    let attempt = groupAttempts.current.get(attemptKey);
    if (!attempt) {
      attempt = { projectId: ProjectId.make(uuidv4()), commandId: CommandId.make(uuidv4()) };
      groupAttempts.current.set(attemptKey, attempt);
    }
    const createInput = {
      ...workspaceCreateInput({
        projectId: attempt.projectId,
        title: resolvedExisting.title,
        roots: resolvedExisting.flattened.roots,
        legacyPrimaryRoot: targetServerConfig?.environment.capabilities.repositoryTags !== true,
      }),
      commandId: attempt.commandId,
    };

    pendingRef.current = true;
    void createProject({ environmentId: action.targetEnvironmentId, input: createInput })
      .then(async (result) => {
        if (result._tag !== "Success") {
          pendingRef.current = false;
          if (!mountedRef.current) return;
          input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
          return;
        }
        groupAttempts.current.delete(attemptKey);
        const created = await waitForProject(
          { environmentId: action.targetEnvironmentId, projectId: result.value.id },
          15_000,
        );
        pendingRef.current = false;
        if (!mountedRef.current) return;
        if (!created) {
          input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
          return;
        }
        input.onResolved({
          kind: "multi-repo",
          environmentId: action.targetEnvironmentId,
          project: created,
          initialScratchTagIds: null,
        });
      })
      .catch(() => {
        pendingRef.current = false;
        if (!mountedRef.current) return;
        input.onOpenPicker({ initialTagFilter: tagId, initialSelectedKeys: [] });
      });
  };
}
