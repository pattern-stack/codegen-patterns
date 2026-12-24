/**
 * RequesterContext boundary — real HTTP integration.
 *
 * Boots an actual `node:http` server whose only middleware is
 * `makeRequesterContextMiddleware`, then drives it with real `fetch` requests
 * carrying `Authorization: Bearer <token>` headers. Proves the boundary works
 * over the wire — including AsyncLocalStorage isolation across CONCURRENT,
 * overlapping requests (each observes only its own requester, even across an
 * `await` inside the handler).
 *
 * This is the "via HTTP" end-to-end proof for ADR-0002. (Plain HTTP on
 * localhost — TLS adds no signal to what's under test: header → ambient scope.)
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Module, Post, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ExpressAdapter } from '@nestjs/platform-express';
import { AUTH_USER_CONTEXT, AuthModule, installRequesterContext, Public } from '../../../../../runtime/subsystems/auth';
import {
  makeRequesterContextMiddleware,
  type RequesterContextOptions,
} from '../../../../../runtime/subsystems/auth/middleware/requester-context';
import { getLoggerFactory, setLoggerFactory } from '../../../../../runtime/logger';
import { getTenantId, systemActor, tryGetRequester, withRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import type { IUserContext } from '../../../../../runtime/subsystems/auth/protocols/user-context';
import { ADAPTERS, type AdapterName } from './_oauth-app';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fake auth: decode the bearer token to a userId, mapping `bad`→empty,
 * missing→throw. Mirrors `decode(req.headers.authorization).sub` shape.
 */
