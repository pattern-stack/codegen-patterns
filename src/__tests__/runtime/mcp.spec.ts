/**
 * The MCP tools (MCP-1) over a hand-built app: MCP's own client, over the handler `createApp` mounts, with commands that
 * record what they were run with. The tool list and the descriptions are goldens, because a model reads them.
 * Regenerate: `UPDATE_MCP_GOLDEN=1 bun test src/__tests__/runtime/mcp.spec.ts`, then read the diff.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { defineCommand } from '@pattern-stack/wiring/commands';

import { ACTIONS, actionGatingUseCase } from '../../access/actions';
import { createGrantResolver } from '../../../runtime/access/grant-resolver';
import { isTheAppItself, requireRequester, tryGetRequester, withRequester } from '../../../runtime/base-classes/tenant-context';
import { attempt } from '../../../runtime/commands';
import { NotFoundError } from '../../../runtime/errors';
import { customFieldsFilterSchema } from '../../../runtime/http/custom-fields';
import { ranged } from '../../../runtime/http/ranged';
import { buildPage, listQuerySchema, MAX_PAGE_SIZE, MCP_DEFAULT_PAGE_SIZE, resolveListQuery, type ListQuery } from '../../../runtime/http/pagination';
import { MCP_TOOLS, mcpWayIn, NOT_OFFERED, type McpApp, type McpEntity } from '../../../runtime/mcp';
import { workspaceRequired, type RequesterPort } from '../../../runtime/requester';
import { requestDay, requestMoment } from '../../../runtime/http/request';
import { inputJsonSchema } from '../../../runtime/shared/openapi';
import { servedWayIn } from './_way-in';

const GOLDEN = path.join(import.meta.dir, '../../../test/mcp-golden');
function golden(file: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_MCP_GOLDEN) fs.writeFileSync(path.join(GOLDEN, file), text);
  expect(text).toBe(fs.readFileSync(path.join(GOLDEN, file), 'utf8'));
}

const ID = '11111111-1111-4111-8111-111111111111';

/** What each command was run with, and as whom. */
let ran: { command: string; input: unknown; as: string | undefined }[] = [];
beforeEach(() => {
  ran = [];
});

const Values = z.object({ title: z.string().min(1).max(40), dueOn: requestDay.nullish(), priority: z.enum(['low', 'high']).default('low') });
/** An update applies no default (ZOD-1). */
const Changes = Values.extend({ priority: z.enum(['low', 'high']) }).partial();

function commandsOf(entity: string) {
  const row = (input: object) => ({ id: ID, title: 'roof', dueOn: '2027-03-12', opensAt: new Date('2027-03-12T09:30:00.000Z'), ...input });
  const define = <S extends z.ZodType>(name: string, effect: 'read' | 'idempotent' | 'side-effect', input: S, result: (input: z.output<S>) => unknown) =>
    defineCommand({
      name: `${entity} ${name}`,
      summary: name,
      effect,
      input,
      run: (_apis: unknown, given: z.output<S>) => {
        ran.push({ command: `${entity} ${name}`, input: given, as: tryGetRequester()?.userId ?? undefined });
        return attempt(async () => result(given));
      },
    });
  const page = (query: ListQuery) => buildPage([row({})], 45, resolveListQuery(query));
  return {
    find: define('find', 'read', z.object({ id: z.guid(), include: z.string().optional() }), ({ id }) => {
      if (id !== ID) throw new NotFoundError(`${entity} ${id} not found`);
      return row({});
    }),
    findWithFields: define('find-with-fields', 'read', z.object({ id: z.guid() }), () => row({ fields: { colour: 'red' } })),
    list: define('list', 'read', listQuerySchema({ include: z.string().optional() }), page),
    listWithFields: define('list-with-fields', 'read', z.object({}), () => [row({})]),
    search: define('search', 'read', listQuerySchema({ priority: z.enum(['low', 'high']).optional(), dueOn: requestDay.optional(), search: z.string().optional() }), page),
    filterOnly: define('search', 'read', listQuerySchema({ title: z.string().optional() }), page),
    create: define('create', 'side-effect', Values, (values) => row(values)),
    update: define('update', 'idempotent', Changes.extend({ id: z.guid() }), (values) => row(values)),
    delete: define('delete', 'side-effect', z.object({ id: z.guid() }), () => undefined),
    crash: define('create', 'side-effect', Values, () => {
      throw new Error('the database password is hunter2');
    }),
  };
}

const apis = () => null;
const [project, note, label, message] = ['project', 'note', 'label', 'message'].map(commandsOf) as [ReturnType<typeof commandsOf>, ReturnType<typeof commandsOf>, ReturnType<typeof commandsOf>, ReturnType<typeof commandsOf>];
const FIELDS: McpEntity<unknown>['fields'] = [
  { name: 'id', type: 'id' },
  { name: 'title', type: 'text' },
  { name: 'dueOn', type: 'date', may_be_empty: true },
  { name: 'opensAt', type: 'datetime', may_be_empty: true },
  { name: 'priority', type: 'choice', one_of: ['low', 'high'] },
  { name: 'createdAt', type: 'datetime' },
];

const APP: McpApp<unknown> = {
  entities: {
    project: {
      fields: FIELDS,
      query_field: 'title',
      comes_with: {
        find_by_id: [{ name: 'steps', entity: 'step', fields: 'all', list: true, comes_with: [{ name: 'label', entity: 'label', fields: ['id'], may_be_empty: true }] }],
      },
      includes: { find_by_id: ['notes', 'notes.author'], list: ['notes'] },
      operations: { find_by_id: project.find, list: project.list, search: project.search, create: project.create, update: project.update, delete: project.delete },
      apis,
    },
    // A part, with custom fields and no search.
    note: {
      part_of: 'project',
      fields: [...FIELDS, { name: 'projectId', type: 'id', points_at: 'project' }],
      comes_with: {
        find_by_id: [{ name: 'project', entity: 'project', fields: ['id', 'title'] }],
        list: [{ name: 'project', entity: 'project', fields: ['id', 'title'] }],
      },
      includes: { list: ['project'], find_by_id: ['project'] },
      operations: { find_by_id: note.find, find_by_id_with_fields: note.findWithFields, list: note.list, list_with_fields: note.listWithFields, create: note.crash },
      apis,
    },
    // Read only, and searched by its filters alone.
    label: { fields: FIELDS, includes: {}, operations: { find_by_id: label.find, list: label.list, search: label.filterOnly }, apis },
    // A base: its kinds are asked for by their own names.
    message: { kinds: ['email', 'sms'], fields: FIELDS, includes: {}, operations: { find_by_id: message.find, list: message.list }, apis },
  },
  handWritten: [
    {
      tool: 'archive_project',
      command: defineCommand({
        name: 'project archive',
        summary: 'Put a project away',
        effect: 'idempotent',
        input: z.object({ projectId: z.guid() }),
        run: async (_apis: unknown, { projectId }) => ({ ok: true as const, result: [projectId] }),
      }),
      apis,
    },
  ],
  pageSize: { default: MCP_DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
  server: { name: 'Projects', version: '1.2.0' },
  jsonSchema: (schema) => inputJsonSchema(schema, 'draft-2020-12'),
};

/** What `app.system('access')` is: who may do what is the service's to check, and these commands check nothing. */
const access = createGrantResolver({ source: 'config', grants: { member: { 'project.read': ['tenant'] } }, defaultRole: 'member' });

const signedIn: RequesterPort = {
  resolve: async ({ header }) => {
    const who = header('x-who');
    if (who === undefined) return { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
    return { requester: { userId: who } as never };
  },
};

/** An app whose every request is somebody's. */
const somebody: RequesterPort = { resolve: async () => ({ requester: { userId: 'somebody' } }) };

/** MCP's own client, over the handler. */
async function connected(app: McpApp<unknown> = APP, { who, requester = somebody, options }: { who?: string; requester?: RequesterPort; options?: ClientOptions } = {}) {
  const handler = servedWayIn(mcpWayIn(app, {}), { path: '/mcp', requester, access });
  const client = new Client({ name: 'test', version: '0' }, options);
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://app.test/mcp'), {
      fetch: (url, init) => handler(new Request(url, init)),
      ...(who === undefined ? {} : { requestInit: { headers: { 'x-who': who } } }),
    }),
  );
  return client;
}

