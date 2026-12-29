/**
 * AuthController — round-trip the connect/callback dance with port stand-ins.
 *
 * Uses a fake `IProviderStrategy` (only the two new connect-flow methods are
 * relevant — the refresh path is exercised by `oauth2-refresh.strategy.spec.ts`),
 * the real `MemoryOAuthStateStore`, and a fake
 * `IConnectionGrantSink` that just captures calls.
 *
 * Who may finish a connect is AUTH-1's, over HTTP: `oauth-connect.http.spec.ts`.
 *
 * Asserts:
 *   - `/auth/:provider/connect` 302s to the strategy's authorize URL with a
 *     valid state token.
 *   - `/auth/:provider/callback` consumes the state, calls
 *     `exchangeCodeForTokens`, hands the tokens to the grant sink, and
 *     302s to the original `redirect` from /connect.
 *   - Unknown provider slug → 404.
 *   - Replayed state → throws (state store error).
 */
import 'reflect-metadata';
import { describe, it, expect, mock, spyOn } from 'bun:test';
import { Test } from '@nestjs/testing';
import { HttpException } from '@nestjs/common';
import { AuthController } from '../../../../../runtime/subsystems/auth/controllers/auth.controller';
import { MemoryOAuthStateStore } from '../../../../../runtime/subsystems/auth/backends/state-store.memory-backend';
import {
  AUTH_CONNECTION_GRANT_SINK,
  AUTH_OPTIONS,
  OAUTH_STATE_STORE,
  STRATEGY_REGISTRY,
} from '../../../../../runtime/subsystems/auth/auth.tokens';
import type {
  ExchangedTokens,
  IProviderStrategy,
  ProviderStrategyRegistry,
} from '../../../../../runtime/subsystems/auth/protocols/provider-strategy';
import type {
  IConnectionGrantSink,
  ConnectionGrantInput,
} from '../../../../../runtime/subsystems/auth/protocols/connection-store';
import {
  NOBODY,
  tryGetRequester,
  withRequester,
  type RequesterContext,
} from '../../../../../runtime/base-classes/tenant-context';
import { createGrantResolver } from '../../../../../runtime/access';
import { ACCESS } from '../../../../../runtime/constants/tokens';
import { OAuthStateError } from '../../../../../runtime/subsystems/auth/protocols/oauth-state-store';

interface CapturedRedirect {
  status: number;
  url: string;
}

function makeRes() {
  const captured: CapturedRedirect[] = [];
  const cookies: string[] = [];
  const res = {
    redirect: (status: number, url: string) => {
      captured.push({ status, url });
      return undefined;
    },
    header: (_name: string, value: string) => void cookies.push(value),
  };
  /** The browser's next request: it sends back the cookies it was given here. */
  const nextRequest = () => ({ headers: { cookie: cookies.map((c) => c.split(';')[0]).join('; ') } });
  return { res, captured, nextRequest };
}

