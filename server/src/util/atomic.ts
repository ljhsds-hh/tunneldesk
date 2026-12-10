import fs from 'node:fs';
import path from 'node:path';

/** Write a file atomically: write to a sibling temp file, fsync, then rename. */
export async function writeFileAtomicAsync(target: string, data: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tmp, target);
}
