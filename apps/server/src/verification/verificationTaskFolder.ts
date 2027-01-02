import type { TaskFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { residualNestedRepositories } from "../workspace/residualDirectories.ts";

// A non-Git task folder can gain sibling repositories outside every recorded Git manifest.
export const verificationTaskFolderPaths = Effect.fn("verificationTaskFolderPaths")(function* (
  folder: TaskFolder,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* Effect.forEach(folder.repositories, (repo) =>
    fs.realPath(repo.worktreePath),
  );
  const root = yield* fs.realPath(folder.projectPath);
  if (folder.projectIsWorktree) return [root, ...recorded];
  if (yield* fs.exists(path.join(root, ".git"))) return null;
  const nested = yield* residualNestedRepositories(root, { restrictSymlinks: true });
  return nested.some((dir) => !recorded.includes(dir)) ? null : recorded;
});