type Answer = Record<string, unknown> & { reason?: string; detail?: string; instead?: string };
async function call(name: string, args: Record<string, unknown> = {}, client?: Client): Promise<{ refused: boolean; answer: Answer }> {
  const result = await (client ?? (await connected())).callTool({ name, arguments: args });
  // The text says what the data says.
  expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual(result.structuredContent as never);
  return { refused: result.isError === true, answer: result.structuredContent as Answer };
}
const refusal = async (name: string, args: Record<string, unknown>) => {
  const { refused, answer } = await call(name, args);
  expect(refused).toBe(true);
  expect(ran).toEqual([]);
  return answer;
};

describe('the tool list', () => {
  it('is what the golden holds: the words a model reads', async () => {
    golden('tools.json', (await (await connected()).listTools()).tools);
  });

  it('says where a sort puts the records with no value, which a short page would not show', async () => {
    const find = (await (await connected()).listTools()).tools.find((t) => t.name === 'find_records')!;
    expect((find.inputSchema.properties!['sort_by'] as { description: string }).description).toContain('is empty come first in desc order and last in asc');
  });

  it("tells a client what each command's action does", () => {
    for (const [name, tool] of Object.entries(MCP_TOOLS)) {
      for (const kind of tool.runs) {
        const action = ACTIONS[actionGatingUseCase(kind)];
        expect([name, kind, tool.hints.readOnlyHint]).toEqual([name, kind, !action.writes]);
        expect([name, kind, tool.hints.idempotentHint]).toEqual([name, kind, action.effect !== 'side-effect']);
        expect([name, kind, tool.hints.destructiveHint]).toEqual([name, kind, action.destructive]);
      }
    }
  });

  it('runs every kind of command once, but the ones it says why not', () => {
    const offered = Object.values(MCP_TOOLS).flatMap((tool) => tool.runs);
    const kinds = Object.values(ACTIONS).flatMap((action) => action.gates.useCases as readonly string[]).filter((kind) => kind !== 'query');
    expect([...offered, ...Object.keys(NOT_OFFERED)].sort()).toEqual(kinds.sort());
  });

  it('leaves out a tool no entity has an operation for, and every entity tool when there is no entity', async () => {
    const names = async (app: McpApp<unknown>) => (await (await connected(app)).listTools()).tools.map((t) => t.name);
    expect(await names({ ...APP, entities: { label: APP.entities.label! }, handWritten: [] })).toEqual(['describe_entities', 'get_record', 'find_records']);
    expect(await names({ ...APP, entities: {} })).toEqual(['archive_project']);
  });

  it('is served to a client of either protocol', async () => {
    for (const mode of ['legacy', 'auto'] as const) {
      const client = await connected(APP, { options: { versionNegotiation: { mode } } });
      expect((await client.listTools()).tools.length).toBe(7);
      expect((await call('get_record', { entity: 'project', id: ID }, client)).refused).toBe(false);
    }
  });
});

describe('what each tool runs', () => {
  it('get_record finds one, with what it was asked to include', async () => {
    const { answer } = await call('get_record', { entity: 'project', id: ID, include: ['notes', 'notes.author'] });
    expect(ran).toEqual([{ command: 'project find', input: { id: ID, include: 'notes,notes.author' }, as: 'somebody' }]);
    // A day is a day, and a moment a moment.
    expect(answer.record).toMatchObject({ id: ID, dueOn: '2027-03-12', opensAt: '2027-03-12T09:30:00.000Z' });
  });

  it('get_record reads the custom fields where the entity has them', async () => {
    expect((await call('get_record', { entity: 'note', id: ID })).answer.record).toMatchObject({ fields: { colour: 'red' } });
    expect(ran.map((r) => r.command)).toEqual(['note find-with-fields']);
  });

  it('find_records lists, with a page small enough to read and the way to the next', async () => {
    const { answer } = await call('find_records', { entity: 'project', sort_by: 'createdAt', sort_order: 'asc', page: 2, include: ['notes'] });
    expect(ran).toEqual([{ command: 'project list', input: { page: 2, pageSize: 20, sort_by: 'createdAt', sort_order: 'asc', include: 'notes' }, as: 'somebody' }]);
    expect(answer).toMatchObject({ total: 45, page: 2, pages: 3, next_page: 3, records: [{ dueOn: '2027-03-12' }] });
    expect((await call('find_records', { entity: 'project', page: 3 })).answer.next_page).toBeNull();
  });

  it('find_records searches when it is given a filter or words', async () => {
    await call('find_records', { entity: 'project', filters: { priority: 'high' } });
    await call('find_records', { entity: 'project', query: 'roof', page_size: MAX_PAGE_SIZE });
    await call('find_records', { entity: 'project', filters: {} });
    expect(ran.map(({ command, input }) => [command, input])).toEqual([
      ['project search', { priority: 'high', pageSize: 20 }],
      ['project search', { search: 'roof', pageSize: MAX_PAGE_SIZE }],
      ['project list', { pageSize: 20 }],
    ]);
  });

  it('create, update and delete each run their command on what they were given', async () => {
    expect((await call('create_record', { entity: 'project', values: { title: 'roof', dueOn: '2027-04-01' } })).answer.record).toMatchObject({ dueOn: '2027-04-01', priority: 'low' });
    await call('update_record', { entity: 'project', id: ID, values: { title: 'new' } });
    expect((await call('delete_record', { entity: 'project', id: ID })).answer).toEqual({ id: ID, now: 'there is no project with this id that you can see' });
    expect(ran.map(({ command, input }) => [command, input])).toEqual([
      ['project create', { title: 'roof', dueOn: '2027-04-01', priority: 'low' }],
      ['project update', { id: ID, title: 'new' }],
      ['project delete', { id: ID }],
    ]);
  });

  it('a hand-written command is its own tool; a write that does not say is told as one that may destroy', async () => {
    const client = await connected();
    expect((await client.listTools()).tools.at(-1)!.annotations).toEqual({ readOnlyHint: false, idempotentHint: true, destructiveHint: true });
    expect((await call('archive_project', { projectId: ID }, client)).answer).toEqual({ result: [ID] });
    expect((await call('archive_project', { projectId: 'x' }, client)).answer.reason).toBe('invalid-input');
    expect((await call('archive_project', { projectId: ID, force: true }, client)).answer).toMatchObject({ reason: 'unknown-parameter', instead: 'use only what its input schema lists: projectId' });
  });
});

