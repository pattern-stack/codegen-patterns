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
    /** `null`: a user with no name. */
    const person = async (name: string | null) =>
      (await asTheApp(() => users.create.execute({ email: `${name ?? 'nameless'}@requester.test`, displayName: name }))).id;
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

    await whoIsInTheWorkspace(http, base, call, { ada, ben, cleo, north, south, person });

    // The grant to list the members is no grant on `membership`: that entity isn't tenant scoped, so reading it would be
    // reading every workspace's rows. The generated service refuses a member each of its reads, and the app's own
    // superuser with no workspace gets no list.
    const memberships = app.module('identity').membership.service;
    const asCleo = <T>(fn: () => Promise<T>) => app.system('requester').runAs({ principalId: cleo, workspaceId: north }, fn);
    assert((await asCleo(() => app.module('workspaces').service.listMembers())).length === 2, 'Cleo holds the grant to list the members');
    const anyId = '00000000-0000-4000-8000-000000000000';
    for (const [name, read] of [
      ['get', () => memberships.get(anyId)],
      ['page', () => memberships.page()],
      ['list', () => memberships.list()],
      ['findById', () => memberships.findById(anyId)],
    ] as const) {
      const said = await asCleo<unknown>(read).then(
        (answer) => `answered ${JSON.stringify(answer)}`,
        (err: Error) => `${err.name}: ${err.message}`,
      );
      assert(said.startsWith('ForbiddenError') && said.includes('membership.read'), `MembershipService.${name} for a member: ${said}`);
    }
    const everywhere = await asTheApp(() => app.module('workspaces').service.listMembers()).then(
      (rows) => `listed ${JSON.stringify(rows)}`,
      (err: { code?: string; message: string }) => err.code ?? err.message,
    );
    same(everywhere, 'workspace_required', 'the list for a superuser with no workspace');

    // Who is asking, refused: on every route that runs a command, before it runs.
    for (const [method, path, body] of [
      ['GET', '/projects', undefined],
      ['GET', '/projects/search?search=a', undefined],
      ['POST', '/projects', { title: 'nobody' }],
      ['GET', '/accounts', undefined],
      ['POST', '/memberships', { userId: ada, role: 'owner' }],
    ] as const) {
      refused(await call(method, path, { workspace: north, body }), 401, 'unauthenticated', `${method} ${path} with nobody signed in`);
      refused(await call(method, path, { who: ada, workspace: 'north', body }), 400, 'bad-workspace', `${method} ${path} in a malformed workspace`);
      refused(await call(method, path, { who: ben, workspace: north, body }), 403, 'not-a-member', `${method} ${path} in another's workspace`);
    }
    // What asks nothing of a workspace answers whoever is signed in, whatever workspace the request names: one that is
    // no id, or another's. A new workspace is then its maker's own, and the one named is as it was.
    refused(await call('POST', '/workspaces', { workspace: north, body: { name: 'nobody', slug: 'nobody' } }), 401, 'unauthenticated', 'POST /workspaces with nobody signed in');
    const membersOfNorth = await call('GET', '/memberships', { who: ada, workspace: north });
    for (const [who, workspace, slug] of [[ada, 'north', 'named-no-id'], [ben, north, 'named-anothers']] as const) {
      const made = await call('POST', '/workspaces', { who, workspace, body: { name: slug, slug } });
      assert(made.status === 201 && made.body!.role === 'owner', `POST /workspaces naming '${workspace}': ${JSON.stringify(made)}`);
      const { id } = made.body!.workspace as { id: string };
      const theirs = await call('GET', '/workspaces/mine', { who, workspace });
      same((theirs.body as unknown as Array<{ workspace: { id: string } }>).map((m) => m.workspace.id).sort(), [who === ada ? north : south, id].sort(), `GET /workspaces/mine naming '${workspace}'`);
      same((await call('GET', '/users/me', { who, workspace })).body!.id, who, `GET /users/me naming '${workspace}'`);
    }
    same(await call('GET', '/memberships', { who: ada, workspace: north }), membersOfNorth, "north's members are as they were");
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

    // A removed member is refused on the next request, the member list too, though their membership is still cached.
    assert((await call('GET', '/memberships', { who: cleo, workspace: north })).status === 200, 'Cleo lists the members while she is one');
    assert((await call('DELETE', `/memberships/${cleo}`, { who: ada, workspace: north })).status === 204, 'DELETE /memberships/:userId removes Cleo');
    refused(await call('GET', '/projects', { who: cleo, workspace: north }), 403, 'not-a-member', 'a removed member');
    refused(await call('GET', '/memberships', { who: cleo, workspace: north }), 403, 'not-a-member', "a removed member's list");
    const after = await call('GET', '/memberships', { who: ada, workspace: north });
    assert(!JSON.stringify(after.body).includes(cleo), `a removed member is in no list: ${JSON.stringify(after.body)}`);
    assert((await call('GET', '/users/me', { who: cleo })).status === 200, 'who has left still reads who they are, in no workspace');
    // Their page's way out: who they are and what they are left with answer too while it still names the workspace they left.
    const still = await call('GET', '/users/me', { who: cleo, workspace: north });
    assert(still.status === 200 && still.body!.id === cleo, `a removed member still reads who they are: ${JSON.stringify(still)}`);
    const left = await call('GET', '/workspaces/mine', { who: cleo, workspace: north });
    assert(left.status === 200 && !JSON.stringify(left.body).includes(north), `a removed member's own list: ${JSON.stringify(left)}`);
    const gone = await call('GET', '/projects', { who: cleo, workspace: north });
    assert(![cleo, north].some((id) => JSON.stringify(gone.body).includes(id)), `a refusal names nobody by their id: ${JSON.stringify(gone.body)}`);

    // Nobody signed in: an unknown route is still a 404, and the document is public.
    for (const [method, path] of [['GET', '/nope'], ['GET', '/contacts/a/b'], ['PUT', '/contacts']] as const) {
      const unknown = await call(method, path);
      same(unknown, { status: 404, body: { message: `Cannot ${method} ${path}`, error: 'Not Found', statusCode: 404 } }, `${method} ${path}, no route`);
    }
    const docs = await call('GET', '/docs-json');
    assert(docs.status === 200, `GET /docs-json with nobody signed in: ${docs.status}`);
    const paths = docs.body!.paths as Record<string, Record<string, { operationId?: string }>>;
    assert(paths['/workspaces']?.post?.operationId === 'workspaceCreate', `the document has the workspace commands: ${Object.keys(paths).join(', ')}`);
    assert(paths['/memberships']?.get !== undefined && paths['/users/me']?.get !== undefined, `the document has the member list and /users/me: ${Object.keys(paths).join(', ')}`);
    assert(paths['/projects']?.get?.operationId === 'listProjects', "the document has the entities' operations");

    await theWorkspaceItself(app, call, { ada, ben, north, south, garden, dee: await person('dee') });
    await namesOnRows(app, base, call);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await app.stop();
  }
}

