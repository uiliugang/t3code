import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { verificationTaskLink } from "@t3tools/client-runtime/work-item";
import type { EnvironmentId, ThreadId, VerificationThreadOrigin } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { textDirection } from "~/textDirection";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { useEnvironment } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { LinkedThread } from "./LinkedThreadPane";

/**
 * A linked environment's thread on the main screen, read through `viaEnvironmentId`. Once this
 * client is connected to the thread's own environment, the thread opens there instead.
 */
export function LinkedThreadPage(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Pair with the thread's environment at once instead of waiting for "Connect to interact". */
  readonly autoConnect?: boolean;
}) {
  const { viaEnvironmentId, environmentId, threadId } = props;
  const gt = useGT();
  const own = useEnvironment(environmentId);
  const connected = own?.connection.phase === "connected";
  const linkedLabel = useLinkedEnvironments(connected ? null : viaEnvironmentId, environmentId).get(
    environmentId,
  );
  const surface = linkedThreadSurface({
    viaEnvironmentId,
    environmentId,
    threadId,
    label: own?.label ?? linkedLabel ?? gt`a linked environment`,
    title: null,
  });
  const [pending, setPending] = useState<{
    surfaceId: string;
    verificationRun: VerificationThreadOrigin;
  } | null>(null);
  const requested = pending?.surfaceId === surface.id ? pending.verificationRun : undefined;
  if (connected && (!requested || own.serverConfig)) {
    const task = verificationTaskLink(
      { environmentId, verificationRun: requested },
      own.serverConfig?.environment.capabilities,
    );
    if (task) return <Navigate to="/requirements" search={{ environmentId, ...task }} replace />;
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
        replace
      />
    );
  }
  return (
    <SidebarInset className="h-(--app-viewport-height) min-h-0 overflow-hidden overscroll-y-none">
      <LinkedThread
        key={surface.id}
        panelRef={null}
        surface={surface}
        visible
        autoConnect={props.autoConnect === true}
        renderHeader={(title, task) => (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt`Thread breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate" dir={textDirection(title)}>
                  {title}
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            {task ? (
              <div className="shrink-0 [-webkit-app-region:no-drag]">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={task.connecting || requested !== undefined}
                  onClick={async () => {
                    const request = {
                      surfaceId: surface.id,
                      verificationRun: task.verificationRun,
                    };
                    setPending(request);
                    if (!(await task.connect()))
                      setPending((current) => (current === request ? null : current));
                  }}
                >
                  {gt`Connect to open task`}
                </Button>
              </div>
            ) : null}
          </WorkspacePageHeader>
        )}
      />
    </SidebarInset>
  );
}
