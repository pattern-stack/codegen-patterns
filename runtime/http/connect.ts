/**
 * The routes that connect an outside account, on Hono (AUTH-2, `docs/specs/AUTH-2.md`), mounted by the generated `createApp`. What they
 * do is `openConnect` and `closeConnect`, which Nest's `AuthController` calls too: this file reads the request and answers with a redirect.
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono';

import { closeConnect, openConnect, type ConnectPorts } from '../subsystems/auth/core';
import { queryOf } from './hono';

/** Beside the cookies that are there, and kept when the answer turns out to be an error. */
const cookiesOf = (c: Context) => (line: string): void => c.header('set-cookie', line, { append: true });

/**
 * For each provider in `ports.strategies`, `GET /auth/<slug>/connect`, behind `step`, and `GET /auth/<slug>/callback`, which is open. Mount them
 * after `whoIsAsking`: a callback has to know who is signed in, and crashes where nobody asked.
 *
 * Every other name under `/auth/` is the app's: these routes are mounted first, so one for any name would answer in place of the app's
 * own sign-in at `/auth/<name>/callback`.
 *
 * `connect` answers under `prefix` too, where a request names its workspace in the path (`/w/:workspaceId`): the account is then saved in
 * that workspace. The callback has one address, the one registered at the provider, and its workspace is the connect's.
 */
export function connectRoutes(ports: ConnectPorts, { prefix, step }: { prefix: string; step: MiddlewareHandler }): Hono {
  const app = new Hono({ strict: false });
  for (const provider of ports.strategies.keys()) {
    for (const under of new Set(['', prefix])) {
      app.get(`${under}/auth/${provider}/connect`, step, async (c) => {
        const { redirect } = queryOf(c);
        return c.redirect(await openConnect(ports, { provider, redirect }, cookiesOf(c)), 302);
      });
    }
    app.get(`/auth/${provider}/callback`, async (c) => {
      const { code, state } = queryOf(c);
      return c.redirect(await closeConnect(ports, { provider, code, state, cookies: c.req.header('cookie') }, cookiesOf(c)), 302);
    });
  }
  return app;
}
