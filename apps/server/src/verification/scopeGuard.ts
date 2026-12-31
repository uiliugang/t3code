import type { VerificationRepoPath, VerificationSpec } from "@t3tools/contracts";
import * as Glob from "effect/Glob";

const baselineTests = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.go",
  "**/test_*.py",
  "**/*_test.py",
].map((pattern) => Glob.make(pattern, { dot: true }));

type TreeDiff = VerificationRepoPath & {
  readonly status: "added" | "modified" | "deleted" | "mode_changed";
  readonly isSymlink: boolean;
};

export function evaluateVerificationScope({
  spec,
  diffs,
}: {
  spec: VerificationSpec;
  diffs: ReadonlyArray<TreeDiff>;
}) {
  const writable = new Set(
    spec.repositories.filter((target) => !target.readOnly).map((target) => target.repoKey),
  );
  const protectedPaths = spec.protectedPaths.map(({ repoKey, pattern }) => ({
    repoKey,
    glob: Glob.make(pattern, { dot: true }),
  }));
  const changedPaths: VerificationRepoPath[] = [];
  const violatedPaths: VerificationRepoPath[] = [];
  let hasWritableRepoChanges = false;
  for (const { repoKey, path, status, isSymlink } of diffs) {
    const entry = { repoKey, path };
    changedPaths.push(entry);
    const canEdit = writable.has(repoKey);
    hasWritableRepoChanges ||= canEdit;
    if (
      !canEdit ||
      protectedPaths.some((rule) => rule.repoKey === repoKey && Glob.match(rule.glob, path)) ||
      (spec.protectBaselineTests &&
        (status !== "added" || isSymlink) &&
        baselineTests.some((glob) => Glob.match(glob, path)))
    ) {
      violatedPaths.push(entry);
    }
  }
  return { changedPaths, violatedPaths, hasWritableRepoChanges };
}
