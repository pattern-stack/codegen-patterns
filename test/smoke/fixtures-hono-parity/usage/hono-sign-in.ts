/**
 * The Hono app's sign-in and its public route (ACCESS-2b-2). `run-parity-hono.ts` serves `served(app, …)` from `main.ts`. A request
 * that says a user, or asks for a route only the guide's app has, is for that app (`households/hono.ts`, TEN-2); any other is a
 * key's.
 */
import type { Hono } from 'hono';
import { KEY_HEADER, requesterOfKey } from './api-keys';
import type { App } from './generated/commands';
import { createApp, type CreateAppOptions } from './generated/http';
import { HouseholdTries } from './household-tries';
import { appWithHouseholds } from './households/hono';
import { nestJson } from './shared/http/hono';

export function served(app: App, options: Omit<CreateAppOptions, 'requester'>): Pick<Hono, 'fetch'> {
  const [byKey, byUser] = [servedByKey(app, options), servedByUser(app, options)];
  const forUser = (request: Request) => request.headers.has('x-user') || new URL(request.url).pathname.startsWith('/my/');
  return { fetch: (request, ...rest) => (forUser(request) ? byUser : byKey).fetch(request, ...rest) };
}

function servedByUser(app: App, options: Omit<CreateAppOptions, 'requester'>): Hono {
  const http = appWithHouseholds(app, options);
  const { household, repositories } = app.module('home');
  const tries = new HouseholdTries(household.service, repositories.household);
  http.post('/tries/upsert', async (c) => nestJson(c, await tries.upsert(await c.req.json()), 200));
  http.post('/tries/restore', async (c) => nestJson(c, await tries.restore((await c.req.json()).id), 200));
  return http;
}

function servedByKey(app: App, options: Omit<CreateAppOptions, 'requester'>): Hono {
  const { apiKey, memo, ticket } = app.module('crm');
  const http = createApp(app, {
    ...options,
    requester: {
      resolve: async (request) => {
        const requester = await requesterOfKey(apiKey.service, request.header(KEY_HEADER));
        // The words Nest's guard has for it.
        const refusal = { reason: 'unauthenticated', detail: 'nobody is signed in, and this needs somebody who is', instead: 'sign in, then try again' } as const;
        return requester ? { requester } : { refusal };
      },
    },
  });
  http.get('/public/:what', async (c) => {
    const what = c.req.param('what');
    if (what === 'tickets') return nestJson(c, await ticket.service.page(), 200);
    if (what === 'memos') return nestJson(c, await memo.service.page(), 200);
    return nestJson(c, { open: true }, 200);
  });
  return http;
}
