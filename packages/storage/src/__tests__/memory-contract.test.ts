import { test } from 'node:test';
import { memoryStore } from '@pattern-stack/storage/memory';
import { fileStoreContract } from '@pattern-stack/storage/testing';

// One store for all cases, as the contract will find a real one.
const store = memoryStore();
for (const { name, run } of fileStoreContract(() => ({ store, keepsFilesInMemory: true }))) {
  test(`memory: ${name}`, run);
}
