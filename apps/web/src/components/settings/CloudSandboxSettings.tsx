import {
  effectiveCloudSandboxUsername,
  parseDesktopCloudSandboxEndpoint,
  type DesktopBridge,
  type DesktopCloudSandboxConfig,
  type DesktopSshManagedConfigHost,
  type DesktopSshProbeResult,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AlertCircleIcon, ChevronRightIcon, CloudIcon, PlusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { connectSshEnvironment as connectSshEnvironmentAtom } from "~/connection/onboarding";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { formatDesktopSshConnectionError } from "./ConnectionsSettings.logic";
import { SshCopyCommandButton } from "./SshCopyCommandButton";
import { SshHostKeyVerificationPanel } from "./SshHostKeyVerificationPanel";
import { SshPasswordField } from "./SshPasswordField";
import {
  CLOUD_IDE_DEFAULT_PORT,
  CLOUD_IDE_INIT_SSHD_COMMAND,
  CLOUD_IDE_TOKEN_LOOKUP_COMMAND,
  formatSshConfigWarning,
  formatSshTargetDisplay,
  translateSshOnboardingError,
} from "./sshOnboarding.constants";

function formatEndpoint(config: Pick<DesktopCloudSandboxConfig, "hostname" | "port">) {
  const hostname = config.hostname.includes(":") ? `[${config.hostname}]` : config.hostname;
  return config.port === 22 ? hostname : `${hostname}:${config.port}`;
}

type EditorState =
  | { readonly kind: "add"; readonly mode: "key" | "password" }
  | { readonly kind: "edit-password"; readonly previous: DesktopCloudSandboxConfig }
  | { readonly kind: "edit-config"; readonly previous: DesktopSshManagedConfigHost };

export function CloudSandboxSettings({
  bridge,
  initiallyOpen,
}: {
  bridge: Pick<
    DesktopBridge,
    | "cloudSandboxEnabled"
    | "getCloudSandboxConfig"
    | "saveCloudSandboxConfig"
    | "clearCloudSandboxConfig"
    | "resetCloudSandboxConfig"
    | "probeSshTarget"
    | "trustSshHostKey"
    | "installSshPublicKey"
    | "listManagedSshConfigHosts"
    | "upsertSshConfigHost"
    | "removeSshConfigHost"
    | "promoteCloudSandboxHost"
  >;
  initiallyOpen: boolean;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });

  const canProbe = typeof bridge.probeSshTarget === "function";
  const canInstallKey = typeof bridge.installSshPublicKey === "function";
  const canPromote = typeof bridge.promoteCloudSandboxHost === "function";
  const canManageConfig =
    typeof bridge.listManagedSshConfigHosts === "function" &&
    typeof bridge.upsertSshConfigHost === "function" &&
    typeof bridge.removeSshConfigHost === "function";

  const [open, setOpen] = useState(initiallyOpen);
  const [enabled, setEnabled] = useState<boolean>();
  const [switchError, setSwitchError] = useState(false);
  const [configs, setConfigs] = useState<readonly DesktopCloudSandboxConfig[]>([]);
  const [managedHosts, setManagedHosts] = useState<readonly DesktopSshManagedConfigHost[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [username, setUsername] = useState("");
  const [alias, setAlias] = useState("");
  const [password, setPassword] = useState("");
  const [writeSshConfig, setWriteSshConfig] = useState(true);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<DesktopSshProbeResult | null>(null);
  const [probeResultIntentKey, setProbeResultIntentKey] = useState<string | null>(null);
  const [hostKeyConfirmCancelled, setHostKeyConfirmCancelled] = useState(false);
  const [trustingHostKey, setTrustingHostKey] = useState(false);
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [error, setError] = useState<
    "load" | "save" | "clear" | "reset" | "password" | "port" | { readonly message: string } | null
  >(null);
  const [pending, setPending] = useState(true);
  const [saved, setSaved] = useState(false);
  const [usernameEdited, setUsernameEdited] = useState(false);
  const [portManuallyEdited, setPortManuallyEdited] = useState(false);
  const portAutoFillBlockedRef = useRef(false);
  const aliasEditedRef = useRef(false);
  const probeRequestIdRef = useRef(0);
  const sessionVersionRef = useRef(0);
  const activeTrustRequestIdRef = useRef<number | null>(null);

  const cannotRead = error === "load" || error === "reset";
  const portInput = port.trim();
  const parsedPortValue =
    portInput.length === 0
      ? null
      : /^\d+$/u.test(portInput)
        ? Number.parseInt(portInput, 10)
        : Number.NaN;
  const portValid =
    parsedPortValue === null ||
    (Number.isInteger(parsedPortValue) && parsedPortValue >= 1 && parsedPortValue <= 65535);
  const resolvedPortInput = portValid ? (parsedPortValue ?? 22) : null;

  const parseInlineHost = (rawHost: string) => {
    const parsed = parseDesktopCloudSandboxEndpoint(rawHost.trim(), -1);
    if (!parsed) return null;
    return { hostname: parsed.hostname, port: parsed.port === -1 ? null : parsed.port };
  };
  const resolveProbeTarget = (): {
    readonly hostname: string;
    readonly port: number | null;
  } | null => {
    if (!portValid) return null;
    const inline = parseInlineHost(host);
    if (inline !== null) {
      if (inline.port !== null && !portManuallyEdited) {
        return { hostname: inline.hostname, port: inline.port };
      }
      return { hostname: inline.hostname, port: parsedPortValue };
    }
    const plain = parseDesktopCloudSandboxEndpoint(host.trim(), 22);
    if (!plain) return null;
    return { hostname: plain.hostname, port: parsedPortValue };
  };
  const endpoint = (() => {
    if (!editor || !portValid) return null;
    const inline = parseInlineHost(host);
    if (inline === null) return null;
    const inlinePort = inline.port;
    const effectivePort =
      inlinePort !== null && !portManuallyEdited ? inlinePort : (resolvedPortInput ?? 22);
    return { hostname: inline.hostname, port: effectivePort };
  })();
  const probeIntentKey = (): string | null => {
    if (!portValid) return null;
    const trimmed = host.trim();
    if (trimmed.length === 0) return null;
    const inline = parseInlineHost(trimmed);
    const hostname = inline?.hostname ?? parseDesktopCloudSandboxEndpoint(trimmed, 22)?.hostname;
    if (!hostname) return null;
    const portSpec = portManuallyEdited ? `manual:${portInput}` : `auto:${inline?.port ?? ""}`;
    const userSpec = usernameEdited ? `manual:${username.trim()}` : "auto";
    return `${hostname}\u0000${portSpec}\u0000${userSpec}`;
  };
  const currentProbeIntentKey = probeIntentKey();
  const currentUsername =
    username.trim() || (endpoint?.port === CLOUD_IDE_DEFAULT_PORT ? "root" : "");
  const previousUsername =
    editor?.kind === "edit-password" ? (effectiveCloudSandboxUsername(editor.previous) ?? "") : "";
  const retainsPassword =
    editor?.kind === "edit-password" &&
    endpoint !== null &&
    editor.previous.hostname === endpoint.hostname &&
    editor.previous.port === endpoint.port &&
    previousUsername === currentUsername;

  const refreshManagedHosts = async () => {
    if (!bridge.listManagedSshConfigHosts) return;
    try {
      setManagedHosts(await bridge.listManagedSshConfigHosts());
    } catch {
      setManagedHosts([]);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads this desktop's credential metadata and managed SSH hosts through IPC
  useEffect(() => {
    let current = true;
    void bridge.cloudSandboxEnabled?.().then(
      (value) => {
        if (current) setEnabled(value);
      },
      () => {
        if (current) setSwitchError(true);
      },
    );
    void bridge.listManagedSshConfigHosts?.().then(
      (result) => {
        if (current) setManagedHosts(result);
      },
      () => {
        if (current) setManagedHosts([]);
      },
    );
    void bridge.getCloudSandboxConfig().then(
      (result) => {
        if (!current) return;
        setConfigs(result);
        setPending(false);
      },
      () => {
        if (!current) return;
        setError("load");
        setPending(false);
      },
    );
    return () => {
      current = false;
    };
  }, [bridge]);

  const toggleEnabled = async (value: boolean) => {
    if (!bridge.cloudSandboxEnabled) return;
    setPending(true);
    setSwitchError(false);
    try {
      setEnabled(await bridge.cloudSandboxEnabled(value));
    } catch {
      setSwitchError(true);
    }
    setPending(false);
  };

  const resetEditedFlags = () => {
    setUsernameEdited(false);
    setPortManuallyEdited(false);
    portAutoFillBlockedRef.current = false;
    aliasEditedRef.current = false;
  };

  const resetFormState = () => {
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    resetEditedFlags();
    setEditor(null);
    setHost("");
    setPort("");
    setUsername("");
    setAlias("");
    setPassword("");
    setWriteSshConfig(true);
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setProbing(false);
    setTrustingHostKey(false);
  };

  const openAdd = () => {
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    resetEditedFlags();
    setEditor({ kind: "add", mode: canInstallKey ? "key" : "password" });
    setHost("");
    setPort("");
    setUsername("");
    setAlias("");
    setPassword("");
    setWriteSshConfig(true);
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setError(null);
    setSaved(false);
  };

  const editPasswordHost = (previous: DesktopCloudSandboxConfig) => {
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    setUsernameEdited(true);
    setPortManuallyEdited(false);
    portAutoFillBlockedRef.current = true;
    aliasEditedRef.current = true;
    setEditor({ kind: "edit-password", previous });
    setHost(previous.hostname);
    setPort(String(previous.port));
    setUsername(effectiveCloudSandboxUsername(previous) ?? "");
    setAlias(previous.alias ?? "");
    setPassword("");
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setError(null);
    setSaved(false);
  };

  const editManagedHost = (previous: DesktopSshManagedConfigHost) => {
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    setUsernameEdited(true);
    setPortManuallyEdited(false);
    portAutoFillBlockedRef.current = true;
    aliasEditedRef.current = true;
    setEditor({ kind: "edit-config", previous });
    setHost(previous.hostname);
    setPort(String(previous.port));
    setUsername(previous.username ?? "");
    setAlias(previous.alias);
    setPassword("");
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setError(null);
    setSaved(false);
  };

  const runProbe = async (options?: { readonly manual?: boolean }) => {
    const probeFn = bridge.probeSshTarget;
    const target = resolveProbeTarget();
    if (!probeFn || target === null) return;
    const requestId = probeRequestIdRef.current + 1;
    probeRequestIdRef.current = requestId;
    const intentKey = probeIntentKey();
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    setProbing(true);
    setError(null);
    try {
      const result = await probeFn({
        host: target.hostname,
        port: target.port,
        username: username.trim() || null,
      });
      if (probeRequestIdRef.current !== requestId) return;
      setProbeResult(result);
      setProbeResultIntentKey(intentKey);
      setHostKeyConfirmCancelled(false);
      if (result.port !== null && !portManuallyEdited && !portAutoFillBlockedRef.current) {
        setPort(String(result.port));
      }
      if (!usernameEdited) {
        if (result.kind === "cloud-ide") {
          setUsername(result.suggestedUsername ?? "root");
        } else if (result.suggestedUsername) {
          setUsername(result.suggestedUsername);
        }
      }
      if (result.sshConfigAlias && !aliasEditedRef.current && !alias.trim()) {
        setAlias(result.sshConfigAlias);
      }
    } catch (cause) {
      if (probeRequestIdRef.current !== requestId) return;
      setProbeResult(null);
      setProbeResultIntentKey(null);
      setHostKeyConfirmCancelled(false);
      if (options?.manual !== false) {
        setError({
          message: translateSshOnboardingError(
            cause instanceof Error ? cause.message : gt`Could not probe SSH target.`,
            gt,
          ),
        });
      }
    }
    if (probeRequestIdRef.current === requestId) setProbing(false);
  };

  const onAutoProbe = useEffectEvent((_targetKey: string) => {
    void runProbe({ manual: false });
  });

  const trimmedHost = host.trim();
  const hasEditor = editor !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces automatic SSH target probe while editing a server
  useEffect(() => {
    if (!hasEditor || !canProbe || !portValid || trimmedHost.length === 0) return;
    if (currentProbeIntentKey === null) return;
    const timer = window.setTimeout(() => onAutoProbe(currentProbeIntentKey), 320);
    return () => window.clearTimeout(timer);
  }, [canProbe, currentProbeIntentKey, hasEditor, portValid, trimmedHost]);

  const handleTrustHostKey = async () => {
    const trustFn = bridge.trustSshHostKey;
    if (!trustFn || !probeResult || probeResult.port === null || trustingHostKey) return;
    if (probeResult.hostKeyStatus === "revoked") return;
    const endpointToTrust = { host: probeResult.host, port: probeResult.port };
    const sessionVersion = sessionVersionRef.current;
    const requestId = probeRequestIdRef.current;
    activeTrustRequestIdRef.current = requestId;
    const isCurrent = () =>
      activeTrustRequestIdRef.current === requestId &&
      sessionVersionRef.current === sessionVersion &&
      probeRequestIdRef.current === requestId;
    const scannedFingerprints = probeResult.scannedFingerprints.map((entry) => entry.fingerprint);
    const [firstFingerprint, ...remainingFingerprints] = scannedFingerprints;
    if (firstFingerprint === undefined) return;
    const expectedFingerprints: readonly [string, ...string[]] = [
      firstFingerprint,
      ...remainingFingerprints,
    ];
    const existingFingerprints = probeResult.existingFingerprints.map((entry) => entry.fingerprint);
    const [firstExistingFingerprint, ...remainingExistingFingerprints] = existingFingerprints;
    setTrustingHostKey(true);
    setError(null);
    try {
      const expectedExistingFingerprints: readonly [string, ...string[]] | null =
        firstExistingFingerprint !== undefined
          ? [firstExistingFingerprint, ...remainingExistingFingerprints]
          : null;
      const trustInput =
        probeResult.hostKeyStatus === "mismatch" && expectedExistingFingerprints !== null
          ? {
              host: endpointToTrust.host,
              port: endpointToTrust.port,
              replace: true as const,
              expectedFingerprints,
              expectedExistingFingerprints,
            }
          : {
              host: endpointToTrust.host,
              port: endpointToTrust.port,
              replace: false as const,
              expectedFingerprints,
            };
      await trustFn(trustInput);
      if (!isCurrent()) return;
      activeTrustRequestIdRef.current = null;
      setTrustingHostKey(false);
      await runProbe({ manual: true });
    } catch (cause) {
      if (!isCurrent()) return;
      activeTrustRequestIdRef.current = null;
      setTrustingHostKey(false);
      setError({
        message: translateSshOnboardingError(
          cause instanceof Error ? cause.message : gt`Could not save the SSH host key.`,
          gt,
        ),
      });
    }
  };

  const splitInlineHostValue = (rawHost: string) => {
    const parsed = parseDesktopCloudSandboxEndpoint(rawHost.trim(), -1);
    if (!parsed || parsed.port === -1) return;
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    setProbing(false);
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setPassword("");
    setSaved(false);
    setHost(parsed.hostname);
    if (!portManuallyEdited) {
      portAutoFillBlockedRef.current = true;
      setPort(String(parsed.port));
    }
  };

  const handleHostInputChange = (
    nextValue: string,
    options?: { readonly splitInline?: boolean },
  ) => {
    probeRequestIdRef.current += 1;
    sessionVersionRef.current += 1;
    activeTrustRequestIdRef.current = null;
    setTrustingHostKey(false);
    setProbing(false);
    setPassword("");
    setProbeResult(null);
    setProbeResultIntentKey(null);
    setHostKeyConfirmCancelled(false);
    setSaved(false);
    if (host.trim() !== nextValue.trim()) {
      if (!usernameEdited) setUsername("");
      if (!portManuallyEdited) {
        portAutoFillBlockedRef.current = false;
        setPort("");
      }
      if (!aliasEditedRef.current) setAlias("");
    }
    setHost(nextValue);
    if (options?.splitInline === true) splitInlineHostValue(nextValue);
  };

  const save = async () => {
    if (!editor) return;
    setError(null);
    setSaved(false);
    if (!portValid) {
      setError("port");
      return;
    }

    if (editor.kind === "edit-config") {
      if (!bridge.upsertSshConfigHost) return;
      const effectiveHost = endpoint?.hostname ?? host.trim();
      const effectivePort = endpoint?.port ?? resolvedPortInput ?? 22;
      const effectiveUser =
        username.trim() || (effectivePort === CLOUD_IDE_DEFAULT_PORT ? "root" : "");
      if (!effectiveHost || !effectiveUser) {
        setError({ message: gt`Enter a valid SSH host, port, and username.` });
        return;
      }
      setPending(true);
      try {
        const nextAlias = alias.trim() || effectiveHost;
        const upsertResult = await bridge.upsertSshConfigHost({
          alias: nextAlias,
          host: effectiveHost,
          port: effectivePort,
          username: effectiveUser,
          identityPath: editor.previous.identityFile,
          previousAlias: editor.previous.alias,
        });
        await refreshManagedHosts();
        const warningText = formatSshConfigWarning(gt, nextAlias, {
          configWarningCode: upsertResult.configWarningCode,
          configWarningDetails: upsertResult.configWarningDetails,
          legacyWarning: upsertResult.warning,
        });
        if (warningText) {
          toastManager.add({
            type: "warning",
            title: gt`SSH config notice`,
            description: warningText,
          });
        }
        resetFormState();
        setSaved(true);
      } catch (cause) {
        setError({
          message: translateSshOnboardingError(
            cause instanceof Error ? cause.message : gt`Could not update ~/.ssh/config entry.`,
            gt,
          ),
        });
      }
      setPending(false);
      return;
    }

    if (editor.kind === "add" && editor.mode === "key") {
      if (!bridge.installSshPublicKey) return;
      if (keyInstallBlocked) return;
      if (
        probeResult !== null &&
        (probeResult.hostKeyStatus === "missing" ||
          probeResult.hostKeyStatus === "mismatch" ||
          probeResult.hostKeyStatus === "revoked")
      ) {
        return;
      }
      const probeReachable = probeResult !== null && probeResult.kind !== "unreachable";
      const effectiveHost =
        (probeReachable ? probeResult.host : null) ?? endpoint?.hostname ?? host.trim();
      const effectivePort =
        (probeReachable ? probeResult.port : null) ?? endpoint?.port ?? resolvedPortInput ?? 22;
      const effectiveUser =
        username.trim() ||
        probeResult?.suggestedUsername ||
        (effectivePort === CLOUD_IDE_DEFAULT_PORT ? "root" : "");
      if (!effectiveHost || !effectiveUser) {
        setError({ message: gt`Enter a valid SSH host, port, and username.` });
        return;
      }
      if (probeResult?.pubkeyAuthReady && !password) {
        if (writeSshConfig && bridge.upsertSshConfigHost) {
          setPending(true);
          try {
            const onlyHost = alias.trim() || effectiveHost;
            const upsertResult = await bridge.upsertSshConfigHost({
              alias: onlyHost,
              host: effectiveHost,
              port: effectivePort,
              username: effectiveUser,
              identityPath: probeResult.localIdentity?.displayPath ?? null,
            });
            await refreshManagedHosts();
            const warningText = formatSshConfigWarning(gt, onlyHost, {
              configWarningCode: upsertResult.configWarningCode,
              configWarningDetails: upsertResult.configWarningDetails,
              legacyWarning: upsertResult.warning,
            });
            if (warningText) {
              toastManager.add({
                type: "warning",
                title: gt`SSH config notice`,
                description: warningText,
              });
            }
            resetFormState();
            setSaved(true);
          } catch (cause) {
            setError({
              message: translateSshOnboardingError(
                cause instanceof Error ? cause.message : gt`Could not write ~/.ssh/config entry.`,
                gt,
              ),
            });
          }
          setPending(false);
        } else {
          resetFormState();
          setSaved(true);
        }
        return;
      }
      if (!password) {
        setError("password");
        return;
      }
      setPending(true);
      try {
        const connectionAlias =
          parseInlineHost(host)?.hostname || endpoint?.hostname || effectiveHost;
        const result = await bridge.installSshPublicKey({
          host: effectiveHost,
          port: effectivePort,
          username: effectiveUser,
          password,
          writeSshConfig,
          alias: writeSshConfig ? alias.trim() || effectiveHost : null,
          connectionAlias,
        });
        await refreshManagedHosts();
        const warningText = formatSshConfigWarning(
          gt,
          result.configAlias ?? (alias.trim() || effectiveHost),
          {
            configWarningCode: result.configWarningCode,
            configWarningDetails: result.configWarningDetails,
            legacyWarning: result.configWarning,
          },
        );
        if (warningText) {
          toastManager.add({
            type: "warning",
            title: gt`SSH config notice`,
            description: warningText,
          });
        }
        if (!result.verifiedBatchMode) {
          toastManager.add({
            type: "warning",
            title: gt`Passwordless SSH verification failed`,
            description: gt`The public key was installed, but passwordless SSH verification failed. The saved encrypted password was kept; check the remote PubkeyAuthentication setting and ~/.ssh directory permissions.`,
          });
          setPending(false);
          return;
        }
        resetFormState();
        setSaved(true);
      } catch (cause) {
        setError({
          message: translateSshOnboardingError(formatDesktopSshConnectionError(cause, m), gt),
        });
      }
      setPending(false);
      return;
    }

    if (!password && !retainsPassword) {
      setError("password");
      return;
    }
    setPending(true);
    try {
      const saveInput = {
        host: endpoint?.hostname ?? host.trim(),
        port: endpoint?.port ?? resolvedPortInput ?? 22,
        ...(editor.kind === "edit-password"
          ? {
              username: username.trim() || null,
              alias: alias.trim() || null,
            }
          : {
              ...(username.trim().length > 0 ? { username: username.trim() } : {}),
              ...(alias.trim().length > 0 ? { alias: alias.trim() } : {}),
            }),
        ...(editor.kind === "edit-password" ? { previous: editor.previous } : {}),
        ...(password ? { password } : {}),
      };
      const result = await bridge.saveCloudSandboxConfig(saveInput);
      setConfigs(result);
      resetFormState();
      setSaved(true);
    } catch {
      setError("save");
    }
    setPending(false);
  };

  const clearPasswordHost = async (target?: DesktopCloudSandboxConfig) => {
    setPending(true);
    try {
      const confirmed = await requestConfirmDialog(
        target
          ? `${t("Remove Cloud Sandbox server?")} ${formatEndpoint(target)}`
          : t(
              "Reset Cloud Sandbox credentials?\nThis removes all saved Cloud Sandbox servers and passwords.",
            ),
        { variant: "destructive" },
      );
      if (confirmed) {
        setSaved(false);
        if (target) {
          setConfigs(await bridge.clearCloudSandboxConfig(target));
        } else {
          await bridge.resetCloudSandboxConfig();
          setConfigs([]);
        }
        setError(null);
      }
    } catch {
      setError(target ? "clear" : "reset");
    }
    setPending(false);
  };

  const removeManagedHost = async (target: DesktopSshManagedConfigHost) => {
    if (!bridge.removeSshConfigHost) return;
    setPending(true);
    try {
      const confirmed = await requestConfirmDialog(
        gt`Remove managed SSH host "${{ alias: target.alias }}" from ~/.ssh/config?`,
        { variant: "destructive" },
      );
      if (confirmed) {
        await bridge.removeSshConfigHost(target.alias);
        await refreshManagedHosts();
        setError(null);
      }
    } catch (cause) {
      setError({
        message: translateSshOnboardingError(
          cause instanceof Error ? cause.message : gt`Could not remove ~/.ssh/config entry.`,
          gt,
        ),
      });
    }
    setPending(false);
  };

  const promoteHost = async (target: DesktopCloudSandboxConfig) => {
    if (!bridge.promoteCloudSandboxHost) return;
    const rowKey = `promote:${target.hostname}:${target.port}`;
    setActionKey(rowKey);
    setError(null);
    try {
      const result = await bridge.promoteCloudSandboxHost({
        target,
        writeSshConfig: true,
        removeStoredPassword: true,
      });
      setConfigs(await bridge.getCloudSandboxConfig());
      await refreshManagedHosts();
      const warningText = formatSshConfigWarning(gt, result.configAlias ?? target.hostname, {
        configWarningCode: result.configWarningCode,
        configWarningDetails: result.configWarningDetails,
        legacyWarning: result.configWarning,
      });
      if (result.configWarningCode !== undefined) {
        toastManager.add({
          type: "warning",
          title: gt`SSH config notice`,
          description: gt`The public key was installed, but an earlier rule in ~/.ssh/config overrides ${{ alias: result.configAlias ?? target.hostname }}. The saved encrypted password was kept; the alias upgrade is not complete.`,
        });
      } else if (warningText) {
        toastManager.add({
          type: "warning",
          title: gt`SSH config notice`,
          description: warningText,
        });
      }
      if (result.verifiedBatchMode && result.configWarningCode === undefined) {
        toastManager.add({
          type: "success",
          title: gt`Upgraded to passwordless SSH`,
          description: result.configAlias
            ? gt`${{ host: result.configAlias }} now uses ${{ key: result.identity.displayPath }}.`
            : gt`${{ host: target.hostname }} now uses ${{ key: result.identity.displayPath }}.`,
        });
      } else if (!result.verifiedBatchMode) {
        toastManager.add({
          type: "warning",
          title: gt`Passwordless SSH verification failed`,
          description: gt`The public key was installed, but passwordless SSH verification failed. The saved encrypted password was kept; check the remote PubkeyAuthentication setting and ~/.ssh directory permissions.`,
        });
      }
    } catch (cause) {
      setError({
        message: translateSshOnboardingError(formatDesktopSshConnectionError(cause, m), gt),
      });
    }
    setActionKey(null);
  };

  const connectHost = async (input: {
    readonly key: string;
    readonly alias: string;
    readonly hostname: string;
    readonly port: number;
    readonly username: string | null;
  }) => {
    setActionKey(input.key);
    setError(null);
    const result = await connectSshEnvironment({
      target: {
        alias: input.alias,
        hostname: input.hostname,
        port: input.port,
        username: input.username,
      },
      label: "",
      expectedHostname: input.hostname,
      disableCloudSandboxPassword: true,
    });
    setActionKey(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setError({
          message: translateSshOnboardingError(
            formatDesktopSshConnectionError(squashAtomCommandFailure(result), m),
            gt,
          ),
        });
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: t("Environment connected"),
      description: t("{host} is ready over an SSH-managed tunnel.", { host: input.alias }),
    });
  };

  const totalHosts = managedHosts.length + configs.length;
  const headerSubtitle =
    totalHosts === 0
      ? t("SSH servers saved on this desktop")
      : managedHosts.length === 0 && configs.length === 1 && configs[0]
        ? formatEndpoint(configs[0])
        : gt`${{ total: String(totalHosts) }} hosts · ${{ keys: String(managedHosts.length) }} passwordless`;

  const needsHostKeyConfirm =
    probeResult !== null &&
    (probeResult.hostKeyStatus === "missing" || probeResult.hostKeyStatus === "mismatch");
  const isRevokedHostKey = probeResult?.hostKeyStatus === "revoked";
  const isUnreachable = probeResult?.kind === "unreachable";
  const isCloudIdePort =
    (endpoint?.port ?? probeResult?.port ?? resolvedPortInput ?? 22) === CLOUD_IDE_DEFAULT_PORT;
  const isKeyMode = editor?.kind === "add" && editor.mode === "key";
  const keyModeProbeReady =
    !canProbe ||
    (probeResult !== null &&
      probeResult.kind !== "unreachable" &&
      probeResultIntentKey === currentProbeIntentKey &&
      !probing);
  const keyInstallBlocked =
    isKeyMode &&
    (!keyModeProbeReady ||
      probing ||
      needsHostKeyConfirm ||
      hostKeyConfirmCancelled ||
      isRevokedHostKey);

  return (
    <div id="cloud-sandbox" className="px-3 sm:px-4">
      <div className="flex min-h-18 items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={formId}
          className="-mx-3 flex min-h-18 min-w-0 flex-1 items-center gap-3 px-3 py-3.5 text-start transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring sm:-mx-4 sm:px-4"
          onClick={() => {
            setOpen(!open);
            if (open) {
              resetFormState();
              if (!cannotRead) setError(null);
            }
          }}
        >
          <CloudIcon className="size-5 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t("Cloud Sandbox")}</span>
              <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">
                {headerSubtitle}
              </span>
            </span>
            <span className="text-xs text-muted-foreground sm:text-end">
              {t(
                enabled === false
                  ? "Disabled"
                  : pending
                    ? "Loading…"
                    : totalHosts > 0
                      ? "Configured"
                      : "Not configured",
              )}
            </span>
          </span>
          <ChevronRightIcon
            aria-hidden
            className={
              open
                ? "size-4 shrink-0 rotate-90 text-muted-foreground"
                : "size-4 shrink-0 text-muted-foreground"
            }
          />
        </button>
        {bridge.cloudSandboxEnabled ? (
          <Switch
            aria-label={t("Enable {name}", { name: t("Cloud Sandbox") })}
            checked={enabled ?? false}
            disabled={enabled === undefined || pending}
            onCheckedChange={(value) => void toggleEnabled(value)}
          />
        ) : null}
      </div>
      {switchError ? (
        <p role="alert" className="pb-3 text-sm text-destructive">
          {t("Could not update the Cloud Sandbox setting.")}
        </p>
      ) : null}
      {open ? (
        <div id={formId} className="grid gap-4 border-t pb-5 pt-4 sm:pl-8">
          {enabled === false ? (
            <p className="text-sm text-muted-foreground">
              {t(
                "This desktop uses standard SSH authentication. Saved Cloud Sandbox credentials are retained.",
              )}
            </p>
          ) : null}

          {managedHosts.length > 0 || configs.length > 0 ? (
            <ul className="space-y-1">
              {managedHosts.map((item) => {
                const targetDisplay = formatSshTargetDisplay({
                  hostname: item.hostname,
                  port: item.port,
                  username: item.username,
                });
                const rowKey = `connect:${item.alias}`;
                const busyRow = actionKey !== null;
                return (
                  <li
                    key={`managed:${item.alias}`}
                    className="group -ml-2 grid grid-cols-1 items-center gap-2 rounded-lg py-2.5 pr-1 pl-2 transition-colors hover:bg-muted/60 focus-within:bg-muted/60 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-4"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.alias}
                        </span>
                        <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                          ~/.ssh/config
                        </span>
                      </div>
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {targetDisplay}
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
                      <span aria-hidden className="size-1.75 shrink-0 rounded-full bg-success" />
                      <span>
                        <T>Public key</T>
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center justify-start gap-1 opacity-100 transition-opacity sm:justify-end sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={pending || editor !== null || busyRow}
                        onClick={() =>
                          void connectHost({
                            key: rowKey,
                            alias: item.alias,
                            hostname: item.hostname,
                            port: item.port,
                            username: item.username,
                          })
                        }
                      >
                        {actionKey === rowKey ? gt`Connecting…` : gt`Connect`}
                      </Button>
                      {canManageConfig ? (
                        <>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-muted"
                            disabled={pending || editor !== null || busyRow}
                            onClick={() => editManagedHost(item)}
                          >
                            {gt`Edit`}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-destructive"
                            disabled={pending || editor !== null || busyRow}
                            onClick={() => void removeManagedHost(item)}
                          >
                            {gt`Remove`}
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </li>
                );
              })}

              {configs.map((config) => {
                const address = formatEndpoint(config);
                const resolvedUser = effectiveCloudSandboxUsername(config);
                const targetDisplay = formatSshTargetDisplay({
                  hostname: config.hostname,
                  port: config.port,
                  username: resolvedUser,
                });
                const promoteKey = `promote:${config.hostname}:${config.port}`;
                const busyRow = actionKey !== null;
                return (
                  <li
                    key={`pwd:${address}`}
                    className="group -ml-2 grid grid-cols-1 items-center gap-2 rounded-lg py-2.5 pr-1 pl-2 transition-colors hover:bg-muted/60 focus-within:bg-muted/60 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-4"
                  >
                    <div className="min-w-0">
                      <span className="block truncate font-mono text-sm font-medium text-foreground">
                        {config.alias || address}
                      </span>
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {targetDisplay}
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
                      <span aria-hidden className="size-1.75 shrink-0 rounded-full bg-info" />
                      <span>
                        <T>Encrypted password</T>
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center justify-start gap-1 opacity-100 transition-opacity sm:justify-end sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                      {canPromote ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={pending || editor !== null || busyRow}
                          onClick={() => void promoteHost(config)}
                        >
                          {actionKey === promoteKey ? gt`Upgrading…` : gt`Upgrade to key`}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        disabled={pending || editor !== null || busyRow}
                        onClick={() => editPasswordHost(config)}
                      >
                        {t("Edit server")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        disabled={pending || editor !== null || busyRow}
                        onClick={() => void clearPasswordHost(config)}
                      >
                        {t("Remove server")}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {editor ? (
            <form
              className="grid gap-4 border-t pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending && !needsHostKeyConfirm && !isRevokedHostKey && !keyInstallBlocked) {
                  void save();
                }
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">
                  {editor.kind === "add"
                    ? gt`Add host`
                    : editor.kind === "edit-config"
                      ? gt`Edit SSH host`
                      : t("Edit server")}
                </span>
                {editor.kind === "add" && canInstallKey ? (
                  <div
                    className="inline-flex items-center gap-1 rounded-lg border border-border/70 bg-muted/60 p-0.5"
                    role="group"
                    aria-label={gt`Authentication mode`}
                  >
                    <button
                      type="button"
                      aria-pressed={editor.mode === "key"}
                      className={cn(
                        "h-7 rounded-md border px-2.5 text-xs font-medium transition-colors",
                        editor.mode === "key"
                          ? "border-border bg-card text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                      disabled={pending}
                      onClick={() => {
                        setEditor({ kind: "add", mode: "key" });
                        setError(null);
                      }}
                    >
                      {gt`Install public key`}
                    </button>
                    <button
                      type="button"
                      aria-pressed={editor.mode === "password"}
                      className={cn(
                        "h-7 rounded-md border px-2.5 text-xs font-medium transition-colors",
                        editor.mode === "password"
                          ? "border-border bg-card text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                      disabled={pending}
                      onClick={() => {
                        setEditor({ kind: "add", mode: "password" });
                        setError(null);
                      }}
                    >
                      {gt`Save encrypted password`}
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="space-y-2">
                <label className="block min-w-0">
                  <span className="mb-1.5 block text-xs font-medium text-foreground">
                    {t("SSH host")}
                  </span>
                  <div className="flex items-center gap-2">
                    <Input
                      value={host}
                      onChange={(event) => handleHostInputChange(event.target.value)}
                      onPaste={(event) => {
                        const pasted = event.clipboardData.getData("text");
                        const input = event.currentTarget;
                        const start = input.selectionStart ?? host.length;
                        const end = input.selectionEnd ?? host.length;
                        const nextValue = `${host.slice(0, start)}${pasted}${host.slice(end)}`;
                        event.preventDefault();
                        handleHostInputChange(nextValue, { splitInline: true });
                      }}
                      onBlur={() => splitInlineHostValue(host)}
                      placeholder="192.0.2.10"
                      required
                      spellCheck={false}
                      disabled={pending}
                    />
                    {canProbe ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={pending || probing || host.trim().length === 0}
                        onClick={() => void runProbe({ manual: true })}
                      >
                        {probing ? gt`Probing…` : gt`Probe`}
                      </Button>
                    ) : null}
                  </div>
                </label>

                {probeResult && probeResult.kind !== "unreachable" ? (
                  <div className="flex items-start gap-2 text-xs text-muted-foreground">
                    <span
                      aria-hidden
                      className={cn(
                        "mt-1.5 size-1.75 shrink-0 rounded-full",
                        probeResult.hostKeyStatus === "revoked"
                          ? "bg-destructive"
                          : probeResult.hostKeyStatus === "mismatch"
                            ? "bg-warning"
                            : probeResult.hostKeyStatus === "missing"
                              ? "bg-info"
                              : "bg-success",
                      )}
                    />
                    <span>
                      {probeResult.hostKeyStatus === "revoked"
                        ? gt`The SSH host key is marked revoked in ~/.ssh/known_hosts and cannot be trusted.`
                        : probeResult.kind === "cloud-ide"
                          ? probeResult.pubkeyAuthReady
                            ? gt`Cloud IDE detected (8089) · Passwordless SSH key ready.`
                            : probeResult.hostKeyStatus === "mismatch"
                              ? gt`Cloud IDE detected (8089) · Host key changed.`
                              : probeResult.hostKeyStatus === "missing"
                                ? gt`Cloud IDE detected (8089) · Verify host key to continue.`
                                : gt`Cloud IDE detected (8089) · Host key trusted.`
                          : probeResult.hostKeyStatus === "ca-trusted"
                            ? gt`SSH host is trusted via @cert-authority.`
                            : gt`SSH detected on port ${{ port: String(probeResult.port ?? 22) }}.`}
                    </span>
                  </div>
                ) : null}
              </div>

              {isUnreachable ? (
                <div className="space-y-3 rounded-xl border border-warning/32 bg-warning-surface p-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <AlertCircleIcon aria-hidden className="size-4 shrink-0 text-warning" />
                    <span>
                      <T>SSH service is not running on 8089 or 22</T>
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 px-3 py-2">
                    <code className="min-w-0 truncate font-mono text-xs text-foreground">
                      {CLOUD_IDE_INIT_SSHD_COMMAND}
                    </code>
                    <SshCopyCommandButton command={CLOUD_IDE_INIT_SSHD_COMMAND} label={gt`Copy`} />
                  </div>
                </div>
              ) : null}

              {needsHostKeyConfirm && !hostKeyConfirmCancelled && probeResult?.knownHostsPattern ? (
                <SshHostKeyVerificationPanel
                  knownHostsPattern={probeResult.knownHostsPattern}
                  status={probeResult.hostKeyStatus === "mismatch" ? "mismatch" : "missing"}
                  existingFingerprints={probeResult.existingFingerprints}
                  scannedFingerprints={probeResult.scannedFingerprints}
                  pending={trustingHostKey}
                  onCancel={() => setHostKeyConfirmCancelled(true)}
                  onConfirm={() => void handleTrustHostKey()}
                />
              ) : null}

              {needsHostKeyConfirm && hostKeyConfirmCancelled ? (
                <p className="text-xs text-muted-foreground">
                  <T>Host key confirmation cancelled. Re-probe to continue.</T>
                </p>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_6rem]">
                <label className="min-w-0">
                  <span className="mb-1.5 block text-xs font-medium text-foreground">
                    {gt`Alias (optional)`}
                  </span>
                  <Input
                    value={alias}
                    onChange={(event) => {
                      aliasEditedRef.current = true;
                      setAlias(event.target.value);
                    }}
                    placeholder={gt`Defaults to host`}
                    spellCheck={false}
                    disabled={pending}
                  />
                </label>
                <label className="min-w-0">
                  <span className="mb-1.5 block text-xs font-medium text-foreground">
                    {t("Username")}
                  </span>
                  <Input
                    value={username}
                    onChange={(event) => {
                      setUsernameEdited(true);
                      probeRequestIdRef.current += 1;
                      sessionVersionRef.current += 1;
                      activeTrustRequestIdRef.current = null;
                      setProbing(false);
                      setPassword("");
                      setUsername(event.target.value);
                      setProbeResult(null);
                      setProbeResultIntentKey(null);
                      setHostKeyConfirmCancelled(false);
                      setSaved(false);
                    }}
                    placeholder={gt`System user`}
                    spellCheck={false}
                    disabled={pending}
                  />
                </label>
                <div className="min-w-0">
                  <label className="block min-w-0">
                    <span className="mb-1.5 block text-xs font-medium text-foreground">
                      {t("Port")}
                    </span>
                    <Input
                      value={port}
                      aria-invalid={!portValid}
                      onChange={(event) => {
                        setPortManuallyEdited(true);
                        portAutoFillBlockedRef.current = true;
                        probeRequestIdRef.current += 1;
                        sessionVersionRef.current += 1;
                        activeTrustRequestIdRef.current = null;
                        setProbing(false);
                        setPassword("");
                        setPort(event.target.value);
                        setProbeResult(null);
                        setProbeResultIntentKey(null);
                        setHostKeyConfirmCancelled(false);
                        setSaved(false);
                      }}
                      placeholder="22"
                      inputMode="numeric"
                      spellCheck={false}
                      disabled={pending}
                    />
                  </label>
                  {!portValid ? (
                    <p role="alert" className="mt-1.5 text-xs text-destructive">
                      {gt`SSH port must be between 1 and 65535.`}
                    </p>
                  ) : null}
                </div>
              </div>

              {editor.kind !== "edit-config" && !(isKeyMode && probeResult?.pubkeyAuthReady) ? (
                <SshPasswordField
                  value={password}
                  resetKey={`${editor.kind}:${host}:${port}:${username}`}
                  onChange={(value) => {
                    setPassword(value);
                    setSaved(false);
                  }}
                  fieldLabel={
                    isKeyMode
                      ? gt`One-time verification password (used to install public key)`
                      : undefined
                  }
                  headerAction={
                    isCloudIdePort ? (
                      <SshCopyCommandButton
                        command={CLOUD_IDE_TOKEN_LOOKUP_COMMAND}
                        label={gt`Copy token command`}
                      />
                    ) : undefined
                  }
                  placeholder={retainsPassword ? t("Saved password is hidden") : undefined}
                  disabled={pending}
                />
              ) : null}

              {isKeyMode ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
                    <Checkbox
                      checked={writeSshConfig}
                      disabled={pending}
                      onCheckedChange={(checked) => setWriteSshConfig(checked === true)}
                    />
                    <span>
                      <T>
                        Save to <code>~/.ssh/config</code>
                      </T>
                    </span>
                  </label>
                  {probeResult?.localIdentity ? (
                    <span className="font-mono text-xs text-muted-foreground">
                      {probeResult.localIdentity.bits
                        ? `${probeResult.localIdentity.displayPath} · ${probeResult.localIdentity.keyType} ${probeResult.localIdentity.bits}`
                        : `${probeResult.localIdentity.displayPath} · ${probeResult.localIdentity.keyType}`}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {!needsHostKeyConfirm ? (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => {
                      resetFormState();
                      setError(null);
                    }}
                  >
                    {t("Cancel editing")}
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={pending || isRevokedHostKey || keyInstallBlocked}
                  >
                    {isKeyMode
                      ? probeResult?.pubkeyAuthReady
                        ? gt`Save host`
                        : gt`Install key and save`
                      : t("Save configuration")}
                  </Button>
                </div>
              ) : null}
            </form>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {saved ? (
                <span className="text-xs text-muted-foreground" role="status">
                  {t("Configuration saved")}
                </span>
              ) : null}
              {cannotRead ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void clearPasswordHost()}
                >
                  {t("Reset credentials")}
                </Button>
              ) : null}
              <Button type="button" size="sm" disabled={pending || cannotRead} onClick={openAdd}>
                <PlusIcon />
                {t("Add server")}
              </Button>
            </div>
          )}

          {error ? (
            <Alert variant="error">
              <AlertDescription>
                {typeof error === "object"
                  ? error.message
                  : error === "password"
                    ? t("Enter a password for this SSH host.")
                    : error === "port"
                      ? gt`SSH port must be between 1 and 65535.`
                      : error === "load"
                        ? t("Could not read the Cloud Sandbox credential.")
                        : error === "clear"
                          ? t("Could not clear the Cloud Sandbox credential.")
                          : error === "reset"
                            ? t("Could not reset the Cloud Sandbox credentials.")
                            : t(
                                "Could not save the Cloud Sandbox credential. Check the host, port, and access to secure credential storage.",
                              )}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
