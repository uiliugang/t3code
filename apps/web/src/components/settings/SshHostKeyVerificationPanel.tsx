import type { DesktopSshHostKeyFingerprint } from "@t3tools/contracts";
import { AlertTriangleIcon, ShieldCheckIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";

import { Button } from "../ui/button";

function formatAlgorithmSummary(fingerprints: readonly DesktopSshHostKeyFingerprint[]): string {
  const types = [...new Set(fingerprints.map((entry) => entry.keyType))];
  return types.join(" / ");
}

export function SshHostKeyVerificationPanel({
  knownHostsPattern,
  status,
  existingFingerprints,
  scannedFingerprints,
  pending = false,
  error = null,
  showActions = true,
  onCancel,
  onConfirm,
}: {
  readonly knownHostsPattern: string;
  readonly status: "missing" | "mismatch";
  readonly existingFingerprints: readonly DesktopSshHostKeyFingerprint[];
  readonly scannedFingerprints: readonly DesktopSshHostKeyFingerprint[];
  readonly pending?: boolean;
  readonly error?: string | null;
  readonly showActions?: boolean;
  readonly onCancel?: () => void;
  readonly onConfirm?: () => void;
}) {
  const gt = useGT();
  const isMismatch = status === "mismatch";
  const algorithmSummary = formatAlgorithmSummary(scannedFingerprints);

  return (
    <div
      className={
        isMismatch
          ? "space-y-3 rounded-xl border border-warning/32 bg-warning-surface p-4"
          : "space-y-3 rounded-xl border border-border bg-muted/40 p-4"
      }
      role={isMismatch ? "alert" : "region"}
      aria-label={isMismatch ? gt`Host key changed` : gt`Verify SSH host key`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-foreground">
          {isMismatch ? (
            <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-warning" />
          ) : (
            <ShieldCheckIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span>{isMismatch ? gt`Host key changed` : gt`Verify host key`}</span>
        </span>
        <span className="font-mono text-xs text-muted-foreground">
          {algorithmSummary ? `${knownHostsPattern} · ${algorithmSummary}` : knownHostsPattern}
        </span>
      </div>

      {isMismatch && existingFingerprints.length > 0 ? (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Saved fingerprint</T>
          </p>
          <div className="space-y-1">
            {existingFingerprints.map((entry) => (
              <code
                key={`old-${entry.keyType}-${entry.fingerprint}`}
                className="block rounded-lg border border-border/60 bg-background/80 px-3 py-2 font-mono text-xs text-muted-foreground line-through break-all"
              >
                {entry.fingerprint}
              </code>
            ))}
          </div>
        </div>
      ) : null}

      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">
          {isMismatch ? (
            <T>Remote fingerprint (rebuilding a container or reusing an IP changes its key)</T>
          ) : (
            <T>
              SHA256 fingerprint (saved to <code>~/.ssh/known_hosts</code> after confirmation)
            </T>
          )}
        </p>
        <div className="space-y-1">
          {scannedFingerprints.map((entry) => (
            <code
              key={`new-${entry.keyType}-${entry.fingerprint}`}
              className="block rounded-lg border border-border/60 bg-background/80 px-3 py-2 font-mono text-xs text-foreground break-all"
            >
              {entry.fingerprint}
            </code>
          ))}
        </div>
      </div>

      {error ? (
        <p className="text-xs text-destructive">
          <Var>{error}</Var>
        </p>
      ) : null}

      {showActions ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {onCancel ? (
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onCancel}>
              <T>Cancel</T>
            </Button>
          ) : null}
          {onConfirm ? (
            <Button
              type="button"
              size="sm"
              variant={isMismatch ? "warning-outline" : "default"}
              disabled={pending || scannedFingerprints.length === 0}
              onClick={onConfirm}
            >
              {pending
                ? gt`Saving…`
                : isMismatch
                  ? gt`Replace key and continue`
                  : gt`Trust and continue`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