const userContext: IUserContext = {
  async getCurrentUserId(req: unknown): Promise<string> {
    const auth = (req as http.IncomingMessage).headers.authorization;
    if (!auth) throw new Error('missing Authorization header');
    const token = auth.replace(/^Bearer\s+/i, '');
    if (token === 'bad') return '';
    return `user-${token}`;
  },
};

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const middleware = makeRequesterContextMiddleware(userContext);
  server = http.createServer((req, res) => {
    middleware(req, res, async () => {
      // Cross an await to prove the context survives async continuations.
      await delay(15);
      const ctx = tryGetRequester();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ scope: ctx ?? null }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function getScope(token?: string): Promise<unknown> {
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  const res = await fetch(baseUrl, { headers });
  return (await res.json()).scope;
}

describe('RequesterContext over HTTP', () => {
  it('scopes a request to its bearer-derived user', async () => {
    expect(await getScope('alice')).toEqual({ userId: 'user-alice', organizationId: null });
  });

  it('proceeds unscoped (null) when no Authorization header is present', async () => {
    expect(await getScope()).toBeNull();
  });

  it('proceeds unscoped when the requester resolves to an empty userId', async () => {
    expect(await getScope('bad')).toBeNull();
  });

  it('isolates concurrent overlapping requests (no ALS cross-talk)', async () => {
    const [a, b, c, none] = await Promise.all([
      getScope('alice'),
      getScope('bob'),
      getScope('carol'),
      getScope(),
    ]);
    expect(a).toEqual({ userId: 'user-alice', organizationId: null });
    expect(b).toEqual({ userId: 'user-bob', organizationId: null });
    expect(c).toEqual({ userId: 'user-carol', organizationId: null });
    expect(none).toBeNull();
  });
});

/** Whoever the request before was: what a runtime or a library that leaks a context would start this one inside. */
const SOMEBODY: RequesterContext = { userId: 'user-somebody', organizationId: null, tenantId: 't-somebody', roles: ['owner'] };

/** What a handler finds, before and after an `await`. */
async function found(): Promise<{ before: RequesterContext | null; after: RequesterContext | null }> {
  const before = tryGetRequester() ?? null;
  await delay(1);
  return { before, after: tryGetRequester() ?? null };
}
const twice = (requester: RequesterContext | null) => ({ before: requester, after: requester });

@Controller()
class WhoController {
  @Get('guarded') guarded() {
    return found();
  }
  @Public() @Get('open') open() {
    return found();
  }
  @Public() @Post('open') sent() {
    return found();
  }
}

for (const adapter of Object.keys(ADAPTERS) as AdapterName[]) {
  describe(`a request that starts inside somebody else's context (Nest on ${adapter}, the real guard)`, () => {
    let app: INestApplication | undefined;
    let warnings: string[] = [];
    const boundBefore = getLoggerFactory();
    beforeEach(() => {
      warnings = [];
      const none = () => {};
      setLoggerFactory(() => ({ debug: none, log: none, error: none, warn: (...said) => void warnings.push(JSON.stringify(said)) }));
    });
    afterEach(async () => {
      setLoggerFactory(boundBefore);
      await app?.close();
      app = undefined;
    });

    /** What the look-up itself ran as, per request. */
    let lookedUpAs: (RequesterContext | null)[] = [];

    /** The generated bootstrap's order, with `inside` as the context every request starts in. */
    async function start(options: RequesterContextOptions = {}, inside: RequesterContext | null = SOMEBODY, users: IUserContext = userContext) {
      lookedUpAs = [];
      const recorded: IUserContext = {
        ...users,
        getCurrentUserId: async (req) => {
          lookedUpAs.push(tryGetRequester() ?? null);
          return users.getCurrentUserId(req);
        },
      };
      @Module({
        imports: [AuthModule.forRoot({ encryptionKey: { useValue: {} } as never })],
        controllers: [WhoController],
        providers: [{ provide: AUTH_USER_CONTEXT, useValue: recorded }],
      })
      class AppModule {}
      const nest = await NestFactory.create(AppModule, ADAPTERS[adapter]() as ExpressAdapter, { logger: false, abortOnError: false });
      app = nest;
      if (inside) nest.use((_req: unknown, _res: unknown, next: () => void) => void withRequester(inside, next));
      installRequesterContext(nest, options);
      return nest;
    }
    async function ask(path: string, { token, method = 'GET' }: { token?: string; method?: string } = {}) {
      if (!app!.getHttpServer().listening) await app!.listen(0, '127.0.0.1');
      const { port } = app!.getHttpServer().address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: '{"a":1}' } : {}),
      });
      return { status: res.status, body: await res.json() };
    }

    // `getCurrentUserId` throws with no header, and finds nobody for `bad`.
    for (const [how, token] of [['the look-up throws', undefined], ['the look-up finds nobody', 'bad']] as const) {
      it(`${how}: a guarded route is a 401, never that person`, async () => {
        await start();
        expect((await ask('guarded', { token })).status).toBe(401);
      });

      it(`${how}: a @Public() route finds no requester, after a body and an await too`, async () => {
        await start();
        expect(await ask('open', { token })).toEqual({ status: 200, body: twice(null) });
        expect(await ask('open', { token, method: 'POST' })).toEqual({ status: 201, body: twice(null) });
      });
    }

    it('an app that listens inside a requester, around a seed say: no request without a sign-in is that requester', async () => {
      const nest = await start({}, null);
      await withRequester(systemActor(null), () => nest.listen(0, '127.0.0.1'));
      expect((await ask('guarded')).status).toBe(401);
      expect(await ask('open')).toEqual({ status: 200, body: twice(null) });
    });

    it('says so once, not for each request, and names nobody', async () => {
      await start();
      for (const token of [undefined, 'bad', 'alice', undefined]) await ask('open', { token });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('a request arrived with a requester already set, and it was dropped');
      expect(warnings[0]).toContain('after installRequesterContext(app)');
      for (const personal of ['somebody', 'alice', 'owner', 'Bearer']) expect(warnings[0]).not.toContain(personal);
    });

    it('says nothing where every request starts with none, a tenant step after the boundary included', async () => {
      (await start({}, null)).use(hostTenant);
      for (const token of [undefined, 'alice', undefined]) await ask('open', { token });
      expect(warnings).toEqual([]);
    });

    it('the look-up itself runs as nobody', async () => {
      await start();
      await ask('guarded', { token: 'alice' });
      expect(lookedUpAs).toEqual([null]);
    });

    it('a resolved request is its own requester, with nothing of the other', async () => {
      await start();
      expect(await ask('guarded', { token: 'alice' })).toEqual({ status: 200, body: twice({ userId: 'user-alice', organizationId: null }) });
    });

    it("onUnresolved: 'reject' refuses a look-up that throws, and leaves one that finds nobody to the guard", async () => {
      await start({ onUnresolved: 'reject' });
      expect((await ask('open')).status).toBe(500);
      expect(await ask('open', { token: 'bad' })).toEqual({ status: 200, body: twice(null) });
      expect((await ask('guarded', { token: 'bad' })).status).toBe(401);
    });

    /** The app's own tenant step, as the changelog and `docs/consumer/auth.md` print it: the tenant is the host's. */
    const hostTenant = (_req: unknown, _res: unknown, next: () => void) =>
      tryGetRequester() ? next() : void withRequester({ tenantId: 'host-b' }, next);
    const aliceOfA: RequesterContext = { userId: 'user-alice', tenantId: 'a' };
    const membersOfA: IUserContext = {
      ...userContext,
      resolveRequester: async (req) => ({ userId: await userContext.getCurrentUserId(req), tenantId: 'a' }),
    };

    it("an app's own tenant step, after the boundary: a stranger on a @Public() route gets the host's tenant, and nothing else", async () => {
      (await start({}, null, membersOfA)).use(hostTenant);
      expect(await ask('open')).toEqual({ status: 200, body: twice({ tenantId: 'host-b' }) });
      expect((await ask('guarded')).status).toBe(401);
    });

    it("an app's own tenant step, after the boundary: a member of one tenant on another's host stays in their own", async () => {
      (await start({}, null, membersOfA)).use(hostTenant);
      for (const path of ['open', 'guarded']) {
        expect(await ask(path, { token: 'alice' })).toEqual({ status: 200, body: twice(aliceOfA) });
      }
    });

    it('a look-up that reads a tenant-scoped table enters its tenant itself; without it, it finds nobody', async () => {
      // The repository's own rule: a tenant-scoped read asks for the tenant, and throws with none.
      const readUser = async (req: unknown) => `${await userContext.getCurrentUserId(req)} of ${getTenantId('UserRepository')}`;
      await start({}, SOMEBODY, { getCurrentUserId: (req) => withRequester({ tenantId: 'host-b' }, () => readUser(req)) });
      expect(await ask('guarded', { token: 'alice' })).toEqual({
        status: 200,
        body: twice({ userId: 'user-alice of host-b', organizationId: null }),
      });
      await app!.close();
      await start({}, SOMEBODY, { getCurrentUserId: readUser });
      expect((await ask('guarded', { token: 'alice' })).status).toBe(401);
    });
  });
}
