import type { ProviderStatusKey } from "@t3tools/client-runtime/provider-status";

export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/40",
  },
  neutral: {
    dot: "bg-muted-foreground/60",
  },
  error: {
    dot: "bg-destructive",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const satisfies Record<ProviderStatusKey, { readonly dot: string }>;
