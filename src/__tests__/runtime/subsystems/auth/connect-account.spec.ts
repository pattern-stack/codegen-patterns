/**
 * What the two connect routes do, without a server (AUTH-2): the order of `openConnect` and `closeConnect`, with ports made by
 * hand that write down what was asked of them. Who is refused, over HTTP on each server: `oauth-connect.http.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { NOBODY, requireRequester, withRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError, isAppError } from '../../../../../runtime/errors';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../../../runtime/logger';
import { MemoryOAuthStateStore } from '../../../../../runtime/subsystems/auth/backends/state-store.memory-backend';
import { closeConnect, openConnect, type ConnectPorts } from '../../../../../runtime/subsystems/auth/runtime/connect-account';

const CALLBACK = 'https://app.example.test/auth/crm/callback';
const ann: RequesterContext = { userId: 'ann', tenantId: 'ann-co', roles: ['member'] };
const as = <T>(requester: RequesterContext, run: () => Promise<T>) => withRequester(requester, run);

let boundBefore: LoggerFactory;
beforeEach(() => {
  boundBefore = getLoggerFactory();
  const quiet = () => {};
  setLoggerFactory(() => ({ debug: quiet, log: quiet, warn: quiet, error: quiet }));
});
afterEach(() => setLoggerFactory(boundBefore));

/** Every step a port takes, in the order it takes them. */
function byHand(broken: { exchange?: boolean; save?: boolean } = {}) {
  const asked: string[] = [];
  const store = new MemoryOAuthStateStore();
  const ports: ConnectPorts = {
    strategies: new Map([
      [
        'crm',
        {
          buildAuthorizeUrl: ({ state }) => (asked.push('authorize url'), `https://crm.example.test/authorize?state=${state}`),
          exchangeCodeForTokens: async ({ code, redirectUri }) => {
            asked.push(`exchange ${code} for ${redirectUri}`);
            if (broken.exchange) throw new Error('the provider is down');
            return { accessToken: 'token' };
          },
        },
      ],
    ]),
    oauthState: {
      ttlMs: store.ttlMs,
      generate: (record) => (asked.push('new state'), store.generate(record)),
      consume: (state) => (asked.push('use the state up'), store.consume(state)),
    },
    grantSink: {
      createOrUpdateFromOAuthGrant: async ({ userId }) => {
        asked.push(`save ${userId}'s, as ${requireRequester().userId}`);
        if (broken.save) throw new Error('the database is down');
      },
    },
    access: {
      runAs: async (requester, fn) => {
        asked.push(`run as ${requester.userId} in ${requester.tenantId}`);
        return await withRequester(requester, fn);
      },
    },
    callbackUrl: () => CALLBACK,
  };
  const cookies: string[] = [];
  const setCookie = (line: string) => void (asked.push(line.includes('Max-Age=0') ? 'cookie goes' : 'cookie set'), cookies.push(line));
  return { asked, ports, cookies, setCookie };
}

/** A connect Ann started, and the callback her browser brings back. */
async function started(broken?: Parameters<typeof byHand>[0]) {
  const hand = byHand(broken);
  const to = await as(ann, () => openConnect(hand.ports, { provider: 'crm', redirect: '/settings' }, hand.setCookie));
  const state = new URL(to).searchParams.get('state')!;
  const back = { provider: 'crm', code: 'c', state, cookies: hand.cookies[0]!.split(';')[0] };
  hand.asked.length = 0;
  return { ...hand, to, back };
}

const thrownBy = (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => 'nothing was thrown',
    (err: unknown) => err,
  );

