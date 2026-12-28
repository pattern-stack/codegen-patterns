import { test } from 'node:test';
import { localStore } from '@pattern-stack/storage/local';
import { fileStoreContract } from '@pattern-stack/storage/testing';
import { newFolder, openHandles } from './_folder.ts';

const store = localStore({ folder: await newFolder() });
for (const { name, run } of fileStoreContract(() => ({ store, openHandles }))) {
  test(`local folder: ${name}`, run);
}
