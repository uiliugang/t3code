import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef, ServerSettings } from "@t3tools/contracts";
import { msg, part, plural, useGT } from "gt-react";
import { CompassIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import {
  resolveFirstMateTarget,
  summarizeFirstMateStatus,
  type FirstMateEnvironmentTarget,
} from "../../lib/firstMate";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";

export interface SidebarFirstMateBarProps {
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>;
  readonly environmentFilterId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}

export function SidebarFirstMateBar({
  connectedEnvironmentIds,
  serverConfigs,
  environmentFilterId,
  primaryEnvironmentId,
  threads,
  routeThreadRef,
  onOpenThread,
}: SidebarFirstMateBarProps) {
  const target = resolveFirstMateTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: environmentFilterId ?? primaryEnvironmentId,
    strictPreferred: environmentFilterId !== null,
  });
  if (target === null) return null;

  return (
    <SidebarFirstMateRow
      target={target}
      threads={threads}
      routeThreadRef={routeThreadRef}
      onOpenThread={onOpenThread}
    />
  );
}

function SidebarFirstMateRow({
  target,
  threads,
  routeThreadRef,
  onOpenThread,
}: {
  readonly target: FirstMateEnvironmentTarget;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const canEnsureFirstMate = useAtomValue(
    serverEnvironment.ensureFirstMate.permissionAtom(target.environmentId),
  );
  const ensureFirstMate = useAtomCommand(serverEnvironment.ensureFirstMate, {
    reportFailure: false,
  });
  const [opening, setOpening] = useState(false);

  const status = summarizeFirstMateStatus({
    environmentId: target.environmentId,
    settings: target.settings,
    threads,
  });
  const isActive =
    routeThreadRef !== null &&
    target.settings.firstMateThreadId !== null &&
    routeThreadRef.environmentId === target.environmentId &&
    routeThreadRef.threadId === target.settings.firstMateThreadId;

  const handleOpen = async () => {
    if (!canEnsureFirstMate || opening) return;
    const loadedThread = status.firstMateThread;
    if (
      loadedThread !== null &&
      loadedThread.archivedAt === null &&
      loadedThread.settledOverride !== "settled"
    ) {
      onOpenThread(scopeThreadRef(target.environmentId, loadedThread.id));
      return;
    }
    setOpening(true);
    const result = await ensureFirstMate({
      environmentId: target.environmentId,
      input: {},
    });
    setOpening(false);
    if (result._tag === "Success") {
      onOpenThread(scopeThreadRef(target.environmentId, result.value.threadId));
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not open First Mate")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  let badgeVariant: "warning" | "info" | "secondary" | null = null;
  let badgeLabel: string | null = null;
  if (opening) {
    badgeVariant = "secondary";
    badgeLabel = gt`Opening…`;
  } else if (status.firstMateNeedsInput) {
    badgeVariant = "warning";
    badgeLabel = gt`Needs input`;
  } else if (status.firstMateWorking) {
    badgeVariant = "info";
    badgeLabel = gt`Working`;
  } else if (status.pendingSupervisedCount > 0) {
    const count = status.pendingSupervisedCount;
    badgeVariant = "warning";
    badgeLabel = gt`${plural({ count }, { one: part`${{ count }} pending`, other: part`${{ count }} pending` })}`;
  } else if (status.workingSupervisedCount > 0) {
    const count = status.workingSupervisedCount;
    badgeVariant = "secondary";
    badgeLabel = gt`${plural({ count }, { one: part`${{ count }} active`, other: part`${{ count }} active` })}`;
  }

  return (
    <SidebarMenu className="mb-1">
      <SidebarMenuItem>
        <SidebarMenuButton
          type="button"
          isActive={isActive}
          disabled={!canEnsureFirstMate || opening}
          aria-busy={opening || undefined}
          data-testid="sidebar-first-mate-button"
          onClick={() => {
            void handleOpen();
          }}
        >
          <CompassIcon />
          <span className="min-w-0 flex-1 truncate">{gt`First Mate`}</span>
          {badgeVariant !== null && badgeLabel !== null ? (
            <Badge size="sm" variant={badgeVariant}>
              {badgeLabel}
            </Badge>
          ) : null}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
