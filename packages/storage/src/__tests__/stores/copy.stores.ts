/** Copies between the two real stores and a local folder. `run.ts` starts it when nothing else uses the stores: each run empties them. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { type FileStore, openStore } from '@pattern-stack/storage';
import { copyFiles } from '@pattern-stack/storage/copy';
import { localStore } from '@pattern-stack/storage/local';
import { s3Store } from '@pattern-stack/storage/s3';
import { newFolder } from '../_folder.ts';
import type { TestStore } from './run.ts';

const all = JSON.parse(process.env.STORAGE_TEST_STORES ?? '[]') as TestStore[];
const named = (name: string) => all.find((store) => store.name === name) ?? assert.fail(`there is no ${name}`);
const [rustfs, seaweedfs] = [named('rustfs'), named('seaweedfs')];
const MB = 1024 * 1024;
const COMMAND = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../bin.ts' : '../../../../dist/bin.js', import.meta.url));

const opened = (store: TestStore) => openStore({ backend: 's3', ...store.settings });
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function* everyFile(store: FileStore) {
  for (let after: string | null = ''; after !== null; ) {
    const page: Awaited<ReturnType<FileStore['list']>> = await store.list({ after });
    yield* page.files;
    after = page.next;
  }
}

async function emptied(store: FileStore): Promise<FileStore> {
  for await (const { key } of everyFile(store)) await store.delete(key);
  return store;
}

/** What a store holds: each file's type and hash. */
async function contentOf(store: FileStore): Promise<Record<string, string>> {
  const content: Record<string, string> = {};
  for await (const { key } of everyFile(store)) {
    const { body, contentType } = await store.get(key);
    const hash = createHash('sha256');
    for await (const piece of body) hash.update(piece);
    content[key] = `${contentType} ${hash.digest('hex')}`;
  }
  return content;
}

/**
 * Files of one part and of several, an empty one, and types that a store might change. Under a new name each time: where
 * `a/b` is or was, SeaweedFS refuses a new `a`; so `a` goes first, too.
 */
async function filled(store: FileStore): Promise<FileStore> {
  const under = randomUUID();
  const sizes = { 'parts/1': 5 * MB, 'parts/2': 5 * MB + 1, 'parts/3': 12 * MB + 7, empty: 0, a: 3, 'a/b': 3, A: 4, 'page.html': 5 };
  for (const [key, size] of Object.entries(sizes)) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 999) bytes[i] = i / 999 + size;
    await store.put(`${under}/${key}`, bytes, key.startsWith('a') ? { contentType: 'text/plain; charset=utf-8' } : {});
  }
  for (let i = 0; i < 30; i++) await store.put(`${under}/small/${100 + i}`, new Uint8Array([i]), { contentType: 'image/png' });
  return store;
}
const FILES = 38;

test('a folder to RustFS, on to SeaweedFS, back to RustFS, and back to a folder', async () => {
  const first = await filled(localStore({ folder: await newFolder() }));
  const wanted = await contentOf(first);
  assert.equal(Object.keys(wanted).length, FILES);
  const [one, other] = [await emptied(await opened(rustfs)), await emptied(await opened(seaweedfs))];

  const hop = async (from: FileStore, to: FileStore) => {
    const answer = await copyFiles({ from, to });
    assert.deepEqual([answer.ok, answer.numbers.copied, answer.stopped], [true, FILES, null], JSON.stringify(answer.findings));
    assert.deepEqual(await contentOf(to), wanted);
  };
  await hop(first, one);
  await hop(one, other);
  await emptied(one);
  await hop(other, one);
  await hop(one, localStore({ folder: await newFolder() }));
});

test('both ways, a report spares the reading, and a wrong byte is found', async () => {
  const [one, other] = [await emptied(await opened(rustfs)), await emptied(await opened(seaweedfs))];
  for (const [from, to] of [[one, other], [other, one]] as const) {
    await emptied(to);
    await filled(await emptied(from));
    // A proof counts for files that have lain still for 5 seconds.
    await pause(6500);
    const report = join(await newFolder(), 'report');
    assert.equal((await copyFiles({ from, to, report })).numbers.copied, FILES);
    const { ok, numbers } = await copyFiles({ from, to, report });
    assert.deepEqual([ok, numbers.already, numbers.bytesRead], [true, FILES, 0]);

    const key = Object.keys(await contentOf(from)).find((name) => name.endsWith('parts/3')) ?? '';
    const wrong = new Uint8Array(await new Response((await to.get(key)).body).arrayBuffer());
    wrong[11 * MB] = (wrong[11 * MB] ?? 0) ^ 1;
    // Within the second of the copy's own write, the time would not show it, and a run with a report would miss it.
    await pause(1500);
    await to.put(key, wrong, { overwrite: true });
    for (const options of [{ report }, {}]) {
      const { ok, findings } = await copyFiles({ from, to, ...options });
      assert.deepEqual([ok, findings.different], [false, [{ outcome: 'different', key, why: 'other bytes' }]]);
    }
    const mended = await copyFiles({ from, to, report, overwrite: true });
    assert.deepEqual([mended.ok, mended.numbers.copied], [true, 1]);
    assert.deepEqual(await contentOf(to), await contentOf(from));
  }
});

