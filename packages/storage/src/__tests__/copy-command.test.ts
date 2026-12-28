import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FileStore } from '@pattern-stack/storage';
import { localStore } from '@pattern-stack/storage/local';
import { newFolder } from './_folder.ts';

/** The source on Bun; on Node what the build made of it, as an app gets it. */
const COMMAND = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../bin.ts' : '../../../dist/bin.js', import.meta.url));
const start = (args: string[], env: Record<string, string> = {}) =>
  spawn(process.execPath, [COMMAND, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });

async function run(args: string[], env?: Record<string, string>) {
  const child = start(args, env);
  const output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const) child[name].on('data', (part) => (output[name] += part));
  const [code] = await once(child, 'close');
  return { code, ...output, lines: output.stdout.trimEnd().split('\n') };
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text));

/** Two local stores and their settings files, in a folder whose name no line may say. */
async function twoStores() {
  const folder = await newFolder();
  const [source, target] = [join(folder, 'source'), join(folder, 'target')];
  const [from, to] = [join(folder, 'from.json'), join(folder, 'to.json')];
  await writeFile(from, JSON.stringify({ backend: 'local', folder: source }));
  await writeFile(to, JSON.stringify({ backend: 'local', folder: target }));
  return { folder, source, from, to, args: ['copy', '--from', from, '--to', to], stores: { from: localStore({ folder: source }), to: localStore({ folder: target }) } };
}

const fill = (store: FileStore, count: number) =>
  Promise.all(Array.from({ length: count }, (_, i) => store.put(`f/${1000 + i}`, bytes(`file ${i}`), { contentType: 'text/plain' })));

test('everything there and the same: exit code 0, and one line', async () => {
  const { stores, args, folder } = await twoStores();
  await fill(stores.from, 3);
  await stores.to.put('extra', bytes('x'));
  const first = await run(args);
  assert.deepEqual([first.code, first.stderr], [0, '']);
  assert.deepEqual(first.lines, [
    'only in the target: extra (the source has no such file)',
    'Everything is there and the same: 3 copied, 0 there already, 0 different, 0 changed, 0 failed, 0 passed over, 0 deleted, 1 only in the target.',
  ]);
  assert.equal((await stores.to.head('f/1002'))?.contentType, 'text/plain');
  assert.match((await run(args)).lines.at(-1) ?? '', /: 0 copied, 3 there already,/);
  assert.ok(!first.stdout.includes(folder));
});

test('a difference: exit code 1 and its name, until it may be written over', async () => {
  const { stores, args } = await twoStores();
  await fill(stores.from, 3);
  await stores.to.put('f/1001', bytes('mine'));
  const { code, lines } = await run(args);
  assert.equal(code, 1);
  assert.equal(lines[0], 'different: f/1001 (another size)');
  assert.match(lines[1] ?? '', /^NOT everything is there and the same: 2 copied, 0 there already, 1 different,/);
  assert.equal((await run([...args, '--overwrite', '--at-once', '2'])).code, 0);
});

test('something in the source that is no file here: exit code 1, and its name on one harmless line', async () => {
  const { stores, args, source } = await twoStores();
  await fill(stores.from, 2);
  const theirs = ['My invoice (1).pdf', 'two\nlines \u009b31m'];
  for (const name of theirs) await writeFile(join(source, 'files', name), 'x');
  const { code, lines } = await run(args);
  assert.equal(code, 1);
  assert.deepEqual(lines.slice(0, -1).map((line) => line.replace(/ \(the source.*/, '')).sort(), [
    'passed over: "My invoice (1).pdf"',
    'passed over: "two\\nlines \\u{9b}31m"',
  ]);
  assert.match(lines.at(-1) ?? '', /^NOT everything is there and the same: 2 copied, .* 0 failed, 2 passed over,/);
  for (const name of theirs) await rm(join(source, 'files', name));
  assert.equal((await run(args)).code, 0);
});

test('a source without files is not a success: its settings are probably wrong', async () => {
  const { code, lines } = await run((await twoStores()).args);
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /^NOTHING TO COPY/);
});

test('more findings than a pipe holds all come out', async () => {
  const { stores, args } = await twoStores();
  await fill(stores.from, 1);
  await fill(stores.to, 1500);
  const { code, lines } = await run(args);
  assert.deepEqual([code, lines.length, new Set(lines).size], [0, 1500, 1500]);
});

