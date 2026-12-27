/**
 * The API document's page with `swagger-ui-dist` installed (HONO-2), over a real port: the page with its plugin and policy,
 * the package's three files, and no other. No database, and a sign-in that knows nobody: the page needs none. Copied into
 * the smoke project's `src/`; the compile half type-checks it, and the smoke runs it once the package is added.
 */
import { statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { composeApp } from './compose';
import { createApp } from './generated/http';
import { tagGroupHeadings } from './shared/http/tag-group-headings';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`page-check: ${what}`);
};

const app = composeApp({ databaseUrl: process.env.DATABASE_URL! });
await app.start();
const server = await new Promise<ServerType>((resolve) => {
  const s: ServerType = serve({ fetch: createApp(app, { listenOn: '127.0.0.1', openApi: { enabled: true }, requester: { resolve: async () => ({ requester: {} }) } }).fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s));
});
try {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const page = await fetch(`${base}/docs`);
  const html = await page.text();
  assert(page.status === 200 && page.headers.get('content-type')?.startsWith('text/html'), `GET /docs is 200 HTML: ${page.status} ${page.headers.get('content-type')}`);
  assert(html.includes(tagGroupHeadings), "the page has the plugin's text in it");
  assert(page.headers.get('content-security-policy')?.startsWith("default-src 'self';"), `the page's policy: ${page.headers.get('content-security-policy')}`);

  for (const [name, type] of [['swagger-ui.css', 'text/css'], ['swagger-ui-bundle.js', 'application/javascript'], ['favicon-32x32.png', 'image/png']]) {
    const file = await fetch(`${base}/docs/${name}`);
    assert(file.status === 200 && file.headers.get('content-type')?.startsWith(type!), `GET /docs/${name} is 200 ${type}: ${file.status} ${file.headers.get('content-type')}`);
    const length = (await file.arrayBuffer()).byteLength;
    assert(length === statSync(`node_modules/swagger-ui-dist/${name}`).size, `GET /docs/${name} is the package's file: ${length} bytes`);
  }

  const other = await fetch(`${base}/docs/package.json`);
  assert(other.status === 404, `a file not on the list is a 404: ${other.status}`);
} finally {
  server.close();
  await app.stop();
}
