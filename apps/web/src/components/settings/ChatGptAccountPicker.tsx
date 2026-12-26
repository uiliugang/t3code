import {
  CHATGPT_ACCOUNT_HINT,
  OTHER_CHATGPT_ACCOUNT_METHOD,
  savedChatGptAccounts,
} from "@t3tools/client-runtime/chatgpt-accounts";
import { useMessages } from "gt-react";
import { useUiTranslation } from "~/hooks/useUiTranslation";

import { useState } from "react";
import type { ProviderAuthMethod } from "@t3tools/contracts";
import { RadioGroup, Radio } from "../ui/radio-group";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { Button } from "../ui/button";
import { ChatGptConnectionButton } from "./ChatGptConnectionButton";

export function ChatGptAccountPicker({
  open,
  methods,
  onClose,
  onSelect,
  onRemove,
  disabled,
  canRemove,
  error,
}: {
  open: boolean;
  methods: readonly ProviderAuthMethod[];
  onClose: () => void;
  onSelect: (methodId: string) => void;
  onRemove: (methodId: string) => void;
  disabled: boolean;
  canRemove: boolean;
  error: string | null;
}) {
  const t = useUiTranslation();
  const m = useMessages();

  const profiles = savedChatGptAccounts(methods);
  const [selection, setSelection] = useState<string | null>(null);
  const selectedMethodId =
    selection === OTHER_CHATGPT_ACCOUNT_METHOD
      ? selection
      : (profiles.find((profile) => profile.id === selection)?.id ??
        profiles[0]?.id ??
        OTHER_CHATGPT_ACCOUNT_METHOD);
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("Reconnect ChatGPT")}</DialogTitle>
          <DialogDescription>{m(CHATGPT_ACCOUNT_HINT)}</DialogDescription>
        </DialogHeader>
        <div className="px-6 pb-6">
          <RadioGroup
            aria-label={t("ChatGPT account to connect")}
            disabled={disabled}
            value={selectedMethodId}
            onValueChange={(value) => setSelection(value)}
          >
            {profiles.map((profile) => (
              <label
                key={profile.id}
                className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-sm"
              >
                <Radio value={profile.id} />
                <span className="min-w-0 break-all font-medium">{profile.name}</span>
              </label>
            ))}
            <label className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-sm">
              <Radio value={OTHER_CHATGPT_ACCOUNT_METHOD} />
              <span className="font-medium">{t("Use a different account")}</span>
            </label>
          </RadioGroup>
        </div>
        {error ? (
          <p role="alert" className="px-6 pb-3 text-sm text-destructive">
            {t(error)}
          </p>
        ) : null}
        <DialogFooter>
          {profiles.find((profile) => profile.id === selectedMethodId)?.canRemove ? (
            <Button
              variant="ghost"
              disabled={disabled || !canRemove}
              onClick={() => onRemove(selectedMethodId)}
            >
              {t("Remove connection")}
            </Button>
          ) : null}
          <ChatGptConnectionButton disabled={disabled} onClick={() => onSelect(selectedMethodId)} />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
