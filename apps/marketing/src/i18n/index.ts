import { en, type Messages } from "./en";
import type { Locale } from "./locales";
import { zh } from "./zh";

const MESSAGES: Record<Locale, Messages> = { en, "zh-Hans": zh };

export const messagesFor = (locale: Locale): Messages => MESSAGES[locale];
