import { SshOnboardingErrorCode } from "@t3tools/contracts";

export const CLOUD_IDE_DEFAULT_PORT = 8089;

export const CLOUD_IDE_INIT_SSHD_COMMAND =
  "curl https://s3plus.meituan.net/v1/mss_8d716098c5a046a6960916decbb8f4b2/cloudide/init_sshd.sh | sh";

export const CLOUD_IDE_TOKEN_LOOKUP_COMMAND = "env | grep -i handshake_token";

export function formatSshTargetDisplay(input: {
  readonly hostname: string;
  readonly port: number | null;
  readonly username: string | null;
}): string {
  const hostPart = input.hostname.includes(":") ? `[${input.hostname}]` : input.hostname;
  const withUser = input.username ? `${input.username}@${hostPart}` : hostPart;
  return input.port !== null && input.port !== 22 ? `${withUser}:${input.port}` : withUser;
}

export interface SshConfigWarningInfo {
  readonly configWarningCode?: "config-shadowed" | "alias-conflict" | undefined;
  readonly configWarningDetails?:
    | {
        readonly hostname: string;
        readonly port: number;
        readonly user: string;
      }
    | undefined;
  readonly legacyWarning?: string | null | undefined;
}

export function formatSshConfigWarning(
  gt: (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => string,
  alias: string,
  warning: SshConfigWarningInfo,
): string | null {
  if (
    (warning.configWarningCode === "config-shadowed" ||
      warning.configWarningCode === "alias-conflict") &&
    warning.configWarningDetails
  ) {
    const details = warning.configWarningDetails;
    if (warning.configWarningCode === "alias-conflict") {
      return gt`A Host entry for ${{ alias: alias }} already exists in ~/.ssh/config and was not overwritten. Effective settings: hostname ${{ hostname: details.hostname }}, port ${{ port: String(details.port) }}, user ${{ user: details.user }}.`;
    }
    return gt`An earlier rule in ~/.ssh/config overrides ${{ alias: alias }}. Effective settings: hostname ${{ hostname: details.hostname }}, port ${{ port: String(details.port) }}, user ${{ user: details.user }}.`;
  }
  return warning.legacyWarning ?? null;
}

export type SshGtFormatter = (
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<unknown>
) => string;

export function translateSshOnboardingError(message: string, gt: SshGtFormatter): string {
  const token = /\[(t3_ssh_error:[a-z_]+)\]/u.exec(message)?.[1];
  switch (token) {
    case SshOnboardingErrorCode.hostKeyChanged:
      return gt`The SSH host key changed or no longer matches what was verified. Re-probe and verify again.`;
    case SshOnboardingErrorCode.hostKeyRevoked:
      return gt`The SSH host key is marked revoked in ~/.ssh/known_hosts and cannot be trusted.`;
    case SshOnboardingErrorCode.managedAliasConflict:
      return gt`An SSH config Host entry with this alias already exists. Choose another alias or edit the existing managed host.`;
    case SshOnboardingErrorCode.fileChanged:
      return gt`An SSH file changed on disk while it was being updated. Try again.`;
    case SshOnboardingErrorCode.weakKeyRejected:
      return gt`This SSH key is too weak. Use an RSA key of at least 2048 bits or an Ed25519 key.`;
    case SshOnboardingErrorCode.configParseFailed:
      return gt`The SSH configuration contains an invalid managed block. Fix ~/.ssh/config and try again.`;
    case SshOnboardingErrorCode.proxyHostKeyUnsupported:
      return gt`SSH host key verification is not supported for SSH config proxy hosts. Verify the host key in a terminal with ssh, then connect again.`;
    case SshOnboardingErrorCode.proxyPasswordUnsupported:
      return gt`SSH hosts connected through ProxyJump or ProxyCommand do not support automatic password entry. Use SSH key authentication instead.`;
    case SshOnboardingErrorCode.targetHostnameDrift:
      return gt`The SSH target now resolves to a different host than the one you verified. Re-probe and try again.`;
    case SshOnboardingErrorCode.caTrustedHostKey:
      return gt`This SSH host is trusted through a @cert-authority record in ~/.ssh/known_hosts and cannot be replaced directly.`;
    case SshOnboardingErrorCode.wildcardHostKey:
      return gt`The SSH host key in ~/.ssh/known_hosts is matched by a wildcard record that cannot be replaced automatically. Remove the wildcard entry manually and try again.`;
    case SshOnboardingErrorCode.sshConfigResolveFailed:
      return gt`T3 could not resolve this SSH host through ~/.ssh/config. Fix your SSH configuration and try again.`;
    default:
      return message;
  }
}
