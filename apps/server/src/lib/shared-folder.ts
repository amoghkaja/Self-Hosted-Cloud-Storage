import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';

// Scripts on the host leave files for the app in folders under cache/ (updates, backup). The
// worker has the same folders as the same user, so nothing in them is trusted: files are read
// without following links, size-limited, and validated by whoever asked.

/** A small regular file, or null: never through a link, never a FIFO or device, never too big. */
export async function readSmall(file: string, max: number): Promise<string | null> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await fh.stat()).isFile()) return null;
    const buf = Buffer.alloc(max + 1);
    const { bytesRead } = await fh.read(buf, 0, max + 1, 0);
    return bytesRead > max ? null : buf.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

export async function isFolder(dir: string): Promise<boolean> {
  return lstat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
}
