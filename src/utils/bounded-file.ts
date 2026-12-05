import { closeSync, constants, fstatSync, openSync, readSync } from 'fs';

export const READ_REGULAR_FILE_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Read an existing regular file with a hard limit, including on concurrent growth. */
export function readBoundedRegularFileSync(path: string, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, READ_REGULAR_FILE_FLAGS);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return undefined;

    const buffer = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) return undefined;
      offset += read;
    }
    return buffer;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
