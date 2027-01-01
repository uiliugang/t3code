import type { AlertButton } from "react-native";

export type CodeVerificationRequest = {
  readonly title: string;
  readonly code: string;
  readonly message: string;
  readonly later: AlertButton;
  readonly reject: AlertButton;
  readonly approve: AlertButton;
  readonly onDismiss?: () => void;
};

export type ConfirmDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
};

export type TextInputDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly onConfirm: (value: string) => void;
  readonly onCancel?: () => void;
};