describe('openConnect', () => {
  it('stores the state, sets the cookie, and only then gives the consent page', async () => {
    const { asked, ports, setCookie } = byHand();
    await as(ann, () => openConnect(ports, { provider: 'crm', redirect: undefined }, setCookie));
    expect(asked).toEqual(['new state', 'cookie set', 'authorize url']);
  });

  for (const [who, requester, provider, redirect, error] of [
    ['nobody', NOBODY, 'crm', undefined, UnauthorizedError],
    ['a key with a role and no person', { roles: ['member'] }, 'crm', undefined, ForbiddenError],
    ['an unknown provider', ann, 'constructor', undefined, NotFoundError],
    ['a redirect off this site', ann, 'crm', '//elsewhere.example.test', BadRequestError],
    ['a repeated redirect', ann, 'crm', ['/a', '/b'], BadRequestError],
  ] as const) {
    it(`refuses ${who} before anything is stored or set`, async () => {
      const { asked, ports, setCookie } = byHand();
      const thrown = await thrownBy(() => as(requester, () => openConnect(ports, { provider, redirect }, setCookie)));
      expect(thrown).toBeInstanceOf(error);
      expect(asked).toEqual([]);
    });
  }

  it('crashes where nobody asked who is there', async () => {
    const { asked, ports, setCookie } = byHand();
    const thrown = await thrownBy(() => openConnect(ports, { provider: 'crm', redirect: undefined }, setCookie));
    expect([isAppError(thrown), (thrown as Error).message.includes('openConnect'), asked]).toEqual([false, true, []]);
  });
});

describe('closeConnect', () => {
  it('removes the cookie, checks the callback, exchanges the code and saves as the starter, in that order', async () => {
    const { asked, ports, setCookie, back } = await started();
    expect(await as(NOBODY, () => closeConnect(ports, back, setCookie))).toBe('/settings');
    expect(asked).toEqual([
      'cookie goes',
      'use the state up',
      `exchange c for ${CALLBACK}`,
      'run as ann in ann-co',
      "save ann's, as ann",
    ]);
  });

  for (const [refused, change, requester] of [
    ['a browser without the key', { cookies: undefined }, NOBODY],
    ['somebody else signed in', {}, { userId: 'bob' }],
    ['a state nobody made', { state: 'never-made' }, NOBODY],
  ] as const) {
    it(`never calls the provider for ${refused}, and removes the cookie`, async () => {
      const { asked, ports, setCookie, back } = await started();
      const thrown = await thrownBy(() => as(requester, () => closeConnect(ports, { ...back, ...change }, setCookie)));
      expect(thrown).toBeInstanceOf(ForbiddenError);
      expect(asked).toEqual(['cookie goes', 'use the state up']);
    });
  }

  it('removes the cookie of a callback with no code, and leaves the state', async () => {
    const { asked, ports, setCookie, back } = await started();
    const thrown = await thrownBy(() => as(NOBODY, () => closeConnect(ports, { ...back, code: undefined }, setCookie)));
    expect([thrown instanceof BadRequestError, asked]).toEqual([true, ['cookie goes']]);
  });

  for (const [what, broken, last] of [
    ['the exchange', { exchange: true }, `exchange c for ${CALLBACK}`],
    ['the save', { save: true }, "save ann's, as ann"],
  ] as const) {
    it(`has removed the cookie by the time ${what} crashes`, async () => {
      const { asked, ports, setCookie, back } = await started(broken);
      const thrown = await thrownBy(() => as(NOBODY, () => closeConnect(ports, back, setCookie)));
      expect([isAppError(thrown), asked[0], asked.at(-1)]).toEqual([false, 'cookie goes', last]);
    });
  }

  it('names no cookie for an unknown provider, and asks nothing', async () => {
    const { asked, ports, setCookie, back } = await started();
    const thrown = await thrownBy(() => as(NOBODY, () => closeConnect(ports, { ...back, provider: 'constructor' }, setCookie)));
    expect([thrown instanceof NotFoundError, asked]).toEqual([true, []]);
  });

  it('names no cookie for a callback with no state, and asks nothing', async () => {
    const { asked, ports, setCookie, back } = await started();
    const thrown = await thrownBy(() => as(NOBODY, () => closeConnect(ports, { ...back, state: ['a', 'b'] }, setCookie)));
    expect([thrown instanceof BadRequestError, asked]).toEqual([true, []]);
  });

  it('crashes where nobody asked who is there, before the state or the cookie is touched', async () => {
    const { asked, ports, setCookie, back } = await started();
    const thrown = await thrownBy(() => closeConnect(ports, back, setCookie));
    expect([isAppError(thrown), (thrown as Error).message.includes('closeConnect'), asked]).toEqual([false, true, []]);
  });
});
