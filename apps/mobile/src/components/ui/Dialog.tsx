import { resolveSavedUiLocale } from "../../i18n/locales";
import { Alert, type AlertButton } from "react-native";
import { translateUi } from "@t3tools/shared/uiLocale";
import { AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import type {
  CodeVerificationRequest,
  ConfirmDialogRequest,
  TextInputDialogRequest,
} from "./Dialog.types";

export type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";

function defaultButtonText(message: "Cancel") {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const language = resolveSavedUiLocale(
    AsyncResult.isSuccess(preferences) ? preferences.value.uiLanguage : undefined,
  );
  return translateUi(language, message);
}

export function alert(...args: Parameters<typeof Alert.alert>): void {
  Alert.alert(...args);
}

// Native alerts manage their own presentation outside the shared Android host.
export function subscribe(_listener: () => void) {
  return () => {};
}

export function isPresenting() {
  return false;
}

export function verifyCode({
  title,
  code,
  message,
  later,
  reject,
  approve,
  onDismiss,
}: CodeVerificationRequest): boolean {
  Alert.alert(title, `${code}\n\n${message}`, [later, reject, approve], { onDismiss });
  return true;
}

export function choose(title: string, choices: readonly AlertButton[]): void {
  Alert.alert(title, undefined, [
    ...choices,
    { text: defaultButtonText("Cancel"), style: "cancel" },
  ]);
}

export function confirm(request: ConfirmDialogRequest): void {
  Alert.alert(request.title, request.message, [
    {
      text: request.cancelText ?? defaultButtonText("Cancel"),
      style: "cancel",
      onPress: request.onCancel,
    },
    {
      text: request.confirmText,
      style: request.destructive ? "destructive" : "default",
      onPress: request.onConfirm,
    },
  ]);
}

export function prompt(request: TextInputDialogRequest): void {
  Alert.prompt(
    request.title,
    request.message,
    [
      {
        text: request.cancelText ?? defaultButtonText("Cancel"),
        style: "cancel",
        onPress: request.onCancel,
      },
      { text: request.confirmText, onPress: (value) => request.onConfirm(value ?? "") },
    ],
    "plain-text",
    request.initialValue,
  );
}

export function Host() {
  return null;
}
