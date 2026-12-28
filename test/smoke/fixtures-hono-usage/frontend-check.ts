/**
 * The generated browser code against the app it was generated for (SYNC-3): the `api/` clients and the hooks call a real
 * `createApp` served on a port, over a Postgres in this process (PGlite). A live collection asks the app for its feed, with a
 * made-up Electric behind the app's own `ELECTRIC_URL`. Copied into the smoke project's `check/`, and
 * run once for each `identity.workspace_from`, given as the argument.
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Window } from 'happy-dom';
import { composeApp } from '../src/compose';
import { createApp } from '../src/generated/http';
import { systemActor } from '../src/shared/base-classes/tenant-context';
import { session } from '../consumer/auth';

const from = process.argv[2] as 'header' | 'path';
const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`frontend-check (${from}): ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);

// Electric, made up: what the app asks of it is kept. A request that waits for a change is never answered.
const askedOfElectric: string[] = [];
const electric = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (request) => {
    const url = new URL(request.url);
    askedOfElectric.push(decodeURIComponent(url.search));
    if (url.searchParams.get('live') === 'true') return new Promise<Response>(() => {});
    return Response.json([{ headers: { control: 'up-to-date' } }], {
      headers: { 'electric-handle': 'h1', 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
    });
  },
});
const electricUrl = `http://127.0.0.1:${electric.port}`;
Object.assign(process.env, { ELECTRIC_URL: electricUrl, ELECTRIC_INSECURE: 'true' });

const app = composeApp();
await app.start();
const server = await new Promise<ServerType>((resolve) => {
  const s: ServerType = serve({ fetch: createApp(app, { listenOn: '127.0.0.1' }).fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// The page. Made once the database has started: PGlite takes a `window` for a browser.
const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
  Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

// The dev server's proxy: the browser asks `/api/...`, the app answers without the prefix. What was sent is kept.
const sent: { path: string; workspace: string | null; authorization: string | null }[] = [];
const network = globalThis.fetch;
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  // The app's own request to Electric, which is in this process too.
  if (String(input).startsWith(electricUrl)) return network(input, init);
  input = String(input);
  assert(input.startsWith('/api/'), `the client asks under /api, not ${input}`);
  const path = input.slice('/api'.length);
  const headers = new Headers(init?.headers);
  sent.push({ path, workspace: headers.get('X-Workspace'), authorization: headers.get('authorization') });
  return network(`${base}${path}`, init);
}) as typeof fetch;

// Imported after the globals above: a collection reads `window` as it is made.
const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');
const { queryClient } = await import('../apps/frontend/src/generated/query-client');
const { pageApi } = await import('../apps/frontend/src/generated/api/page');
const { projectApi } = await import('../apps/frontend/src/generated/api/project');
const { taskApi } = await import('../apps/frontend/src/generated/api/task');
const { useCreateTask, useDeleteTask, useTaskList, useUpdateTask } = await import('../apps/frontend/src/generated/entities/task');

try {
  // Two people, each with a workspace.
  const users = app.module('identity').user.service;
  const person = (name: string) =>
    app.system('access').runAs(systemActor(null), async () => (await users.create({ email: `${name}-${from}@frontend.test`, displayName: name })).id);
  const workspace = async (who: string, slug: string): Promise<string> => {
    const res = await network(`${base}/workspaces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: slug, slug }),
    });
    assert(res.status === 201, `a workspace is made: ${res.status} ${await res.clone().text()}`);
    return ((await res.json()) as { workspace: { id: string } }).workspace.id;
  };
  const [ada, ben] = [await person('ada'), await person('ben')];
  const north = await workspace(ada, `north-${from}`);
  const south = await workspace(ben, `south-${from}`);
  const asAda = () => Object.assign(session, { user: ada, workspaceId: north });
  const asBen = () => Object.assign(session, { user: ben, workspaceId: south });

  // The api clients: create, one record with its relation, a day as its text and a moment as a `Date`.
  asAda();
  const roof = await projectApi.create({ title: 'roof' });
  const made = await taskApi.create({ title: 'tiles', dueOn: '2027-01-31', projectId: roof.id });
  assert(made.dueOn === '2027-01-31' && made.createdAt instanceof Date, `a create answers with the day's text and a moment: ${JSON.stringify(made)}`);
  const one = await taskApi.get(made.id);
  same(one.project?.id, roof.id, 'one record comes with its relation');
  assert(one.dueOn === '2027-01-31', `a day is its text: ${String(one.dueOn)}`);
  const listed = (await taskApi.list()).items;
  same(listed.map((t) => t.title), ['tiles'], 'the list');
  assert(listed[0]!.dueOn === '2027-01-31', 'a list answers with the day as its text');
  // An entity whose row type is named like the client's envelope.
  await pageApi.create({ title: 'home' });
  same((await pageApi.list()).items.map((p) => p.title), ['home'], 'the pages');

  // The workspace rows: what each request carried.
  const last = sent.at(-1)!;
  const inNorth = (path: string) => (from === 'header' ? { path, workspace: north } : { path: `/w/${north}${path}`, workspace: null });
  same(last, { ...inNorth('/pages'), authorization: `Bearer ${ada}` }, 'how a request names its workspace');

  // A live collection asks for its feed the same way, and the server reads that workspace from it.
  const { projectCollection } = await import('../apps/frontend/src/generated/collections/project');
  const { setSession } = await import('../apps/frontend/src/generated/session');
  const { feedProblem } = await import('../apps/frontend/src/generated/sync/live');
  setSession(`${ada} ${north}`);
  const reading = projectCollection.subscribeChanges(() => {});
  for (let i = 0; i < 250 && askedOfElectric.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const asked = sent.find((request) => request.path.includes('/sync/shape'));
  assert(asked, `a live collection asks for its feed: ${feedProblem('projects')?.message ?? 'no problem said'}`);
  same(
    { ...asked, path: asked.path.split('?')[0] },
    { ...inNorth('/sync/shape'), authorization: `Bearer ${ada}` },
    'how a feed is asked for',
  );
  assert(askedOfElectric[0]?.includes(north), `the app asks Electric for north's rows: ${askedOfElectric[0] ?? feedProblem('projects')?.message}`);
  reading.unsubscribe();
  setSession(null);

  // Another workspace's rows don't come.
  asBen();
  same((await taskApi.list()).items, [], "south's list has none of north's rows");
  const theirs = await taskApi.get(made.id).then(() => 'answered', (err: { status: number; message: string }) => `${err.status} ${err.message}`);
  same(theirs, `404 Task ${made.id} not found`, "north's task is not there for south, in the server's own words");
  // No workspace: the request names none, and the server decides.
  session.workspaceId = null;
  const nowhere = await taskApi.list().then(() => 'answered', (err: Error) => err.message);
  assert(sent.at(-1)!.workspace === null && sent.at(-1)!.path === '/tasks', `no workspace is named: ${JSON.stringify(sent.at(-1))}`);
  assert(nowhere !== 'answered', 'the server refuses a list of tasks in no workspace');

  // The hooks, mounted on a page.
  asAda();
  let hooks: { create: ReturnType<typeof useCreateTask>; update: ReturnType<typeof useUpdateTask>; remove: ReturnType<typeof useDeleteTask> } | undefined;
  let shown: { title: string; dueOn: unknown }[] = [];
  function Tasks(): null {
    hooks = { create: useCreateTask(), update: useUpdateTask(), remove: useDeleteTask() };
    shown = useTaskList().data;
    return null;
  }
  const root = createRoot(page.document.createElement('div') as unknown as Element);
  root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Tasks)));
  const shows = async (titles: string): Promise<void> => {
    const now = () => shown.map((t) => t.title).sort().join(' ');
    for (let i = 0; i < 250 && now() !== titles; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert(now() === titles, `the page shows '${now()}', not '${titles}'`);
  };
  await shows('tiles');
  assert(shown[0]!.dueOn === '2027-01-31', 'the list hook hands out the day as its text');
  const slates = await hooks!.create.mutateAsync({ title: 'slates', projectId: roof.id });
  await shows('slates tiles');
  await hooks!.update.mutateAsync({ id: slates.id, data: { title: 'gutter' } });
  await shows('gutter tiles');
  await hooks!.remove.mutateAsync(slates.id);
  await shows('tiles');
  root.unmount();
  console.log(`frontend-check OK (${from}): the generated clients and hooks create, list, read, update and delete in their own workspace`);
} finally {
  void electric.stop(true);
  server.close();
  await app.stop();
}
process.exit(0);
