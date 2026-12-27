/**
 * Who is asking (WAYS-1), as a client sees it: the Hono app with identity installed, served on a real port over
 * Postgres, answering requests from people in two workspaces. Copied into the smoke project's `src/`; the compile half
 * type-checks it, `--postgres <url>` runs it. The principal is the `X-Smoke-Principal` header (`principal-source.ts`).
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { composeApp } from './compose';
import { createApp } from './generated/http';
import type { Permission } from './generated/permissions';
import { Access } from './shared/access/index';
import { requireRequester, systemActor } from './shared/base-classes/tenant-context';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`requester-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}`);

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

/** Who asks, in which workspace, and what they send. */
interface Asking {
  who?: string;
  workspace?: string;
  body?: unknown;
}

export async function requesterCheck(url: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const http = createApp(app, { listenOn: '127.0.0.1', openApi: { enabled: true } });
  // Routes of the app's own (ACCESS-2b-2): each runs as whoever signed in, or as nobody.
  http.get('/public/:what', async (c) => {
    const { userId, tenantId } = requireRequester();
    const asking = { userId: userId ?? null, tenantId: tenantId ?? null };
    if (c.req.param('what') === 'me') return c.json(asking);
    return c.json({ ...asking, total: (await app.module('work').project.service.page()).total });
  });
  const server = await new Promise<ServerType>((resolve) => {
    const s: ServerType = serve({ fetch: http.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, { who, workspace, body }: Asking = {}): Promise<Answer> => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(who === undefined ? {} : { 'X-Smoke-Principal': who }),
          ...(workspace === undefined ? {} : { 'X-Workspace': workspace }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
    };
    const refused = (answer: Answer, status: number, code: string, what: string): void => {
      assert(answer.status === status, `${what} is ${status}: ${JSON.stringify(answer)}`);
      assert(answer.body!.code === code && answer.body!.statusCode === status, `${what} is '${code}': ${JSON.stringify(answer.body)}`);
    };
    const titles = async (asking: Asking, path = '/projects'): Promise<string[]> => {
      const listed = await call('GET', path, asking);
      assert(listed.status === 200, `GET ${path} lists: ${JSON.stringify(listed)}`);
      return (listed.body!.items as Array<{ title: string }>).map((p) => p.title).sort();
    };

    const users = app.module('identity').user.useCases;
    const asTheApp = <T>(fn: () => Promise<T>) => app.system('access').runAs(systemActor(null), fn);
    const person = async (name: string) => (await asTheApp(() => users.create.execute({ email: `${name}@requester.test`, displayName: name }))).id;
    const [ada, ben, cleo] = [await person('ada'), await person('ben'), await person('cleo')];

    // A workspace, over HTTP: created, listed, and a member added.
    const createWorkspace = async (who: string, slug: string): Promise<string> => {
      const created = await call('POST', '/workspaces', { who, body: { name: slug, slug } });
      assert(created.status === 201 && created.body!.role === 'owner', `POST /workspaces makes its creator the owner: ${JSON.stringify(created)}`);
      return (created.body!.workspace as { id: string }).id;
    };
    const north = await createWorkspace(ada, 'north');
    const south = await createWorkspace(ben, 'south');
    const mine = await call('GET', '/workspaces/mine', { who: ada });
    same((mine.body as unknown as Array<{ workspace: { id: string } }>).map((m) => m.workspace.id), [north], "Ada's workspaces are the one she created");
    const added = await call('POST', '/memberships', { who: ada, workspace: north, body: { userId: cleo, role: 'member' } });
    assert(added.status === 201, `POST /memberships adds a member: ${JSON.stringify(added)}`);
    const notAllowed = await call('POST', '/memberships', { who: cleo, workspace: north, body: { userId: ben, role: 'member' } });
    assert(notAllowed.status === 403 && String(notAllowed.body!.message).includes("can't add members"), `a member adding a member is 403: ${JSON.stringify(notAllowed)}`);

    // Who is asking, refused: on every route that runs a command, before it runs.
    for (const [method, path, body] of [
      ['GET', '/projects', undefined],
      ['GET', '/projects/search?search=a', undefined],
      ['POST', '/projects', { title: 'nobody' }],
      ['GET', '/accounts', undefined],
      ['POST', '/workspaces', { name: 'nobody', slug: 'nobody' }],
      ['POST', '/memberships', { userId: ada, role: 'owner' }],
    ] as const) {
      refused(await call(method, path, { workspace: north, body }), 401, 'unauthenticated', `${method} ${path} with nobody signed in`);
      refused(await call(method, path, { who: ada, workspace: 'north', body }), 400, 'bad-workspace', `${method} ${path} in a malformed workspace`);
      refused(await call(method, path, { who: ben, workspace: north, body }), 403, 'not-a-member', `${method} ${path} in another's workspace`);
    }
    // Signed in, naming no workspace: what is in one is refused, what isn't is answered.
    refused(await call('GET', '/projects', { who: ada }), 400, 'workspace_required', 'a list of projects in no workspace');
    refused(await call('GET', `/projects/${north}`, { who: ada }), 400, 'workspace_required', 'a project in no workspace');
    refused(await call('POST', '/projects', { who: ada, body: { title: 'nowhere' } }), 400, 'workspace_required', 'a new project in no workspace');
    refused(await call('POST', '/memberships', { who: ada, body: { userId: ben, role: 'member' } }), 400, 'workspace_required', 'a membership in no workspace');
    // An account is no workspace's, but what somebody may do comes with their role in one.
    refused(await call('GET', '/accounts', { who: ada }), 400, 'workspace_required', 'a list of accounts, asked from no workspace');
    assert((await call('GET', '/accounts', { who: ada, workspace: north })).status === 200, "GET /accounts, which is no workspace's, answers in Ada's");

    // Each workspace's rows are its own.
    const create = async (who: string, workspace: string, title: string): Promise<string> => {
      const created = await call('POST', '/projects', { who, workspace, body: { title } });
      assert(created.status === 201, `POST /projects: ${JSON.stringify(created)}`);
      return created.body!.id as string;
    };
    const roof = await create(ada, north, 'roof');
    await create(cleo, north, 'floor');
    const garden = await create(ben, south, 'garden');
    same(await titles({ who: ada, workspace: north }), ['floor', 'roof'], "north's list is north's");
    same(await titles({ who: ben, workspace: south }), ['garden'], "south's list is south's");
    same(await titles({ who: ada, workspace: north }, '/projects/search?search=garden'), [], "a search in north finds nothing of south's");
    assert((await call('GET', `/projects/${roof}`, { who: cleo, workspace: north })).status === 200, "a member reads the workspace's project");
    // Another workspace's row answers as one that isn't there, whatever is asked of it: 404, and nothing changes.
    const nothing = '00000000-0000-4000-8000-000000000000';
    for (const [method, status, body] of [['GET', 404, undefined], ['PATCH', 404, { title: 'taken' }], ['DELETE', 404, undefined]] as const) {
      const ask = async (id: string) => JSON.stringify(await call(method, `/projects/${id}`, { who: ada, workspace: north, body })).replaceAll(id, '<id>');
      const theirs = await ask(garden);
      assert(theirs.startsWith(`{"status":${status}`), `${method} another workspace's project is ${status}: ${theirs}`);
      assert(theirs === (await ask(nothing)), `${method} another workspace's project answers as one that isn't there: ${theirs}`);
    }
    same(await titles({ who: ben, workspace: south }), ['garden'], "south's project is untouched");

    // What a command runs as (ACCESS-2a): noted inside a generated use case, before its service asks.
    const { list } = app.module('work').project.useCases;
    const execute = list.execute;
    const access = new Access<Permission>();
    const ran: unknown[] = [];
    list.execute = function (this: typeof list, ...args: never[]) {
      ran.push([requireRequester().roles, access.allows('project.delete')]);
      return (execute as (...a: never[]) => unknown).apply(this, args);
    } as typeof execute;
    await titles({ who: ada, workspace: north });
    await titles({ who: cleo, workspace: north });
    list.execute = execute;
    same(ran, [[['owner'], true], [['member'], true]], "a command runs as the requester's role in the workspace, with what the config grants it");
    // In no workspace a person has no role, so the app's default one is not theirs either.
    const holds = () => [requireRequester().roles, access.allows('project.delete')];
    const requester = app.system('requester');
    same(await requester.runAs({ principalId: ada }, holds), [[], false], 'signed in, in no workspace: no role, no grants');
    // Work with no request that acts for a person: the same check, by ids.
    same(await requester.runAs({ principalId: cleo, workspaceId: north }, holds), [['member'], true], "a person's work, in their workspace");
    const stranger = await requester.runAs({ principalId: ben, workspaceId: north }, holds).then(() => null, (err: Error) => err.name);
    same(stranger, 'ForbiddenError', 'a stranger to the workspace is refused');

    // A route of the app's own: whoever a command's route would refuse is nobody there.
    same((await call('GET', '/public/me', { who: ada, workspace: north })).body, { userId: ada, tenantId: north }, 'who a mounted route runs as');
    for (const asking of [{}, { workspace: north }, { who: ben, workspace: north }]) {
      same((await call('GET', '/public/me', asking)).body, { userId: null, tenantId: null }, `a mounted route for ${JSON.stringify(asking)}`);
      refused(await call('GET', '/public/projects', asking), 401, 'unauthenticated', `a mounted route that reads a workspace's rows, for ${JSON.stringify(asking)}`);
    }
    refused(await call('GET', '/public/projects', { who: ada }), 400, 'workspace_required', 'the same, signed in and in no workspace');
    same((await call('GET', '/public/projects', { who: ada, workspace: north })).body, { userId: ada, tenantId: north, total: 2 }, "the same, in Ada's");

    // At once, one per workspace, over and over: no request sees another's requester.
    const interleaved = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 2 === 0 ? titles({ who: ada, workspace: north }) : titles({ who: ben, workspace: south }),
      ),
    );
    interleaved.forEach((got, i) => same(got, i % 2 === 0 ? ['floor', 'roof'] : ['garden'], `request ${i} of 60 at once`));

    // A removed member is refused on the next request.
    assert((await call('DELETE', `/memberships/${cleo}`, { who: ada, workspace: north })).status === 204, 'DELETE /memberships/:userId removes Cleo');
    refused(await call('GET', '/projects', { who: cleo, workspace: north }), 403, 'not-a-member', 'a removed member');

    // Nobody signed in: an unknown route is still a 404, and the document is public.
    for (const [method, path] of [['GET', '/nope'], ['GET', '/contacts/a/b'], ['PUT', '/contacts']] as const) {
      const unknown = await call(method, path);
      same(unknown, { status: 404, body: { message: `Cannot ${method} ${path}`, error: 'Not Found', statusCode: 404 } }, `${method} ${path}, no route`);
    }
    const docs = await call('GET', '/docs-json');
    assert(docs.status === 200, `GET /docs-json with nobody signed in: ${docs.status}`);
    const paths = docs.body!.paths as Record<string, Record<string, { operationId?: string }>>;
    assert(paths['/workspaces']?.post?.operationId === 'workspaceCreate', `the document has the workspace commands: ${Object.keys(paths).join(', ')}`);
    assert(paths['/projects']?.get?.operationId === 'listProjects', "the document has the entities' operations");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await app.stop();
  }
}

/** With identity composed there is one answer to who is asking, so there is no port to pass (`tsc` holds it; never called). */
export const noSecondPort = (app: Parameters<typeof createApp>[0]) =>
  // @ts-expect-error: `requester` is not an option of this app's createApp.
  createApp(app, { listenOn: '127.0.0.1', requester: { resolve: async () => ({ requester: { userId: 'anyone' } }) } });

/** Nor is an app made without the address it listens on (`tsc` holds it; never called). */
export const notWithoutAddress = (app: Parameters<typeof createApp>[0]) =>
  // @ts-expect-error: `listenOn` is not optional.
  createApp(app, {});

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/requester-check.ts <postgres url>');
  await requesterCheck(url);
  console.log('requester-check: OK');
}