describe('a connection that names no workspace', () => {
  const summary = 'x';
  const needsOne = defineCommand({ name: 'project list', summary, effect: 'read', input: listQuerySchema({}), run: () => attempt(async () => Promise.reject(workspaceRequired())) });
  const mine = defineCommand({ name: 'mine', summary, effect: 'read', input: z.object({}), run: () => attempt(async () => Promise.reject(workspaceRequired("put it in the path"))) });
  const app = (workspace?: string): McpApp<unknown> => ({
    ...APP,
    entities: { project: { ...APP.entities.project!, operations: { list: needsOne } } },
    handWritten: [{ tool: 'mine', command: mine, apis }],
    ...(workspace === undefined ? {} : { workspace }),
  });

  it('is told where one is named, by an entity tool and by a hand-written one: no tool takes it', async () => {
    const client = await connected(app("send the workspace's id in the X-Workspace header"));
    for (const [name, args] of [['find_records', { entity: 'project' }], ['mine', {}]] as const) {
      const { refused, answer } = await call(name, args, client);
      expect([name, refused, answer]).toEqual([
        name,
        true,
        {
          reason: 'bad-request',
          detail: 'this needs a workspace, and this connection names none',
          instead: "no tool names it, and one connection works in one workspace: where this connection is set up, send the workspace's id in the X-Workspace header, then connect again",
        },
      ]);
    }
  });

  it('is told so without the how, in an app whose own sign-in decides it', async () => {
    const { answer } = await call('find_records', { entity: 'project' }, await connected(app()));
    expect(answer.instead).toContain('where this connection is set up, name the workspace, then connect again');
  });
});

describe('what describe_entities says', () => {
  it('lists the entities, and each in full, as the golden holds them', async () => {
    const said = [await call('describe_entities')];
    for (const entity of Object.keys(APP.entities)) said.push(await call('describe_entities', { entity }));
    golden('described.json', said.map((s) => s.answer));
  });

  it('says what an entity and a field mean once, where the app was told', async () => {
    const Described = Values.extend({ title: z.string().describe('What people call it.') }).meta({ description: 'A piece of work.' });
    const told: McpApp<unknown> = {
      ...APP,
      entities: {
        project: {
          ...APP.entities.project!,
          about: 'A piece of work.',
          fields: FIELDS.map((f) => (f.name === 'title' ? { ...f, about: 'What people call it.' } : f)),
          operations: { ...APP.entities.project!.operations, create: defineCommand({ ...project.create, input: Described }) },
        },
        label: APP.entities.label!,
      },
    };
    const client = await connected(told);
    const { entities } = (await call('describe_entities', {}, client)).answer as unknown as { entities: { entity: string; about?: string }[] };
    expect(entities.map((e) => [e.entity, e.about])).toEqual([['project', 'A piece of work.'], ['label', undefined]]);
    const { answer } = await call('describe_entities', { entity: 'project' }, client);
    expect(answer.about).toBe('A piece of work.');
    expect(answer.fields).toContainEqual({ name: 'title', type: 'text', about: 'What people call it.' });
    // Once: not again beside the values.
    expect(JSON.stringify(answer).match(/What people call it/g)!.length).toBe(1);
    expect(JSON.stringify(answer).match(/A piece of work/g)!.length).toBe(1);
  });

  it('names the one field a text is looked for in, and nothing where there is none', async () => {
    const find = async (entity: string) => ((await call('describe_entities', { entity })).answer.tools as Record<string, Record<string, unknown>>).find_records!;
    expect((await find('project')).query_field).toBe('title');
    expect(Object.keys(await find('label'))).not.toContain('query_field');
  });

  it('says which related records come with each read, and leaves the key out where none do', async () => {
    const takes = async (entity: string) => (await call('describe_entities', { entity })).answer.tools as Record<string, Record<string, unknown>>;
    const [ofProject, ofNote, ofLabel] = [await takes('project'), await takes('note'), await takes('label')];
    expect(ofProject.get_record!.comes_with).toEqual(APP.entities.project!.comes_with!.find_by_id);
    expect(Object.keys(ofProject.find_records!)).not.toContain('comes_with');
    expect(ofNote.find_records!.comes_with).toEqual(APP.entities.note!.comes_with!.list);
    // Its get_record reads the custom fields, which reads the row and nothing it refers to.
    expect(Object.keys(ofNote.get_record!)).not.toContain('comes_with');
    for (const each of [ofLabel.get_record!, ofLabel.find_records!]) expect(Object.keys(each)).not.toContain('comes_with');
  });

  it("says that a page leaves out an entity's custom fields", async () => {
    const find = async (entity: string) => ((await call('describe_entities', { entity })).answer.tools as Record<string, Record<string, unknown>>).find_records!;
    expect((await find('note')).without).toBe('its custom fields: get_record has them, under fields');
    expect((await find('note')).returns).toBe('every field listed above');
    expect((await find('project')).without).toBeUndefined();
  });

  it("takes what create_record takes: a value the description allows is one the command accepts, and a day is a day", async () => {
    const { answer } = await call('describe_entities', { entity: 'project' });
    const { values } = (answer.tools as { create_record: { values: { properties: Record<string, unknown>; required: string[] } } }).create_record;
    expect(JSON.stringify(values.properties.dueOn)).toContain('"format":"date"');
    expect(values.required).toEqual(['title']);
  });
});

/**
 * An entity as the generator writes one: filters as `FILTER_KINDS` prints them, which read a query string's text too; a key's description from the OpenAPI
 * document; a page that leaves fields out; a base's own fields; a kind that says it has no way in.
 */
