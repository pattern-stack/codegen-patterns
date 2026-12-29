/**
 * The Hono app (H-1b), as a client sees it: requests through `createApp(…).request(…)` on Postgres, each answer's
 * status and body checked against what the Nest target sends for the same request. Copied into the smoke project's
 * `src/`; the compile half type-checks it, `--postgres <url>` runs it.
 */
import { Hono } from 'hono';

import { composeApp } from './compose';
import { createApp } from './generated/http';
import { publicSupplier } from './generated/public';
import type { App } from './generated/commands';
import { SupplierShapes } from './modules/crm/suppliers/supplier.shapes';
import { attempt } from './shared/commands';
import { answer, requesterStep } from './shared/http/hono';
import type { RequesterPort } from './shared/requester';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`http-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}`);

/** HTTP-1: routes of the app's own. A bare `get`, and `public<Entity>` over a write's row with a related row and the person who added it. */
function ownRoutes(app: App, requester: RequesterPort): Hono {
  const { supplier } = app.module('crm');
  const step = requesterStep(requester, app.system('access'));
  return new Hono()
    .get('/own/suppliers/:id', step, async (c) => answer(c, await attempt(() => supplier.service.get(c.req.param('id'))), 200))
    .post('/own/suppliers', step, async (c) =>
      answer(
        c,
        await attempt(async () => {
          const vendor = { provider: 'vendor', providerMetadata: { raw: 'kept' } };
          const addedById = c.req.query('by')!;
          const parent = await supplier.service.create({ name: 'Parent', externalId: 'x-1', addedById, ...vendor });
          const made = await supplier.service.create({ name: 'Child', parentId: parent.id, externalId: 'x-2', ...vendor });
          // Read with the whole person, their email too.
          return publicSupplier({ ...made, parent: await supplier.service.get(parent.id, { with: { addedBy: true } }), addedBy: null });
        }),
        201,
      ),
    );
}

/** Never run: what `tsc` holds. A bare `get` or `page` has no vendor column, and the whole shape does. */
export async function publicTypes(app: App, id: string): Promise<unknown[]> {
  const { service } = app.module('crm').supplier;
  const bare = await service.get(id);
  const page = await service.page();
  const whole = await service.get(id, { with: { addedBy: true } });
  const shown = publicSupplier(whole);
  return [
    // @ts-expect-error not an answer's column
    bare.providerMetadata,
    // @ts-expect-error nor on a page's row
    page.items[0]?.providerMetadata,
    // A person is their reference (PEOPLE-1), also out of a row that has the whole person.
    [bare.addedBy?.displayName, shown.addedBy?.displayName, whole.addedBy?.email],
    // @ts-expect-error not in the reference
    bare.addedBy?.email,
    // @ts-expect-error nor given out
    shown.addedBy?.email,
    (await service.get(id, SupplierShapes.detailed)).providerMetadata,
    (await service.page({}, { read: SupplierShapes.detailed })).items[0]?.providerMetadata,
  ];
}

