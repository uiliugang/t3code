import { useUiTranslation } from "~/hooks/useUiTranslation";
import { T } from "gt-react";
import { useState } from "react";
import * as Option from "effect/Option";
import type { SshDeviceHostConfig } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, MonitorIcon, XIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { useEnvironmentQuery } from "~/state/query";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { DeviceHostAvailability } from "../device/DeviceHostAvailability";
import { useHostConnectionChecks } from "./useHostConnectionChecks";
import {
  deviceHostConnectionKey,
  parseDeviceHostDraft,
  type DeviceHostCheckTarget,
} from "./deviceHostConnectionChecks";

const EXAMPLE_HOST_NAME = "Mac mini";

export function DeviceHostEditor({
  host,
  isNew,
  removed,
  targets,
  busy,
  onSave,
  onClose,
}: {
  host: SshDeviceHostConfig;
  isNew: boolean;
  /** Another client or an agent removed the host being edited, and saving would add it back. */
  removed: boolean;
  targets: ReadonlyArray<DeviceHostCheckTarget>;
  busy: boolean;
  onSave: (host: SshDeviceHostConfig) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      {/* The form owns the draft so a keystroke re-renders it, not the dialog chrome. */}
      <DialogPopup showCloseButton={!busy}>
        <DeviceHostEditorForm
          host={host}
          isNew={isNew}
          removed={removed}
          targets={targets}
          busy={busy}
          onSave={onSave}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function DeviceHostEditorForm({
  host,
  isNew,
  removed,
  targets,
  busy,
  onSave,
  onClose,
}: {
  host: SshDeviceHostConfig;
  isNew: boolean;
  removed: boolean;
  targets: ReadonlyArray<DeviceHostCheckTarget>;
  busy: boolean;
  onSave: (host: SshDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const t = useUiTranslation();
  const [draft, setDraft] = useState(host);
  const sshHosts = useEnvironmentQuery(window.desktopBridge ? desktopSshHostsStateAtom : null);
  const suggestions = filterDiscoveredSshHosts(sshHosts.data ?? [], draft.target);
  const [expandedChecks, setExpandedChecks] = useState<{ key: string; open: boolean } | null>(null);
  const { checks, testConnection } = useHostConnectionChecks(targets);
  const connectionKey = deviceHostConnectionKey(draft);
  const results = checks[connectionKey];
  const checking = Object.values(results ?? {}).some((check) => check.status === "pending");
  const input = parseDeviceHostDraft({ ...draft, label: draft.label.trim() || draft.target });
  const valid = Option.isSome(input);
  const failed = Object.values(results ?? {}).filter((check) => check.status === "failed").length;
  const checksOpen =
    targets.length === 1 ||
    (expandedChecks?.key === connectionKey ? expandedChecks.open : failed > 0);
  const checkSummary = checking
    ? t("Checking environments…")
    : results
      ? failed
        ? t("{failed} of {total} failed", { failed, total: targets.length })
        : t("Connection checks passed")
      : t("Check access before saving");
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (Option.isSome(input) && draft.label.trim() && !busy && !checking && !removed)
          onSave(input.value);
      }}
    >
      <DialogHeader>
        <DialogTitle>{t(isNew ? "Add device host" : "Edit device host")}</DialogTitle>
        <DialogDescription>
          {targets.length === 1
            ? t("Connect from {environment}.", { environment: targets[0]?.label ?? "" })
            : t("Connect from {count} selected environments.", { count: targets.length })}{" "}
          {t("Hosts on the same machine are skipped.")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="block space-y-1.5 text-sm">
          <span>{t("Name")}</span>
          <Input
            autoFocus
            required
            value={draft.label}
            disabled={busy}
            onChange={(event) => {
              const label = event.target.value;
              setDraft((current) => ({ ...current, label }));
            }}
            placeholder={EXAMPLE_HOST_NAME}
          />
        </label>
        <div className="block space-y-1.5 text-sm">
          <label htmlFor="device-host-ssh-target">{t("SSH target")}</label>
          <Autocomplete
            items={suggestions}
            itemToStringValue={(target) => target.alias}
            mode="none"
            openOnInputClick
            value={draft.target}
            onValueChange={(target, details) => {
              const selected =
                details.reason === "item-press"
                  ? suggestions.find((item) => item.alias === target)
                  : undefined;
              setDraft((current) => {
                const { port, ...rest } = current;
                return {
                  ...rest,
                  target:
                    selected?.source === "ssh-config"
                      ? selected.alias
                      : selected
                        ? `${selected.username ? `${selected.username}@` : ""}${selected.hostname}`
                        : target,
                  ...(!selected && port !== undefined ? { port } : {}),
                  ...(selected?.source !== "ssh-config" && selected?.port
                    ? { port: selected.port }
                    : {}),
                  label: current.label || selected?.alias || "",
                };
              });
            }}
          >
            <AutocompleteInput
              id="device-host-ssh-target"
              required
              disabled={busy}
              showTrigger={suggestions.length > 0}
              placeholder={t(
                window.desktopBridge ? "Search hosts or type devbox" : "user@host or SSH alias",
              )}
              spellCheck={false}
            />
            {sshHosts.isPending || suggestions.length > 0 ? (
              <AutocompletePopup>
                {sshHosts.isPending && sshHosts.data === null ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    {t("Loading hosts…")}
                  </div>
                ) : (
                  <AutocompleteList className="max-h-72">
                    {suggestions.map((target) => (
                      <AutocompleteItem
                        key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                        value={target}
                      >
                        <span className="min-w-0 truncate">{target.alias}</span>
                        {formatDesktopSshTarget(target) !== target.alias ? (
                          <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {formatDesktopSshTarget(target)}
                          </span>
                        ) : null}
                      </AutocompleteItem>
                    ))}
                  </AutocompleteList>
                )}
              </AutocompletePopup>
            ) : null}
          </Autocomplete>
          {sshHosts.error ? <p className="text-xs text-destructive">{t(sshHosts.error)}</p> : null}
        </div>
        <details
          open={draft.port !== undefined || draft.identityFile !== undefined || undefined}
          className="text-sm"
        >
          <summary className="cursor-pointer text-muted-foreground">{t("SSH options")}</summary>
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
            <label className="block space-y-1.5">
              <span>{t("Identity file")}</span>
              <Input
                value={draft.identityFile ?? ""}
                disabled={busy}
                onChange={(event) => {
                  const identityFile = event.target.value;
                  setDraft((current) => {
                    const { identityFile: _, ...rest } = current;
                    return identityFile ? { ...rest, identityFile } : rest;
                  });
                }}
                placeholder={t("SSH config default")}
              />
            </label>
            <label className="block space-y-1.5">
              <span>{t("Port")}</span>
              <Input
                type="number"
                min={1}
                max={65535}
                value={draft.port ?? ""}
                disabled={busy}
                onChange={(event) => {
                  const port = event.target.value;
                  setDraft((current) => {
                    const { port: _, ...rest } = current;
                    return port ? { ...rest, port: Number(port) } : rest;
                  });
                }}
                placeholder={t("Default")}
              />
            </label>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t("Optional. Resolved separately on each environment.")}
          </p>
        </details>
        <Collapsible
          open={checksOpen}
          onOpenChange={(open) => setExpandedChecks({ key: connectionKey, open })}
          render={<div className="rounded-lg border border-border/60" />}
        >
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            {targets.length === 1 ? (
              <p role="status" className="text-xs text-muted-foreground">
                {checkSummary}
              </p>
            ) : (
              <div className="min-w-0 text-xs [--inline-button-white-space:normal]">
                <CollapsibleTrigger
                  disabled={!results}
                  aria-label={t("{summary}. Per-machine results", { summary: checkSummary })}
                  render={<InlineButton tone="muted" />}
                >
                  <span role="status" className="text-left">
                    {checkSummary}
                  </span>
                  {results ? (
                    <ChevronDownIcon
                      className={`size-3 shrink-0 ${checksOpen ? "rotate-180" : ""}`}
                    />
                  ) : null}
                </CollapsibleTrigger>
              </div>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || checking || !valid}
              onClick={() => {
                if (Option.isSome(input)) void testConnection(input.value);
              }}
            >
              {checking ? <Spinner size="xs" /> : null} {t("Test connection")}
            </Button>
          </div>
          {results ? (
            <CollapsiblePanel
              render={<ul className="border-t border-border/60 divide-y divide-border/40" />}
            >
              {targets.map((target) => {
                const result = results[target.environmentId];
                if (!result) return null;
                return (
                  <li key={target.environmentId} className="px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate font-medium">{target.label}</span>
                      <span
                        className={`flex shrink-0 items-center gap-1.5 ${result.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                      >
                        {result.status === "pending" ? (
                          <>
                            <Spinner size="xs" />
                            {t("Checking…")}
                          </>
                        ) : result.status === "local" ? (
                          <>
                            <MonitorIcon className="size-3" /> {t("Already available locally")}
                          </>
                        ) : result.status === "failed" ? (
                          <>
                            <XIcon className="size-3" />
                            {t("Failed")}
                          </>
                        ) : (
                          <>
                            <CheckIcon className="size-3" />
                            {t("Connected")}
                          </>
                        )}
                      </span>
                    </div>
                    {result.status === "connected" ? (
                      <div className="mt-1.5">
                        <DeviceHostAvailability platforms={result.platforms} />
                      </div>
                    ) : null}
                    {result.status === "failed" ? (
                      <details className="mt-1.5 text-muted-foreground">
                        <summary className="cursor-pointer">{t("Show error")}</summary>
                        <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words">
                          {result.error}
                        </p>
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </CollapsiblePanel>
          ) : null}
        </Collapsible>
        {removed ? (
          <p className="text-xs text-destructive" role="alert">
            <T>This device host no longer exists.</T>
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {t("Cancel")}
        </Button>
        <Button
          type="submit"
          disabled={busy || checking || !valid || !draft.label.trim() || removed}
        >
          {busy ? <Spinner size="xs" /> : null}
          {t("Save host")}
        </Button>
      </DialogFooter>
    </form>
  );
}
