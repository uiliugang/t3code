import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { use, useRef, useState } from "react";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { useStableCallback } from "../../lib/useStableCallback";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { environmentPresentations } from "../../state/presentation";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { supportsThreadServerStop } from "./ThreadHeader.logic";

function supportsStop(presentation: EnvironmentPresentation | null) {
  return (
    presentation?.connection.phase === "connected" &&
    supportsThreadServerStop(presentation.serverConfig?.environment.capabilities)
  );
}

export function useThreadServersMenu(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): AppBarMenuItem | null {
  const t = useUiTranslation();
  const messages = useMessages();
  const registry = use(RegistryContext);
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const focused = useIsFocused();
  const presentation = environmentPresentations.presentationAtom(environmentId);
  const available = useAtomValue(presentation, supportsStop);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const permission = previewEnvironment.stopLocalServer.permissionAtom(environmentId);
  const canStop = useAtomValue(permission);
  const discovery =
    threadId !== null && focused && tabActive && available && canRead
      ? previewEnvironment.discoveredServers({ environmentId, input: {} })
      : null;
  const query = useEnvironmentQuery(discovery);
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, { reportFailure: false });
  const pending = useRef(false);
  const [stopping, setStopping] = useState(false);
  const threadKey = threadId === null ? null : scopedThreadKey({ environmentId, threadId });
  const belongsToThread = (server: DiscoveredLocalServer) =>
    server.terminal?.threadId === threadId || server.agent?.threadId === threadId;
  const actionId = (server: DiscoveredLocalServer) =>
    `stop-server:${threadKey}:${server.pid}:${server.port}`;

  const refresh = useStableCallback((key: string | null, failure?: string) => {
    if (discovery === null || key !== threadKey) return;
    query.refresh();
    if (failure) Dialog.alert(t("Could not stop server"), failure);
  });

  // A native menu can outlive its thread or the listener it displayed.
  const stop = useStableCallback(async (id: string) => {
    if (
      pending.current ||
      discovery === null ||
      threadId === null ||
      !supportsStop(registry.get(presentation)) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope) ||
      !registry.get(permission)
    ) {
      return;
    }
    const current = registry.get(discovery);
    if (current._tag !== "Success") return;
    const server = current.value.servers.find(
      (entry) => belongsToThread(entry) && actionId(entry) === id,
    );
    if (!server || server.pid === null) return;

    pending.current = true;
    setStopping(true);
    const result = await stopServer({
      environmentId,
      input: { threadId, pid: server.pid, port: server.port },
    }).finally(() => {
      pending.current = false;
      setStopping(false);
    });
    if (result._tag === "Failure") {
      const failure = isAtomCommandInterrupted(result)
        ? undefined
        : atomCommandFailureMessage(result, messages);
      refresh(threadKey, failure);
    }
  });

  if (discovery === null) return null;
  const items: AppBarMenuItem[] = [];
  if (query.error !== null) {
    items.push({
      id: `retry-servers:${threadKey}`,
      title: t("Retry"),
      subtitle: query.error,
      icon: "arrow.clockwise",
      onPress: () => refresh(threadKey),
    });
  } else {
    for (const server of query.data?.servers ?? []) {
      if (!belongsToThread(server)) continue;
      const id = actionId(server);
      items.push({
        id,
        title: t("Stop localhost:{port}", { port: server.port }),
        subtitle: server.processName ?? undefined,
        icon: "stop.fill",
        destructive: true,
        disabled: !canStop || server.pid === null || stopping,
        onPress: () => void stop(id),
      });
    }
  }
  return items.length > 0
    ? { id: "thread-servers", title: t("Servers"), inline: true, items }
    : null;
}