const ROUTE = 'The id of an existing vault (GET /vaults lists them). The example is a placeholder: replace it with a real id before sending.';
const Stock = z.object({
  projectId: z.guid().meta({ description: ROUTE.replaceAll('vault', 'project') }),
  vaultId: z.guid().nullable().optional().meta({ description: ROUTE }),
  openedAt: requestMoment.nullable().optional(),
  signedOn: requestDay.optional(),
  state: z.enum(['new', 'used', 'lost']).optional(),
}).meta({ example: { projectId: ID, vaultId: ID, state: 'new' } });
const stock = {
  search: defineCommand({
    name: 'stock search',
    summary: 'search',
    effect: 'read',
    input: listQuerySchema({
      size: ranged(z.union([z.int32(), z.string().regex(/^-?\d+$/).transform(Number).pipe(z.int32())], 'expected a whole number')).optional(),
      active: z.union([z.boolean(), z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] })], 'expected true or false').optional(),
      title: z.string().optional(),
      state: z.enum(['new', 'used', 'lost']).optional(),
      dueOn: requestDay.optional(),
      projectId: z.guid().optional(),
      price: z.coerce.string<string | number>().regex(/^-?\d+(\.\d+)?$/, 'expected a number').optional(),
    }),
    run: async (_apis: unknown, given) => {
      ran.push({ command: 'stock search', input: given, as: undefined });
      return { ok: true as const, result: buildPage([], 0, resolveListQuery(given)) };
    },
  }),
};
const STOCK: McpApp<unknown> = {
  ...APP,
  entities: {
    stock: {
      fields: [
        { name: 'id', type: 'id' },
        { name: 'title', type: 'text' },
        { name: 'size', type: 'integer' },
        { name: 'active', type: 'boolean' },
        { name: 'state', type: 'choice', one_of: ['new', 'used'] },
        { name: 'openedAt', type: 'datetime', may_be_empty: true },
        { name: 'dueOn', type: 'date', may_be_empty: true },
        { name: 'projectId', type: 'id', points_at: 'project' },
        { name: 'vaultId', type: 'id', may_be_empty: true },
        { name: 'signedOn', type: 'date' },
        { name: 'price', type: 'decimal' },
      ],
      found_fields: ['id', 'title'],
      base_fields: ['signedOn'],
      includes: {},
      operations: { find_by_id: project.find, list: project.list, search: stock.search, create: defineCommand({ ...project.create, input: Stock }) },
      apis,
    },
    project: APP.entities.project!,
  },
};

describe('an entity as the generator writes one', () => {
  const ask = async (args: Record<string, unknown>) => call('find_records', { entity: 'stock', ...args }, await connected(STOCK));
  const described = async () => (await call('describe_entities', { entity: 'stock' }, await connected(STOCK))).answer;
  type Described = { find_records: { returns: unknown; filters: Record<string, Record<string, unknown>> }; create_record: { values: { properties: Record<string, Record<string, unknown>>; example: unknown } } };

  it('takes a filter whose value counts as false, as it was sent', async () => {
    for (const filters of [{ size: 0 }, { active: false }, { size: 0, active: false }]) expect((await ask({ filters })).refused).toBe(false);
    expect(ran.map((r) => r.input)).toEqual([{ size: 0, pageSize: 20 }, { active: false, pageSize: 20 }, { size: 0, active: false, pageSize: 20 }]);
  });

  it('refuses a filter the command would refuse, saying which and what it expected', async () => {
    const wrong: [Record<string, unknown>, string][] = [
      [{ size: 'big' }, 'expected a whole number'],
      [{ size: 5.5 }, 'expected a whole number'],
      [{ active: 'no' }, 'expected true or false'],
      [{ dueOn: 'tomorrow' }, 'expected a day, as 2027-03-12'],
      [{ price: 'cheap' }, 'expected a number'],
    ];
    for (const [filters, message] of wrong) {
      const { refused, answer } = await ask({ filters });
      expect([refused, answer.reason, answer.issues]).toEqual([true, 'invalid-input', [expect.objectContaining({ path: Object.keys(filters)[0]!, message })]] as never);
    }
    expect(ran).toEqual([]);
  });

  it('says which filters take a range, takes one, and refuses an empty end as an empty filter', async () => {
    const takes = ((await described()).tools as unknown as Described).find_records.filters;
    expect([takes['size']?.['takes_range'], takes['title']?.['takes_range']]).toEqual([true, undefined]);
    const { tools } = await (await connected(STOCK)).listTools();
    expect(JSON.stringify(tools.find((t) => t.name === 'find_records')!.inputSchema)).toContain('takes a range, an object of from, to, over and under');

    expect((await ask({ filters: { size: { over: 0, to: '9' } } })).refused).toBe(false);
    expect(ran.map((r) => r.input)).toEqual([{ size: { over: 0, to: 9 }, pageSize: 20 }]);
    for (const size of [{ over: '' }, { from: 1, to: null }]) {
      expect((await ask({ filters: { size } })).answer).toEqual({ reason: 'empty-filter', detail: "the filter 'size' of stock is empty", instead: 'give it a value, or leave the filter out' });
    }
    expect(ran).toHaveLength(1);
  });

  it('refuses what the command would take, or would refuse in words this client may not read', async () => {
    for (const name of ['size', 'active', 'title', 'state', 'dueOn', 'price']) {
      for (const empty of [null, '']) {
        expect((await ask({ filters: { [name]: empty } })).answer).toEqual({ reason: 'empty-filter', detail: `the filter '${name}' of stock is empty`, instead: 'give it a value, or leave the filter out' });
      }
    }
    // A kind this client is not told of is not one it can ask for, and a wrong one doesn't list it.
    const client = await connected(STOCK);
    for (const state of ['lost', 'broken', 7]) {
      const said = { reason: 'no-such-choice', detail: `'state' of stock can't be ${JSON.stringify(state)}`, instead: 'use one of: new, used' };
      expect((await ask({ filters: { state } })).answer).toEqual(said);
      expect((await call('create_record', { entity: 'stock', values: { projectId: ID, state } }, client)).answer).toEqual(said);
    }
    expect(ran).toEqual([]);
  });

  it('says a required choice is missing itself, since the command would list the kinds this client may not know', async () => {
    const Page = z.object({ title: z.string(), state: z.enum(['new', 'used', 'lost']), grade: z.enum(['a', 'lost']).nullable(), marks: z.array(z.enum(['x', 'lost'])).optional() });
    const page = { ...STOCK.entities.stock!, operations: { create: defineCommand({ ...project.create, input: Page }) } };
    const fields = [...page.fields, { name: 'grade', type: 'choice', one_of: ['a'], may_be_empty: true }, { name: 'marks', type: 'choice', one_of: ['x'], list: true }] as const;
    const client = await connected({ ...STOCK, entities: { page: { ...page, fields } } });
    const create = async (values: Record<string, unknown>) => (await call('create_record', { entity: 'page', values }, client)).answer;
    expect(await create({ title: 'a' })).toEqual({ reason: 'missing-choice', detail: "page needs 'state'", instead: 'use one of: new, used' });
    expect(await create({ title: 'a', state: null })).toEqual({ reason: 'no-such-choice', detail: "'state' of page can't be null", instead: 'use one of: new, used' });
    expect(await create({ title: 'a', state: 'new' })).toEqual({ reason: 'missing-choice', detail: "page needs 'grade'", instead: 'use one of: a' });
    expect(await create({ title: 'a', state: 'new', grade: null, marks: ['x', 'lost'] })).toEqual({ reason: 'no-such-choice', detail: `'marks' of page can't be "lost"`, instead: 'use one of: x' });
    expect(ran).toEqual([]);
    // Anything else left out is the command's to say.
    expect((await create({ state: 'new', grade: null })).issues).toMatchObject([{ path: 'title' }]);
    await create({ title: 'a', state: 'new', grade: null, marks: ['x'] });
    expect(ran.length).toBe(1);
  });

  it('refuses in a create or an update what the body schema refuses, saying which field and how to write it', async () => {
    const client = await connected({ ...STOCK, entities: { ...STOCK.entities, stock: { ...STOCK.entities.stock!, operations: { ...STOCK.entities.stock!.operations, update: defineCommand({ ...project.update, input: Stock.partial().extend({ id: z.guid() }) }) } } } });
    const write = async (values: Record<string, unknown>) => {
      const said = [await call('create_record', { entity: 'stock', values: { projectId: ID, ...values } }, client), await call('update_record', { entity: 'stock', id: ID, values }, client)];
      expect(said[0]).toEqual(said[1]!);
      return said[0]!.answer;
    };
    const day = 'expected a day, as 2027-03-12';
    const moment = 'expected a moment with its zone, as 2027-03-12T09:30:00Z';
    for (const [values, message] of [
      [{ signedOn: null }, day],
      [{ signedOn: '03/04/2027' }, day],
      [{ signedOn: '1' }, day],
      [{ signedOn: '2027-03-12T00:00:00Z' }, day],
      [{ openedAt: '2027-03-12' }, moment],
      [{ openedAt: '2027-03-12T09:30:00' }, moment],
      [{ openedAt: 0 }, moment],
    ] as const) {
      expect(await write(values)).toMatchObject({ reason: 'invalid-input', issues: [{ path: Object.keys(values)[0]!, message }] });
    }
    expect(ran).toEqual([]);
    for (const values of [{ signedOn: '2027-03-12' }, { openedAt: '2027-03-12T11:30:00+02:00' }, { openedAt: null }]) {
      expect((await call('create_record', { entity: 'stock', values: { projectId: ID, ...values } }, client)).refused).toBe(false);
    }
    expect(ran.map((r) => r.input)).toMatchObject([{ signedOn: '2027-03-12' }, { openedAt: new Date('2027-03-12T09:30:00Z') }, { openedAt: null }]);
  });

  it("describes each filter by the command's own schema", async () => {
    const { filters } = ((await described()).tools as unknown as Described).find_records;
    expect(filters).toEqual({
      size: { anyOf: [{ type: 'integer', minimum: -2147483648, maximum: 2147483647 }, { type: 'string', pattern: '^-?\\d+$' }], takes_range: true },
      active: { type: ['boolean', 'string'] },
      title: { type: 'string', minLength: 1 },
      state: { type: 'string', enum: ['new', 'used'] },
      dueOn: { type: 'string', format: 'date' },
      projectId: { description: 'The id of one project. find_records lists them.', type: 'string', format: 'uuid' },
      price: { type: 'string', pattern: '^-?\\d+(\\.\\d+)?$' },
    });
  });

  it("says whose id a key is, or nothing when that entity is hidden, and never REST's words", async () => {
    const answer = await described();
    const { properties, example } = (answer.tools as unknown as Described).create_record.values;
    expect(properties.projectId!.description).toBe('The id of one project. find_records lists them.');
    expect(properties.vaultId!.description).toBeUndefined();
    // The placeholder ids go with the words that said they were placeholders.
    expect(example).toEqual({ state: 'new' });
    for (const hidden of ['vault ', 'vaults', 'GET ', 'lost']) expect(JSON.stringify(answer)).not.toContain(hidden);
  });

  it('says which fields a page of records has', async () => {
    expect(((await described()).tools as unknown as Described).find_records.returns).toEqual(['id', 'title']);
  });

  it("refuses to sort a search by the base's own field, without naming the base", async () => {
    const { answer } = await ask({ filters: { size: 1 }, sort_by: 'signedOn' });
    expect(answer).toMatchObject({ reason: 'sort-with-search', detail: "stock can't be sorted by 'signedOn' together with filters or query" });
    expect((await ask({ sort_by: 'signedOn' })).refused).toBe(false);
  });
});

