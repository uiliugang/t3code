export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  // A footer can grow after mount (Bot decision cards arrive with the overview), moving the end
  // down without changing the data or the viewport. Without this, the list keeps its old offset
  // and leaves the new footer under the composer.
  on: { dataChange: true, itemLayout: true, footerLayout: true, layout: true },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;