test('the command between the two, killed half way and started again', async () => {
  const [one, other] = [await emptied(await opened(rustfs)), await emptied(await opened(seaweedfs))];
  await filled(one);
  const folder = await newFolder();
  const report = join(folder, 'report');
  const env = { ...process.env };
  const args = [COMMAND, 'copy', '--report', report, '--at-once', '2'];
  for (const [option, { settings }] of [['from', rustfs], ['to', seaweedfs]] as const) {
    const secret = `STORAGE_TEST_SECRET_${option.toUpperCase()}`;
    env[secret] = settings.secretAccessKey;
    const path = join(folder, `${option}.json`);
    await writeFile(path, JSON.stringify({ backend: 's3', ...settings, secretAccessKey: `\${${secret}}` }));
    args.push(`--${option}`, path);
  }
  const child = spawn(process.execPath, args, { env, stdio: 'ignore' });
  const closed = once(child, 'close');
  while (!(await readFile(report, 'utf8').catch(() => '')).includes('sha256')) await pause(1);
  child.kill('SIGKILL');
  assert.equal((await closed)[1], 'SIGKILL', 'it was still at work');

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((done, fail) =>
    execFile(process.execPath, args, { env }, (error, stdout, stderr) => (error ? fail(new Error(stdout + stderr)) : done({ stdout, stderr }))),
  );
  assert.match(stdout, /^Everything is there and the same: .*\n$/);
  for (const { settings } of [rustfs, seaweedfs]) {
    for (const hidden of [settings.secretAccessKey, settings.accessKeyId, new URL(settings.endpoint).host]) assert.ok(!(stdout + stderr).includes(hidden));
  }
  assert.deepEqual(await contentOf(other), await contentOf(one));
});

test('files that were put there past this package, under names of their own, are told', async () => {
  for (const { name, admin, settings } of [rustfs, seaweedfs]) {
    const from = await emptied(await opened(named(name)));
    await from.put('ok.pdf', new Uint8Array(3));
    const client = new S3Client({ endpoint: settings.endpoint, region: settings.region, forcePathStyle: true, credentials: admin });
    const theirs = ['My invoice (1).pdf', 'Müller.pdf'];
    for (const Key of theirs) await client.send(new PutObjectCommand({ Bucket: settings.bucket, Key, Body: 'x' }));
    const { ok, numbers, findings } = await copyFiles({ from, to: localStore({ folder: await newFolder() }) });
    assert.deepEqual([ok, numbers.copied, numbers.passedOver, findings.passedOver.map(({ key }) => key)], [false, 1, 2, theirs], name);
    for (const Key of theirs) await client.send(new DeleteObjectCommand({ Bucket: settings.bucket, Key }));
    assert.equal((await copyFiles({ from, to: localStore({ folder: await newFolder() }) })).ok, true, name);
    client.destroy();
  }
});

test('a store that hangs ends the copy, and the next run finishes it', { timeout: 90_000 }, async () => {
  const from = await filled(await emptied(await opened(rustfs)));
  const whole = await emptied(await opened(seaweedfs));
  const to = await s3Store(seaweedfs.settings, { answerWithin: 1500, completeWithin: 1500, slowestUpload: 10 * MB });
  let paused = false;
  try {
    const { ok, stopped, numbers } = await copyFiles({
      from,
      to,
      atOnce: 2,
      onProgress({ copied }) {
        if (paused || copied < 5) return;
        paused = true;
        execFileSync('docker', ['pause', seaweedfs.container]);
      },
    });
    assert.deepEqual([ok, stopped], [false, { store: 'to', why: 'The file store failed: it did not answer in time.' }]);
    assert.ok(numbers.copied >= 5 && numbers.copied < FILES && numbers.failed === 0, JSON.stringify(numbers));
  } finally {
    if (paused) execFileSync('docker', ['unpause', seaweedfs.container]);
  }
  assert.equal((await copyFiles({ from, to: whole })).ok, true);
  assert.deepEqual(await contentOf(whole), await contentOf(from));
});