/**
 * An owner whose create takes its parts (PART-4), as the generator writes one: a strict body whose list holds the part's own body, with the
 * REST route's words for a key, a choice that names a kind this client does not have, and an example with placeholder ids.
 */
const Line = z.strictObject({
  text: z.string(),
  kind: z.enum(['goods', 'fee', 'lost']),
  vaultId: z.guid().nullable().optional().meta({ description: ROUTE }),
  projectId: z.guid().optional().meta({ description: ROUTE.replaceAll('vault', 'project') }),
  boughtOn: requestDay.nullable().optional(),
}).meta({ example: { text: 'bread', kind: 'goods', vaultId: ID, projectId: ID }, description: 'One thing bought.' });
const Receipt = z.strictObject({ shop: z.string(), lines: z.array(Line).max(100).optional(), marks: z.array(Line).max(100).optional() }).meta({
  example: { shop: 'bakery', lines: [{ text: 'bread', kind: 'goods', vaultId: ID, projectId: ID }] },
});
const lineFields: McpEntity<unknown>['fields'] = [
  { name: 'id', type: 'id' },
  { name: 'text', type: 'text' },
  { name: 'kind', type: 'choice', one_of: ['goods', 'fee'] },
  { name: 'vaultId', type: 'id', may_be_empty: true },
  { name: 'projectId', type: 'id', points_at: 'project' },
  { name: 'receiptId', type: 'id', points_at: 'receipt' },
  { name: 'boughtOn', type: 'date', may_be_empty: true },
];
const PARTS: McpApp<unknown> = {
  ...APP,
  entities: {
    receipt: {
      fields: [{ name: 'id', type: 'id' }, { name: 'shop', type: 'text' }],
      takes_parts: [{ name: 'lines', entity: 'line', at_most: 100 }, { name: 'marks', entity: 'line', at_most: 100 }],
      includes: {},
      operations: { find_by_id: project.find, create: defineCommand({ ...project.create, input: Receipt }) },
      apis,
    },
    line: { fields: lineFields, includes: {}, operations: { find_by_id: project.find, create: defineCommand({ ...project.create, input: Line }) }, apis },
    project: APP.entities.project!,
  },
};

