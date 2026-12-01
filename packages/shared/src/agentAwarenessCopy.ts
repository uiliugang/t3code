import { msg } from "gt-i18n";

export const agentActivityPrivacyDisclosure = msg(
  "Encrypted activity wakes are preferred. If the official relay requires compatibility mode, it can read environment and thread IDs, project and thread titles, model names, activity status, timestamps, and notification links without end-to-end encryption. Push providers can read notification content. Notification metadata does not include chat messages, tool output, files, or provider credentials. Private relays keep encrypted wake delivery.",
);