/**
 * The workspace is the tenant (TEN-2): a new person's first minute, as `CONSUMER-SETUP.md` has it, somebody in two
 * workspaces, and Ada trying south's own row. No way in reads or writes a workspace by its id, so the row is tried
 * through the service and the repository an app's own route would call.
 */
async function theWorkspaceItself(
  app: ReturnType<typeof composeApp>,
  call: (method: string, path: string, asking?: Asking) => Promise<Answer>,
  { ada, ben, north, south, garden, dee }: Record<'ada' | 'ben' | 'north' | 'south' | 'garden' | 'dee', string>,
): Promise<void> {
  const ok = async <T>(status: number, method: string, path: string, asking: Asking): Promise<T> => {
    const answer = await call(method, path, asking);
    assert(answer.status === status, `${method} ${path} is ${status}: ${JSON.stringify(answer)}`);
    return answer.body as T;
  };
  type Mine = Array<{ workspace: { id: string; name: string }; role: string }>;
  const listed = async (who: string) => (await ok<Mine>(200, 'GET', '/workspaces/mine', { who })).map((m) => [m.workspace.name, m.role]).sort();
  const projects = async (who: string, workspace: string, path = '/projects') =>
    (await ok<{ items: Array<{ title: string }> }>(200, 'GET', path, { who, workspace })).items.map((p) => p.title).sort();

  // The first minute.
  same(await listed(dee), [], 'somebody new is in no workspace');
  const made = await ok<{ workspace: { id: string }; role: string }>(201, 'POST', '/workspaces', { who: dee, body: { name: 'smiths', slug: 'smiths' } });
  const own = made.workspace.id;
  same(await projects(dee, own), [], 'a new workspace is empty');
  await ok(201, 'POST', '/projects', { who: dee, workspace: own, body: { title: 'shed' } });
  same(await projects(dee, own), ['shed'], 'and is read by the next request that names it');
  same(await listed(dee), [['smiths', 'owner']], 'the one they made');
  const taken = await call('POST', '/workspaces', { who: dee, body: { name: 'south', slug: 'south' } });
  assert(taken.status === 409, `a slug another workspace has is 409: ${JSON.stringify(taken)}`);

  // In two: each request reads the one it names, and the list names both.
  await ok(201, 'POST', '/memberships', { who: ben, workspace: south, body: { userId: dee, role: 'member' } });
  same(await projects(dee, own), ['shed'], "their own request reads their own");
  same(await projects(dee, south), ['garden'], "a request naming south reads south's");
  same(await listed(dee), [['smiths', 'owner'], ['south', 'member']], 'the list names both');

  // Ada, of north, and south's own row. No route reads or writes one by its id.
  const asAda = <T>(fn: () => T | Promise<T>) => app.system('requester').runAs({ principalId: ada, workspaceId: north }, fn);
  const asBen = <T>(fn: () => T | Promise<T>) => app.system('requester').runAs({ principalId: ben, workspaceId: south }, fn);
  const { service } = app.module('identity').workspace;
  const repository = app.module('identity').repositories.workspace;
  const before = await asBen(() => repository.findById(south));
  assert(before?.name === 'south', `Ben reads south: ${JSON.stringify(before)}`);
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    await ok(404, method, `/workspaces/${south}`, { who: ada, workspace: north, body: method === 'PATCH' ? { name: 'taken' } : undefined });
  }
  // `workspace.read` is nobody's (identity's note), so the service refuses a read of any workspace, one's own too.
  const reads: Array<() => Promise<unknown>> = [() => service.findById(south), () => service.get(south), () => service.page(), () => service.findBySlug('south')];
  for (const read of reads) {
    same(await asAda(read).then(() => 'answered', (err: { code?: string }) => err.code), 'not_granted', 'a read through the service');
  }
  // The repository is what a route of the app's own reads and writes through, whatever it grants.
  same(await asAda(() => repository.findById(south)), null, "get: south isn't there");
  same((await asAda(() => repository.list())).map((w) => w.id), [north], "list: north's alone");
  same(await asAda(() => repository.findBySlug('south')), null, "search: not by south's slug");
  same(await asAda(() => repository.update(south, { name: 'taken' })), null, 'update: no row');
  same(await asAda(() => repository.delete(south)), null, 'delete: no row');
  same(await asBen(() => repository.findById(south)), before, 'south is as it was');

  // Another workspace's id in a body is refused, and nothing is written.
  for (const [path, body] of [
    ['/projects', { title: 'lamp', workspaceId: south }],
    ['/workspaces', { name: 'attic', slug: 'attic', id: south }],
  ] as const) {
    const sent = await call('POST', path, { who: ada, workspace: north, body });
    assert(sent.status === 400 && JSON.stringify(sent.body).includes('unrecognized_keys'), `POST ${path} with south's id is 400: ${JSON.stringify(sent)}`);
  }
  same(await asBen(() => repository.findById(south)), before, 'south is still as it was');
  same(await projects(ben, south), ['garden'], "and so are south's rows");
  assert((await call('GET', `/projects/${garden}`, { who: ben, workspace: south })).status === 200, 'Ben still has his project');
}

