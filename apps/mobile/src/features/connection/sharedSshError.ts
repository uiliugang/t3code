import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function formatSharedSshError(error: unknown, resolve: MessageResolver = mSource): string {
  return errorDisplayMessage(error, resolve) ?? resolve(msg("An error occurred."));
}
