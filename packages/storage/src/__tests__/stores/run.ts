/**
 * `bun run test:stores`: starts each store in a container, runs `s3.stores.ts` and `http.stores.ts` against it and
 * `copy.stores.ts` between them, on Bun and on Node, and takes the containers away again, whatever happened. It needs Docker,
 * and fails without it. Build first: Node tests `dist`.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';

/** What a test of one store is told. */
export interface TestStore {
  name: string;
  container: string;
  admin: { accessKeyId: string; secretAccessKey: string };
  otherBucket: string;
  settings: {
    bucket: string;
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    pathStyle: boolean;
  };
}

interface Row {
  image: string;
  port: number;
  /** What `docker run` takes, before and after the image. */
  args: (keys: Keys) => { options: string[]; command: string[] };
  /** Makes the key that may use only its bucket, if starting the store didn't. */
  addKey: (endpoint: string, keys: Keys) => Promise<void>;
}

type Pair = TestStore['admin'];
interface Keys {
  admin: Pair;
  app: Pair;
}

const REGION = 'us-east-1';
const BUCKET = 'files';
const OTHER_BUCKET = 'not-ours';

const STORES: Record<string, Row> = {
  rustfs: {
    image: 'rustfs/rustfs:1.1.0@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620',
    port: 9000,
    args: ({ admin }) => ({
      options: ['-e', `RUSTFS_ACCESS_KEY=${admin.accessKeyId}`, '-e', `RUSTFS_SECRET_KEY=${admin.secretAccessKey}`],
      command: [],
    }),
    async addKey(endpoint, { admin, app }) {
      const policy = {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [`arn:aws:s3:::${BUCKET}`] },
          {
            Effect: 'Allow',
            Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
            Resource: [`arn:aws:s3:::${BUCKET}/*`],
          },
        ],
      };
      const ask = (path: string, query: Record<string, string>, body: object | '') =>
        rustfsAdmin(endpoint, admin, path, query, body && JSON.stringify(body));
      await ask('add-user', { accessKey: app.accessKeyId }, { secretKey: app.secretAccessKey, status: 'enabled' });
      await ask('add-canned-policy', { name: 'one-bucket' }, policy);
      await ask('set-user-or-group-policy', { isGroup: 'false', policyName: 'one-bucket', userOrGroup: app.accessKeyId }, '');
    },
  },
  seaweedfs: {
    image: 'chrislusf/seaweedfs:4.59@sha256:99e4fa17c0e5e449e75faa67957a6216b4c342f9c5ab868474c25d5f028c3aef',
    port: 8333,
    args: ({ admin, app }) => {
      const identity = (name: string, { accessKeyId, secretAccessKey }: Pair, actions: string[]) => ({
        name,
        credentials: [{ accessKey: accessKeyId, secretKey: secretAccessKey }],
        actions,
      });
      const config = JSON.stringify({
        identities: [
          identity('admin', admin, ['Admin']),
          identity('app', app, [`Read:${BUCKET}`, `Write:${BUCKET}`, `List:${BUCKET}`]),
        ],
      });
      return {
        options: ['-e', `S3_CONFIG=${config}`, '--entrypoint', 'sh'],
        command: ['-c', 'echo "$S3_CONFIG" > /s3.json && exec weed server -dir=/data -s3 -s3.config=/s3.json'],
      };
    },
    async addKey() {},
  },
};

const docker = async (...args: string[]) => (await promisify(execFile)('docker', args)).stdout.trim();
const running = new Set<string>();
const stopAll = () => Promise.all([...running].map(stop));

async function stop(container: string): Promise<void> {
  // Killing one that is paused fails before Docker 23; removing it by force does both.
  await docker('rm', '--force', '--volumes', container).catch((error: Error) => console.error(error.message));
  running.delete(container);
}

async function start(name: string, row: Row): Promise<TestStore> {
  const pair = (): Pair => ({ accessKeyId: `K${randomBytes(9).toString('hex')}`, secretAccessKey: randomBytes(20).toString('hex') });
  const keys = { admin: pair(), app: pair() };
  const container = `codegen-storage-${name}-${randomBytes(4).toString('hex')}`;
  const { options, command } = row.args(keys);
  running.add(container);
  await docker('run', '--detach', '--name', container, '--publish', `127.0.0.1::${row.port}`, ...options, row.image, ...command);
  const endpoint = `http://${await docker('port', container, `${row.port}/tcp`)}`;
  try {
    await untilReady(endpoint, keys.admin);
    await row.addKey(endpoint, keys);
  } catch (error) {
    console.error(await docker('logs', '--tail', '30', container));
    throw error;
  }
  const settings = { bucket: BUCKET, region: REGION, endpoint, ...keys.app, pathStyle: true };
  return { name, container, admin: keys.admin, otherBucket: OTHER_BUCKET, settings };
}

