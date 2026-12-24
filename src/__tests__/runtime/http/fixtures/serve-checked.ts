/**
 * A process of its own for `address-check.spec.ts`: an app with the address check, as the scaffolded `main.ts` serves it, over HTTP/1
 * and over HTTP/2 (`createServer`, as an app's own `main.ts` may).
 */
import { createServer } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { useAddressCheck, useNestFallbacks } from '../../../../../runtime/http/hono';

const app = new Hono();
useAddressCheck(app, { settings: { origins: undefined, hosts: 'app.example.com' }, listenOn: '127.0.0.1' });
app.post('/', (c) => c.text('answered'));
useNestFallbacks(app);
const listening = (options: object) =>
  new Promise<number>((ready) => void serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', ...options }, ({ port }: AddressInfo) => ready(port)));
console.log(`ports ${await listening({})} ${await listening({ createServer })}`);
