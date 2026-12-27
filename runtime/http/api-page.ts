/**
 * The page of the API document at `openapi.path`, as Nest has one (HONO-2): Swagger UI, from the `swagger-ui-dist` package
 * when the app has it, its files served by the app itself. Nothing on the page is loaded from another site. It opens with its
 * routes showing, draws the document's groups of tags (`tag-group-headings.ts`) and keeps a pasted token over a reload.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Hono } from 'hono';
import { tagGroupHeadings } from './tag-group-headings';

/** The files of `swagger-ui-dist` the app serves beside the page. No other name is read, whatever a request asks for. */
const FILES = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'application/javascript; charset=utf-8',
  'favicon-32x32.png': 'image/png',
} as const;

/**
 * What the page may load: the app's own, and the script and styles Swagger UI writes into the page. And who may put it in a
 * frame: a page of the app's own address. A browser holds to it.
 */
const ONLY_THIS_APP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'";

/** Where `swagger-ui-dist` is installed, or null. */
function installedSwaggerUi(): string | null {
  try {
    return dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'));
  } catch {
    return null;
  }
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const html = (text: string): string => text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);
const page = (title: string, head: string, body: string): string =>
  `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${html(title)}</title>\n${head}</head>\n<body>\n${body}\n</body>\n</html>\n`;

export interface ApiPageOptions {
  /** Where the page is (`openapi.path`). The document is at `<path>-json`. */
  readonly path: string;
  readonly title: string;
  /** Where `swagger-ui-dist` is. Left out: where the app has it installed. Null: it has none. */
  readonly swaggerUi?: string | null;
}

/** Puts the page at `path`, and its files under it. Without the package, `path` says which one to add. */
export function useApiPage(app: Hono, { path, title, swaggerUi = installedSwaggerUi() }: ApiPageOptions): void {
  if (swaggerUi === null) {
    app.get(path, (c) =>
      c.html(page(title, '', `<p>This page needs the <code>swagger-ui-dist</code> package: add it to the app and start it again. The document itself is at <code>${html(path)}-json</code>.</p>`)),
    );
    return;
  }
  app.get(path, (c) => {
    // Read from the request, so that the page works under whatever the app is mounted at, with a slash at its end or without.
    const at = new URL(c.req.url).pathname.replace(/\/+$/, '');
    const options = JSON.stringify({ url: `${at}-json`, dom_id: '#swagger-ui', validatorUrl: null, docExpansion: 'list', persistAuthorization: true }).replace(/</g, '\\u003c');
    c.header('content-security-policy', ONLY_THIS_APP);
    return c.html(
      page(
        title,
        `<link rel="stylesheet" href="${html(at)}/swagger-ui.css">\n<link rel="icon" type="image/png" href="${html(at)}/favicon-32x32.png">\n`,
        `<div id="swagger-ui"></div>\n<script src="${html(at)}/swagger-ui-bundle.js"></script>\n<script>SwaggerUIBundle(Object.assign(${options}, { plugins: [${tagGroupHeadings}] }))</script>`,
      ),
    );
  });
  for (const [name, type] of Object.entries(FILES)) {
    app.get(`${path}/${name}`, async (c) => c.body(new Uint8Array(await readFile(join(swaggerUi, name))), 200, { 'content-type': type }));
  }
}
