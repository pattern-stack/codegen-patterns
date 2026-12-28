import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

/** A new folder for this test file, taken away when it ends. */
export async function newFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'storage-'));
  after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** How much this process has open, on macOS and Linux. */
export const openHandles = async () => (await readdir('/dev/fd')).length;
