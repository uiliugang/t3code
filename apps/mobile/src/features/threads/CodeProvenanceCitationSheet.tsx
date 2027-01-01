import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { type CodeProvenanceResult, type ScopedThreadRef } from "@t3tools/contracts";
import {
  codeProvenanceCitationMatches,
  codeProvenanceCitationVerifiedLines,
  codeProvenanceEvidenceDigest,
  type CodeProvenanceCitationLocator,
} from "@t3tools/shared/codeProvenanceCitations";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import {
  codeProvenanceCitationJumpTarget,
  codeProvenanceCitationLastRemoval,
  codeProvenanceCitationSessionAllowed,
} from "../../lib/codeProvenanceCitations";
import { useStableCallback } from "../../lib/useStableCallback";
import { appAtomRegistry } from "../../state/atom-registry";
import { reviewEnvironment } from "../../state/review";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { fileRoutePathSegments } from "../files/filePath";

type VerificationState =
  | { readonly status: "checking" }
  | { readonly status: "unavailable" }
  | { readonly status: "ready"; readonly result: CodeProvenanceResult };

function readSessionResult(environmentId: CodeProvenanceCitationLocator["environmentId"]) {
  return appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
}

function readSessionId(environmentId: CodeProvenanceCitationLocator["environmentId"]) {
  const result = readSessionResult(environmentId);
  return !result.waiting && result._tag === "Success" ? (result.value.sessionId ?? null) : null;
}

function citationSessionAllowed(locator: CodeProvenanceCitationLocator) {
  return codeProvenanceCitationSessionAllowed(locator, readSessionResult(locator.environmentId));
}

function readShellKey(
  environmentId: CodeProvenanceCitationLocator["environmentId"],
  locator: CodeProvenanceCitationLocator,
) {
  const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  return `${shell.generation}:${codeProvenanceCitationLastRemoval(locator, shell)}`;
}

function UnavailableSheet(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <Sheet title={gt`Quote`} onClose={props.onClose}>
      <View
        style={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <Text textRole="body" className="text-foreground-muted">
          {gt`Source unavailable`}
        </Text>
      </View>
    </Sheet>
  );
}

function CheckingSheet(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <Sheet title={gt`Quote`} onClose={props.onClose}>
      <View
        className="flex-row items-center gap-3"
        style={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <AppActivityIndicator />
        <Text textRole="body" className="text-foreground-muted">
          {gt`Loading...`}
        </Text>
      </View>
    </Sheet>
  );
}

