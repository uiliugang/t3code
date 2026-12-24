import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useId, useState, type KeyboardEventHandler, type ReactNode } from "react";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type SshPasswordFieldProps = {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  disabled: boolean;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  autoFocus?: boolean;
  required?: boolean;
  fieldLabel?: ReactNode;
  headerAction?: ReactNode;
  /** Changing this key hides the password again, e.g. after switching targets or reopening a form. */
  resetKey?: string | number | null | undefined;
};

export function SshPasswordField({ resetKey, ...props }: SshPasswordFieldProps) {
  const resetToken =
    resetKey === undefined || resetKey === null ? "none" : `${typeof resetKey}:${String(resetKey)}`;
  // Remount the inner field whenever resetKey changes so visibility resets even for A -> B -> A.
  return <SshPasswordFieldInner key={resetToken} {...props} />;
}

function SshPasswordFieldInner({
  value,
  onChange,
  placeholder,
  disabled,
  onKeyDown,
  autoFocus,
  required,
  fieldLabel,
  headerAction,
}: Omit<SshPasswordFieldProps, "resetKey">) {
  const t = useUiTranslation();
  const id = useId();
  const [showPassword, setShowPassword] = useState(false);
  const show = showPassword && value !== "";
  const label = t(show ? "Hide password" : "Show password");
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-xs font-medium text-foreground">
          {fieldLabel ?? t("SSH password")}
        </label>
        {headerAction}
      </div>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          autoFocus={autoFocus}
          type={show ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            if (event.target.value === "") setShowPassword(false);
            onChange(event.target.value);
          }}
          placeholder={placeholder}
          disabled={disabled}
          onKeyDown={onKeyDown}
          required={required}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon"
                variant="outline"
                disabled={disabled || !value}
                aria-label={label}
                aria-pressed={show}
                onClick={() => setShowPassword(!show)}
              />
            }
          >
            {show ? <EyeOffIcon /> : <EyeIcon />}
          </TooltipTrigger>
          <TooltipPopup>{label}</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}
