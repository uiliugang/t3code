import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";

import { Button } from "../ui/button";

export function SshCopyCommandButton({
  command,
  label,
}: {
  readonly command: string;
  readonly label: string;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets temporary clipboard copy feedback after 1.5s
  useEffect(() => {
    if (!copied && !copyFailed) return;
    const timer = window.setTimeout(() => {
      setCopied(false);
      setCopyFailed(false);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [copied, copyFailed]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  };

  return (
    <Button
      type="button"
      size="xs"
      variant="ghost-muted"
      onClick={() => void handleCopy()}
      title={command}
    >
      {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      <span role={copyFailed ? "alert" : undefined}>
        {copyFailed ? gt`Copy failed` : copied ? gt`Copied` : label}
      </span>
    </Button>
  );
}
