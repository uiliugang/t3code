import { useUiTranslation } from "~/hooks/useUiTranslation";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { NoiseApproval } from "@t3tools/client-runtime/relay";
import {
  matchesCloudSandboxCredential,
  type DesktopCloudSandboxConfig,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
  type DesktopSshProbeResult,
} from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ChevronsLeftRightEllipsisIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { T, useGT, useMessages } from "gt-react";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { useNavigate } from "@tanstack/react-router";

import { cn } from "../../lib/utils";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import { Input } from "../ui/input";
import { CommandShortcut } from "../ui/command";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { AnimatedHeight } from "../AnimatedHeight";
import { environmentCatalog } from "~/connection/catalog";
import {
  connectPairing as connectPairingAtom,
  enrollEncryptedRelay,
  connectSshEnvironment as connectSshEnvironmentAtom,
} from "~/connection/onboarding";
import { useEnvironmentQuery } from "~/state/query";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { useAtomCommand } from "../../state/use-atom-command";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import {
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  parseRemotePairingFields,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SSH_PROTOCOL_NAME = "SSH";
const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];

export function resolveEffectiveSshUsername(input: {
  readonly enteredUsername: string;
  readonly userEdited: boolean;
  readonly inlineUsername: string | null;
  readonly suggestedUsername: string | null;
  readonly systemUsername: string | null;
}): string | null {
  const entered = input.enteredUsername.trim();
  if (input.userEdited && entered.length > 0) {
    return entered;
  }
  return entered || input.inlineUsername || input.suggestedUsername || input.systemUsername || null;
}

type SshTargetReadiness =
  | "idle"
  | "pending-debounce"
  | "probing"
  | "ready"
  | "needs-host-key"
  | "revoked"
  | "unreachable"
  | "proxy";

function sshProbeInputKey(host: string, port: number | null, username: string | null): string {
  return `${host}\u0000${port ?? ""}\u0000${username ?? ""}`;
}
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

