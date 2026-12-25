/** The Hono app's sign-in and its public route (ACCESS-2b-2). `run-parity-hono.ts` serves `served(app, …)` from `main.ts`. */
import type { Hono } from 'hono';
import { KEY_HEADER, requesterOfKey } from './api-keys';
import type { App } from './generated/commands';
import { createApp, type CreateAppOptions } from './generated/http';
import { nestJson } from './shared/http/hono';

export function served(app: App, options: CreateAppOptions): Hono {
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
