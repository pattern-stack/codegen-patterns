/**
 * What the README says of Hono and the policy of a page: Hono puts the headers of middleware over those of the route, so
 * these hold Hono's own ways, and would show it if a new Hono changed them. `hono` is the one this repository has.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendFile } from '@pattern-stack/storage/http';
import { memoryStore } from '@pattern-stack/storage/memory';
import { Hono, type MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

const NAME = 'content-security-policy';
const OF_THE_APP = "default-src 'self'";
const store = memoryStore();
await store.put('page', Buffer.from('<script></script>'), { contentType: 'text/html' });

async function policyBehind(...middleware: MiddlewareHandler[]): Promise<string> {
  const app = new Hono();
  for (const each of middleware) app.use(each);
  app.get('/', (c) => sendFile(store, 'page', c.req.raw, { pages: 'sandboxed' }));
  const got = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-disposition'), 'inline');
  return got.headers.get(NAME) ?? '';
}

const before: MiddlewareHandler = async (c, next) => {
  c.header(NAME, OF_THE_APP);
  await next();
};
const onTheAnswerBefore: MiddlewareHandler = async (c, next) => {
  c.res.headers.set(NAME, OF_THE_APP);
  await next();
};
const after: MiddlewareHandler = async (c, next) => {
  await next();
  c.header(NAME, OF_THE_APP);
};
/** What the README tells an app to do. */
const afterWhereThereIsNone: MiddlewareHandler = async (c, next) => {
  await next();
  if (!c.res.headers.has(NAME)) c.header(NAME, OF_THE_APP);
};

test('Hono: a middleware that sets the policy takes the sandbox away, before the route and after it', async () => {
  assert.equal(await policyBehind(cors(), before), OF_THE_APP);
  assert.equal(await policyBehind(onTheAnswerBefore), OF_THE_APP);
  assert.equal(await policyBehind(after), OF_THE_APP);
  assert.equal(await policyBehind(secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"] } })), OF_THE_APP);
});

test('Hono: the sandbox stays when the policy is set after the route, where there is none', async () => {
  for (const others of [[], [cors()], [cors(), secureHeaders(), compress()]]) {
    assert.match(await policyBehind(...others, afterWhereThereIsNone), /^sandbox allow-scripts /);
  }
  const app = new Hono().use(afterWhereThereIsNone).get('/', (c) => c.html('a page of the app'));
  assert.equal((await app.request('/')).headers.get(NAME), OF_THE_APP);
});