test('killed half way, it goes on where it stopped', async () => {
  const COUNT = 600;
  const { stores, args, folder, source } = await twoStores();
  await fill(stores.from, COUNT);
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);
  for (let i = 0; i < COUNT; i++) await utimes(join(source, `files/f/${1000 + i}@`), longAgo, longAgo);
  const report = join(folder, 'report');
  const proved = async () => (await readFile(report, 'utf8').catch(() => '')).split('\n').filter((line) => line.endsWith('}') && line.includes('sha256')).length;

  const child = start([...args, '--report', report]);
  const closed = once(child, 'close');
  while ((await proved()) < 50) await new Promise((done) => setTimeout(done, 2));
  child.kill('SIGKILL');
  assert.equal((await closed)[1], 'SIGKILL', 'it was still at work');
  const before = await proved();
  assert.ok(before >= 50 && before < COUNT, `${before} were proved`);

  const { code, lines } = await run([...args, '--report', report]);
  assert.equal(code, 0);
  const [, copied, already] = /: (\d+) copied, (\d+) there already/.exec(lines.at(-1) ?? '')?.map(Number) ?? [];
  assert.equal((copied ?? 0) + (already ?? 0), COUNT);
  assert.ok((already ?? 0) >= before, `${already} there already, ${before} proved`);
  assert.equal(await proved(), COUNT);
  assert.deepEqual((await run([...args, '--report', report])).code, 0);
  for (const key of ['f/1000', 'f/1599']) assert.equal((await stores.to.head(key))?.contentType, 'text/plain');
});

const S3 = { backend: 's3', bucket: 'hush-bucket', region: 'us-east-1', endpoint: 'http://127.0.0.1:1', accessKeyId: 'hush-id', secretAccessKey: '${HUSH_SECRET}', pathStyle: true };

test('a store that is down: exit code 1, and no address, bucket or secret in any line', async () => {
  const { args, to, stores, folder } = await twoStores();
  await fill(stores.from, 30);
  await writeFile(to, JSON.stringify(S3));
  const { code, stdout, stderr, lines } = await run(args, { HUSH_SECRET: 'hush-secret' });
  assert.equal(code, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /^STOPPED before the end, because of the target: The file store failed: ECONNREFUSED\. Until then: 0 copied/);
  for (const hidden of ['hush', '127.0.0.1', folder]) assert.ok(!(stdout + stderr).includes(hidden), hidden);
});

test('a wrong use: exit code 2, what is wrong, and no value of a setting', async () => {
  const { args, to, folder, stores } = await twoStores();
  await fill(stores.from, 1);
  const settings: [content: string, says: RegExp][] = [
    [JSON.stringify(S3), /'secretAccessKey' of --to needs the environment variable HUSH_SECRET, which is not set/],
    [JSON.stringify({ ...S3, secretAccessKey: 'hush${HUSH' }), /'secretAccessKey' of --to has a '\$\{'/],
    [JSON.stringify({ ...S3, secretAccessKey: '${hush-secret}' }), /'secretAccessKey' of --to has a '\$\{'/],
    ['{"secretAccessKey": hush}', /--to is not a JSON object/],
    ['["hush"]', /--to is not a JSON object/],
    ['{"backend":"hush"}', /one of: memory, local, s3/],
    ['{"backend":"local","folder":"x","secret":"hush"}', /no setting 'secret'/],
    ['{"backend":"memory"}', /gone when this command ends/],
  ];
  for (const [content, says] of settings) {
    await writeFile(to, content);
    const { code, stdout, stderr } = await run(args);
    assert.deepEqual([code, stdout], [2, ''], content);
    assert.match(stderr, says);
    assert.ok(!stderr.includes('hush') && !stderr.includes(folder), stderr);
  }
  const uses: [args: string[], says: RegExp][] = [
    [[], /The one command is 'copy'/],
    [['copy'], /needs --from and --to/],
    [[...args, '--delete'], /--delete/],
    [[...args, '--at-once', 'x'], /--at-once is a whole number/],
    [['copy', '--from', join(folder, 'none.json'), '--to', to], /--from can't be read: ENOENT/],
  ];
  for (const [given, says] of uses) {
    const { code, stderr } = await run(given);
    assert.equal(code, 2);
    assert.match(stderr, says);
    assert.ok(!stderr.includes(folder));
  }
  assert.equal((await run(['--help'])).code, 0);
});

test('a report file that can not be used: exit code 1, and not where it is', async () => {
  const { args, folder, stores, from } = await twoStores();
  await fill(stores.from, 1);
  const { code, stderr } = await run([...args, '--report', from]);
  assert.equal(code, 1);
  assert.match(stderr, /^The report file can't be used: it holds something else/);
  assert.ok(!stderr.includes(folder));
});
