// Reads one small local artifact without following a link, blocking on a FIFO or
// buffering more than the caller allows.
import { constants } from 'node:fs';

const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const unsafe = reason => Object.assign(new Error(`unsafe file: ${reason}`), { code: 'EUNSAFE' });

// UTF-8 text of a regular file of at most maxBytes. Throws EUNSAFE for any other file type,
// a larger file, or one that grows while it is read; a symlink fails in open() with ELOOP.
export async function readRegularFile(io, file, maxBytes) {
  const handle = await io.open(file, FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw unsafe('not a regular file');
    if (stat.size > maxBytes) throw unsafe('too large');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > stat.size) throw unsafe('grew while reading');
    return bytes.toString('utf8', 0, length);
  } finally { await handle.close(); }
}

// Errors that mean the path itself is not an acceptable file, as opposed to a transient failure.
// Opening a Unix socket fails with ENXIO.
export const isUnsafeFileError = error => ['EUNSAFE', 'ELOOP', 'ENXIO'].includes(error?.code);
