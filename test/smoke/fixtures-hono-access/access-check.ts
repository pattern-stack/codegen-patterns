/**
 * Every service asks (ACCESS-2c-2), as three clients see it: a member, an owner and nobody call the same four operations
 * over REST, tRPC and MCP. Copied into the smoke project's `src/`. Who asks is the `X-Smoke-Principal` header
 * (`principal-source.ts`); what they may do is the config's `access:` block (`access.yaml`).
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import { composeApp } from './compose';
import { createApp } from './generated/http';
import type { AppRouter } from './generated/trpc';
import { systemActor } from './shared/base-classes/tenant-context';

const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`access-check: ${what}`);
};

type Operation = 'read' | 'create' | 'update' | 'delete';
const OPERATIONS: readonly Operation[] = ['read', 'create', 'update', 'delete'];
/** What a client was told: done, or the status and the words of the refusal. */
type Told = { ok: true } | { ok: false; status: number | null; says: string; body?: unknown };
/** One way in, as one person: does the operation on a project. */
type Way = (operation: Operation, id: string) => Promise<Told>;

const app = composeApp();
await app.start();
const server = await new Promise<ServerType>((resolve) => {
  const s: ServerType = serve({ fetch: createApp(app, { listenOn: '127.0.0.1' }).fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
});
try {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The two people. A sign-in adds them as the app itself, by the two permissions `system` is granted.
  const users = app.module('identity').user.service;
  const person = (name: string) =>
    app.system('access').runAs(systemActor(null), async () => (await users.create({ email: `${name}@access.test`, displayName: name })).id);
  const ada = await person('ada');
  const ben = await person('ben');
  // Somebody nobody gave an actor adds nobody.
  const unasked = await users.create({ email: 'x@access.test', displayName: 'x' }).then(() => 'added', (err: Error) => err.message);
  assert(unasked.startsWith('nobody has said who is asking, and this needs the permission user.create'), `code with no actor: ${unasked}`);

  const headers = (who: string | null, workspace?: string): Record<string, string> => ({
    ...(who === null ? {} : { 'X-Smoke-Principal': who }),
    ...(workspace === undefined ? {} : { 'X-Workspace': workspace }),
  });
  const send = async (method: string, path: string, by: Record<string, string>, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...by, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
  };

  const made = await send('POST', '/workspaces', headers(ada), { name: 'north', slug: 'north' });
  assert(made.status === 201, `ada makes a workspace: ${JSON.stringify(made)}`);
  const north = (made.body!.workspace as { id: string }).id;
  const added = await send('POST', '/memberships', headers(ada, north), { userId: ben, role: 'member' });
  assert(added.status < 300, `ada adds ben: ${JSON.stringify(added)}`);

  const rest = (by: Record<string, string>): Way => async (operation, id) => {
    const answer = await {
      read: () => send('GET', '/projects', by),
      create: () => send('POST', '/projects', by, { title: 'made over REST' }),
      update: () => send('PATCH', `/projects/${id}`, by, { title: 'changed' }),
      delete: () => send('DELETE', `/projects/${id}`, by),
    }[operation]();
    return answer.status < 300 ? { ok: true } : { ok: false, status: answer.status, says: String(answer.body?.message), body: answer.body };
  };
  const trpc = (by: Record<string, string>): Way => async (operation, id) => {
    const { projects } = createTRPCClient<AppRouter>({ links: [httpLink({ url: `${base}/trpc`, headers: by })] });
    const call: Promise<unknown> = {
      read: () => projects.list.query({}),
      create: () => projects.create.mutate({ title: 'made over tRPC' }),
      update: () => projects.update.mutate({ id, title: 'changed' }),
      delete: () => projects.delete.mutate({ id }),
    }[operation]();
    return call.then(
      () => ({ ok: true }),
      (err: TRPCClientError<AppRouter>) => ({ ok: false, status: err.data?.httpStatus ?? null, says: err.message, body: err.data?.refusal?.body }),
    );
  };
  const mcp = (by: Record<string, string>): Way => async (operation, id) => {
    const client = new Client({ name: 'access-check', version: '0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: by } }));
    } catch (err: unknown) {
      // A server that doesn't know who is asking doesn't open: its transport says the status.
      const says = String(err instanceof Error ? err.message : err);
      return { ok: false, status: /\b401\b/.test(says) || /nauthorized/.test(says) ? 401 : null, says };
    }
    const [name, args] = (
      {
        read: ['find_records', { entity: 'project' }],
        create: ['create_record', { entity: 'project', values: { title: 'made over MCP' } }],
        update: ['update_record', { entity: 'project', id, values: { title: 'changed' } }],
        delete: ['delete_record', { entity: 'project', id }],
      } as const
    )[operation];
    const answer = await client.callTool({ name, arguments: args });
    await client.close();
    const said = answer.structuredContent as { reason?: string; detail?: string };
    // MCP has no status: its reason is the refusal's own.
    return answer.isError ? { ok: false, status: said.reason === 'forbidden' ? 403 : null, says: String(said.detail) } : { ok: true };
  };

  const MAY: Record<string, readonly Operation[]> = { member: ['read', 'create'], owner: OPERATIONS, nobody: [] };
  const people = { member: headers(ben, north), owner: headers(ada, north), nobody: headers(null, north) };
  const lines: string[] = [];
  for (const [who, by] of Object.entries(people)) {
    for (const [way, as] of Object.entries({ REST: rest, tRPC: trpc, MCP: mcp })) {
      const cells: string[] = [];
      for (const operation of OPERATIONS) {
        // A project of its own for each, so a delete takes nothing away from the next one.
        const row = await send('POST', '/projects', headers(ada, north), { title: `for ${who} over ${way}` });
        assert(row.status === 201, `the owner adds a project: ${JSON.stringify(row)}`);
        const id = String(row.body!.id);
        const told = await as(by)(operation, id);
        const what = `${who}, ${operation} over ${way}`;
        const after = await send('GET', `/projects/${id}`, headers(ada, north));
        if (MAY[who]!.includes(operation)) {
          assert(told.ok, `${what} is allowed: ${JSON.stringify(told)}`);
          assert(operation !== 'delete' || after.status === 404, `${what} removed it: ${after.status}`);
        } else {
          assert(!told.ok, `${what} is refused`);
          const status = who === 'nobody' ? 401 : 403;
          assert(told.status === status, `${what} is ${status}: ${JSON.stringify(told)}`);
          if (status === 403) {
            const says = `this needs the permission project.${operation}, which the role member doesn't have: ask whoever manages access for a role that does`;
            assert(told.says === says, `${what} names the permission: ${told.says}`);
            const body = told.body as Record<string, unknown> | undefined;
            assert(way === 'MCP' || (body?.code === 'not_granted' && body.permission === `project.${operation}`), `${what}'s body: ${JSON.stringify(body)}`);
          }
          assert(after.status === 200 && after.body!.title === `for ${who} over ${way}`, `${what} changed nothing: ${JSON.stringify(after)}`);
        }
        cells.push(`${operation} ${told.ok ? 'yes' : told.status}`.padEnd(12));
      }
      lines.push(`  ${who.padEnd(8)}${way.padEnd(6)}${cells.join('')}`);
    }
  }

  // Signed in, and no workspace named: they are told to name one, not that they lack a role.
  const homeless = await rest(headers(ada))('read', '');
  assert(!homeless.ok && homeless.status === 400 && (homeless.body as { code?: string }).code === 'workspace_required', `with no workspace: ${JSON.stringify(homeless)}`);

  // eslint-disable-next-line no-console
  console.log(`\nWho may do what to a project, asked by its service:\n${lines.join('\n')}\n`);
} finally {
  server.close();
  await app.stop();
}
