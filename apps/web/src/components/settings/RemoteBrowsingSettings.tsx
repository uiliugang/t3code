import { useAtomValue } from "@effect/atom-react";
import {
  allowsPreviewTunnel,
  isManagedSettingPath,
  type EnvironmentId,
  type RemoteBrowsingState,
  type ServerSettings,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { previewEnvironment } from "~/state/preview";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function RemoteBrowsingSettings() {
  const { scope, environment } = useSettingsScope();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const searchable = useSearchableSetting();
  const config = environment?.serverConfig;
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    !environment ||
    !config?.environment.capabilities.remoteBrowsing
  )
    return null;
  if (scope.environmentIds.length !== 1) {
    return (
      <SettingsRow
        {...searchable("remote-browsing")}
        description={<T>Select one environment to view its remote browsing settings.</T>}
      />
    );
  }
  const policy = config.managedPolicy;
  const managed =
    policy &&
    ["remoteBrowsingApprover", "remoteBrowsingIdleMinutes", "remoteBrowsingMaxMinutes"].some(
      (key) => isManagedSettingPath(policy, key),
    );
  const { remoteBrowsingApprover, remoteBrowsingIdleMinutes, remoteBrowsingMaxMinutes } =
    config.settings;
  return (
    <RemoteBrowsingRow
      key={JSON.stringify([
        environment.environmentId,
        remoteBrowsingApprover,
        remoteBrowsingIdleMinutes,
        remoteBrowsingMaxMinutes,
      ])}
      environmentId={environment.environmentId}
      settings={config.settings}
      local={!!window.desktopBridge && environment.environmentId === localId}
      tunnel={allowsPreviewTunnel(config)}
      managed={!!managed}
    />
  );
}

function validMinutes(value: string) {
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440;
}

