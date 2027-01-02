// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW, device/inode checks and exclusive hard links need native filesystem operations.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const maxUndoBytes = 512 * 1024;

export interface DiskVersion {
  text: string | null;
  mode: number;
  identity: string;
}

async function entry(path: string) {
  try {
    return await NodeFSP.lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function checkoutIdentity(root: string) {
  const dir = await entry(root);
  const marker = await entry(NodePath.join(root, ".git"));
  if (
    !dir?.isDirectory() ||
    !marker ||
    marker.isSymbolicLink() ||
    (await NodeFSP.realpath(root)) !== root
  )
    throw new Error("Checkout unavailable");
  return [dir.dev, dir.ino, dir.birthtimeNs, marker.dev, marker.ino, marker.birthtimeNs].join(":");
}

export async function checkedPath(root: string, relative: string) {
  const parts = relative.split("/");
  if (
    !relative ||
    /[\\:\0\r\n]/.test(relative) ||
    parts.some((part) => !part || part === "." || part === ".." || /^\.git[. ]*$/i.test(part))
  )
    throw new Error("Invalid path");
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = NodePath.join(directory, part);
    if (!(await entry(directory))?.isDirectory() || (await entry(NodePath.join(directory, ".git"))))
      throw new Error("Outside checkout");
  }
  if ((await NodeFSP.realpath(directory)) !== directory) throw new Error("Directory changed");
  return NodePath.join(root, relative);
}

export async function readDisk(path: string): Promise<DiskVersion> {
  const stat = await entry(path);
  if (!stat) return { text: null, mode: 0, identity: "" };
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.size > maxUndoBytes ||
    (await NodeFSP.realpath(path)) !== path
  )
    throw new Error("Not an ordinary text file");
  const handle = await NodeFSP.open(
    path,
    NodeFSP.constants.O_RDONLY | (NodeFSP.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const info = await handle.stat({ bigint: true });
    if (info.ino !== stat.ino || info.dev !== stat.dev || info.size !== stat.size)
      throw new Error("File changed");
    const bytes = await handle.readFile();
    if (bytes.includes(0) || bytes.length > maxUndoBytes) throw new Error("Not text");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return {
      text,
      mode: Number(info.mode & 0o777n),
      identity: [info.dev, info.ino, info.mtimeNs].join(":"),
    };
  } finally {
    await handle.close();
  }
}

function sameFile(a: DiskVersion, b: DiskVersion) {
  return a.identity === b.identity && a.mode === b.mode && a.text === b.text;
}

// Claim the existing directory entry, then check what we actually claimed. Publishing with
// link instead of rename never replaces a save that took the path while it was vacant.
export async function publishEdit(
  root: string,
  identity: string,
  relative: string,
  expected: DiskVersion,
  next: string | null,
  mode: number,
): Promise<"applied" | "failed" | "uncertain"> {
  const path = await checkedPath(root, relative);
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(path), ".t3-undo-"));
  const old = NodePath.join(temporary, "original");
  const replacement = NodePath.join(temporary, "replacement");
  let claimed = false;
  let published = false;
  try {
    if (next !== null) {
      await NodeFSP.writeFile(replacement, next, { flag: "wx", mode: 0o600 });
      await NodeFSP.chmod(replacement, mode);
    }
    if (
      (await checkoutIdentity(root)) !== identity ||
      (await checkedPath(root, relative)) !== path ||
      !sameFile(expected, await readDisk(path))
    )
      return "failed";
    if (expected.text !== null) {
      await NodeFSP.rename(path, old);
      claimed = true;
      if (!sameFile(expected, await readDisk(old))) throw new Error("Concurrent edit");
    }
    if (next !== null) await NodeFSP.link(replacement, path);
    published = true;
    if (claimed) {
      if (!sameFile(expected, await readDisk(old))) return "uncertain";
      await NodeFSP.unlink(old);
    }
    return "applied";
  } catch {
    if (published) return "uncertain";
    if (claimed) {
      try {
        await NodeFSP.link(old, path);
        await NodeFSP.unlink(old);
      } catch {
        // Keep both versions if a concurrent writer also occupied the original path.
        return "uncertain";
      }
    }
    return "failed";
  } finally {
    await NodeFSP.unlink(replacement).catch(() => undefined);
    await NodeFSP.rmdir(temporary).catch(() => undefined);
  }
}