describe('a list of parts in a create (PART-4)', () => {
  type Shown = { create_record: { takes_parts?: unknown; values: { properties: Record<string, { description?: string; maxItems?: number; items: { properties: Record<string, Record<string, unknown>>; required: string[] } }>; example: unknown } } };
  const described = async (entity: string) => (await call('describe_entities', { entity }, await connected(PARTS))).answer.tools as unknown as Shown;
  const create = async (values: Record<string, unknown>) => (await call('create_record', { entity: 'receipt', values }, await connected(PARTS))).answer;
  const line = { text: 'bread', kind: 'goods' };

  it("describes each row with the part's own fields: whose id a key is, and no kind this client does not have", async () => {
    const { values, takes_parts } = (await described('receipt')).create_record;
    expect(takes_parts).toEqual(PARTS.entities.receipt!.takes_parts);
    const lines = values.properties.lines!;
    expect(lines.description).toBe('Its line records, saved with it: all or nothing, at most 100. describe_entities says what each field means.');
    expect(lines.maxItems).toBe(100);
    expect(lines.items.properties.projectId!.description).toBe('The id of one project. find_records lists them.');
    expect(lines.items.properties.vaultId!.description).toBeUndefined();
    expect(lines.items.properties.kind!.enum).toEqual(['goods', 'fee']);
    expect(lines.items.required).toEqual(['text', 'kind']);
    // The example's ids are placeholders, in a row too.
    expect(values.example).toEqual({ shop: 'bakery', lines: [{ text: 'bread', kind: 'goods' }] });
    for (const hidden of ['vault ', 'vaults', 'GET ', 'lost', 'One thing bought']) expect(JSON.stringify(values)).not.toContain(hidden);
    expect((await described('line')).create_record.takes_parts).toBeUndefined();
  });

  it('refuses a name no part has, with the row it is in, and nothing runs', async () => {
    expect(await create({ shop: 's', lines: [line, { ...line, colour: 'red' }] })).toEqual({ reason: 'unknown-value', detail: "lines.1: line has no value 'colour'", instead: 'use only these: text, kind, vaultId, projectId, boughtOn' });
    expect(ran).toEqual([]);
  });

  it('refuses a wrong or missing choice in a row, with its place and only the choices this client has', async () => {
    expect(await create({ shop: 's', lines: [line, line, { text: 'x', kind: 'lost' }] })).toEqual({ reason: 'no-such-choice', detail: `lines.2.kind: 'kind' of line can't be "lost"`, instead: 'use one of: goods, fee' });
    expect(await create({ shop: 's', lines: [line], marks: [{ text: 'x' }] })).toEqual({ reason: 'missing-choice', detail: "marks.0.kind: line needs 'kind'", instead: 'use one of: goods, fee' });
    expect(ran).toEqual([]);
  });

  it('refuses a day in a row that is written another way, at its place, and nothing runs (DATE-1)', async () => {
    for (const boughtOn of ['03/04/2027', '2027-02-30', '2027-03-12T00:00:00Z', 1]) {
      const answer = await create({ shop: 's', lines: [{ ...line, boughtOn: '2027-03-12' }, { ...line, boughtOn }] });
      expect([boughtOn, answer.reason, answer.issues]).toEqual([boughtOn, 'invalid-input', [expect.objectContaining({ path: 'lines.1.boughtOn', message: 'expected a day, as 2027-03-12' })]] as never);
    }
    expect(ran).toEqual([]);
    const { items } = (await described('receipt')).create_record.values.properties.lines!;
    expect(JSON.stringify(items.properties.boughtOn)).toContain('"format":"date"');
  });

  it('answers with one refusal, the first, in the order of the lists', async () => {
    expect((await create({ shop: 's', marks: [{ ...line, kind: 'lost' }], lines: [line, { ...line, colour: 'red' }] })).detail).toBe("lines.1: line has no value 'colour'");
    expect(ran).toEqual([]);
  });

  it("leaves a list that is no list, and a row that is no object, to the command's own refusal", async () => {
    for (const [lines, path] of [['bread', 'lines'], [{ kind: 'lost' }, 'lines'], [['bread'], 'lines.0'], [[null], 'lines.0']] as const) {
      const answer = await create({ shop: 's', lines });
      expect([answer.reason, answer.issues]).toEqual(['invalid-input', [expect.objectContaining({ path })]] as never);
    }
    expect(ran).toEqual([]);
    expect((await call('create_record', { entity: 'receipt', values: { shop: 's', lines: [line] } }, await connected(PARTS))).refused).toBe(false);
    expect(ran.map((r) => r.input)).toEqual([{ shop: 's', lines: [line] }]);
  });
});

describe('custom fields that people have added (FIELDS-2)', () => {
  const task = commandsOf('task');
  const recorded = (name: string, input: z.ZodType, result: (given: unknown) => unknown) =>
    defineCommand({
      name: `task ${name}`,
      summary: name,
      effect: 'read',
      input,
      run: (_apis: unknown, given: unknown) => {
        ran.push({ command: `task ${name}`, input: given, as: tryGetRequester()?.userId ?? undefined });
        return attempt(async () => result(given));
      },
    });
  const listed = { id: ID, key: 'due_date', label: 'Due', type: 'date' };
  const added = [listed, { id: ID, key: 'stage', type: 'option', options: [{ id: ID, key: 'won', label: 'Won' }] }];
  const page = () => buildPage([{ id: ID }], 1, resolveListQuery({}));
  const operations = {
    find_by_id: task.find,
    list: task.list,
    search: recorded('search', listQuerySchema({ fields: customFieldsFilterSchema.optional() }), page),
    custom_fields: recorded('custom-fields', z.object({}), () => added),
  };
  const app = { ...APP, entities: { ...APP.entities, task: { fields: FIELDS, includes: {}, operations, apis } } } as McpApp<unknown>;
  const ask = async (args: Record<string, unknown>) => call('find_records', { entity: 'task', ...args }, await connected(app));

  it('a page is sorted by one, whose key goes on as it was written', async () => {
    expect((await ask({ sort_by: 'fields.due_date', sort_order: 'asc' })).refused).toBe(false);
    expect(ran).toMatchObject([{ command: 'task list', input: { sort_by: 'fields.due_date', sort_order: 'asc' } }]);
  });

  it('a filter by one goes on under fields, and sorts by another at once', async () => {
    const fields = { due_date: '2027-03-12', tags: ['food', 'rent'], vip: true, budget: 7 };
    expect((await ask({ filters: { fields }, sort_by: 'fields.budget' })).refused).toBe(false);
    expect(ran).toMatchObject([{ command: 'task search', input: { fields, sort_by: 'fields.budget' } }]);
  });

  it('describe_entities says how to do both, and lists the filter', async () => {
    const { answer } = await call('describe_entities', { entity: 'task' }, await connected(app));
    // An option's id is left out: a record names an option by its key.
    expect(answer.custom_fields).toEqual([listed, { id: ID, key: 'stage', type: 'option', options: [{ key: 'won', label: 'Won' }] }]);
    expect(answer.custom_fields_note).toContain('filters: { fields: { <key>: value } }');
    expect(answer.custom_fields_note).toContain('sort_by: fields.<key>');
    expect(answer.custom_fields_note).toContain('at most 20 values in one search');
    expect((answer.tools as Record<string, { filters: object }>).find_records!.filters).toHaveProperty('fields.type', 'object');
  });

  it('sort_by says that records without it come last both ways', async () => {
    const find = (await (await connected(app)).listTools()).tools.find((t) => t.name === 'find_records')!;
    expect((find.inputSchema.properties!['sort_by'] as { description: string }).description).toContain('A custom field is fields.<key>: records without it come last in both.');
  });

  it('a name that is no field is still refused, and is told of custom fields; an entity without them is not', async () => {
    expect((await ask({ sort_by: 'due_date' })).answer).toEqual({
      reason: 'unknown-field',
      detail: "task has no field 'due_date'",
      instead: 'use only these: id, title, dueOn, opensAt, priority, createdAt, fields.<key>',
    });
    const { reason, instead } = await refusal('find_records', { entity: 'project', sort_by: 'fields.due_date' });
    expect(reason).toBe('unknown-field');
    expect(instead).not.toContain('fields.');
    expect((await refusal('find_records', { entity: 'project', filters: { fields: { due_date: 'x' } } })).reason).toBe('unknown-filter');
    expect(ran).toEqual([]);
  });
});

