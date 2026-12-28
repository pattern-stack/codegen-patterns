import type { Hono } from 'hono';
import { defineCommand } from '@pattern-stack/wiring/commands';
import type { App } from '../generated/commands';
import { createApp, type CreateAppOptions } from '../generated/http';
import { CreateHouseholdSchema } from '../modules/home/households/dto/create-household.dto';
import { attempt } from '../shared/commands';
import { jsonBody, nestJson, requesterStep, runRouted } from '../shared/http/hono';
import type { RequesterPort } from '../shared/requester';
import { MyHouseholds } from './my-households';

const START = defineCommand({
  name: 'my household start',
  summary: 'Make a household, with yourself as its first member',
  effect: 'side-effect',
  input: CreateHouseholdSchema,
  run: (my: MyHouseholds, input) => attempt(() => my.start(input)),
});

/** `createApp`, with your sign-in and the two routes. Serve it in `main.ts`, in the place of `createApp`. */
export function appWithHouseholds(app: App, options: Omit<CreateAppOptions, 'requester'>): Hono {
  const { household, member } = app.module('home');
  const access = app.system('access');
  const my = new MyHouseholds(app.system('database').db, access, household.service, member.service);
  const requester: RequesterPort = {
    resolve: async (request) => ({ requester: await my.asking((name) => request.header(name)) }),
  };
  const http = createApp(app, { ...options, requester });
  const signedIn = requesterStep(requester, access);
  http.get('/my/households', signedIn, async (c) => nestJson(c, await my.mine(), 200));
  http.post('/my/households', signedIn, async (c) => {
    const read = await jsonBody(c);
    return read.ok ? runRouted(c, START, my, { sent: read.body }, 201) : read.response;
  });
  return http;
}
