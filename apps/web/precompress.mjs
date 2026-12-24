import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const root = fileURLToPath(new URL('./dist/', import.meta.url));
const br = promisify(brotliCompress);
const gz = promisify(gzip);
// Vite empties dist before this step. Keep variants beside their source so
// the runtime can stream them without an in-process compression cache.
for (const name of await readdir(root, { recursive: true })) {
  if (!/\.(?:html|css|js|svg|webmanifest)$/.test(name)) continue;
  const file = join(root, name);
  const raw = await readFile(file);
  if (raw.length < 1024) continue;
  const variants = [
    ['br', await br(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })],
    ['gz', await gz(raw, { level: 9 })],
  ];
  for (const [suffix, bytes] of variants) {
    if (bytes.length < raw.length) await writeFile(file + '.' + suffix, bytes);
  }
}