function ActiveCitationSheet(props: {
  readonly locator: CodeProvenanceCitationLocator;
  readonly sessionId: string;
  readonly shellKey: string;
  readonly onRetry: () => void;
  readonly onOpenThread: (thread: ScopedThreadRef) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { locator, onClose, onOpenThread, sessionId, shellKey } = props;
  const environmentId = locator.environmentId;
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  const runRequest = useStableCallback(
    (input: Parameters<typeof request>[0], options: Parameters<typeof request>[1]) =>
      request(input, options),
  );
  const [state, setState] = useState<VerificationState>({ status: "checking" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-checks the quoted source over the environment RPC and aborts when the origin session, scopes or shell revision change
  useEffect(() => {
    const controller = new AbortController();
    if (readSessionId(environmentId) !== sessionId || !citationSessionAllowed(locator)) {
      // oxlint-disable-next-line react/set-state-in-effect -- The identity changed between render and mount; stop before requesting the source.
      setState({ status: "unavailable" });
      return () => controller.abort();
    }
    void (async () => {
      const response = await runRequest(
        { environmentId, input: locator.input },
        { signal: controller.signal },
      ).catch(() => null);
      if (controller.signal.aborted) return;
      if (
        response === null ||
        readSessionId(environmentId) !== sessionId ||
        readShellKey(environmentId, locator) !== shellKey ||
        !citationSessionAllowed(locator)
      ) {
        setState({ status: "unavailable" });
        return;
      }
      if (response._tag !== "Success" || !codeProvenanceCitationMatches(locator, response.value)) {
        setState({ status: "unavailable" });
        return;
      }
      setState({ status: "ready", result: response.value });
    })();
    return () => controller.abort();
  }, [environmentId, locator, runRequest, sessionId, shellKey]);

  const result = state.status === "ready" ? state.result : null;
  const jumpTarget = result === null ? null : codeProvenanceCitationJumpTarget(locator, result);
  const segment =
    result !== null && locator.source.kind === "segment"
      ? result.segments.find(
          (candidate) => codeProvenanceEvidenceDigest(candidate) === locator.digest,
        )
      : undefined;
  const source = locator.source;
  const turn =
    result !== null && source.kind === "turn"
      ? result.turns.find(
          (candidate) => candidate.threadId === source.threadId && candidate.runId === source.runId,
        )
      : undefined;
  // Only the lines recovered and re-verified against the locator digest are displayed.
  const verifiedLines =
    result === null ? null : codeProvenanceCitationVerifiedLines(locator, result);
  const lineStart = locator.input.startLine;
  const lineEnd = lineStart + (verifiedLines?.length ?? 0) - 1;
  const code =
    verifiedLines === null
      ? ""
      : verifiedLines
          .map((line, index) => `${String(lineStart + index).padStart(4, " ")}  ${line}`)
          .join("\n");
  const jump = () => {
    if (
      state.status !== "ready" ||
      result === null ||
      readSessionId(environmentId) !== sessionId ||
      readShellKey(environmentId, locator) !== shellKey ||
      !citationSessionAllowed(locator)
    ) {
      setState({ status: "unavailable" });
      return;
    }
    const target = codeProvenanceCitationJumpTarget(locator, result);
    if (target === null) {
      setState({ status: "unavailable" });
      return;
    }
    onClose();
    if (target.kind === "message") {
      const thread = scopeThreadRef(target.environmentId, target.threadId);
      requestThreadMessageJump(scopedThreadKey(thread), target.messageId);
      onOpenThread(thread);
      return;
    }
    if (target.kind === "turn-review") {
      navigation.navigate("ThreadReview", {
        environmentId: target.environmentId,
        threadId: target.threadId,
        turnCount: target.turnCount,
        path: target.path,
      });
      return;
    }
    navigation.navigate("ThreadFile", {
      environmentId: String(target.environmentId),
      threadId: String(target.threadId),
      path: fileRoutePathSegments(target.path),
      line: String(target.line),
      cwd: locator.input.cwd,
    });
  };

  return (
    <Sheet title={gt`Quote`} onClose={onClose}>
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 20,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        {result !== null && verifiedLines !== null ? (
          <>
            <View className="gap-1">
              <Text selectable className="font-mono text-sm text-foreground">
                {`${locator.input.path} · L${lineStart}${lineEnd === lineStart ? "" : `–${lineEnd}`}`}
              </Text>
              <Text selectable className="text-xs text-foreground-muted">
                {segment !== undefined
                  ? segment.sha === null
                    ? gt`Uncommitted`
                    : `${segment.sha.slice(0, 12)} · ${segment.title}\n${segment.author}`
                  : turn !== undefined
                    ? `${turn.title}\n${gt`Turn ${{ count: turn.ordinal }}`}`
                    : ""}
              </Text>
            </View>
            <View className="rounded-2xl bg-grouped-card p-4">
              <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
                <Text selectable className="font-mono text-xs text-foreground">
                  {code}
                </Text>
              </ScrollView>
            </View>
            {jumpTarget !== null ? (
              <ListSection>
                <ListActionRow
                  icon="arrow.up.right"
                  label={
                    jumpTarget.kind === "message"
                      ? gt`Go to message`
                      : jumpTarget.kind === "turn-review"
                        ? gt`Open diff`
                        : gt`Open file`
                  }
                  onPress={jump}
                />
              </ListSection>
            ) : null}
          </>
        ) : state.status === "unavailable" || result !== null ? (
          <>
            <Text textRole="body" className="text-foreground-muted">
              {gt`Source unavailable`}
            </Text>
            <ListActionRow icon="arrow.clockwise" label={gt`Retry`} onPress={props.onRetry} />
          </>
        ) : (
          <View className="flex-row items-center gap-3">
            <AppActivityIndicator />
            <Text textRole="body" className="text-foreground-muted">
              {gt`Loading...`}
            </Text>
          </View>
        )}
      </ScrollView>
    </Sheet>
  );
}

function VerifiedCitationSheet(props: {
  readonly locator: CodeProvenanceCitationLocator;
  readonly onClose: () => void;
  readonly onOpenThread: (thread: ScopedThreadRef) => void;
}) {
  const { locator, onClose, onOpenThread } = props;
  const environmentId = locator.environmentId;
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const verifying = sessionResult.waiting;
  const settled = !verifying && sessionResult._tag === "Success";
  const sessionId = settled ? (sessionResult.value.sessionId ?? null) : null;
  const allowed = settled && codeProvenanceCitationSessionAllowed(locator, sessionResult);
  const shellKey = useAtomValue(
    environmentShell.stateValueAtom(environmentId),
    (shell) => `${shell.generation}:${codeProvenanceCitationLastRemoval(locator, shell)}`,
  );
  const [retryCount, setRetryCount] = useState(0);
  if (verifying) return <CheckingSheet onClose={onClose} />;
  if (!allowed || sessionId === null) return <UnavailableSheet onClose={onClose} />;
  return (
    <ActiveCitationSheet
      key={[environmentId, sessionId, shellKey, retryCount].join("\u0000")}
      locator={locator}
      sessionId={sessionId}
      shellKey={shellKey}
      onRetry={() => setRetryCount((count) => count + 1)}
      onOpenThread={onOpenThread}
      onClose={onClose}
    />
  );
}

export function CodeProvenanceCitationSheet(props: {
  readonly locator: CodeProvenanceCitationLocator | null;
  readonly onClose: () => void;
  readonly onOpenThread?: (thread: ScopedThreadRef) => void;
}) {
  if (props.locator === null) return <UnavailableSheet onClose={props.onClose} />;
  return (
    <VerifiedCitationSheet
      locator={props.locator}
      onClose={props.onClose}
      onOpenThread={props.onOpenThread ?? (() => {})}
    />
  );
}
