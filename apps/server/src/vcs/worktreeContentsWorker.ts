// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

/** Restores owner permissions without following symlinks so read-only caches (e.g. 0500) can be removed. */
export async function makeTreeWritable(
  fs: Pick<typeof NodeFS.promises, "lstat" | "chmod" | "readdir">,
  targetPath: string,
): Promise<void> {
  let stats: Awaited<ReturnType<typeof NodeFS.promises.lstat>>;
  try {
    stats = await fs.lstat(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o700).catch(() => {});
    }
    let children: string[];
    try {
      children = await fs.readdir(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      await makeTreeWritable(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o200).catch(() => {});
  }
}

function makeTreeWritableSync(fs: typeof NodeFS, targetPath: string): void {
  let stats: NodeFS.Stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      try {
        fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o700);
      } catch {}
    }
    let children: string[];
    try {
      children = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      makeTreeWritableSync(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    try {
      fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o200);
    } catch {}
  }
}

function prepareTreeRemovableSync(
  fs: Pick<typeof NodeFS, "accessSync" | "lstatSync" | "chmodSync" | "readdirSync" | "constants">,
  targetPath: string,
  makeWritable: boolean,
): () => void {
  fs.accessSync(NodePath.dirname(targetPath), fs.constants.W_OK | fs.constants.X_OK);
  const rootStats = fs.lstatSync(targetPath);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return () => {};
  const chmodded: Array<readonly [string, number]> = [];
  const recordedDirs = new Set<string>();
  const restore = () => {
    for (let index = chmodded.length - 1; index >= 0; index -= 1) {
      const [dir, mode] = chmodded[index]!;
      try {
        fs.chmodSync(dir, mode);
      } catch {}
    }
  };
  const ensureWritable = (dir: string, modeBits: number) => {
    try {
      fs.accessSync(dir, modeBits);
    } catch (error) {
      if (!makeWritable) throw error;
      const stats = fs.lstatSync(dir);
      if (!stats.isSymbolicLink() && stats.isDirectory()) {
        const originalMode = stats.mode & 0o7777;
        try {
          fs.chmodSync(dir, originalMode | 0o700);
          if (!recordedDirs.has(dir)) {
            recordedDirs.add(dir);
            chmodded.push([dir, originalMode]);
          }
        } catch {}
      }
      fs.accessSync(dir, modeBits);
    }
  };
  const stack = [targetPath];
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: NodeFS.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (!makeWritable) throw error;
        ensureWritable(dir, fs.constants.R_OK | fs.constants.X_OK);
        entries = fs.readdirSync(dir, { withFileTypes: true });
      }
      if (entries.length > 0 || dir === targetPath) {
        ensureWritable(dir, fs.constants.W_OK | fs.constants.X_OK);
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(NodePath.join(dir, entry.name));
        }
      }
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

/**
 * Removes a worktree's folder, or leaves it as it was. On POSIX, once directories are confirmed
 * removable, one atomic directory rename detaches the whole tree in O(1) instead of moving every
 * file inside `node_modules` one by one; Windows moves files into a sibling folder so any
 * mid-flight failure can move them back.
 */
export function removeWorktreeContents(
  worktreePath: string,
  options?: {
    readonly makeWritable?: boolean;
    readonly fs?: typeof NodeFS;
    readonly forceMoveTree?: boolean;
  },
) {
  const fs = options?.fs ?? unpatchedFs();
  const removeAside = (aside: string) => {
    try {
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      makeTreeWritableSync(fs, aside);
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  if (NodePath.sep === "/" && options?.forceMoveTree !== true) {
    const restore = prepareTreeRemovableSync(fs, worktreePath, Boolean(options?.makeWritable));
    let aside: string | undefined;
    try {
      aside = fs.mkdtempSync(`${worktreePath}.removing-`);
      const staged = NodePath.join(aside, "tree");
      fs.renameSync(worktreePath, staged);
    } catch (cause) {
      if (aside !== undefined) {
        try {
          fs.rmdirSync(aside);
        } catch {}
      }
      restore();
      throw cause;
    }
    removeAside(aside);
    return;
  }
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  let movingBack = false;
  let leftAside = 0;
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const leftAsideBefore = leftAside;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      const existing = movingBack ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      if (existing && !(entry.isDirectory() && existing.isDirectory())) leftAside++;
      else if (entry.isDirectory()) moveTree(source, target);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    if (leftAside === leftAsideBefore) fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
  } catch (cause) {
    movingBack = true;
    try {
      moveTree(aside, worktreePath);
    } catch (restoreCause) {
      throw new AggregateError(
        [cause, restoreCause],
        `could not put back the files moved to '${aside}'`,
        { cause: restoreCause },
      );
    }
    if (leftAside > 0) {
      throw new Error(
        `kept what was written to '${worktreePath}' during the removal; the older copies are in '${aside}'`,
        { cause },
      );
    }
    throw cause;
  }
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  for (const link of movedLinks) fs.unlinkSync(link);
  removeAside(aside);
}

/**
 * Deletes ignored folders that an install or build fills again, or leaves them all as they were.
 * Each folder's entries first move into a folder inside it. A file in use on Windows stops that
 * with nothing lost, and no installer mistakes a half-deleted folder for a finished install. A
 * delete that is cut short stays inside the ignored folder, where the next cleanup finds it.
 */
export function removeRebuildableFolders(folders: ReadonlyArray<string>) {
  const fs = unpatchedFs();
  const asides: string[] = [];
  const moved: Array<{ readonly from: string; readonly to: string }> = [];
  const links: string[] = [];
  // What marks a folder as deletable stays in place until everything else is gone.
  const tags = new Map<string, number>();
  const inspect = (directory: string) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
    if (names.has(".git") || ["head", "objects", "refs"].every((name) => names.has(name)))
      throw new Error(`'${directory}' is a Git repository`);
    for (const entry of entries) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) inspect(target);
    }
  };
  try {
    for (const folder of folders) {
      // A folder swapped for a link since it was measured leads somewhere else.
      if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder)
        throw new Error(`'${folder}' is not a folder in this worktree`);
      const names = fs.readdirSync(folder);
      const aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
      asides.push(aside);
      for (const name of names) {
        const entry = { from: NodePath.join(folder, name), to: NodePath.join(aside, name) };
        const stat = fs.lstatSync(entry.from);
        if (name === "CACHEDIR.TAG" && stat.isFile()) {
          tags.set(entry.from, stat.mtimeMs);
          continue;
        }
        fs.renameSync(entry.from, entry.to);
        moved.push(entry);
      }
    }
    // The last look before anything is deleted: a clone made since the folders were measured.
    for (const aside of asides) inspect(aside);
  } catch (cause) {
    // Something may have written the same name again. That one is newer, so the old one stays aside.
    for (const { from, to } of moved.toReversed())
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) fs.renameSync(to, from);
    for (const aside of asides) if (fs.readdirSync(aside).length === 0) fs.rmdirSync(aside);
    throw cause;
  }
  // See removeWorktreeContents: moved junctions point nowhere, and rmSync can stop at them.
  for (const link of links) fs.unlinkSync(link);
  for (const [index, folder] of folders.entries()) {
    const aside = asides[index]!;
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
    // Anything written since the move is not what was measured, so it stays with its folder.
    const rest = fs.readdirSync(folder).map((name) => NodePath.join(folder, name));
    if (
      !rest.every(
        (entry) => tags.get(entry) === fs.lstatSync(entry, { throwIfNoEntry: false })?.mtimeMs,
      )
    )
      continue;
    for (const entry of rest) fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(folder);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
}