describe('a refusal says what to do instead, and nothing runs', () => {
  it('a direction with nothing to sort by, and an update of nothing', async () => {
    expect((await refusal('find_records', { entity: 'project', sort_order: 'asc' })).reason).toBe('sort-order-alone');
    expect(await refusal('update_record', { entity: 'project', id: ID, values: {} })).toEqual({ reason: 'nothing-to-change', detail: 'values is empty', instead: 'give the fields to change' });
  });

  it('an entity there is none of', async () => {
    for (const name of ['describe_entities', 'get_record', 'find_records', 'create_record', 'update_record', 'delete_record']) {
      expect(await refusal(name, { entity: 'secret' })).toEqual({ reason: 'unknown-entity', detail: "there is no entity 'secret'", instead: 'use one of: project, note, label, message' });
    }
    expect((await refusal('get_record', { entity: 'constructor', id: ID })).reason).toBe('unknown-entity');
  });

  it('an operation the entity does not have', async () => {
    expect(await refusal('delete_record', { entity: 'label', id: ID })).toEqual({
      reason: 'no-such-operation',
      detail: 'delete_record does not work on label',
      instead: 'label takes: get_record, find_records',
    });
  });

  it('a filter, a sort, an include or a value the entity does not have', async () => {
    expect(await refusal('find_records', { entity: 'project', filters: { statsu: 'open', priority: 'low' } })).toEqual({
      reason: 'unknown-filter',
      detail: "project has no filter 'statsu'",
      instead: 'use only these: priority, dueOn',
    });
    // The paging is not a filter, and neither is the search box.
    for (const name of ['pageSize', 'search', 'include', 'cursor']) expect((await refusal('find_records', { entity: 'project', filters: { [name]: '1' } })).reason).toBe('unknown-filter');
    expect((await refusal('find_records', { entity: 'project', sort_by: 'to_string' })).reason).toBe('unknown-field');
    expect(await refusal('find_records', { entity: 'project', include: ['notes.author'] })).toMatchObject({ reason: 'unknown-include', instead: 'use only these: notes' });
    // The read with custom fields includes nothing.
    expect(await refusal('get_record', { entity: 'note', id: ID, include: ['project'] })).toMatchObject({ reason: 'unknown-include', instead: 'use only these: none' });
    expect((await refusal('create_record', { entity: 'project', values: { title: 'a', colour: 'red' } })).detail).toBe("project has no value 'colour'");
    expect((await refusal('update_record', { entity: 'project', id: ID, values: { id: ID } })).detail).toBe("project has no value 'id'");
  });

  it('filters or words on an entity without a search, and words where only filters are taken', async () => {
    expect((await refusal('find_records', { entity: 'note', filters: { title: 'a' } })).detail).toBe('note takes no filters and no query');
    expect((await refusal('find_records', { entity: 'note', query: 'a' })).reason).toBe('no-search');
    expect((await refusal('find_records', { entity: 'label', query: 'a' })).instead).toBe('leave query out and use its filters: title');
  });

  it('an include beside a search', async () => {
    expect((await refusal('find_records', { entity: 'project', query: 'a', include: ['notes'] })).reason).toBe('include-with-search');
  });

  it('a page size over the limit, and a parameter the tool does not have', async () => {
    expect((await refusal('find_records', { entity: 'project', page_size: MAX_PAGE_SIZE + 1 })).issues).toMatchObject([{ path: 'page_size', code: 'too_big' }]);
    expect((await refusal('find_records', { entity: 'project', filter: { priority: 'low' } })).issues).toMatchObject([{ code: 'unrecognized_keys' }]);
    expect((await refusal('get_record', { id: ID })).issues).toMatchObject([{ path: 'entity' }]);
  });

  it("what the command refuses is the command's refusal, with the fields at fault", async () => {
    expect((await call('get_record', { entity: 'project', id: '22222222-2222-4222-8222-222222222222' })).answer).toMatchObject({ reason: 'not-found', instead: 'check the id; list to find the row' });
    expect((await call('create_record', { entity: 'project', values: { title: '' } })).answer).toMatchObject({ reason: 'invalid-input', issues: [{ path: 'title', code: 'too_small' }] });
  });

  it('a tool there is none of', async () => {
    await expect((await connected()).callTool({ name: 'drop_table', arguments: {} })).rejects.toThrow("There is no tool 'drop_table'");
  });
});

it('a crash says only that it failed, and that something may have changed only when it was a write', async () => {
  const { refused, answer } = await call('create_record', { entity: 'note', values: { title: 'a' } });
  expect([refused, answer.reason]).toEqual([true, 'failed']);
  expect(answer.instead).toContain('part of the change may have been made');
  const broken: McpApp<unknown> = { ...APP, entities: { note: { ...APP.entities.note!, operations: { find_by_id: defineCommand({ ...note.find, run: note.crash.run as never }) } } } };
  const read = await call('get_record', { entity: 'note', id: ID }, await connected(broken));
  expect([read.refused, read.answer.reason]).toEqual([true, 'failed']);
  expect(read.answer.instead).not.toContain('change');
  for (const said of [answer, read.answer]) expect(JSON.stringify(said)).not.toContain('hunter2');
});

describe('a hand-written command as a tool', () => {
  const withCommand = (input: z.ZodType): McpApp<unknown> => ({
    ...APP,
    handWritten: [{ tool: 'move', command: defineCommand({ name: 'project move', summary: 'Move one', effect: 'idempotent', input, run: async (_apis: unknown, given) => ({ ok: true as const, result: given }) }), apis }],
  });

  it('refuses a name its input does not have, however deep, naming the path', async () => {
    const client = await connected(
      withCommand(z.object({ to: z.object({ shelf: z.string() }), tags: z.array(z.object({ name: z.string() })).optional(), who: z.union([z.object({ id: z.string() }), z.object({ email: z.string() })]).optional(), notes: z.looseObject({}).optional() })),
    );
    const { answer } = await call('move', { to: { shelf: 'a', shlef: 'b' }, tags: [{ name: 'x' }, { name: 'y', colour: 'red' }], who: { email: 'a', phone: 'b' }, notes: { anything: 1 } }, client);
    expect(answer).toMatchObject({ reason: 'unknown-parameter', detail: "move takes no 'to.shlef', 'tags[1].colour', 'who.phone'" });
    expect((await call('move', { to: { shelf: 'a' }, who: { email: 'a' }, notes: { anything: 1 } }, client)).refused).toBe(false);
  });

  it('whose input is not one object stops the app, since a client would refuse every tool for it', () => {
    const union = withCommand(z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]));
    expect(() => mcpWayIn(union, {})).toThrow("the tool 'move' is the command 'project move', whose input is not one object");
  });
});