/**
 * Names on rows (PEOPLE-1): a `purchase` points at a person (`paid_by`, and `approved_by` which may be empty), and its
 * answers name them to whoever shares the workspace it was read in. Its own people and workspaces.
 */
async function namesOnRows(app: ReturnType<typeof composeApp>, base: string, call: Call): Promise<void> {
  const users = app.module('identity').user.service;
  const asTheApp = <T>(fn: () => Promise<T>) => app.system('access').runAs(systemActor(null), fn);
  const email = (name: string) => `${name.toLowerCase()}@names.test`;
  const person = async (name: string) => (await asTheApp(() => users.create({ email: email(name), displayName: name }))).id;
  const [ann, bob, cy] = [await person('Ann'), await person('Bob'), await person('Cy')];
  const nobody = '00000000-0000-4000-8000-000000000000';

  /** The answer's status and its raw text. */
  const raw = async (method: string, path: string, who: string, workspace: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'X-Smoke-Principal': who, 'X-Workspace': workspace, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, text: await res.text() };
  };
  const workspace = async (who: string, slug: string) => {
    const made = await call('POST', '/workspaces', { who, body: { name: slug, slug } });
    assert(made.status === 201, `${slug} is made: ${JSON.stringify(made)}`);
    return (made.body!.workspace as { id: string }).id;
  };
  const join = async (by: string, to: string, userId: string) => {
    const added = await call('POST', '/memberships', { who: by, workspace: to, body: { userId, role: 'member' } });
    assert(added.status === 201, `a member is added: ${JSON.stringify(added)}`);
  };
  const buy = async (who: string, to: string, body: Record<string, unknown>) => {
    const made = await raw('POST', '/purchases', who, to, body);
    assert(made.status === 201, `POST /purchases ${JSON.stringify(body)}: ${made.status} ${made.text}`);
    return (JSON.parse(made.text) as { id: string }).id;
  };
  type Row = { id: string; title: string; paidById: string; approvedById: string | null; paidBy?: unknown; approvedBy?: unknown };
  /** What a row says of its two people, read by itself and in the list: the two must agree. */
  const read = async (who: string, of: string, id: string) => {
    const one = await raw('GET', `/purchases/${id}`, who, of);
    assert(one.status === 200, `GET /purchases/${id}: ${one.status} ${one.text}`);
    const listed = await raw('GET', '/purchases', who, of);
    assert(listed.status === 200, `GET /purchases: ${listed.status} ${listed.text}`);
    const people = (row: Row) => ({ paidById: row.paidById, paidBy: row.paidBy, approvedById: row.approvedById, approvedBy: row.approvedBy });
    const got = people(JSON.parse(one.text) as Row);
    const inList = (JSON.parse(listed.text) as { items: Row[] }).items.find((row) => row.id === id);
    assert(inList, `the row is in the list: ${listed.text}`);
    same(people(inList!), got, "the list's row, beside the one read alone");
    assert(![cy, '"Cy"', '@names.test'].some((leak) => one.text.includes(leak) || listed.text.includes(leak)), `north's answers name nobody outside it: ${one.text} ${listed.text}`);
    return got;
  };
  const Ann = { id: ann, displayName: 'Ann' };
  const Bob = { id: bob, displayName: 'Bob' };

  const north = await workspace(ann, 'names-north');
  const south = await workspace(cy, 'names-south');
  await join(ann, north, bob);
  await join(cy, south, bob);

  // Two who share a workspace read each other, on the required key and the optional one.
  const milk = await buy(ann, north, { title: 'milk', paidById: bob });
  const eggs = await buy(bob, north, { title: 'eggs', paidById: ann, approvedById: bob });
  same(await read(ann, north, milk), { paidById: bob, paidBy: Bob, approvedById: null, approvedBy: null }, "Ann reads Bob's name");
  same(await read(bob, north, eggs), { paidById: ann, paidBy: Ann, approvedById: bob, approvedBy: Bob }, "Bob reads Ann's name");

  // In two workspaces, each shows its own people and no other's.
  const salt = await buy(bob, south, { title: 'salt', paidById: cy, approvedById: bob });
  const inSouth = JSON.parse((await raw('GET', `/purchases/${salt}`, bob, south)).text) as Row;
  same([inSouth.paidBy, inSouth.approvedBy], [{ id: cy, displayName: 'Cy' }, Bob], "south's row, read in south");
  const membersOf = async (who: string, of: string) => (JSON.parse((await raw('GET', '/memberships', who, of)).text) as { user: { displayName: string } }[]).map((m) => m.user.displayName).sort();
  same(await membersOf(bob, north), ['Ann', 'Bob'], "north's people");
  same(await membersOf(bob, south), ['Bob', 'Cy'], "south's people");
  assert((await raw('POST', '/purchases', bob, south, { title: 'x', paidById: ann })).status === 422, "south's row can't name Ann");

  // Somebody of another workspace and an id of nobody are one refusal, byte for byte. The row changed here never had them.
  const bread = await buy(ann, north, { title: 'bread', paidById: ann });
  const write = async (body: Record<string, unknown>, method = 'POST', path = '/purchases') => raw(method, path, ann, north, body);
  const attempts = async (userId: string) => [
    await write({ title: 'x', paidById: userId }),
    await write({ title: 'x', paidById: ann, approvedById: userId }),
    await write({ paidById: userId }, 'PATCH', `/purchases/${bread}`),
    await write({ approvedById: userId }, 'PATCH', `/purchases/${bread}`),
  ];
  const stranger = await attempts(cy);
  for (const answer of stranger) assert(answer.status === 422 && answer.text.includes('foreign_key_violation'), `naming Cy is 422: ${JSON.stringify(answer)}`);
  same(await attempts(nobody), stranger, "an id of nobody answers as Cy's does");

  // Bob leaves north: his rows stay, with his key, and no name. South still names him.
  const gone = await call('DELETE', `/memberships/${bob}`, { who: ann, workspace: north });
  assert(gone.status === 204, `Bob is removed: ${JSON.stringify(gone)}`);
  same(await read(ann, north, milk), { paidById: bob, paidBy: null, approvedById: null, approvedBy: null }, 'who left is not named');
  same(await read(ann, north, eggs), { paidById: ann, paidBy: Ann, approvedById: bob, approvedBy: null }, 'nor on the optional key');
  same((JSON.parse((await raw('GET', `/purchases/${salt}`, cy, south)).text) as Row).approvedBy, Bob, 'south still names him');
  same(await attempts(bob), stranger, "somebody who left answers as Cy's does");

  // The row can still be changed, and sent back whole with his key on it.
  const back = await raw('PATCH', `/purchases/${milk}`, ann, north, { title: 'oat milk', paidById: bob, approvedById: null });
  assert(back.status === 200, `a row sent back with Bob's key: ${back.status} ${back.text}`);
  const eggsBack = await raw('PATCH', `/purchases/${eggs}`, ann, north, { title: 'six eggs', paidById: ann, approvedById: bob });
  assert(eggsBack.status === 200, `and with his key on the optional one: ${eggsBack.status} ${eggsBack.text}`);
  same(await read(ann, north, milk), { paidById: bob, paidBy: null, approvedById: null, approvedBy: null }, 'it reads as before');

  // An API key of the workspace (a role and no person) sees its members. There is no way to send one over HTTP here.
  const asKey = <T>(tenantId: string | undefined, fn: () => Promise<T>) =>
    app.system('access').runAs({ roles: ['member'], ...(tenantId === undefined ? {} : { tenantId }) }, fn);
  const seenByKey = await asKey(north, () => app.module('work').purchase.service.get(eggs));
  same([seenByKey.paidBy, seenByKey.approvedBy], [Ann, null], 'a key of north names its members, and not who left');
  const repository = app.module('identity').repositories.user;
  same((await asKey(north, () => repository.list())).map((u) => u.id), [ann], "a key of north reads north's people");
  same(await asKey(undefined, () => repository.list()), [], 'a key that names no workspace reads nobody');

  // The ways into `user` are as `user.yaml` has them: none but `/users/me`.
  for (const path of ['/users', `/users/${ann}`, `/users?email=${email('Ann')}`]) {
    assert((await raw('GET', path, ann, north)).status === 404, `GET ${path} is no route`);
  }

  // A new person makes a workspace and adds somebody by email. No route takes an email: the app's own code looks the
  // person up as the app, as sign-in does, since a person's request doesn't find somebody it doesn't share a workspace with.
  const [dee, eli] = [await person('Dee'), await person('Eli')];
  const home = await workspace(dee, 'names-home');
  const asDee = <T>(fn: () => Promise<T>) => app.system('requester').runAs({ principalId: dee, workspaceId: home }, fn);
  same(await asDee(() => repository.findByEmail(email('Eli'))), null, "Dee's request doesn't find Eli by email");
  const found = await asTheApp(() => users.findByEmail(email('Eli')));
  same(found?.id, eli, 'the app does');
  await join(dee, home, found!.id);
  same((await asDee(() => repository.findByEmail(email('Eli'))))?.id, eli, 'and once he is a member, so does she');
  for (const [who, whom, name] of [[dee, eli, 'Eli'], [eli, dee, 'Dee']] as const) {
    const id = await buy(who, home, { title: 'tea', paidById: whom });
    const row = JSON.parse((await raw('GET', `/purchases/${id}`, who, home)).text) as Row;
    same(row.paidBy, { id: whom, displayName: name }, `${name} is named to the other`);
  }
}

