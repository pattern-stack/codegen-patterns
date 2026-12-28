import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { localStore } from '@pattern-stack/storage/local';
import { fileStoreContract } from '@pattern-stack/storage/testing';
import { newFolder, openHandles } from './_folder.ts';

const folder = await newFolder();
const store = localStore({ folder });
const layOther = async (name: string) => {
  const path = join(folder, 'files', name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, 'x');
  return () => rm(path);
};
for (const { name, run } of fileStoreContract(() => ({ store, openHandles, layOther }))) {
  test(`local folder: ${name}`, run);
}