/** Ready is a store that made both buckets: an open port alone says little. */
async function untilReady(endpoint: string, credentials: Pair): Promise<void> {
  const client = new S3Client({ endpoint, region: REGION, forcePathStyle: true, credentials, maxAttempts: 1 });
  const deadline = Date.now() + 90_000;
  for (const Bucket of [BUCKET, OTHER_BUCKET]) {
    for (;;) {
      try {
        await client.send(new CreateBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(5000) });
        break;
      } catch (error) {
        // An answer that came too late for the try before.
        if (error instanceof Error && error.name === 'BucketAlreadyOwnedByYou') break;
        if (Date.now() > deadline) throw error;
        await new Promise((done) => setTimeout(done, 250));
      }
    }
  }
  client.destroy();
}

/** RustFS has its own calls for users and their rights, signed as S3's are. */
async function rustfsAdmin(endpoint: string, admin: Pair, call: string, query: Record<string, string>, body: string): Promise<void> {
  const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest();
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const url = new URL(`/rustfs/admin/v3/${call}`, endpoint);
  url.search = new URLSearchParams(Object.entries(query).sort()).toString();
  const time = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  const day = time.slice(0, 8);
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const signed = { host: url.host, 'x-amz-content-sha256': sha256(body), 'x-amz-date': time };
  const names = Object.keys(signed).join(';');
  const headers = Object.entries(signed).map(([name, value]) => `${name}:${value}\n`);
  const canonical = ['PUT', url.pathname, url.search.slice(1), headers.join(''), names, sha256(body)].join('\n');
  const key = [REGION, 's3', 'aws4_request'].reduce(hmac, hmac(`AWS4${admin.secretAccessKey}`, day));
  const signature = hmac(key, ['AWS4-HMAC-SHA256', time, scope, sha256(canonical)].join('\n')).toString('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${admin.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`;
  const { host: _, ...sent } = signed;
  const answer = await fetch(url, { method: 'PUT', body, headers: { ...sent, authorization } });
  if (!answer.ok) throw new Error(`RustFS refused '${call}': ${answer.status} ${await answer.text()}`);
}

const RUNTIMES = {
  bun: (file: string) => ['bun', 'test', '--timeout', '300000', `./src/__tests__/stores/${file}.ts`],
  node: (file: string) => ['node', '--test', '--test-reporter=spec', `build/tests/__tests__/stores/${file}.js`],
};

/** Prints a run when it is over, so that two side by side can be read. */
async function suite(name: string, file: string, runtime: keyof typeof RUNTIMES, env: Record<string, string>): Promise<boolean> {
  const [command = '', ...args] = RUNTIMES[runtime](file);
  const began = Date.now();
  const child = spawn(command, args, { env: { ...process.env, ...env } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => (output += part));
  const code = await new Promise<number | null>((done) => {
    child.on('error', (error) => {
      output += error.message;
      done(null);
    });
    child.on('close', done);
  });
  const seconds = Math.round((Date.now() - began) / 1000);
  console.log(`\n===== ${name} on ${runtime}: ${code === 0 ? 'passed' : 'FAILED'} in ${seconds} s =====\n${output}`);
  return code === 0;
}

/** One after the other: a test stops a whole store for a moment, and a copy takes in all that is there. */
async function onBoth(name: string, file: string, env: Record<string, string>): Promise<boolean> {
  const onBun = await suite(name, file, 'bun', env);
  return (await suite(name, file, 'node', env)) && onBun;
}

async function testAll(): Promise<boolean> {
  const started = await Promise.allSettled(Object.entries(STORES).map(([name, row]) => start(name, row)));
  const stores = started.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const each = await Promise.all(
    stores.map(async (store) => {
      const env = { STORAGE_TEST_STORE: JSON.stringify(store) };
      const alone = await onBoth(store.name, 's3.stores', env);
      return (await onBoth(`${store.name} over HTTP`, 'http.stores', env)) && alone;
    }),
  );
  const between = await onBoth('copies', 'copy.stores', { STORAGE_TEST_STORES: JSON.stringify(stores) });
  return between && each.every(Boolean);
}

if (import.meta.main) {
  try {
    await docker('version', '--format', '{{.Server.Version}}');
  } catch {
    console.error('These tests need Docker, and it does not answer.');
    process.exit(1);
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void stopAll().then(() => process.exit(1)));

  const passed = await testAll()
    .catch((error) => {
      console.error(error);
      return false;
    })
    .finally(stopAll);
  process.exit(passed ? 0 : 1);
}