describe('a list of messages in one request', () => {
  const sent = (calls: number) => {
    const handler = servedWayIn(mcpWayIn(APP, {}), { path: '/mcp', requester: somebody, access });
    const one = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'delete_record', arguments: { entity: 'project', id: ID } } });
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-03-26' };
    return handler(new Request('http://app.test/mcp', { method: 'POST', headers, body: JSON.stringify(Array.from({ length: calls }, (_, i) => one(i + 1))) }));
  };

  it('of 20 runs whole; of 21 runs nothing, and says so', async () => {
    const whole = await sent(20);
    await whole.text();
    expect([whole.status, ran.length]).toEqual([200, 20]);
    ran.length = 0;
    const over = await sent(21);
    expect([over.status, await over.json(), ran]).toEqual([
      400,
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'One request holds at most 20 messages, and this one has 21. Send them in several requests.' } },
      [],
    ]);
  });
});

/** A stop has nothing of MCP's to end (HONO-2): there is no session, and no answer stays open. */
describe('a request held open', () => {
  it('is none: no stream to read, and a subscription ends as soon as it is acknowledged', async () => {
    const handler = servedWayIn(mcpWayIn(APP, {}), { path: '/mcp', requester: somebody, access });
    const asked = (init: RequestInit) => handler(new Request('http://app.test/mcp', init));
    expect((await asked({ method: 'GET', headers: { accept: 'text/event-stream' } })).status).toBe(405);
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const listening = await asked({
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params: { _meta: meta, notifications: { toolsListChanged: true, resourcesListChanged: true } } }),
    });
    const said = await Promise.race([listening.text(), Bun.sleep(2000).then(() => 'still open')]);
    expect(said).toContain('"resultType":"complete"');
  });
});

describe('who is asking', () => {
  it('runs each request as the one who sent it, at once', async () => {
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const client = await connected(APP, { who: `u${i % 2}`, requester: signedIn });
        await call('update_record', { entity: 'project', id: ID, values: { title: `u${i % 2}` } }, client);
      }),
    );
    expect(ran.length).toBe(20);
    for (const { input, as } of ran) expect(as).toBe((input as { title: string }).title);
  });

  it("is looked up as the app itself, whoever's context the request started in", async () => {
    const as = new Set<unknown>();
    const port: RequesterPort = { resolve: async () => (as.add(isTheAppItself(requireRequester())), { requester: { userId: 'ada' } }) };
    await withRequester({ userId: 'somebody' }, async () => call('delete_record', { entity: 'project', id: ID }, await connected(APP, { requester: port })));
    expect([...as]).toEqual([true]);
    expect(ran.map((r) => r.as)).toEqual(['ada']);
  });

  it("is never whoever's context the request started in: its own requester, or a refusal", async () => {
    const inside = <T>(fn: () => Promise<T>) => withRequester({ userId: 'somebody' }, fn);
    await inside(async () => call('delete_record', { entity: 'project', id: ID }, await connected(APP, { who: 'ada', requester: signedIn })));
    expect(ran.map((r) => r.as)).toEqual(['ada']);
    await expect(inside(() => connected(APP, { requester: signedIn }))).rejects.toThrow('nobody is signed in');
    expect(ran).toHaveLength(1);
  });

  it('reads the workspace from the path it was reached by, where that is where a request names one', async () => {
    const byPath: RequesterPort = { resolve: async ({ path: at }) => ({ requester: { userId: at } as never }) };
    const handler = servedWayIn(mcpWayIn(APP, {}), { path: '/mcp', prefix: '/w/:workspaceId', requester: byPath, access });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://app.test/w/north/mcp'), { fetch: (url, init) => handler(new Request(url, init)) }));
    await call('delete_record', { entity: 'project', id: ID }, client);
    expect(ran.map((r) => r.as)).toEqual(['/w/north/mcp']);
  });

  const namesNobody: RequesterPort = { resolve: async () => ({ requester: { tenantId: 't' } }) };
  const NOBODY = 'nobody is signed in, and this needs somebody who is: sign in, then try again';
  it.each([
    ['its port refuses', signedIn, 'nobody is signed in: sign in'],
    ['the app has no port', null, NOBODY],
    ['its port names nobody', namesNobody, NOBODY],
  ] as const)('answers a refused request as REST does, before any tool is listed or run: %s', async (_why, port, message) => {
    const handler = servedWayIn(mcpWayIn(APP, {}), { path: '/mcp', requester: port, access });
    for (const method of ['tools/list', 'tools/call', 'initialize']) {
      const answer = await handler(
        new Request('http://app.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) }),
      );
      expect([method, answer.status, await answer.json()]).toEqual([method, 401, { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message }]);
    }
    expect(ran).toEqual([]);
  });

  it('a port that crashes is a crash, never a request run as nobody', async () => {
    const crashes: RequesterPort = { resolve: async () => { throw new Error('down'); } };
    const answer = await servedWayIn(mcpWayIn(APP, {}), { path: '/mcp', requester: crashes, access })(new Request('http://app.test/mcp', { method: 'POST', body: '{}' }));
    expect([answer.status, await answer.json()]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
  });
});

describe("a key '__proto__', which Zod drops from a record", () => {
  // `JSON.parse` makes it a key like any other; in a literal it sets the prototype.
  const proto = (json: string) => JSON.parse(json) as Record<string, unknown>;

  it('is refused by name in filters, in a range of one, and in values, and nothing runs', async () => {
    const client = await connected(STOCK);
    const said = async (name: string, args: Record<string, unknown>) => {
      const { refused, answer } = await call(name, { entity: 'stock', ...args }, client);
      return [refused, answer.issues];
    };
    const issue = (path: string, message: string) => [true, [expect.objectContaining({ path, message })]] as never;
    expect(await said('find_records', { filters: proto('{"__proto__":1}') })).toEqual(issue('filters.__proto__', "There is no filter '__proto__'."));
    expect(await said('find_records', { filters: proto('{"size":{"__proto__":1}}') })).toEqual(issue('size', "A range has no '__proto__': it takes from, to, over and under."));
    expect(await said('create_record', { values: proto('{"__proto__":1}') })).toEqual(issue('values.__proto__', "There is no field '__proto__'."));
    const update = await call('update_record', { entity: 'project', id: ID, values: proto('{"__proto__":1}') }, await connected());
    expect([update.refused, update.answer.issues]).toEqual(issue('values.__proto__', "There is no field '__proto__'."));
    expect(ran).toEqual([]);
  });
});
