/** What a Claude turn or probe needs from the Anthropic Agent SDK. */
type ClaudeAgentSdk = typeof import("@anthropic-ai/claude-agent-sdk");

/**
 * One in-flight import per loader. A failed load clears the memo so a later call can retry; a
 * successful one stays, because the module cache returns the same SDK for every caller.
 */
export const makeClaudeAgentSdkLoader = (importSdk: () => Promise<ClaudeAgentSdk>) => {
  let pending: Promise<ClaudeAgentSdk> | undefined;
  return (): Promise<ClaudeAgentSdk> => {
    pending ??= importSdk().catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
};

/**
 * The Agent SDK is a large module only a Claude probe or turn reads. Importing it when the server
 * starts costs memory on hosts that never run Claude, so it loads on first use instead.
 */
export const loadClaudeAgentSdk = makeClaudeAgentSdkLoader(
  () => import("@anthropic-ai/claude-agent-sdk"),
);
