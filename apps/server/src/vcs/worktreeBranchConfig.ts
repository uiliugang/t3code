/**
 * The commit a worktree branch was created at, named on the branch so a rename moves it too.
 * Cleanup reads it to tell a branch that never got a commit from work merged into the base.
 */
export const worktreeStartShaConfigKey = (branch: string) =>
  `branch.${branch}.t3-worktree-start-sha`;
