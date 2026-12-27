import { lstat, open, unlink } from 'node:fs/promises';
import { PlanFileError } from '../errors.js';

/** Device and inode of a file this process created. */
export interface FileId {
  dev: number;
  ino: number;
}

/**
 * Creates `path` with mode 0600 and writes `text`. Never overwrites: an existing path, also a symlink, is an error
 * (`O_CREAT | O_EXCL` does not follow a link at the last component). On a write error it removes the file it created.
 * Returns the identity of the new file, so a caller can remove exactly this file later.
 */
export async function writePrivateFile(path: string, text: string): Promise<FileId> {
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (err) {
    if ((err as { code?: string }).code === 'EEXIST') {
      throw new PlanFileError('exists', `${path} already exists; choose another name. Existing files are never overwritten.`, path);
    }
    throw new PlanFileError('write', `could not create ${path}: ${(err as { code?: string }).code ?? 'error'}`, path);
  }
  try {
    const st = await handle.stat();
    const id = { dev: st.dev, ino: st.ino };
    try {
      await handle.writeFile(text);
      await handle.sync();
      await handle.close();
    } catch (err) {
      await handle.close().catch(() => undefined);
      await removeIfSame(path, id);
      throw new PlanFileError('write', `could not write ${path}: ${(err as { code?: string }).code ?? 'error'}`, path);
    }
    return id;
  } catch (err) {
    if (err instanceof PlanFileError) throw err;
    await handle.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    throw new PlanFileError('write', `could not write ${path}: ${(err as { code?: string }).code ?? 'error'}`, path);
  }
}

/** Removes `path` only if it is still the file with this identity. */
export async function removeIfSame(path: string, id: FileId): Promise<void> {
  try {
    const st = await lstat(path);
    if (st.dev === id.dev && st.ino === id.ino) await unlink(path);
  } catch {
    // gone already
  }
}

