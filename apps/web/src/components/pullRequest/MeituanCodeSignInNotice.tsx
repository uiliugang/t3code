import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { meituanSignInNotice } from "@t3tools/client-runtime/state/source-control";
import type { EnvironmentId, MeituanCodeSignInIssue } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useContext } from "react";
import { useEnvironment } from "~/state/environments";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { Button } from "../ui/button";

export function MeituanCodeSignInNotice({
  environmentId,
  issue,
  showEnvironment,
  reload,
}: {
  readonly environmentId: EnvironmentId;
  readonly issue: MeituanCodeSignInIssue;
  readonly showEnvironment: boolean;
  readonly reload: (environmentId: EnvironmentId) => Promise<boolean>;
}) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environment = useEnvironment(environmentId);
  const state = useAtomValue(sourceControlEnvironment.meituanSignInState(environmentId));
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(environmentId),
  );
  const { title, detail, action } = meituanSignInNotice(
    issue,
    state,
    canSignIn,
    environment?.connection.phase === "connected",
  );

  return (
    <div className="mx-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 px-4 py-3">
      <div role="status" className="min-w-0">
        {showEnvironment && environment ? (
          <p className="break-words text-xs text-muted-foreground">{environment.label}</p>
        ) : null}
        <p className="text-sm font-medium">{m(title)}</p>
        {detail ? <p className="text-xs text-muted-foreground">{m(detail)}</p> : null}
      </div>
      {action ? (
        <Button
          size="sm"
          variant={action.kind === "signIn" ? "default" : "outline"}
          disabled={action.disabled}
          onClick={() => {
            if (action.kind === "cancel") {
              void sourceControlEnvironment.cancelMeituanCodeSignIn(registry, environmentId);
              return;
            }
            const run =
              action.kind === "refresh"
                ? sourceControlEnvironment.retryMeituanList
                : sourceControlEnvironment.reconnectMeituanCode;
            void run(registry, environmentId, () => reload(environmentId));
          }}
        >
          {m(action.label)}
        </Button>
      ) : null}
    </div>
  );
}
