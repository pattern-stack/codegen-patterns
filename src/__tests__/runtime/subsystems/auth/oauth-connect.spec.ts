/**
 * The browser check of an OAuth connect (AUTH-1), called with the exact `Cookie` header a server hands a route. The
 * routes are in `oauth-connect.http.spec.ts`; `fetch` can't send these headers byte for byte.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  finishOAuthConnect,
  MemoryOAuthStateStore,
  startOAuthConnect,
  type IOAuthStateStore,
} from '../../../../../runtime/subsystems/auth/core';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../../../runtime/logger';

let boundBefore: LoggerFactory;
beforeEach(() => {
  boundBefore = getLoggerFactory();
  const quiet = () => {};
  setLoggerFactory(() => ({ debug: quiet, log: quiet, warn: quiet, error: quiet }));
});
afterEach(() => setLoggerFactory(boundBefore));

const crm = { provider: 'crm', callbackUrl: 'https://app.example.test/auth/crm/callback' };

/** A connect Mallory started, and what the route makes of a `Cookie` header that comes back for it. */
async function finishedWith(header: (cookie: string) => string, store: IOAuthStateStore = new MemoryOAuthStateStore()) {
  const { state, setCookie } = await startOAuthConnect(store, { ...crm, userId: 'mallory' });
  const cookies = header(setCookie.split(';')[0]!);
  return finishOAuthConnect(store, { ...crm, state, cookies }).then(
    ({ userId }) => `finished for ${userId}`,
    (err: { code?: string }) => err.code,
  );
}

describe('the cookie of an OAuth connect', () => {
  it('is found among others, with the spaces and tabs a header may have', async () => {
    expect(await finishedWith((c) => c)).toBe('finished for mallory');
    expect(await finishedWith((c) => `theme=dark;\t ${c} ; session=ann`)).toBe('finished for mallory');
  });

  // A browser lets another subdomain set `<byte>__Host-…`: to it, that is an ordinary name.
  for (const byte of ['\u00a0', '\v', '\f', '\ufeff', '\u2000']) {
    it(`is not the cookie whose name has U+${byte.charCodeAt(0).toString(16).padStart(4, '0')} in front`, async () => {
      expect(await finishedWith((c) => `${byte}${c}`)).toBe('oauth_connect_refused');
      expect(await finishedWith((c) => `session=ann; ${byte}${c}`)).toBe('oauth_connect_refused');
    });
  }
});

describe('a state with no key hash', () => {
  // `''` is the column's default: what a row has that an older release wrote.
  for (const kept of ['', undefined]) {
    it(`is refused when the store returns ${JSON.stringify(kept)}, with the real cookie and with an empty one`, async () => {
      const store = new MemoryOAuthStateStore();
      const keyless: IOAuthStateStore = {
        ttlMs: store.ttlMs,
        generate: (record) => store.generate({ ...record, browserKeyHash: kept as string }),
        consume: (state) => store.consume(state),
      };
      expect(await finishedWith((c) => c, keyless)).toBe('oauth_connect_refused');
      expect(await finishedWith((c) => c.replace(/=.*/, '='), keyless)).toBe('oauth_connect_refused');
    });
  }
});