export async function httpCheck(url: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  await app.start();
  try {
    // The document is served only when `openapi.enabled` (as on the Nest target); this check turns it on.
    const openApi = { enabled: true };
    // Everybody is signed in here. Where the sign-in finds nobody, a way in is a 401 (the last assertion).
    const http = createApp(app, { listenOn: '127.0.0.1', openApi, requester: { resolve: async () => ({ requester: { userId: '00000000-0000-4000-8000-00000000a11c' } }) } });
    const call = async (method: string, path: string, body?: unknown, raw?: string) => {
      const res = await http.request(path, {
        method,
        // No server here to be asked by a name, so the request says one.
        headers: { host: 'localhost', ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined || raw !== undefined ? { body: raw ?? JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
    };
    const missing = '00000000-0000-4000-8000-000000000000';

    // HONO-2: this project has no `swagger-ui-dist`, so the document's page says which package to add.
    const page = await http.request('/docs', { headers: { host: 'localhost' } });
    assert(page.status === 200 && (await page.text()).includes('swagger-ui-dist'), `GET /docs says which package to add: ${page.status}`);
    const docs = await call('GET', '/docs-json');
    assert(docs.status === 200, `GET /docs-json is 200: ${docs.status}`);
    assert('CreateAccountDto' in ((docs.body!.components as { schemas: object }).schemas), 'the document registers the DTOs');
    // OPENAPI-GROUPS: every operation has a tag, every tag is in exactly one group, a group per context.
    const served = docs.body as unknown as { paths: Record<string, Record<string, { tags?: string[] }>>; 'x-tagGroups': Array<{ name: string; tags: string[] }> };
    const carried = Object.values(served.paths).flatMap((item) => Object.values(item).map((op) => op.tags ?? []));
    assert(carried.every((tags) => tags.length > 0), 'every operation has a tag');
    const grouped = served['x-tagGroups'].flatMap((g) => g.tags);
    same([...grouped].sort(), [...new Set(carried.flat())].sort(), 'every tag is in exactly one group, and no other');
    same(
      served['x-tagGroups'],
      [{ name: 'Crm', tags: ['accounts', 'contacts', 'letters', 'messages', 'suppliers'] }, { name: 'Other', tags: ['pages'] }],
      'the groups',
    );
    // H-1b2: the operations the Nest target documents, at the same paths, methods and operationIds.
    const paths = docs.body!.paths as Record<string, Record<string, { operationId?: string; parameters?: Array<{ name: string }> }>>;
    const ops = Object.entries(paths).flatMap(([p, methods]) => Object.entries(methods).map(([m, op]) => `${m.toUpperCase()} ${p} ${op.operationId}`));
    for (const expected of [
      'GET /accounts listAccounts',
      'POST /accounts createAccount',
      'GET /accounts/{id} findAccountById',
      'PATCH /accounts/{id} updateAccount',
      'DELETE /accounts/{id} deleteAccount',
      'GET /accounts/search searchAccounts',
      'GET /contacts listContacts',
    ]) {
      assert(ops.includes(expected), `the document has ${expected}: ${ops.join('; ')}`);
    }
    // The bearer scheme every entity operation names, the search's too, is defined (Nest's addBearerAuth()).
    const components = docs.body!.components as { securitySchemes?: Record<string, unknown> };
    same(components.securitySchemes, { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }, 'the bearer scheme');
    const ops2 = paths as unknown as Record<string, Record<string, { security?: unknown; responses?: Record<string, unknown> }>>;
    assert(ops2['/accounts']!.get!.security !== undefined, 'an entity operation names the bearer scheme');
    assert(ops2['/accounts/search']!.get!.security !== undefined, 'and so does its search');
    same(Object.keys(ops2['/accounts/search']!.get!.responses ?? {}), ['200', '400', '401', '403'], "search documents its page and its refusals");
    assert(paths['/accounts/search']!.get!.parameters!.some((p) => p.name === 'status'), 'and the filters it takes');
    assert(
      paths['/accounts']!.get!.parameters!.map((p) => p.name).join(',') === 'page,pageSize,cursor,sort_by,sort_order,include',
      'the list operation documents its query parameters',
    );

    const created = await call('POST', '/accounts', { name: 'Initech', status: 'active' });
    assert(created.status === 201, `POST /accounts is 201: ${created.status} ${JSON.stringify(created.body)}`);
    const id = created.body!.id as string;

    const found = await call('GET', `/accounts/${id}`);
    assert(found.status === 200 && found.body!.name === 'Initech', `GET /accounts/:id reads it: ${JSON.stringify(found)}`);

    const listed = await call('GET', '/accounts?pageSize=5');
    assert(listed.status === 200 && Array.isArray(listed.body!.items), `GET /accounts pages: ${JSON.stringify(listed)}`);

    const searched = await call('GET', '/accounts/search?status=active');
    assert(
      searched.status === 200 && (searched.body!.items as Array<{ id: string }>).some((a) => a.id === id),
      `GET /accounts/search filters (and is not read as an id): ${JSON.stringify(searched)}`,
    );

    const badId = await call('GET', '/accounts/not-a-uuid');
    assert(badId.status === 400, `a malformed id is 400: ${badId.status}`);
    same(badId.body, { message: 'Validation failed (uuid is expected)', error: 'Bad Request', statusCode: 400 }, "the malformed id's body is ParseUUIDPipe's");

    const notFound = await call('GET', `/accounts/${missing}`);
    assert(notFound.status === 404, `a missing row is 404: ${notFound.status}`);
    same(notFound.body, { message: `Account ${missing} not found`, error: 'Not Found', statusCode: 404 }, "the find's 404 body is Nest's");

    const include = await call('GET', `/accounts/${id}?include=contacts`);
    assert(include.status === 400, `an include no allowlist names is 400: ${include.status}`);
    same(
      include.body,
      { statusCode: 400, error: 'Bad Request', code: 'include_not_allowed', path: 'contacts', message: "include not allowed: 'contacts'" },
      "the include refusal's body is the controller's",
    );

    const invalid = await call('POST', '/accounts', { status: 'active' });
    assert(invalid.status === 400 && invalid.body!.message === 'Validation failed', `a body without name is 400: ${JSON.stringify(invalid)}`);
    assert((invalid.body!.issues as Array<{ path: string }>).some((i) => i.path === 'name'), 'its issues name the field');

    const malformed = await call('POST', '/accounts', undefined, '{"name":');
    assert(malformed.status === 400 && malformed.body!.error === 'Bad Request', `malformed JSON is 400: ${JSON.stringify(malformed)}`);

    const updateMissing = await call('PATCH', `/accounts/${missing}`, { name: 'x' });
    assert(updateMissing.status === 404, `an update of a missing row is 404: ${updateMissing.status}`);
    same(updateMissing.body, { message: `Account ${missing} not found`, error: 'Not Found', statusCode: 404 }, "the update's 404 body is Nest's");

    const updated = await call('PATCH', `/accounts/${id}`, { name: 'Initech 2' });
    assert(updated.status === 200 && updated.body!.name === 'Initech 2', `PATCH writes: ${JSON.stringify(updated)}`);

    const orphan = await call('POST', '/contacts', { email: 'o@x.test', accountId: missing });
    assert(orphan.status === 422 && orphan.body!.code === 'foreign_key_violation', `a contact on a missing account is 422: ${JSON.stringify(orphan)}`);

    const contact = await call('POST', '/contacts', { email: 'c@initech.test', accountId: id });
    assert(contact.status === 201, `POST /contacts is 201: ${JSON.stringify(contact)}`);
    const referenced = await call('DELETE', `/accounts/${id}`);
    assert(referenced.status === 409 && referenced.body!.code === 'still_referenced', `deleting a referenced account is 409: ${JSON.stringify(referenced)}`);

    const deletedContact = await call('DELETE', `/contacts/${contact.body!.id as string}`);
    assert(deletedContact.status === 204 && deletedContact.body === null, `DELETE is 204 with no body: ${JSON.stringify(deletedContact)}`);
    assert((await call('DELETE', `/accounts/${id}`)).status === 204, 'DELETE /accounts/:id is 204');
    const again = await call('DELETE', `/accounts/${id}`);
    same([again.status, again.body], [404, { message: `Account ${id} not found`, error: 'Not Found', statusCode: 404 }], 'a second DELETE is the same 404');

    // Nest's body parser refuses a body over 100kb with a 413 before reading it; so does the Hono app.
    const tooLarge = await call('POST', '/accounts', undefined, JSON.stringify({ name: 'x'.repeat(200 * 1024) }));
    assert(tooLarge.status === 413, `a body over 100kb is 413: ${tooLarge.status}`);
    same(tooLarge.body, { message: 'request entity too large', statusCode: 413 }, "the 413 body is Nest's");

    // Express ignores a trailing slash; so does the Hono app.
    const slashed = await call('GET', '/accounts/');
    assert(slashed.status === 200 && Array.isArray(slashed.body!.items), `GET /accounts/ lists, as Nest's does: ${slashed.status}`);

    const unknown = await call('GET', '/nope');
    assert(unknown.status === 404, `an unknown route is 404: ${unknown.status}`);
    same(unknown.body, { message: 'Cannot GET /nope', error: 'Not Found', statusCode: 404 }, "the unknown route's body is Nest's");

    // HTTP-1: the vendor's columns are in neither route's answer, nor in the related row.
    const { person } = app.module('crm');
    const ann = await app.system('access').runAs({ userId: '00000000-0000-4000-8000-00000000a11c' }, () => person.service.create({ displayName: 'Ann', email: 'ann@example.com' }));
    const signedIn = { resolve: async () => ({ requester: { userId: ann.id } }) };
    const own = ownRoutes(app, signedIn);
    const parent = await own.request('/own/suppliers/' + missing, { headers: { host: 'localhost' } });
    assert(parent.status === 404, `a route of one's own refuses a missing row: ${parent.status}`);
    const made = await own.request(`/own/suppliers?by=${ann.id}`, { method: 'POST', headers: { host: 'localhost' } });
    const childBody = (await made.json()) as { id: string; externalId: string; parent: { id: string; externalId: string; addedBy: unknown }; addedBy: unknown };
    assert(made.status === 201 && childBody.externalId === 'x-2' && childBody.parent.externalId === 'x-1', `the write's row and its parent: ${JSON.stringify(childBody)}`);
    const read = await (await own.request(`/own/suppliers/${childBody.id}`, { headers: { host: 'localhost' } })).text();
    assert(read.includes('"externalId":"x-2"'), `a bare get answers: ${read}`);
    // PEOPLE-1: the person is shown as their reference, though they have no way in, and nobody is `null`.
    same([childBody.parent.addedBy, childBody.addedBy], [{ id: ann.id, displayName: 'Ann' }, null], "the person on the write's parent, and nobody on the write");
    const readParent = await (await own.request(`/own/suppliers/${childBody.parent.id}`, { headers: { host: 'localhost' } })).text();
    same((JSON.parse(readParent) as { addedBy: unknown }).addedBy, { id: ann.id, displayName: 'Ann' }, 'the person on a bare get');
    for (const text of [JSON.stringify(childBody), read, readParent]) {
      assert(!text.includes('ann@example.com'), `no email in a route of one's own: ${text}`);
      assert(!text.includes('provider') && !text.includes('kept'), `no vendor column in a route of one's own: ${text}`);
    }

    const stranger = await createApp(app, { listenOn: '127.0.0.1', requester: { resolve: async () => ({ requester: {} }) } }).request('/accounts', { headers: { host: 'localhost' } });
    same([stranger.status, ((await stranger.json()) as { code: string }).code], [401, 'unauthenticated'], 'a list with nobody signed in');
  } finally {
    await app.stop();
  }
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/http-check.ts <postgres url>');
  await httpCheck(url);
  console.log('http-check: OK');
}
