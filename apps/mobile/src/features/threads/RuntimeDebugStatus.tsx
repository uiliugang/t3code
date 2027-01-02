import { useState } from "react";
import { useGT } from "gt-react-native";
import { View, TextInput } from "react-native";
import {
  AuthFilesystemReadScope,
  AuthTerminalReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export function RuntimeDebugStatus({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const readThread = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const readLogs = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const query = useEnvironmentQuery(
    canRead && readLogs && readThread
      ? threadEnvironment.runtimeDebug({ environmentId, input: { threadId } })
      : null,
  );
  const [note, setNote] = useState("");
  const [expanded, setExpanded] = useState(false);
  const act = useAtomCommand(threadEnvironment.debugAction);
  const session = query.data;
  if (!session || !readLogs || !canRead || !readThread || query.error || session.phase === "ended")
    return null;
  const send = async (stop: boolean) => {
    const result = await act({
      environmentId,
      input: {
        threadId,
        id: session.id,
        revision: session.revision,
        request: stop ? { type: "end" } : { type: "report", source: "manual", evidence: note },
      },
    });
    if (result._tag === "Success") setNote("");
    if (result._tag === "Failure") query.refresh();
  };
  const status = {
    ready: gt`Waiting for evidence`,
    analyzing: gt`Analyzing`,
    proposed: gt`Review plan on desktop`,
    approved: gt`Awaiting file approval`,
    armed: gt`Awaiting command approval`,
    running: gt`Reproducing`,
  };
  return (
    <View className="gap-1 px-3">
      <View className="flex-row items-center gap-1">
        <Button
          size="inline"
          tone="text"
          label={gt`Debug`}
          onPress={() => setExpanded(!expanded)}
        />
        <AppText numberOfLines={1} className="flex-1 text-xs text-muted-foreground">
          {status[session.phase]}
        </AppText>
        {canOperate ? (
          <Button size="inline" label={gt`Stop debugging`} onPress={() => void send(true)} />
        ) : null}
      </View>
      {expanded ? (
        <>
          <AppText numberOfLines={2}>
            {session.target} · {session.rounds.at(-1)?.assessment?.result ?? session.problem}
          </AppText>
          {canOperate && session.phase === "ready" ? (
            <View className="flex-row items-center gap-2">
              <TextInput
                className="min-h-11 flex-1 text-foreground"
                placeholder={gt`Manual result or redacted evidence`}
                value={note}
                onChangeText={setNote}
                maxLength={12000}
              />
              <Button
                size="inline"
                label={gt`Add result`}
                disabled={!note.trim()}
                onPress={() => void send(false)}
              />
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