function RemoteBrowsingRow({
  environmentId,
  settings,
  local,
  tunnel,
  managed,
}: {
  environmentId: EnvironmentId;
  settings: ServerSettings;
  local: boolean;
  tunnel: boolean;
  managed: boolean;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const update = useUpdateEnvironmentSettings(environmentId);
  const permitted = useAtomValue(previewEnvironment.remoteBrowsing.permissionAtom(environmentId));
  const run = useStableCallback(
    useAtomCommand(previewEnvironment.remoteBrowsing, { reportFailure: false }),
  );
  const [state, setState] = useState<RemoteBrowsingState | null>(null);
  const [enabled, setEnabled] = useState(!!settings.remoteBrowsingApprover);
  const [key, setKey] = useState(settings.remoteBrowsingApprover);
  const [idle, setIdle] = useState(String(settings.remoteBrowsingIdleMinutes));
  const [max, setMax] = useState(String(settings.remoteBrowsingMaxMinutes));
  const [saving, setSaving] = useState(false);
  const [ending, setEnding] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read this connection's role and grants only while Labs is visible
  useEffect(() => {
    if (!permitted || ending) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const result = await run({ environmentId, input: { action: "status" } });
      if (disposed) return;
      setState(result._tag === "Success" ? result.value : null);
      timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [environmentId, permitted, run, ending]);

  const host = local && permitted && state?.role === "host";
  const canEdit = host && !managed && !saving;
  const bound = Boolean(settings.remoteBrowsingApprover);
  const keyValid = /^[A-Za-z0-9_-]{43}$/.test(key);
  const limitsValid = validMinutes(idle) && validMinutes(max);
  const changed =
    enabled !== bound ||
    key !== settings.remoteBrowsingApprover ||
    Number(idle) !== settings.remoteBrowsingIdleMinutes ||
    Number(max) !== settings.remoteBrowsingMaxMinutes;
  const canSave = canEdit && changed && (enabled ? tunnel && keyValid && limitsValid : bound);
  const save = () => {
    if (!canSave) return;
    setSaving(true);
    const done = () => setSaving(false);
    update(
      enabled
        ? {
            remoteBrowsingApprover: key,
            remoteBrowsingIdleMinutes: Number(idle),
            remoteBrowsingMaxMinutes: Number(max),
          }
        : { remoteBrowsingApprover: "" },
      { onSaved: done, onFailed: done },
    );
  };
  const end = async (id: string) => {
    setEnding(id);
    const result = await run({ environmentId, input: { action: "end", id } });
    if (result._tag === "Success") setState(result.value);
    if (result._tag === "Failure" || result.value.error) {
      toastManager.add({ type: "error", title: gt`Could not end the browsing session` });
    }
    setEnding(null);
  };
  const row = searchable("remote-browsing");
  return (
    <SettingsRow
      {...row}
      description={
        <T>
          The paired phone approves each session once. All tabs in that session can access public
          and internal sites through this machine.
        </T>
      }
      status={
        <div className="space-y-1">
          <div>
            {bound && tunnel ? <T>Remote browsing is on.</T> : <T>Remote browsing is off.</T>}
          </div>
          {!tunnel ? (
            <div>
              <T>Enable the preview tunnel in Connections first.</T>
            </div>
          ) : null}
          {managed ? (
            <T>Managed by your organization.</T>
          ) : !host ? (
            <T>Only the desktop app on this machine can save changes.</T>
          ) : null}
        </div>
      }
      control={
        <Switch
          aria-label={row.title}
          checked={enabled}
          disabled={!canEdit || (!tunnel && !bound)}
          onCheckedChange={setEnabled}
        />
      }
    >
      {enabled ? (
        <div className="mt-3 space-y-3 text-xs">
          <label className="grid gap-1.5">
            <T>Approval phone key</T>
            <Input
              font="mono"
              size="compact"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit}
              value={key}
              aria-invalid={!!key && !keyValid}
              onChange={(event) => setKey(event.target.value.trim())}
              placeholder={gt`Paste the 43-character key from your phone`}
            />
          </label>
          {key && !keyValid ? (
            <p className="text-destructive">
              <T>Use the 43-character key copied from T3 Code on your phone.</T>
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5">
              <T>Idle timeout (minutes)</T>
              <Input
                size="sm"
                type="number"
                min={1}
                max={1440}
                value={idle}
                disabled={!canEdit}
                aria-invalid={!validMinutes(idle)}
                onChange={(event) => setIdle(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5">
              <T>Maximum duration (minutes)</T>
              <Input
                size="sm"
                type="number"
                min={1}
                max={1440}
                value={max}
                disabled={!canEdit}
                aria-invalid={!validMinutes(max)}
                onChange={(event) => setMax(event.target.value)}
              />
            </label>
          </div>
          {!limitsValid ? (
            <p className="text-destructive">
              <T>Enter a whole number from 1 to 1440.</T>
            </p>
          ) : null}
        </div>
      ) : null}
      {host && (bound || enabled) && !managed ? (
        <div className="mt-3 flex items-center justify-end gap-3">
          {!enabled ? (
            <span className="text-xs text-muted-foreground">
              <T>Saving removes the phone key and ends all sessions.</T>
            </span>
          ) : null}
          {enabled && bound && changed ? (
            <span className="text-xs text-muted-foreground">
              <T>Saving changes ends all browsing sessions.</T>
            </span>
          ) : null}
          <Button size="sm" disabled={!canSave} onClick={save}>
            <T>Save</T>
          </Button>
        </div>
      ) : null}
      {permitted &&
        state?.sessions.map((session) => (
          <div key={session.id} className="mt-3 flex items-center gap-3 border-t py-2 text-xs">
            <span className="min-w-0 flex-1 truncate" data-privacy="project">
              {session.device}
            </span>
            {session.phase === "pending" ? <T>Awaiting approval</T> : <T>Active</T>}
            {host || state.role === "approver" ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={!!ending}
                onClick={() => void end(session.id)}
              >
                <T>Revoke</T>
              </Button>
            ) : null}
          </div>
        ))}
    </SettingsRow>
  );
}
