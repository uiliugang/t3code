/** A successful save retires the warning, even if its UI is still loading. */
export function createDraftSaveReporter(warn: (signal: AbortSignal) => Promise<void>) {
  let warning: AbortController | undefined;
  return (saved: boolean) => {
    if (saved) {
      warning?.abort();
      warning = undefined;
    } else if (!warning) {
      const current = new AbortController();
      warning = current;
      void warn(current.signal).catch(() => {
        if (warning === current) warning = undefined;
      });
    }
  };
}
