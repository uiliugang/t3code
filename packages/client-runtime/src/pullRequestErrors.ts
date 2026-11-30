import { msg, mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function describePullRequestReadFailure(
  error: string,
  providerName: string,
  resolve: MFunctionType = mFallback,
) {
  if (/\brate limit\b|\brate[-_]limited\b|\btoo many requests\b/i.test(error)) {
    return {
      title: resolve(msg("{providerName} rate limit reached", { providerName })),
      description: resolve(
        msg(
          "{providerName} is temporarily limiting requests, so this diff couldn't be loaded. Try again after the limit resets, or view the changes on {providerName}.",
          { providerName },
        ),
      ),
    };
  }
  if (/\bCould not reach GitHub at\b/i.test(error)) {
    return {
      title: resolve(msg("The environment couldn't reach {providerName}", { providerName })),
      description: resolve(
        msg(
          "Check the environment's network connection to {providerName}, then try again, or open {providerName} in your browser.",
          { providerName },
        ),
      ),
    };
  }
  return null;
}