function makeFakeStrategy(slug: string): IProviderStrategy {
  const tokens: ExchangedTokens = {
    accessToken: `at-${slug}`,
    refreshToken: `rt-${slug}`,
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    scope: ['read', 'write'],
    externalAccountId: `ext-${slug}`,
    providerMetadata: { source: slug },
  };
  return {
    buildAuthorizeUrl: ({ state, redirectUri }) =>
      `https://auth.${slug}.test/oauth/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    exchangeCodeForTokens: mock(async (_args: { code: string; redirectUri: string }) => tokens),
    // refresh-path methods are not exercised here; satisfy the interface
    // shape with stubs that throw if called.
    resolve: mock(async () => {
      throw new Error('not used');
    }),
  } as unknown as IProviderStrategy;
}

const access = createGrantResolver({ source: 'config', grants: { admin: { 'connection.create': ['tenant'] }, member: {} }, defaultRole: 'member', tenants: false });

/** The callback as the boundary hands it over when the session didn't come back: asked, and nobody. */
const callback = (controller: AuthController, ...args: Parameters<AuthController['callback']>) =>
  withRequester(NOBODY, () => controller.callback(...args));

async function makeController(opts?: {
  registry?: ProviderStrategyRegistry;
}) {
  const stateStore = new MemoryOAuthStateStore();
  const grants: ConnectionGrantInput[] = [];
  /** Who each grant was stored as. */
  const storedAs: Array<RequesterContext | undefined> = [];
  const grantSink: IConnectionGrantSink = {
    createOrUpdateFromOAuthGrant: async (input) => {
      grants.push(input);
      storedAs.push(tryGetRequester());
    },
  };
  const strategy = makeFakeStrategy('hubspot');
  const registry: ProviderStrategyRegistry =
    opts?.registry ??
    new Map<string, IProviderStrategy>([['hubspot', strategy]]);

  const moduleRef = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      { provide: STRATEGY_REGISTRY, useValue: registry },
      { provide: OAUTH_STATE_STORE, useValue: stateStore },
      { provide: AUTH_CONNECTION_GRANT_SINK, useValue: grantSink },
      {
        provide: AUTH_OPTIONS,
        useValue: { redirectUriBase: 'https://api.example.test' },
      },
      { provide: ACCESS, useValue: access },
    ],
  }).compile();

  const controller = moduleRef.get(AuthController);
  return { controller, stateStore, grants, storedAs, strategy, moduleRef };
}

/** A connect, opened by `requester`: the request's, as the boundary entered it. */
const connect = (controller: AuthController, redirect: string | undefined, res: ReturnType<typeof makeRes>['res'], requester: RequesterContext = { userId: 'user-1' }) =>
  withRequester(requester, () => controller.connect('hubspot', redirect, res));

describe('AuthController', () => {
  it('round-trips /connect → /callback end-to-end', async () => {
    const { controller, stateStore, grants } = await makeController();

    // ── /connect ─────────────────────────────────────────────────────────
    const connectRes = makeRes();
    await connect(controller, '/settings/done', connectRes.res);

    expect(connectRes.captured.length).toBe(1);
    const redirect = connectRes.captured[0]!;
    expect(redirect.status).toBe(302);
    expect(redirect.url.startsWith('https://auth.hubspot.test/oauth/authorize?state=')).toBe(true);
    expect(redirect.url).toContain(
      'redirect_uri=https%3A%2F%2Fapi.example.test%2Fauth%2Fhubspot%2Fcallback',
    );

    // Pull the minted state out of the URL so we can hand it back to /callback
    const stateMatch = redirect.url.match(/state=([^&]+)/);
    expect(stateMatch).not.toBeNull();
    const state = decodeURIComponent(stateMatch![1]!);

    // ── /callback ────────────────────────────────────────────────────────
    const cbRes = makeRes();
    await callback(controller, 'hubspot', 'auth-code-xyz', state, connectRes.nextRequest(), cbRes.res);

    expect(cbRes.captured.length).toBe(1);
    expect(cbRes.captured[0]!.status).toBe(302);
    expect(cbRes.captured[0]!.url).toBe('/settings/done');

    // The grant sink saw the exchanged tokens with the correct user/provider.
    expect(grants.length).toBe(1);
    expect(grants[0]).toEqual({
      userId: 'user-1',
      provider: 'hubspot',
      accessToken: 'at-hubspot',
      refreshToken: 'rt-hubspot',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      scope: ['read', 'write'],
      externalAccountId: 'ext-hubspot',
      providerMetadata: { source: 'hubspot' },
    });

    // State is single-use — a replay must throw.
    await expect(stateStore.consume(state)).rejects.toBeInstanceOf(
      OAuthStateError,
    );
  });

  it('stores the grant as the person who started the connect, in the tenant and with the roles they had there, and what those grant (AUTH-1, ACCESS-2b-2)', async () => {
    const { controller, storedAs } = await makeController();
    const starter: RequesterContext = { userId: 'user-1', tenantId: 't-1', roles: ['admin'] };
    const connectAndFinish = async (starter: RequesterContext, finish: (callback: () => Promise<unknown>) => Promise<unknown>) => {
      const started = makeRes();
      await connect(controller, undefined, started.res, starter);
      const state = decodeURIComponent(started.captured[0]!.url.match(/state=([^&]+)/)![1]!);
      await finish(() => controller.callback('hubspot', 'code', state, started.nextRequest(), makeRes().res));
    };
    await connectAndFinish(starter, (callback) => withRequester(starter, callback));
    await connectAndFinish(starter, (callback) => withRequester(NOBODY, callback));
    // Nobody's roles: none stays none, never the app's default role.
    await connectAndFinish({ userId: 'user-1', roles: [] }, (callback) => withRequester(NOBODY, callback));
    const admin = { ...starter, grants: new Map([['connection.create', new Set(['tenant'])]]) };
    expect(storedAs).toEqual([admin, admin, { userId: 'user-1', roles: [], grants: new Map() }]);
  });

  it('falls back to a default redirect when /connect omitted one', async () => {
    const { controller } = await makeController();
    const connectRes = makeRes();
    await connect(controller, undefined, connectRes.res);
    const state = decodeURIComponent(
      connectRes.captured[0]!.url.match(/state=([^&]+)/)![1]!,
    );

    const cbRes = makeRes();
    await callback(controller, 'hubspot', 'code', state, connectRes.nextRequest(), cbRes.res);
    expect(cbRes.captured[0]!.url).toBe(
      '/settings/connections?connected=hubspot',
    );
  });

  it('returns 404 for an unknown provider slug', async () => {
    const { controller } = await makeController();
    let caught: unknown;
    try {
      await withRequester({ userId: 'user-1' }, () => controller.connect('not-a-provider', undefined, makeRes().res));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(404);
  });

  it('starts a connect for the requester, or for nobody at all: 401, a key with no person 403, and no state', async () => {
    const { controller, stateStore } = await makeController();
    const generate = spyOn(stateStore, 'generate');
    const res = makeRes();
    const status = (requester: RequesterContext) =>
      connect(controller, undefined, res.res, requester).then(() => 302, (err: HttpException) => err.getStatus());
    expect([await status(NOBODY), await status({ roles: ['member'] }), await status({ userId: '' })]).toEqual([401, 403, 401]);
    await expect(controller.connect('hubspot', undefined, res.res)).rejects.toThrow('openConnect: No requester context active');
    expect(res.captured).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it("crashes on a callback where nobody asked who is there: somebody else's would pass for nobody's", async () => {
    const { controller, stateStore } = await makeController();
    const consume = spyOn(stateStore, 'consume');
    await expect(controller.callback('hubspot', 'code', 'state', { headers: {} }, makeRes().res)).rejects.toThrow(
      'closeConnect: No requester context active',
    );
    expect(consume).not.toHaveBeenCalled();
  });

  it('rejects /callback when code or state is missing', async () => {
    const { controller } = await makeController();
    let caught: unknown;
    try {
      await callback(controller, 'hubspot', undefined, 'something', { headers: {} }, makeRes().res);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(400);
  });
});