export function AddEnvironmentDialog({
  open,
  prefill = null,
  routeTarget,
  error,
  savedEnvironments,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  /** A machine the user chose elsewhere to pair with; they supply only the pairing code. */
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly routeTarget: EnvironmentPresentation | null;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const navigate = useNavigate();
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const enrollNoise = useAtomCommand(enrollEncryptedRelay, { reportFailure: false });
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const relayDiscoveryState = useRelayEnvironmentDiscovery();
  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      const profile = environment.entry.profile;
      if (
        environment.entry.target._tag !== "SshConnectionTarget" ||
        Option.isNone(profile) ||
        profile.value._tag !== "SshConnectionProfile"
      ) {
        continue;
      }
      const target = profile.value.target;
      keys.add(target.alias);
      keys.add(formatDesktopSshTarget(target));
    }
    return keys;
  })();
  const [savedBackendMode, setSavedBackendMode] = useState<"remote" | "ssh">("remote");
  const [savedBackendHost, setSavedBackendHost] = useState(
    prefill?.noisePin ?? prefill?.host ?? "",
  );
  const [pendingHostKey, setPendingHostKey] = useState<string | null>(null);
  const noiseLink = /^t3noise:/i.test(savedBackendHost.trim()) ? savedBackendHost.trim() : null;
  const [savedBackendPairingCode, setSavedBackendPairingCode] = useState("");
  const [savedBackendSshHost, setSavedBackendSshHost] = useState("");
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState("");
  const [savedBackendSshPort, setSavedBackendSshPort] = useState("");
  const [sshUserEdited, setSshUserEdited] = useState(false);
  const [sshPortEdited, setSshPortEdited] = useState(false);
  const [manualPassword, setManualPassword] = useState<string | null>(null);
  const [installPublicKey, setInstallPublicKey] = useState(false);
  const [writeSshConfig, setWriteSshConfig] = useState(false);
  const [sshConfigAlias, setSshConfigAlias] = useState("");
  const installPublicKeyEditedRef = useRef(false);
  const writeSshConfigEditedRef = useRef(false);
  const probeRequestIdRef = useRef(0);
  const sessionVersionRef = useRef(0);
  const activeTrustRequestIdRef = useRef(0);
  const savedBackendSshHostInputRef = useRef("");
  const [isProbingSsh, setIsProbingSsh] = useState(false);
  const [sshProbeNonce, setSshProbeNonce] = useState(0);
  const [sshProbeResult, setSshProbeResult] = useState<DesktopSshProbeResult | null>(null);
  const [probeResultInputKey, setProbeResultInputKey] = useState<string | null>(null);
  const [sshProbeError, setSshProbeError] = useState<string | null>(null);
  const [hostKeyVerificationCanceled, setHostKeyVerificationCanceled] = useState(false);
  const [isTrustingHostKey, setIsTrustingHostKey] = useState(false);
  const [hostKeyTrustError, setHostKeyTrustError] = useState<string | null>(null);
  const [sandboxConfigs, setSandboxConfigs] = useState<readonly DesktopCloudSandboxConfig[]>([]);
  const [resolvedSshHost, setResolvedSshHost] = useState<DesktopSshEnvironmentTarget | null>(null);
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  const isSshDiscoveryActive = desktopBridge !== undefined && open && savedBackendMode === "ssh";
  const canProbeSsh = typeof desktopBridge?.probeSshTarget === "function";
  const canInstallPublicKey = typeof desktopBridge?.installSshPublicKey === "function";
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  // The discovery atom is kept alive across dialog opens, so re-read SSH config
  // each time the SSH tab is shown; stale hosts stay visible while it refreshes.
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the SSH tab is shown
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads local credential metadata when SSH onboarding opens
  useEffect(() => {
    if (!isSshDiscoveryActive || !desktopBridge?.getCloudSandboxConfig) return;
    let current = true;
    void (desktopBridge.cloudSandboxEnabled?.() ?? Promise.resolve(true))
      .then((enabled) => (enabled ? desktopBridge.getCloudSandboxConfig() : []))
      .then(
        (configs) => {
          if (current) setSandboxConfigs(configs);
        },
        () => {
          if (current) setSandboxConfigs([]);
        },
      );
    return () => {
      current = false;
    };
  }, [desktopBridge, isSshDiscoveryActive]);
  const sshHost = (() => {
    try {
      return parseManualDesktopSshTarget(
        { host: savedBackendSshHost, username: "", port: savedBackendSshPort },
        m,
      );
    } catch {
      return null;
    }
  })();
  const inlineSshHost = (() => {
    try {
      return parseManualDesktopSshTarget({ host: savedBackendSshHost, username: "", port: "" }, m);
    } catch {
      return null;
    }
  })();
  const sshAlias = sshHost?.alias;
  const hasSandboxConfigs = sandboxConfigs.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces ssh -G while resolving aliases for credential matching
  useEffect(() => {
    if (!isSshDiscoveryActive || !hasSandboxConfigs || !sshAlias || !desktopBridge?.resolveSshHost)
      return;
    let current = true;
    const timer = window.setTimeout(() => {
      void desktopBridge.resolveSshHost(sshAlias).then(
        (resolved) => {
          if (current) setResolvedSshHost(resolved);
        },
        () => {
          if (current) setResolvedSshHost(null);
        },
      );
    }, 240);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [desktopBridge, isSshDiscoveryActive, hasSandboxConfigs, sshAlias]);
  const detectedPort = savedBackendSshPort
    ? Number(savedBackendSshPort)
    : (sshHost?.port ?? sshProbeResult?.port ?? resolvedSshHost?.port ?? 22);
  const effectiveHostname =
    sshProbeResult?.host ??
    (resolvedSshHost?.alias === sshAlias ? resolvedSshHost?.hostname : null) ??
    sshHost?.hostname ??
    "";
  const inlineSshUsername = sshHost?.username ?? null;
  const effectiveSshUsername = resolveEffectiveSshUsername({
    enteredUsername: savedBackendSshUsername,
    userEdited: sshUserEdited,
    inlineUsername: inlineSshUsername,
    suggestedUsername: sshProbeResult?.suggestedUsername ?? null,
    systemUsername: sshProbeResult?.systemUsername ?? null,
  });
  const matchedSandboxConfig =
    effectiveHostname.length > 0
      ? (sandboxConfigs.find((config) =>
          matchesCloudSandboxCredential(
            config,
            {
              hostname: effectiveHostname,
              port: detectedPort,
              username: effectiveSshUsername,
            },
            sshProbeResult?.systemUsername ?? null,
          ),
        ) ?? null)
      : null;
  const sandboxMatched = manualPassword === null && matchedSandboxConfig !== null;

  const probeHostInput = sshHost?.hostname ?? "";
  const probeExplicitPort = sshPortEdited
    ? savedBackendSshPort.trim().length > 0
      ? /^\d+$/u.test(savedBackendSshPort.trim())
        ? Number.parseInt(savedBackendSshPort.trim(), 10)
        : null
      : (inlineSshHost?.port ?? null)
    : (inlineSshHost?.port ?? null);
  const probeExplicitUsername = sshUserEdited
    ? resolveEffectiveSshUsername({
        enteredUsername: savedBackendSshUsername,
        userEdited: true,
        inlineUsername: inlineSshUsername,
        suggestedUsername: sshProbeResult?.suggestedUsername ?? null,
        systemUsername: sshProbeResult?.systemUsername ?? null,
      })
    : inlineSshUsername;
  const needsHostKeyConfirm =
    sshProbeResult !== null &&
    (sshProbeResult.hostKeyStatus === "missing" || sshProbeResult.hostKeyStatus === "mismatch");
  const canConnectUnreachable =
    sshProbeResult?.kind === "unreachable" && sshProbeResult.usesSshConfigProxy === true;
  const currentProbeInputKey = `${sshProbeInputKey(
    probeHostInput,
    probeExplicitPort,
    probeExplicitUsername,
  )}\u0000${sshProbeNonce}`;
  const sshTargetReadiness: SshTargetReadiness = (() => {
    if (!canProbeSsh) return savedBackendSshHost.trim().length > 0 ? "ready" : "idle";
    if (probeHostInput.length === 0) return "idle";
    if (isProbingSsh) return "probing";
    if (sshProbeResult === null || probeResultInputKey !== currentProbeInputKey) {
      return "pending-debounce";
    }
    if (sshProbeResult.hostKeyStatus === "revoked") return "revoked";
    if (sshProbeResult.hostKeyStatus === "missing" || sshProbeResult.hostKeyStatus === "mismatch") {
      return "needs-host-key";
    }
    if (sshProbeResult.kind === "unreachable") {
      return sshProbeResult.usesSshConfigProxy === true ? "proxy" : "unreachable";
    }
    if (sshProbeResult.usesSshConfigProxy === true) return "proxy";
    return "ready";
  })();
  const sshSubmitBlocked =
    savedBackendMode === "ssh" &&
    (isAddingSavedBackend ||
      isProbingSsh ||
      needsHostKeyConfirm ||
      (canProbeSsh && sshTargetReadiness !== "ready" && sshTargetReadiness !== "proxy") ||
      sshTargetReadiness === "revoked" ||
      (sshTargetReadiness === "pending-debounce" && savedBackendSshHost.trim().length > 0) ||
      sshTargetReadiness === "unreachable" ||
      (manualPassword === "" && sshTargetReadiness !== "proxy"));
  const invalidateSshProbe = () => {
    sessionVersionRef.current += 1;
    probeRequestIdRef.current += 1;
    activeTrustRequestIdRef.current += 1;
    setIsProbingSsh(false);
    setHostKeyTrustError(null);
    setIsTrustingHostKey(false);
    setHostKeyVerificationCanceled(false);
  };

  const applySshProbeResult = (
    result: DesktopSshProbeResult,
    edited: {
      readonly userEdited: boolean;
      readonly portEdited: boolean;
      readonly inputKey: string;
    },
  ) => {
    setIsProbingSsh(false);
    setSshProbeResult(result);
    setProbeResultInputKey(edited.inputKey);
    setHostKeyVerificationCanceled(false);
    setSshProbeError(null);
    if (result.port !== null && !edited.portEdited) {
      setSavedBackendSshPort(String(result.port));
    }
    if (result.kind === "cloud-ide" && !edited.userEdited) {
      setSavedBackendSshUsername(result.suggestedUsername ?? "root");
    }
    if (result.sshConfigAlias) {
      setSshConfigAlias((prev) => prev || result.sshConfigAlias || "");
    }
    if (result.kind === "cloud-ide") {
      if (!installPublicKeyEditedRef.current) setInstallPublicKey(true);
      if (!writeSshConfigEditedRef.current) setWriteSshConfig(true);
    }
    if (result.hostKeyStatus === "matched") {
      if (result.pubkeyAuthReady) {
        setManualPassword((prev) => (prev === "" ? null : prev));
      } else {
        const resolvedUser = resolveEffectiveSshUsername({
          enteredUsername: savedBackendSshUsername,
          userEdited: edited.userEdited,
          inlineUsername: inlineSshUsername,
          suggestedUsername: result.suggestedUsername,
          systemUsername: result.systemUsername,
        });
        const nextEffectiveUser =
          result.kind === "cloud-ide" ? (resolvedUser ?? "root") : resolvedUser;
        const hasSandboxMatch = sandboxConfigs.some((config) =>
          matchesCloudSandboxCredential(
            config,
            {
              hostname: result.host,
              port: result.port ?? 22,
              username: nextEffectiveUser,
            },
            result.systemUsername ?? null,
          ),
        );
        if (!hasSandboxMatch) {
          setManualPassword((prev) => prev ?? "");
        }
      }
    }
  };

  const runSshProbeNow = async (input: {
    readonly host: string;
    readonly port: number | null;
    readonly username: string | null;
    readonly userEdited: boolean;
    readonly portEdited: boolean;
    readonly readinessKey?: string;
  }) => {
    const probeFn = desktopBridge?.probeSshTarget;
    if (!probeFn || !input.host) return;
    const requestId = probeRequestIdRef.current + 1;
    probeRequestIdRef.current = requestId;
    activeTrustRequestIdRef.current += 1;
    setIsTrustingHostKey(false);
    setIsProbingSsh(true);
    setSshProbeError(null);
    setHostKeyTrustError(null);
    setHostKeyVerificationCanceled(false);
    const inputKey =
      input.readinessKey ??
      `${sshProbeInputKey(input.host, input.port, input.username)}\u0000${sshProbeNonce}`;
    try {
      const result = await probeFn({
        host: input.host,
        port: input.port,
        username: input.username,
      });
      if (probeRequestIdRef.current !== requestId) return;
      applySshProbeResult(result, {
        userEdited: input.userEdited,
        portEdited: input.portEdited,
        inputKey,
      });
    } catch (cause) {
      if (probeRequestIdRef.current !== requestId) return;
      setIsProbingSsh(false);
      setSshProbeResult(null);
      setProbeResultInputKey(null);
      setSshProbeError(
        translateSshOnboardingError(
          cause instanceof Error ? cause.message : gt`Could not probe SSH target.`,
          gt,
        ),
      );
    }
  };

  const onDebouncedProbeResult = useEffectEvent(
    (result: DesktopSshProbeResult, inputKey: string) => {
      applySshProbeResult(result, {
        userEdited: sshUserEdited,
        portEdited: sshPortEdited,
        inputKey,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces desktop SSH handshake probe (8089/22 + known_hosts + key readiness)
  useEffect(() => {
    const probeFn = desktopBridge?.probeSshTarget;
    if (!isSshDiscoveryActive || !probeFn || !probeHostInput) {
      return;
    }
    let current = true;
    const inputKey = `${sshProbeInputKey(
      probeHostInput,
      probeExplicitPort,
      probeExplicitUsername,
    )}\u0000${sshProbeNonce}`;
    const timer = window.setTimeout(() => {
      const requestId = probeRequestIdRef.current + 1;
      probeRequestIdRef.current = requestId;
      activeTrustRequestIdRef.current += 1;
      setIsTrustingHostKey(false);
      setIsProbingSsh(true);
      setSshProbeError(null);
      setHostKeyTrustError(null);
      setHostKeyVerificationCanceled(false);
      void probeFn({
        host: probeHostInput,
        port: probeExplicitPort,
        username: probeExplicitUsername,
      }).then(
        (result) => {
          if (!current || probeRequestIdRef.current !== requestId) return;
          onDebouncedProbeResult(result, inputKey);
        },
        (cause) => {
          if (!current || probeRequestIdRef.current !== requestId) return;
          setIsProbingSsh(false);
          setSshProbeResult(null);
          setProbeResultInputKey(null);
          setSshProbeError(
            translateSshOnboardingError(
              cause instanceof Error ? cause.message : gt`Could not probe SSH target.`,
              gt,
            ),
          );
        },
      );
    }, 320);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [
    desktopBridge,
    gt,
    isSshDiscoveryActive,
    probeExplicitPort,
    probeExplicitUsername,
    probeHostInput,
    sshProbeNonce,
  ]);
  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(
    unsavedDiscoveredSshHosts,
    savedBackendSshHost,
  );
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      savedBackendSessionRef.current += 1;
      probeRequestIdRef.current += 1;
      sessionVersionRef.current += 1;
      setSavedBackendMode("remote");
      setSandboxConfigs([]);
      setSavedBackendHost("");
      setPendingHostKey(null);
      setSavedBackendPairingCode("");
      setSavedBackendSshHost("");
      setSavedBackendSshUsername("");
      setSavedBackendSshPort("");
      setSshUserEdited(false);
      setSshPortEdited(false);
      setManualPassword(null);
      setInstallPublicKey(false);
      setWriteSshConfig(false);
      installPublicKeyEditedRef.current = false;
      writeSshConfigEditedRef.current = false;
      setSshConfigAlias("");
      setIsProbingSsh(false);
      setSshProbeResult(null);
      setProbeResultInputKey(null);
      setSshProbeError(null);
      activeTrustRequestIdRef.current += 1;
      setHostKeyVerificationCanceled(false);
      setIsTrustingHostKey(false);
      setHostKeyTrustError(null);
      setResolvedSshHost(null);
      savedBackendSshHostInputRef.current = "";
    }
    onOpenChange(nextOpen);
  };
  const connectSavedBackendSshTarget = async (
    target: DesktopSshEnvironmentTarget,
    options?: {
      readonly skipPassword?: boolean;
      readonly expectedHostname?: string;
      readonly disableCloudSandboxPassword?: boolean;
    },
  ) => {
    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const expected = routeTarget ?? prefill;
    const passwordToSend = options?.skipPassword ? null : manualPassword;
    const result = await connectSshEnvironment({
      target,
      label: "",
      ...(passwordToSend ? { password: Redacted.make(passwordToSend) } : {}),
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
      ...(options?.expectedHostname !== undefined
        ? { expectedHostname: options.expectedHostname }
        : {}),
      ...(options?.disableCloudSandboxPassword === true
        ? { disableCloudSandboxPassword: true }
        : {}),
    });
    if (result._tag === "Failure") {
      if (session === savedBackendSessionRef.current && !isAtomCommandInterrupted(result)) {
        const message = translateSshOnboardingError(
          formatDesktopSshConnectionError(squashAtomCommandFailure(result), m),
          gt,
        );
        onErrorChange(
          message.includes("[ssh_cloud_sandbox_password_rejected]")
            ? t(
                "Cloud Sandbox password was rejected. Enter a password manually or update the integration settings.",
              )
            : message.includes("[ssh_manual_password_rejected]")
              ? t("SSH password was rejected.")
              : message,
        );
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: routeTarget ? t("Route added") : t("Environment connected"),
      description: routeTarget
        ? t("{environment} can now be reached over SSH {host}.", {
            environment: routeTarget.label,
            host: target.alias,
          })
        : t("{host} is ready over an SSH-managed tunnel.", { host: target.alias }),
    });
    setIsAddingSavedBackend(false);
  };

  const handleTrustHostKey = async () => {
    const trustFn = desktopBridge?.trustSshHostKey;
    if (!trustFn || !sshProbeResult || sshProbeResult.port === null || isTrustingHostKey) return;
    if (sshProbeResult.hostKeyStatus === "revoked") return;
    const endpoint = { host: sshProbeResult.host, port: sshProbeResult.port };
    const session = savedBackendSessionRef.current;
    const sessionVersion = sessionVersionRef.current;
    const requestId = probeRequestIdRef.current;
    const trustRequestId = activeTrustRequestIdRef.current + 1;
    activeTrustRequestIdRef.current = trustRequestId;
    const isCurrent = () =>
      activeTrustRequestIdRef.current === trustRequestId &&
      savedBackendSessionRef.current === session &&
      sessionVersionRef.current === sessionVersion &&
      probeRequestIdRef.current === requestId;
    const scannedFingerprints = sshProbeResult.scannedFingerprints.map(
      (entry) => entry.fingerprint,
    );
    const [firstFingerprint, ...remainingFingerprints] = scannedFingerprints;
    if (firstFingerprint === undefined) return;
    const expectedFingerprints: readonly [string, ...string[]] = [
      firstFingerprint,
      ...remainingFingerprints,
    ];
    const existingFingerprints = sshProbeResult.existingFingerprints.map(
      (entry) => entry.fingerprint,
    );
    const [firstExistingFingerprint, ...remainingExistingFingerprints] = existingFingerprints;
    setIsTrustingHostKey(true);
    setHostKeyTrustError(null);
    try {
      const expectedExistingFingerprints: readonly [string, ...string[]] | null =
        firstExistingFingerprint !== undefined
          ? [firstExistingFingerprint, ...remainingExistingFingerprints]
          : null;
      const trustInput =
        sshProbeResult.hostKeyStatus === "mismatch" && expectedExistingFingerprints !== null
          ? {
              host: endpoint.host,
              port: endpoint.port,
              replace: true as const,
              expectedFingerprints,
              expectedExistingFingerprints,
            }
          : {
              host: endpoint.host,
              port: endpoint.port,
              replace: false as const,
              expectedFingerprints,
            };
      await trustFn(trustInput);
      if (!isCurrent()) return;
      activeTrustRequestIdRef.current += 1;
      setIsTrustingHostKey(false);
      await runSshProbeNow({
        host: endpoint.host,
        port: endpoint.port,
        username: probeExplicitUsername,
        userEdited: sshUserEdited,
        portEdited: sshPortEdited,
        readinessKey: currentProbeInputKey,
      });
    } catch (cause) {
      if (!isCurrent()) return;
      activeTrustRequestIdRef.current += 1;
      setIsTrustingHostKey(false);
      setHostKeyTrustError(
        translateSshOnboardingError(
          cause instanceof Error ? cause.message : gt`Could not save the SSH host key.`,
          gt,
        ),
      );
    }
  };

  const handleAddSavedBackend = async () => {
    if (savedBackendMode === "ssh") {
      if (sshSubmitBlocked) return;
      let target: DesktopSshEnvironmentTarget;
      try {
        target = parseManualDesktopSshTarget(
          {
            host: savedBackendSshHost,
            username: savedBackendSshUsername,
            port: savedBackendSshPort,
          },
          m,
        );
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
        return;
      }
      const probedReachable = sshProbeResult !== null && sshProbeResult.kind !== "unreachable";
      const isProxyTarget = sshProbeResult?.usesSshConfigProxy === true;
      const resolvedHost = probedReachable ? sshProbeResult.host : target.hostname;
      const resolvedPort = probedReachable
        ? (sshProbeResult.port ?? target.port ?? 22)
        : (target.port ?? 22);
      const effectiveUsername = effectiveSshUsername ?? target.username;

      if (
        probedReachable &&
        !isProxyTarget &&
        manualPassword &&
        installPublicKey &&
        desktopBridge?.installSshPublicKey
      ) {
        const session = savedBackendSessionRef.current;
        if (!effectiveUsername) {
          onErrorChange(gt`Enter an SSH username to install your public key.`);
          return;
        }
        setIsAddingSavedBackend(true);
        onErrorChange(null);
        let installResult: Awaited<ReturnType<typeof desktopBridge.installSshPublicKey>>;
        try {
          installResult = await desktopBridge.installSshPublicKey({
            host: resolvedHost,
            port: resolvedPort,
            username: effectiveUsername,
            password: manualPassword,
            writeSshConfig,
            alias: writeSshConfig ? sshConfigAlias.trim() || target.alias : null,
            connectionAlias: target.alias,
          });
        } catch (cause) {
          if (session === savedBackendSessionRef.current) {
            onErrorChange(
              translateSshOnboardingError(formatDesktopSshConnectionError(cause, m), gt),
            );
          }
          setIsAddingSavedBackend(false);
          return;
        }
        if (session !== savedBackendSessionRef.current) {
          setIsAddingSavedBackend(false);
          return;
        }
        refreshDesktopSshHosts();
        const configWarningText = formatSshConfigWarning(
          gt,
          installResult.configAlias ?? target.alias,
          {
            configWarningCode: installResult.configWarningCode,
            configWarningDetails: installResult.configWarningDetails,
            legacyWarning: installResult.configWarning,
          },
        );
        const configShadowed =
          installResult.configWarningCode !== undefined ||
          installResult.configWarningDetails !== undefined ||
          installResult.configWarning !== null;
        if (configWarningText) {
          toastManager.add({
            type: "warning",
            title: gt`SSH config notice`,
            description: configWarningText,
          });
        }
        if (configShadowed) {
          // Never connect through a shadowed alias or send the password to a different endpoint.
          if (installResult.verifiedBatchMode) {
            await connectSavedBackendSshTarget(
              {
                alias: resolvedHost,
                hostname: resolvedHost,
                username: effectiveUsername,
                port: resolvedPort,
              },
              {
                skipPassword: true,
                expectedHostname: resolvedHost,
                disableCloudSandboxPassword: true,
              },
            );
          } else {
            setIsAddingSavedBackend(false);
          }
          return;
        }
        const nextTarget: DesktopSshEnvironmentTarget = {
          alias: installResult.configAlias ?? target.alias,
          hostname: resolvedHost,
          username: effectiveUsername,
          port: resolvedPort,
        };
        await connectSavedBackendSshTarget(nextTarget, {
          skipPassword: installResult.verifiedBatchMode,
          expectedHostname: resolvedHost,
          disableCloudSandboxPassword: true,
        });
        return;
      }

      const connectTarget: DesktopSshEnvironmentTarget = probedReachable
        ? {
            alias: target.alias,
            hostname: resolvedHost,
            username: effectiveUsername,
            port: resolvedPort,
          }
        : target;
      await connectSavedBackendSshTarget(connectTarget, {
        ...(probedReachable ? { expectedHostname: sshProbeResult.host } : {}),
        ...(isProxyTarget ? { skipPassword: true, disableCloudSandboxPassword: true } : {}),
      });
      return;
    }

    setIsAddingSavedBackend(true);
    onErrorChange(null);
    if (noiseLink !== null) {
      const pin = NoiseApproval.readNoisePin(noiseLink);
      const expected = routeTarget ?? prefill;
      if (!pin || (expected && pin.environmentId !== expected.environmentId)) {
        onErrorChange(gt`Check the pairing link and that the host supports encrypted connections.`);
        setIsAddingSavedBackend(false);
        return;
      }
      const session = savedBackendSessionRef.current;
      const reply = await enrollNoise({ pin, replacePin: pendingHostKey === noiseLink });
      setIsAddingSavedBackend(false);
      if (session !== savedBackendSessionRef.current) return;
      if (reply._tag === "Failure") {
        onErrorChange(gt`Could not enable the encrypted connection.`);
      } else if (reply.value.status === "changed") {
        setPendingHostKey(noiseLink);
        onErrorChange(
          gt`The host key changed. Verify the new link on the host before replacing its saved key.`,
        );
      } else {
        handleOpenChange(false);
        toastManager.add({
          type: "success",
          title: t("Backend added"),
          description: gt`Check the environment’s connection status below. If it shows a code, compare it on the host and approve this device.`,
        });
      }
      return;
    }
    const session = savedBackendSessionRef.current;
    let remotePairingInput: ReturnType<typeof parseRemotePairingFields>;
    try {
      remotePairingInput = parseRemotePairingFields(
        {
          host: savedBackendHost,
          pairingCode: savedBackendPairingCode,
        },
        m,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to add backend.`;
      onErrorChange(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not add backend"),
          description: message,
        }),
      );
      setIsAddingSavedBackend(false);
      return;
    }

    const expected = routeTarget ?? prefill;
    const result = await connectPairing({
      ...remotePairingInput,
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const message =
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to add backend.`;
        onErrorChange(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Could not add backend"),
            description: message,
          }),
        );
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add(
      routeTarget
        ? {
            type: "success",
            title: t("Route added"),
            description: t("{environment} now has another way to connect.", {
              environment: routeTarget.label,
            }),
          }
        : {
            type: "success",
            title: t("Backend added"),
            description: t("The environment is saved and will reconnect on app startup."),
          },
    );
    setIsAddingSavedBackend(false);
  };

  const handleSavedBackendSshFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && savedBackendSshHost.trim().length > 0) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isAddingSavedBackend || !desktopBridge) return;

    const session = savedBackendSessionRef.current;
    invalidateSshProbe();
    const targetVersion = sessionVersionRef.current;
    const expectedValue = target.alias;
    const isStaleTarget = () =>
      session !== savedBackendSessionRef.current ||
      sessionVersionRef.current !== targetVersion ||
      savedBackendSshHostInputRef.current !== expectedValue;
    onErrorChange(null);
    installPublicKeyEditedRef.current = false;
    writeSshConfigEditedRef.current = false;
    setInstallPublicKey(false);
    setWriteSshConfig(false);
    setSshConfigAlias("");
    setManualPassword(null);
    setSshUserEdited(false);
    setSshPortEdited(target.port !== null);
    setSshProbeResult(null);
    setProbeResultInputKey(null);
    setSshProbeError(null);
    savedBackendSshHostInputRef.current = expectedValue;
    setSavedBackendSshHost(target.alias);
    setSavedBackendSshUsername("");
    setSavedBackendSshPort(target.port === null ? "" : String(target.port));
    let resolved: DesktopSshEnvironmentTarget | null = null;
    if (desktopBridge.resolveSshHost) {
      try {
        resolved = await desktopBridge.resolveSshHost(target.alias);
      } catch (error) {
        if (!isStaleTarget()) {
          onErrorChange(translateSshOnboardingError(formatDesktopSshConnectionError(error, m), gt));
        }
        return;
      }
      if (isStaleTarget()) return;
      if (target.port !== null) resolved = { ...resolved, port: target.port };
      if (resolved.username !== null) setSavedBackendSshUsername(resolved.username);
      if (resolved.port !== null) setSavedBackendSshPort(String(resolved.port));
    }
    if (isStaleTarget()) return;
    // Always go through the probe and its host-key/endpoint checks instead of connecting directly.
    if (canProbeSsh && desktopBridge.probeSshTarget) {
      await runSshProbeNow({
        host: target.alias,
        port: target.port,
        username: null,
        userEdited: false,
        portEdited: target.port !== null,
        readinessKey: `${sshProbeInputKey(target.alias, target.port, null)}\u0000${sshProbeNonce}`,
      });
    }
  };

  const handleSavedBackendSshHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isSshHostPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isSshHostPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlightedSshHost =
      isSshHostPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlightedSshHost &&
      event.key === "Enter" &&
      savedBackendSshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSavedBackendHostChange = (value: string) => {
    setPendingHostKey(null);
    if (/^t3noise:/i.test(value.trim())) {
      setSavedBackendPairingCode("");
      setSavedBackendHost(value);
      return;
    }
    const parsedPairingUrl = parsePairingUrlFields(value);
    if (parsedPairingUrl) {
      setSavedBackendHost(parsedPairingUrl.host);
      setSavedBackendPairingCode(parsedPairingUrl.pairingCode);
      return;
    }
    setSavedBackendHost(value);
  };
  const renderConnectionModeTab = (input: {
    readonly mode: "remote" | "ssh";
    readonly title: string;
    readonly icon?: ReactNode;
  }) => {
    const selected = savedBackendMode === input.mode;
    return (
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "flex h-9 items-center justify-center gap-2 rounded-lg border px-3 text-sm font-medium transition-colors",
          selected
            ? "border-border bg-card text-foreground shadow-xs/5 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "border-transparent text-muted-foreground hover:text-foreground",
        )}
        disabled={isAddingSavedBackend}
        onClick={() => {
          if (!selected) {
            onErrorChange(null);
            invalidateSshProbe();
            setSshProbeResult(null);
            setSshProbeError(null);
          }
          if (input.mode === "remote") setManualPassword(null);
          setSavedBackendMode(input.mode);
        }}
      >
        {input.icon}
        <span>{input.title}</span>
      </button>
    );
  };

  const renderRemoteFields = () => (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">{t("Host")}</span>
          <Input
            value={savedBackendHost}
            onChange={(event) => handleSavedBackendHostChange(event.target.value)}
            placeholder="backend.example.com"
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            {t("Pairing code")}
          </span>
          <Input
            data-broadcast-field
            value={savedBackendPairingCode}
            onChange={(event) =>
              /^t3noise:/i.test(event.target.value.trim())
                ? handleSavedBackendHostChange(event.target.value)
                : setSavedBackendPairingCode(event.target.value)
            }
            placeholder={gt`PAIRCODE`}
            disabled={isAddingSavedBackend || noiseLink !== null}
            spellCheck={false}
          />
        </label>
      </div>
      <div>
        <span className="mt-1 block text-2xs text-muted-foreground">
          {gt`Paste a pairing URL, or paste the trusted link from t3 auth connect-device noise-pin to connect with end-to-end encryption.`}
        </span>
      </div>
    </div>
  );
  const relayRouteOffer =
    routeTarget !== null &&
    !routeTarget.relayManaged &&
    relayDiscoveryState.environments.has(routeTarget.environmentId)
      ? relayDiscoveryState.environments.get(routeTarget.environmentId)!.environment
      : null;
  const addRelayRoute = async () => {
    if (relayRouteOffer === null || routeTarget === null) return;
    setIsAddingSavedBackend(true);
    const result = await registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: relayRouteOffer.environmentId,
          label: routeTarget.label,
        }),
      }),
    );
    setIsAddingSavedBackend(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        onErrorChange(
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Could not add the route.`,
        );
      }
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: t("Route added"),
      description: t(
        "{environment} falls back to T3 Connect when its other routes are unreachable.",
        { environment: routeTarget.label },
      ),
    });
  };
  const renderRemoteModeBody = () => (
    <div className="space-y-4">
      {relayRouteOffer !== null ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <p className="text-xs text-muted-foreground">
            {t("This machine is on your T3 Connect account. Use it as a fallback route.")}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={isAddingSavedBackend}
            onClick={() => void addRelayRoute()}
          >
            {t("Add T3 Connect")}
          </Button>
        </div>
      ) : null}
      {renderRemoteFields()}
      {error ? <p className="text-xs text-destructive">{t(error)}</p> : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={isAddingSavedBackend}
        onClick={() => void handleAddSavedBackend()}
      >
        <PlusIcon className="size-3.5" />
        {isAddingSavedBackend
          ? t("Adding...")
          : noiseLink !== null
            ? pendingHostKey === noiseLink
              ? gt`Use the new host key`
              : gt`Connect with end-to-end encryption`
            : t(routeTarget ? "Add route" : "Add environment")}
      </Button>
    </div>
  );
  const renderSshFields = () => {
    const isUnreachable = sshProbeResult?.kind === "unreachable";
    const isRevoked = sshProbeResult?.hostKeyStatus === "revoked";
    const isProxy = sshProbeResult?.usesSshConfigProxy === true;
    const isCloudIde =
      sshProbeResult?.kind === "cloud-ide" || detectedPort === CLOUD_IDE_DEFAULT_PORT;
    const effectiveDisplayTarget = effectiveHostname
      ? formatSshTargetDisplay({
          hostname: effectiveHostname,
          port: Number.isFinite(detectedPort) ? detectedPort : null,
          username: effectiveSshUsername,
        })
      : null;

    const probeStatus = (() => {
      if (isProbingSsh) {
        return {
          dotClassName: "bg-muted-foreground",
          text: gt`Probing SSH ports 8089 and 22…`,
        };
      }
      if (sshProbeError) {
        return {
          dotClassName: "bg-destructive",
          text: sshProbeError,
        };
      }
      if (!sshProbeResult) return null;
      if (sshProbeResult.hostKeyStatus === "revoked") {
        return {
          dotClassName: "bg-destructive",
          text: gt`The SSH host key is marked revoked in ~/.ssh/known_hosts and cannot be trusted.`,
        };
      }
      if (sshProbeResult.kind === "unreachable") {
        if (sshProbeResult.usesSshConfigProxy === true) {
          return {
            dotClassName: "bg-info",
            text: gt`Uses an SSH config proxy; connecting through the alias.`,
          };
        }
        return {
          dotClassName: "bg-destructive",
          text: sshProbeResult.closedOnPort22
            ? gt`Port 22 closed immediately and port 8089 did not respond.`
            : gt`No SSH service detected on ports 8089 or 22.`,
        };
      }
      if (sshProbeResult.hostKeyStatus === "mismatch") {
        if (hostKeyVerificationCanceled) {
          return {
            dotClassName: "bg-warning",
            text: gt`Host key confirmation cancelled. Re-probe to continue.`,
          };
        }
        return {
          dotClassName: "bg-warning",
          text: gt`Remote host fingerprint does not match ~/.ssh/known_hosts.`,
        };
      }
      if (sshProbeResult.hostKeyStatus === "missing") {
        if (hostKeyVerificationCanceled) {
          return {
            dotClassName: "bg-info",
            text: gt`Host key confirmation cancelled. Re-probe to continue.`,
          };
        }
        return {
          dotClassName: "bg-info",
          text:
            sshProbeResult.kind === "cloud-ide"
              ? gt`Cloud IDE detected (8089) · Verify host key to continue.`
              : gt`SSH detected on port ${{ port: String(sshProbeResult.port ?? 22) }} · Verify host key to continue.`,
        };
      }
      if (sshProbeResult.usesSshConfigProxy === true) {
        return {
          dotClassName: "bg-info",
          text: gt`Uses an SSH config proxy; connecting through the alias.`,
        };
      }
      if (sshProbeResult.hostKeyStatus === "ca-trusted") {
        return {
          dotClassName: "bg-success",
          text: gt`SSH host is trusted via @cert-authority.`,
        };
      }
      if (sshProbeResult.pubkeyAuthReady) {
        return {
          dotClassName: "bg-success",
          text:
            sshProbeResult.kind === "cloud-ide"
              ? gt`Cloud IDE detected (8089) · Passwordless SSH key ready.`
              : gt`Passwordless SSH key ready.`,
        };
      }
      if (sshProbeResult.kind === "cloud-ide") {
        return {
          dotClassName: "bg-success",
          text: gt`Cloud IDE detected (8089) · Auto-filled root and port.`,
        };
      }
      return {
        dotClassName: "bg-success",
        text: gt`SSH detected on port ${{ port: String(sshProbeResult.port ?? 22) }}.`,
      };
    })();

    const identityLabel = sshProbeResult?.localIdentity
      ? sshProbeResult.localIdentity.bits
        ? `${sshProbeResult.localIdentity.displayPath} · ${sshProbeResult.localIdentity.keyType} ${sshProbeResult.localIdentity.bits}`
        : `${sshProbeResult.localIdentity.displayPath} · ${sshProbeResult.localIdentity.keyType}`
      : "~/.ssh/id_ed25519";

    return (
      <div className="space-y-5">
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="saved-backend-ssh-host"
                className="block text-xs font-medium text-foreground"
              >
                {t("SSH host or alias")}
              </label>
              {canProbeSsh && probeHostInput ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={isAddingSavedBackend || isProbingSsh || isTrustingHostKey}
                  onClick={() => {
                    void runSshProbeNow({
                      host: probeHostInput,
                      port: probeExplicitPort,
                      username: probeExplicitUsername,
                      userEdited: sshUserEdited,
                      portEdited: sshPortEdited,
                    });
                  }}
                >
                  <RefreshCwIcon aria-hidden />
                  <span>{gt`Re-probe`}</span>
                </Button>
              ) : null}
            </div>
            <Autocomplete
              items={filteredDiscoveredSshHosts}
              itemToStringValue={sshHostSuggestionValue}
              mode="none"
              openOnInputClick
              open={sshHostSuggestionsOpen}
              onOpenChange={setSshHostSuggestionsOpen}
              onItemHighlighted={(target) => {
                highlightedSshHostRef.current = target;
              }}
              value={savedBackendSshHost}
              onValueChange={(value, eventDetails) => {
                savedBackendSshHostInputRef.current = value;
                if (value.trim() !== savedBackendSshHost.trim()) {
                  invalidateSshProbe();
                  installPublicKeyEditedRef.current = false;
                  writeSshConfigEditedRef.current = false;
                  setInstallPublicKey(false);
                  setWriteSshConfig(false);
                  setSshProbeResult(null);
                  setProbeResultInputKey(null);
                  setSshProbeError(null);
                  setSshConfigAlias("");
                  setManualPassword(null);
                  if (!sshUserEdited) setSavedBackendSshUsername("");
                  if (!sshPortEdited) setSavedBackendSshPort("");
                }
                setSavedBackendSshHost(value);
                if (value.trim().length === 0) {
                  setSshUserEdited(false);
                  setSshPortEdited(false);
                  setSshProbeResult(null);
                  setProbeResultInputKey(null);
                  setSshProbeError(null);
                  setManualPassword(null);
                  setInstallPublicKey(false);
                  setWriteSshConfig(false);
                  setSshConfigAlias("");
                  installPublicKeyEditedRef.current = false;
                  writeSshConfigEditedRef.current = false;
                }
                if (eventDetails.reason !== "item-press") return;

                const target = filteredDiscoveredSshHosts.find(
                  (host) => sshHostSuggestionValue(host) === value,
                );
                if (target) void handleSelectSshHostSuggestion(target);
              }}
            >
              <AutocompleteInput
                id="saved-backend-ssh-host"
                onKeyDown={handleSavedBackendSshHostKeyDown}
                placeholder={t("Search hosts or type devbox")}
                disabled={isAddingSavedBackend}
                spellCheck={false}
              />
              {hasSshHostSuggestionContent ? (
                <AutocompletePopup>
                  {isLoadingDiscoveredSshHosts ? (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      {t("Loading hosts…")}
                    </div>
                  ) : filteredDiscoveredSshHosts.length > 0 ? (
                    <AutocompleteList scrollAreaClassName="max-h-72">
                      {filteredDiscoveredSshHosts.map((target, index) => {
                        const address = formatDesktopSshTarget(target);
                        const shortcutCommand = index < 9 ? threadJumpCommandForIndex(index) : null;
                        const shortcutLabel = shortcutCommand
                          ? shortcutLabelForCommand(
                              keybindings,
                              shortcutCommand,
                              navigator.platform,
                            )
                          : null;
                        return (
                          <AutocompleteItem
                            key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                            value={target}
                            className="h-8 min-h-8 whitespace-nowrap"
                          >
                            <span className="min-w-0 truncate text-sm font-medium">
                              {target.alias}
                            </span>
                            {address !== target.alias ? (
                              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                {address}
                              </span>
                            ) : (
                              <span className="flex-1" />
                            )}
                            {shortcutLabel ? (
                              <CommandShortcut className="shrink-0">
                                {shortcutLabel}
                              </CommandShortcut>
                            ) : null}
                          </AutocompleteItem>
                        );
                      })}
                    </AutocompleteList>
                  ) : (
                    <AutocompleteEmpty className="break-all">
                      {t("No hosts match “{query}”.", { query: savedBackendSshHost.trim() })}
                    </AutocompleteEmpty>
                  )}
                </AutocompletePopup>
              ) : null}
            </Autocomplete>
            {probeStatus ? (
              <div className="flex items-start gap-2 pt-0.5 text-xs text-muted-foreground">
                <span
                  aria-hidden
                  className={cn("mt-1.5 size-1.75 shrink-0 rounded-full", probeStatus.dotClassName)}
                />
                <span>{probeStatus.text}</span>
              </div>
            ) : null}
          </div>

          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-foreground">
                {t("Username")}
              </span>
              <Input
                value={savedBackendSshUsername}
                onChange={(event) => {
                  invalidateSshProbe();
                  setSshUserEdited(true);
                  setSshProbeNonce((nonce) => nonce + 1);
                  setSavedBackendSshUsername(event.target.value);
                  setSshProbeResult(null);
                  setProbeResultInputKey(null);
                  setSshProbeError(null);
                  setManualPassword((prev) => (prev === null ? null : ""));
                }}
                onKeyDown={handleSavedBackendSshFieldKeyDown}
                placeholder={sshProbeResult?.systemUsername ?? gt`System user`}
                disabled={isAddingSavedBackend}
                spellCheck={false}
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-foreground">{t("Port")}</span>
              <Input
                value={savedBackendSshPort}
                onChange={(event) => {
                  invalidateSshProbe();
                  setSshPortEdited(true);
                  setSshProbeNonce((nonce) => nonce + 1);
                  setSavedBackendSshPort(event.target.value);
                  setSshProbeResult(null);
                  setProbeResultInputKey(null);
                  setSshProbeError(null);
                  setManualPassword((prev) => (prev === null ? null : ""));
                }}
                onKeyDown={handleSavedBackendSshFieldKeyDown}
                placeholder="22"
                inputMode="numeric"
                disabled={isAddingSavedBackend}
                spellCheck={false}
              />
            </label>
          </div>

          {isUnreachable ? (
            <div className="space-y-3 rounded-xl border border-warning/32 bg-warning-surface p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <AlertCircleIcon aria-hidden className="size-4 shrink-0 text-warning" />
                <span>
                  <T>SSH service is not running on 8089 or 22</T>
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>Run the initialization script in the Cloud IDE terminal, then click Re-probe.</T>
              </p>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 px-3 py-2">
                <code className="min-w-0 truncate font-mono text-xs text-foreground">
                  {CLOUD_IDE_INIT_SSHD_COMMAND}
                </code>
                <SshCopyCommandButton command={CLOUD_IDE_INIT_SSHD_COMMAND} label={gt`Copy`} />
              </div>
            </div>
          ) : null}

          {needsHostKeyConfirm &&
          !hostKeyVerificationCanceled &&
          sshProbeResult?.knownHostsPattern ? (
            <SshHostKeyVerificationPanel
              knownHostsPattern={sshProbeResult.knownHostsPattern}
              status={sshProbeResult.hostKeyStatus === "mismatch" ? "mismatch" : "missing"}
              existingFingerprints={sshProbeResult.existingFingerprints}
              scannedFingerprints={sshProbeResult.scannedFingerprints}
              pending={isTrustingHostKey}
              error={hostKeyTrustError}
              onCancel={() => {
                setHostKeyVerificationCanceled(true);
                setHostKeyTrustError(null);
              }}
              onConfirm={() => void handleTrustHostKey()}
            />
          ) : null}

          {sandboxMatched && !needsHostKeyConfirm && !isUnreachable && !isRevoked && !isProxy ? (
            <Alert variant="info" size="compact">
              <AlertTitle>{t("Cloud Sandbox matched")}</AlertTitle>
              <AlertDescription>
                {t("Connect using the SSH password saved in Meituan integration.")}
              </AlertDescription>
              <AlertAction>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isAddingSavedBackend}
                  onClick={() => {
                    handleOpenChange(false);
                    void navigate({
                      to: "/settings/meituan",
                      search: { section: undefined },
                      hash: "cloud-sandbox",
                    });
                  }}
                >
                  {t("Manage configuration")}
                </Button>
              </AlertAction>
            </Alert>
          ) : null}

          {manualPassword !== null &&
          !needsHostKeyConfirm &&
          !isUnreachable &&
          !isRevoked &&
          !isProxy ? (
            <div className="space-y-4">
              <SshPasswordField
                value={manualPassword}
                onChange={setManualPassword}
                resetKey={`${effectiveHostname}:${detectedPort}:${effectiveSshUsername ?? ""}:${open}`}
                disabled={isAddingSavedBackend}
                placeholder={t("Only for this connection")}
                fieldLabel={
                  effectiveDisplayTarget
                    ? gt`One-time password (${{ target: effectiveDisplayTarget }})`
                    : undefined
                }
                headerAction={
                  isCloudIde ? (
                    <SshCopyCommandButton
                      command={CLOUD_IDE_TOKEN_LOOKUP_COMMAND}
                      label={gt`Copy token command`}
                    />
                  ) : undefined
                }
                onKeyDown={handleSavedBackendSshFieldKeyDown}
                autoFocus
              />
              {canInstallPublicKey ? (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
                      <Checkbox
                        checked={installPublicKey}
                        disabled={isAddingSavedBackend}
                        onCheckedChange={(checked) => {
                          installPublicKeyEditedRef.current = true;
                          setInstallPublicKey(checked === true);
                        }}
                      />
                      <span>
                        <T>Install local public key after sign-in (passwordless next time)</T>
                      </span>
                    </label>
                    <span className="font-mono text-xs text-muted-foreground">{identityLabel}</span>
                  </div>
                  {installPublicKey ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
                          <Checkbox
                            checked={writeSshConfig}
                            disabled={isAddingSavedBackend}
                            onCheckedChange={(checked) => {
                              writeSshConfigEditedRef.current = true;
                              setWriteSshConfig(checked === true);
                            }}
                          />
                          <span>
                            <T>
                              Save to <code>~/.ssh/config</code>
                            </T>
                          </span>
                        </label>
                        <span className="text-xs text-muted-foreground">
                          <T>Shared with terminal and T3 Code</T>
                        </span>
                      </div>
                      {writeSshConfig ? (
                        <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 pl-6">
                          <label
                            htmlFor="saved-backend-ssh-alias"
                            className="text-xs font-medium text-foreground"
                          >
                            <T>Alias</T>
                          </label>
                          <Input
                            id="saved-backend-ssh-alias"
                            value={sshConfigAlias}
                            onChange={(event) => setSshConfigAlias(event.target.value)}
                            placeholder={gt`Defaults to host`}
                            disabled={isAddingSavedBackend}
                            spellCheck={false}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {error || discoveredSshHostsError ? (
            <Alert variant="error">
              <AlertDescription>{error ?? discoveredSshHostsError}</AlertDescription>
            </Alert>
          ) : null}

          {!needsHostKeyConfirm ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {!isUnreachable && !isRevoked && !isProxy ? (
                <Button
                  type="button"
                  variant="ghost-muted"
                  disabled={isAddingSavedBackend}
                  onClick={() => {
                    setManualPassword(manualPassword === null ? "" : null);
                    onErrorChange(null);
                  }}
                >
                  {t(
                    manualPassword === null
                      ? "Enter password manually"
                      : "Use automatic authentication",
                  )}
                </Button>
              ) : (
                <span />
              )}
              {isUnreachable ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    disabled={isProbingSsh || isTrustingHostKey}
                    onClick={() =>
                      void runSshProbeNow({
                        host: probeHostInput,
                        port: probeExplicitPort,
                        username: probeExplicitUsername,
                        userEdited: sshUserEdited,
                        portEdited: sshPortEdited,
                      })
                    }
                  >
                    <RefreshCwIcon aria-hidden className="size-3.5" />
                    <span>{gt`Re-probe`}</span>
                  </Button>
                  {canConnectUnreachable ? (
                    <Button
                      disabled={sshSubmitBlocked}
                      onClick={() => void handleAddSavedBackend()}
                    >
                      <PlusIcon className="size-3.5" />
                      {isAddingSavedBackend
                        ? t("Adding...")
                        : routeTarget
                          ? t("Add route")
                          : t("Add environment")}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <Button disabled={sshSubmitBlocked} onClick={() => void handleAddSavedBackend()}>
                  <PlusIcon className="size-3.5" />
                  {isAddingSavedBackend
                    ? t("Adding...")
                    : manualPassword !== null && installPublicKey && canInstallPublicKey
                      ? gt`Verify and install key`
                      : manualPassword !== null
                        ? t("Connect with password")
                        : routeTarget
                          ? t("Add route")
                          : t("Add environment")}
                </Button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <DialogTrigger
            render={
              <Button size="xs" variant="ghost-muted" aria-label={t("Add environment")}>
                <PlusIcon className="size-3" />
                <span>{t("Add environment")}</span>
              </Button>
            }
          />
        }
        label={t("Add environment")}
        side="top"
      />
      <DialogPopup className="max-h-[82dvh] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {routeTarget
              ? t("Add a route to {environment}", { environment: routeTarget.label })
              : prefill
                ? gt`Connect to ${{ environment: prefill.label }}`
                : t("Add Environment")}
          </DialogTitle>
          {routeTarget || prefill ? (
            <DialogDescription>
              {routeTarget
                ? t(
                    "Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.",
                  )
                : gt`Create a pairing code on ${{ environment: prefill!.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {desktopBridge ? (
              <div
                className="grid grid-cols-2 gap-1 rounded-xl border border-border/70 bg-muted/60 p-1"
                role="group"
                aria-label={gt`Connection mode`}
              >
                {renderConnectionModeTab({
                  mode: "remote",
                  title: t("Remote link"),
                  icon: <ChevronsLeftRightEllipsisIcon aria-hidden className="size-4" />,
                })}
                {renderConnectionModeTab({
                  mode: "ssh",
                  title: SSH_PROTOCOL_NAME,
                  icon: <TerminalIcon aria-hidden className="size-4" />,
                })}
              </div>
            ) : null}
            <AnimatedHeight>
              {savedBackendMode === "ssh" ? renderSshFields() : renderRemoteModeBody()}
            </AnimatedHeight>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