type Call = (method: string, path: string, asking?: Asking) => Promise<Answer>;

/**
 * A GET with a body, which `Request` won't make: the answer's status and its raw text. Handed to the app itself, not sent
 * over a socket: under Bun 1.3.13 a server that answers one asynchronously never finishes `close()` (Node's does).
 */
const getWithBody = async (http: ReturnType<typeof createApp>, url: string, headers: Record<string, string>, body: unknown) => {
  const sent = new Request(url, { method: 'POST', headers: { ...headers, host: new URL(url).host, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const res = await http.fetch(Object.defineProperty(sent, 'method', { value: 'GET' }));
  return { status: res.status, text: await res.text() };
};

/**
 * `GET /memberships` and `GET /users/me` (ID-1), and who tries to get something else out of them: what they answer is
 * compared whole, and no raw answer holds an email or the id of somebody it shouldn't.
 */
async function whoIsInTheWorkspace(
  http: ReturnType<typeof createApp>,
  base: string,
  call: Call,
  { ada, ben, cleo, north, south, person }: Record<'ada' | 'ben' | 'cleo' | 'north' | 'south', string> & { person: (name: string | null) => Promise<string> },
): Promise<void> {
  const read = async (path: string, who: string, workspace?: string) => {
    const res = await fetch(`${base}${path}`, { headers: { 'X-Smoke-Principal': who, ...(workspace ? { 'X-Workspace': workspace } : {}) } });
    const text = await res.text();
    assert(res.status === 200, `GET ${path}: ${res.status} ${text}`);
    return { text, body: JSON.parse(text) as unknown };
  };
  const northList = [
    { user: { id: ada, displayName: 'ada' }, role: 'owner' },
    { user: { id: cleo, displayName: 'cleo' }, role: 'member' },
  ];
  // Every member sees the same list, oldest first: names and roles, no email and nobody outside.
  for (const who of [ada, cleo]) {
    const list = await read('/memberships', who, north);
    same(list.body, northList, "north's members");
    assert(!list.text.includes('@') && !list.text.includes(ben), `the list holds no email and nobody outside: ${list.text}`);
  }
  // Somebody in no shared workspace gets their own, whatever they ask for.
  for (const path of ['/memberships', `/memberships?workspaceId=${north}&userId=${ada}&id=${ada}`]) {
    const list = await read(path, ben, south);
    same(list.body, [{ user: { id: ben, displayName: 'ben' }, role: 'owner' }], `Ben's GET ${path}`);
  }
  const sneaked = await getWithBody(http, `${base}/memberships`, { 'X-Smoke-Principal': ben, 'X-Workspace': south }, { workspaceId: north, userId: ada });
  assert(sneaked.status === 200 && !sneaked.text.includes(ada) && !sneaked.text.includes('@'), `a body changes nothing: ${sneaked.status} ${sneaked.text}`);
  const refusedList = async (asking: Asking, status: number, code: string, what: string) => {
    const answer = await call('GET', '/memberships', asking);
    assert(answer.status === status && answer.body!.code === code, `${what}: ${JSON.stringify(answer)}`);
    assert(![ada, cleo].some((id) => id !== asking.who && JSON.stringify(answer.body).includes(id)) && !JSON.stringify(answer.body).includes('@'), `${what} names nobody: ${JSON.stringify(answer.body)}`);
  };
  await refusedList({ workspace: north }, 401, 'unauthenticated', 'the list with nobody signed in');
  await refusedList({ who: ada }, 400, 'workspace_required', 'the list in no workspace');
  await refusedList({ who: ben, workspace: north }, 403, 'not-a-member', "the list of another's workspace");

  // Who you are: your own row and nobody else's, with or without a workspace, whatever is sent beside it.
  const adaRow = { id: ada, displayName: 'ada', email: 'ada@requester.test' };
  for (const [path, workspace] of [['/users/me', undefined], ['/users/me', north], [`/users/me?id=${ben}&userId=${ben}&email=ben@requester.test`, undefined]] as const) {
    const me = await read(path, ada, workspace);
    same(me.body, adaRow, `GET ${path}`);
  }
  const other = await getWithBody(http, `${base}/users/me`, { 'X-Smoke-Principal': ada }, { id: ben, userId: ben });
  assert(other.status === 200, `GET /users/me with a body: ${other.status} ${other.text}`);
  same(JSON.parse(other.text), adaRow, 'a body changes nothing');
  assert((await call('GET', `/users/${ben}`, { who: ada })).status === 404, 'no route reads a user by id');
  for (const [asking, what] of [
    [{}, 'nobody signed in'],
    [{ who: '00000000-0000-4000-8000-00000000dead' }, 'signed in as a person whose row is gone'],
  ] as const) {
    const answer = await call('GET', '/users/me', asking);
    assert(answer.status === 401 && answer.body!.code === 'unauthenticated', `GET /users/me, ${what}: ${JSON.stringify(answer)}`);
  }

  // A name nobody filled in stays null: never the email.
  const nameless = await person(null);
  assert((await call('POST', '/memberships', { who: ada, workspace: north, body: { userId: nameless, role: 'member' } })).status === 201, 'a nameless member is added');
  const list = await read('/memberships', ada, north);
  same(list.body, [...northList, { user: { id: nameless, displayName: null }, role: 'member' }], 'a member with no name');
  assert(!list.text.includes('@'), `no email stands in for a name: ${list.text}`);
  same((await read('/users/me', nameless)).body, { id: nameless, displayName: null, email: 'nameless@requester.test' }, 'their own row');
  assert((await call('DELETE', `/memberships/${nameless}`, { who: ada, workspace: north })).status === 204, 'the nameless member leaves');
}

/**
 * The member list with its grant taken from `member` (the smoke edits the config and regenerates first): a member is
 * refused with a 403 that lists nobody, and an owner still reads it.
 */
export async function memberListRevokedCheck(url: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  await app.start();
  try {
    const http = createApp(app, { listenOn: '127.0.0.1' });
    const users = app.module('identity').user.useCases;
    const person = async (name: string) =>
      (await app.system('access').runAs(systemActor(null), () => users.create.execute({ email: `${name}@revoked.test`, displayName: name }))).id;
    const [owner, member] = [await person('olive'), await person('max')];
    const as = async (who: string, path: string, init: { method?: string; workspace?: string; body?: unknown } = {}) => {
      const res = await http.request(`http://127.0.0.1${path}`, {
        method: init.method ?? 'GET',
        headers: { host: '127.0.0.1', 'X-Smoke-Principal': who, ...(init.workspace ? { 'X-Workspace': init.workspace } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, text: await res.text() };
    };
    const workspace = (JSON.parse((await as(owner, '/workspaces', { method: 'POST', body: { name: 'revoked', slug: 'revoked' } })).text) as { workspace: { id: string } }).workspace.id;
    assert((await as(owner, '/memberships', { method: 'POST', workspace, body: { userId: member, role: 'member' } })).status === 201, 'the member is added');
    const taken = await as(member, '/memberships', { workspace });
    assert(taken.status === 403 && taken.text.includes('membership.list_members'), `a member without the grant is 403: ${taken.status} ${taken.text}`);
    assert(!taken.text.includes(owner) && !taken.text.includes('@'), `the refusal names nobody: ${taken.text}`);
    assert((await as(owner, '/memberships', { workspace })).status === 200, 'an owner still has the grant');
    assert((await as(member, '/users/me')).status === 200, 'who you are needs no grant');
  } finally {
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
