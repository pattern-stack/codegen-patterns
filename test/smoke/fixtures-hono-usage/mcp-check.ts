/**
 * The MCP server (MCP-1), as an AI client sees it: MCP's own client over a real port and Postgres, beside the same rows
 * over REST. Copied into the smoke project's `src/`; the compile half type-checks it, `--postgres <url>` runs it.
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { composeApp } from './compose';
import { createApp } from './generated/http';
import { ROLE_GRANTS } from './generated/permissions';
import { systemActor } from './shared/base-classes/tenant-context';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`mcp-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);

/** Custom fields in the order of their keys: the order in an answer is no promise. */
const byKey = (fields: unknown) => Object.fromEntries(Object.entries(fields as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));

type Row = Record<string, unknown> & { id: string };
interface Answer {
  readonly record: Row;
  readonly records: readonly Row[];
  readonly total: number;
  readonly next_page: number | null;
  readonly result: unknown;
  readonly entities: readonly { entity: string; about?: string; tools: string[] }[];
  readonly fields: readonly { name: string; type: string; about?: string; points_at?: string; one_of?: string[] }[];
  readonly tools: Record<string, { filters: object; query_field?: string; returns: unknown; values: { properties: Record<string, unknown>; required: string[] } }>;
  readonly reason: string;
  readonly detail: string;
  readonly instead: string;
  readonly issues: readonly { path: string; code?: string; message: string }[];
}

interface Related {
  readonly name: string;
  readonly entity: string;
  readonly fields: readonly string[] | 'all';
  readonly may_be_empty?: true;
  readonly list?: true;
  readonly comes_with?: readonly Related[];
}
interface Described {
  readonly fields: readonly { name: string }[];
  readonly custom_fields?: unknown;
  readonly tools: Record<'find_records' | 'get_record', { returns?: readonly string[] | string; comes_with?: readonly Related[] }>;
}

/**
 * What `describe_entities` says a record has is what one has: for every entity, the keys of each real record from
 * `find_records` and `get_record` are its fields and the names in `comes_with`, and each related object's keys are its
 * fields there, and its id is a record of the entity it is said to be. A record has `fields` exactly where custom fields are described. Every entry must have been seen with a record in it, so
 * none passes on an empty list or a null.
 */
async function relatedRecords(call: (name: string, args: Record<string, unknown>) => Promise<Answer>, exposed: readonly string[]): Promise<void> {
  const create = async (entity: string, values: Record<string, unknown>) => (await call('create_record', { entity, values })).record.id;
  const account = (await call('find_records', { entity: 'account', page_size: 1 })).records[0]!.id;
  const document = (await call('find_records', { entity: 'document', page_size: 1 })).records[0]!.id;
  const widget = await create('widget', { title: 'whole', size: 1, active: true });
  const section = await create('section', { heading: 'first', widgetId: widget, accountId: account });
  await create('section', { heading: 'second', widgetId: widget });
  await create('footnote', { words: 'see', sectionId: section, sourceId: document });
  await create('appendix', { label: 'extra', widgetId: widget });
  await create('page', { title: 'front' });
  const me = ((await call('get_me', {})).result as { id: string }).id;
  await create('purchase', { title: 'pens', paidById: me, approvedById: me });
  await create('note', { text: 'aside', draftId: await create('draft', { title: 'first words' }) });

  const described = new Map<string, Described>();
  for (const entity of exposed) described.set(entity, (await call('describe_entities', { entity })) as unknown as Described);
  const names = (entity: string) => described.get(entity)!.fields.map((f) => f.name);
  // `custom_fields_note`: a record has them inside `fields`.
  const custom = (entity: string) => (described.get(entity)!.custom_fields === undefined ? [] : ['fields']);

  const declared = new Set<string>();
  const seen = new Set<string>();
  const ids = new Map<string, { at: string; entity: string; id: unknown }>();
  const named = (at: string, related: readonly Related[]) => {
    for (const r of related) {
      declared.add(`${at}.${r.name}`);
      named(`${at}.${r.name}`, r.comes_with ?? []);
    }
  };
  const check = (at: string, record: Record<string, unknown>, fields: readonly string[], related: readonly Related[]) => {
    same(Object.keys(record).sort(), [...fields, ...related.map((r) => r.name)].sort(), `the keys of ${at}`);
    for (const r of related) {
      const value = record[r.name];
      if (r.list) assert(Array.isArray(value), `${at}.${r.name} is a list: ${JSON.stringify(value)}`);
      else assert(value !== null || r.may_be_empty, `${at}.${r.name} is empty, and is not said to be able to`);
      const inside = (r.list ? value : value === null ? [] : [value]) as Record<string, unknown>[];
      for (const one of inside) {
        seen.add(`${at}.${r.name}`);
        ids.set(`${r.entity} ${String(one['id'])}`, { at: `${at}.${r.name}`, entity: r.entity, id: one['id'] });
        check(`${at}.${r.name}`, one, r.fields === 'all' ? names(r.entity) : r.fields, r.comes_with ?? []);
      }
    }
  };
  for (const entity of exposed) {
    const { tools } = described.get(entity)!;
    const returns = Array.isArray(tools.find_records.returns) ? tools.find_records.returns : names(entity);
    const { records } = await call('find_records', { entity, page_size: 100 });
    assert(records.length > 0, `there is a ${entity} to look at`);
    named(`${entity} found`, tools.find_records.comes_with ?? []);
    named(`${entity} got`, tools.get_record.comes_with ?? []);
    for (const found of records) {
      check(`${entity} found`, found, [...returns, ...custom(entity)], tools.find_records.comes_with ?? []);
      check(`${entity} got`, (await call('get_record', { entity, id: found.id })).record, [...names(entity), ...custom(entity)], tools.get_record.comes_with ?? []);
    }
  }
  same([...declared].filter((at) => !seen.has(at)), [], 'every related record that is named was seen');
  // `call` fails on a refusal, which is what an id of another entity gets.
  // Not a person's: `user` has no way in, so a `paidBy` is read where it comes and nowhere else.
  for (const { at, entity, id } of [...ids.values()].filter((r) => r.entity !== 'user')) same((await call('get_record', { entity, id })).record.id, id, `${at} is a ${entity}`);
  for (const at of ['contact found.account', 'widget got.sections', 'widget got.sections.account', 'widget got.sections.footnotes.source', 'widget got.appendixes', 'footnote found.section']) {
    assert(declared.has(at), `${at} is named`);
  }
}

export async function mcpCheck(url: string): Promise<void> {
  // A member who may write customers and not read them (FIELDS-2), so that one caller is refused the list of fields. Ada
  // and Ben are owners, whose grants are their own.
  delete (ROLE_GRANTS.member as Record<string, unknown>)['customer.read'];
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const server = await new Promise<ServerType>((resolve) => {
    const s: ServerType = serve({ fetch: createApp(app, { listenOn: '127.0.0.1', openApi: { enabled: true } }).fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s));
  });
  const clients: Client[] = [];
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headersOf = (who?: string, workspace?: string): Record<string, string> => ({
      ...(who === undefined ? {} : { 'X-Smoke-Principal': who }),
      ...(workspace === undefined ? {} : { 'X-Workspace': workspace }),
    });
    const as = async (who?: string, workspace?: string) => {
      const client = new Client({ name: 'mcp-check', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: headersOf(who, workspace) } }));
      clients.push(client);
      const ask = async (name: string, args: Record<string, unknown>) => {
        const answer = await client.callTool({ name, arguments: args });
        return { refused: answer.isError === true, said: answer.structuredContent as unknown as Answer };
      };
      return {
        tools: async () => (await client.listTools()).tools,
        call: async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
          const { refused, said } = await ask(name, args);
          assert(!refused, `${name} ${JSON.stringify(args)} should answer: ${JSON.stringify(said)}`);
          return said;
        },
        refused: async (reason: string, name: string, args: Record<string, unknown>): Promise<Answer> => {
          const { refused, said } = await ask(name, args);
          assert(refused && said.reason === reason, `${name} ${JSON.stringify(args)} should be refused as ${reason}: ${JSON.stringify(said)}`);
          assert(said.detail !== '' && said.instead !== '', `${name} says why and what to do instead: ${JSON.stringify(said)}`);
          return said;
        },
      };
    };
    const rest = async (path: string, who: string, workspace?: string) => (await (await fetch(`${base}${path}`, { headers: headersOf(who, workspace) })).json()) as unknown;

    const users = app.module('identity').user.useCases;
    const asTheApp = <T>(fn: () => Promise<T>) => app.system('access').runAs(systemActor(null), fn);
    const person = async (name: string) => (await asTheApp(() => users.create.execute({ email: `${name}@mcp.test`, displayName: name }))).id;
    const [ada, ben] = [await person('ada'), await person('ben')];
    const nothing = '00000000-0000-4000-8000-000000000000';

    // The workspace operations are tools of their own; the ones that change who is a member are not offered.
    const newcomer = await as(ada);
    const tools = await newcomer.tools();
    same(
      tools.map((t) => t.name),
      ['describe_entities', 'get_record', 'find_records', 'create_record', 'update_record', 'delete_record', 'create_workspace', 'list_my_workspaces', 'list_members', 'get_me'],
      'the tools',
    );
    same(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name), ['update_record', 'delete_record'], 'the tools that destroy');
    same(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name), ['describe_entities', 'get_record', 'find_records', 'list_my_workspaces', 'list_members', 'get_me'], 'the tools that only read');
    const workspace = async (who: string, slug: string) =>
      ((await (await as(who)).call('create_workspace', { name: slug, slug })).result as { workspace: { id: string } }).workspace.id;
    const north = await workspace(ada, 'mcp-north');
    const south = await workspace(ben, 'mcp-south');
    same(((await newcomer.call('list_my_workspaces')).result as { workspace: { id: string } }[]).map((m) => m.workspace.id), [north], "Ada's workspaces");

    // Who is in a workspace, and who you are (ID-1): the two tools take nothing, and hold no email but your own.
    const members = (await (await as(ada, north)).call('list_members')).result;
    same(members, [{ user: { id: ada, displayName: 'ada' }, role: 'owner' }], "north's members");
    same((await newcomer.call('get_me')).result, { id: ada, displayName: 'ada', email: 'ada@mcp.test' }, 'who you are');
    await newcomer.refused('unknown-parameter', 'get_me', { id: ben });
    await (await as(ada, north)).refused('unknown-parameter', 'list_members', { workspaceId: south });
    await newcomer.refused('bad-request', 'list_members', {});

    // What there is: an entity with REST alone, and identity's own (no way in), are nowhere, in the enum or the words.
    const asAda = await as(ada, north);
    const asBen = await as(ben, south);
    const exposed = ['account', 'appendix', 'contact', 'customer', 'document', 'draft', 'field_definition', 'field_option', 'footnote', 'memo', 'note', 'page', 'project', 'purchase', 'section', 'widget'];
    same((await asAda.call('describe_entities')).entities.map((e) => e.entity).sort(), exposed, 'the entities');
    for (const tool of tools.slice(0, 6)) {
      same([...((tool.inputSchema.properties?.['entity'] as { enum: string[] }).enum)].sort(), exposed, `${tool.name}'s entities`);
    }
    const everything = JSON.stringify([tools.slice(0, 6), await asAda.call('describe_entities'), ...(await Promise.all(exposed.map((entity) => asAda.call('describe_entities', { entity }))))]);
    // A row's person is the one mention of `user`, which has no way in (PEOPLE-1): the reference a purchase comes with.
    const payers = ['paidBy', 'approvedBy'].map((name) => ({ name, entity: 'user', fields: ['id', 'displayName'], may_be_empty: true }));
    const purchase = (await asAda.call('describe_entities', { entity: 'purchase' })) as unknown as { tools: { get_record: { comes_with: unknown } } };
    same(purchase.tools.get_record.comes_with, payers, 'what a purchase comes with');
    const elsewhere = everything.replace(/\\?"entity\\?":\\?"user\\?"(?=,\\?"fields\\?":\[\\?"id\\?",\\?"displayName)/g, '');
    for (const hidden of ['ledger', 'membership', 'workspace"', 'user"', 'vault ', 'vaults', '"vault"', 'receipt', 'letter', 'GET /']) assert(!elsewhere.includes(hidden), `${hidden} is in none of it`);
    for (const entity of ['ledger', 'user', 'workspace', 'membership', 'vault', 'receipt', 'letter']) {
      await asAda.refused('unknown-entity', 'describe_entities', { entity });
      await asAda.refused('unknown-entity', 'find_records', { entity });
    }

    // What an entity and a field mean, where the YAML says.
    const told = (await asAda.call('describe_entities')).entities.filter((e) => e.about !== undefined);
    // `widget`'s would end a string, a template or a comment if it were printed carelessly: it arrives as it was written, on one line.
    const hostile = { widget: `It's a "thing", \`\${1}\` of <%= 1 %> */ kinds, ended by \\`, title: `Not '\${1}' /* nor \`\\\` */ but <% throw 1 %> its name: "\\` };
    same(told.filter((e) => ['draft', 'widget'].includes(e.entity)).map((e) => [e.entity, e.about]), [['draft', 'Something one person is still writing. Nobody else sees it.'], ['widget', hostile.widget]], 'what an entity is');
    same((await asAda.call('describe_entities', { entity: 'widget' })).fields.find((f) => f.name === 'title')?.about, hostile.title, 'what a field means, whatever is in it');
    const docs = (await rest('/docs-json', ada)) as { components: { schemas: Record<string, { description?: string; properties?: { title?: { description?: string } } }> } };
    for (const body of ['CreateWidgetDto', 'UpdateWidgetDto', 'WidgetOutputDto']) {
      const { description, properties } = docs.components.schemas[body]!;
      same([description, properties?.title?.description], [hostile.widget, hostile.title], `the same words in the OpenAPI document's ${body}`);
    }
    same((await asAda.call('describe_entities', { entity: 'draft' })).fields.find((f) => f.name === 'dueOn')?.about, 'The day it should be finished.', 'what a field means');

    // What the description says is what a call takes.
    const about = await asAda.call('describe_entities', { entity: 'account' });
    same([Object.keys(about.tools['find_records']!.filters), about.tools['find_records']!.query_field], [['status'], 'name'], "an account's filters, and where its text is looked for");
    same(about.tools['create_record']!.values.required, ['name', 'status'], 'what an account needs');
    same((await asAda.call('describe_entities', { entity: 'contact' })).fields.find((f) => f.name === 'accountId')?.points_at, 'account', 'whose id it is');
    assert(JSON.stringify((await asAda.call('describe_entities', { entity: 'draft' })).tools['create_record']!.values.properties['dueOn']).includes('"date"'), 'a day is described as one');

    // Every operation, and the row it left is the one REST reads.
    const account = (await asAda.call('create_record', { entity: 'account', values: { name: 'acme', status: 'active' } })).record;
    const contact = (await asAda.call('create_record', { entity: 'contact', values: { email: 'one@acme.test', accountId: account.id } })).record;
    same((await asAda.call('get_record', { entity: 'contact', id: contact.id })).record, await rest(`/contacts/${contact.id}`, ada, north), 'get_record, beside REST');
    same((await asAda.call('update_record', { entity: 'account', id: account.id, values: { status: 'inactive' } })).record['status'], 'inactive', 'update_record');
    for (let i = 0; i < 24; i++) await asAda.call('create_record', { entity: 'account', values: { name: `filler ${i}`, status: 'active' } });
    const found = await asAda.call('find_records', { entity: 'account', filters: { status: 'inactive' } });
    same([found.total, found.next_page, found.records.map((r) => r.id)], [1, null, [account.id]], 'a filter');
    same((await asAda.call('find_records', { entity: 'account', query: 'acm' })).records.map((r) => r['name']), ['acme'], 'words');
    const first = await asAda.call('find_records', { entity: 'account', sort_by: 'name', sort_order: 'asc' });
    const second = await asAda.call('find_records', { entity: 'account', sort_by: 'name', sort_order: 'asc', page: first.next_page! });
    same([first.total, first.records.length, first.next_page, second.records.length, second.next_page], [25, 20, 2, 5, null], 'two pages');
    same(new Set([...first.records, ...second.records].map((r) => r.id)).size, 25, 'no row twice');
    same(first.records[0]!['name'], 'acme', 'sorted by name');

    // Each refusal: what the tool itself does not take, then what the command refuses. Nothing ran.
    assert((await asAda.refused('unknown-filter', 'find_records', { entity: 'account', filters: { statsu: 'active' } })).instead.includes('status'), 'the filters there are');
    await asAda.refused('unknown-field', 'find_records', { entity: 'account', sort_by: 'nmae' });
    await asAda.refused('unknown-include', 'find_records', { entity: 'account', include: ['contacts'] });
    await asAda.refused('include-with-search', 'find_records', { entity: 'account', query: 'acme', include: ['contacts'] });
    await asAda.refused('no-search', 'find_records', { entity: 'contact', filters: { email: 'one@acme.test' } });
    await asAda.refused('unknown-value', 'create_record', { entity: 'account', values: { name: 'b', status: 'active', colour: 'red' } });
    same((await asAda.refused('invalid-input', 'find_records', { entity: 'account', page_size: 201 })).issues[0]?.path, 'page_size', 'a page size over the limit');
    same((await asAda.refused('invalid-input', 'create_record', { entity: 'account', values: { status: 'active' } })).issues[0]?.path, 'name', 'a value left out');
    await asAda.refused('not-found', 'get_record', { entity: 'account', id: nothing });
    await asAda.refused('not-found', 'update_record', { entity: 'account', id: nothing, values: { name: 'x' } });
    await asAda.refused('foreign-key-violation', 'create_record', { entity: 'contact', values: { email: 'x', accountId: nothing } });
    await asAda.refused('still-referenced', 'delete_record', { entity: 'account', id: account.id });
    const homeless = await newcomer.refused('bad-request', 'find_records', { entity: 'project' });
    assert(homeless.instead!.includes("send the workspace's id in the X-Workspace header"), `a client is told where the workspace goes: ${JSON.stringify(homeless)}`);
    same((await asAda.call('find_records', { entity: 'account' })).total, 25, 'what was refused changed nothing');

    // A filter whose value counts as false is a filter. One of the wrong kind is refused, never read as something else.
    const widget = async (title: string, size: number, active: boolean, more: Record<string, unknown> = {}) =>
      (await asAda.call('create_record', { entity: 'widget', values: { title, size, active, ...more } })).record;
    const [none, some] = [await widget('none', 0, false), await widget('some', 3, true, { openedAt: '2027-03-12T09:30:00Z', madeOn: '2027-03-12', price: '10.50' })];
    const titles = async (filters: Record<string, unknown>) => (await asAda.call('find_records', { entity: 'widget', filters, sort_by: 'title' })).records.map((r) => r['title']);
    same([await titles({ size: 0 }), await titles({ active: false }), await titles({ size: 3, active: true }), await titles({ size: 0, active: true }), await titles({ active: 'false' })], [['none'], ['none'], ['some'], [], ['none']], 'filters whose value counts as false');
    same([await titles({ openedAt: '2027-03-12T11:30:00+02:00' }), await titles({ madeOn: '2027-03-12' }), await titles({ price: '10.5' }), await titles({ madeOn: '2027-03-11' })], [['some'], ['some'], ['some'], []], 'a moment, a day and a decimal');
    for (const filters of [{ madeOn: 'tomorrow' }, { openedAt: '12:30' }, { price: 'cheap' }, { size: 5.5 }, { size: 99999999999 }, { active: 'no' }]) {
      const { issues } = await asAda.refused('invalid-input', 'find_records', { entity: 'widget', filters });
      same(issues.map((i) => i.path), Object.keys(filters), 'which filter it was');
    }
    for (const filters of [{ size: null }, { size: '' }, { active: null }, { title: '' }, { title: null }]) await asAda.refused('empty-filter', 'find_records', { entity: 'widget', filters });
    await asAda.refused('sort-order-alone', 'find_records', { entity: 'widget', sort_order: 'asc' });
    await asAda.refused('nothing-to-change', 'update_record', { entity: 'widget', id: some.id, values: {} });

    // A date in a write is written as one, never guessed at: the body's schema refuses it, by the field. A time on a wall
    // is called one, and takes no offset (DATE-1).
    same((await asAda.call('describe_entities', { entity: 'widget' })).fields.find((f) => f.name === 'ringsAt')?.type, 'datetime_without_zone', 'what a time on a wall is called');
    for (const more of [{ madeOn: '03/04/2027' }, { madeOn: '2027-03-12T00:00:00Z' }, { openedAt: '2027-03-12' }, { ringsAt: '2027-03-12T09:30:00+01:00' }]) {
      for (const [tool, args] of [
        ['create_record', { entity: 'widget', values: { title: 'x', size: 1, active: true, ...more } }],
        ['update_record', { entity: 'widget', id: some.id, values: more }],
      ] as const) {
        const { issues } = await asAda.refused('invalid-input', tool, args);
        same(issues.map((i) => i.path), Object.keys(more), 'which field it was');
      }
    }

    // A number is a number (NUM-1): what a decimal or an integer can't hold is refused by the field, and nothing is written.
    for (const more of [{ price: 'abc' }, { price: '1e400' }, { price: 'NaN' }, { price: 'Infinity' }, { price: '12,50' }, { price: '' }, { price: '0x10' }, { price: ['1'] }, { price: true }, { size: 1.5 }, { size: 3000000000 }, { size: '7' }, { size: null }]) {
      for (const [tool, args] of [
        ['create_record', { entity: 'widget', values: { title: 'x', size: 1, active: true, ...more } }],
        ['update_record', { entity: 'widget', id: some.id, values: more }],
      ] as const) {
        const { issues } = await asAda.refused('invalid-input', tool, args);
        same(issues.map((i) => i.path), Object.keys(more), `which field it was: ${JSON.stringify(more)}`);
      }
    }
    // What a client is told: the field and the words, the whole answer printed.
    for (const [entity, values, path, code, message] of [
      ['widget', { title: 'x', size: 1, active: true, price: 'abc' }, 'price', 'custom', 'expected a number, as 12.50'],
      ['widget', { title: 'x', size: 1, active: true, price: '1e400' }, 'price', 'custom', 'expected a number up to 1.7e308'],
      ['widget', { title: 'x', size: 3000000000, active: true }, 'size', 'too_big', 'expected a whole number from -2147483648 to 2147483647'],
      ['customer', { name: 'x', visits: -1 }, 'visits', 'too_small', 'Too small: expected number to be >=0'],
    ] as const) {
      const answer = await asAda.refused('invalid-input', 'create_record', { entity, values });
      console.log(`mcp-check: ${JSON.stringify(values)} was answered ${JSON.stringify(answer)}`);
      same(answer.issues, [{ path, code, message }], `what ${path} is told`);
    }
    same((await asAda.call('update_record', { entity: 'widget', id: some.id, values: { price: 1e-7 } })).record['price'], '0.0000001', 'a small number, which JSON writes with an exponent');
    // A NUL is found by Postgres, in a write and in a search.
    for (const [tool, args] of [
      ['create_record', { entity: 'widget', values: { title: 'a\u0000b', size: 1, active: true } }],
      ['find_records', { entity: 'widget', query: 'a\u0000' }],
    ] as const) {
      assert((await asAda.refused('bad-request', tool, args)).detail.includes('such as NUL'), `a NUL is named: ${tool}`);
    }

    // A page has fewer fields than a record, and the description says which.
    const page = await asAda.call('find_records', { entity: 'widget' });
    same((await asAda.call('describe_entities', { entity: 'widget' })).tools['find_records']!.returns, ['id', 'title'], 'what a page of widgets has, as described');
    same(Object.keys(page.records[0]!).sort(), ['id', 'title'], 'and as found');
    assert('size' in (await asAda.call('get_record', { entity: 'widget', id: none.id })).record, 'get_record has them all');

    // What refuses may be hidden: the refusal names no table and no constraint, and REST's body is as it was.
    const secret = await asAda.refused('foreign-key-violation', 'create_record', { entity: 'widget', values: { title: 'x', size: 1, active: true, vaultId: nothing } });
    same(secret.detail, 'vaultId names no record that exists.', 'a key to a hidden entity');
    await asTheApp(() => app.module('entities').receipt.useCases.create.execute({ title: 'kept', widgetId: some.id }));
    const held = await asAda.refused('still-referenced', 'delete_record', { entity: 'widget', id: some.id });
    assert(!/receipt|constraint|_fk/.test(JSON.stringify(held)), `what holds a record is not named: ${JSON.stringify(held)}`);
    const overRest = (await (await fetch(`${base}/widgets/${some.id}`, { method: 'DELETE', headers: headersOf(ada, north) })).json()) as { message: string };
    assert(overRest.message.startsWith('This row is still referenced from receipts (constraint '), `REST says what it said: ${overRest.message}`);

    // A base names the kinds this client has. A hidden one's rows are still the base's.
    const memo = (await asAda.call('create_record', { entity: 'memo', values: { title: 'plan', signedOn: '2027-03-12' } })).record;
    await asTheApp(() => app.module('entities').letter.useCases.create.execute({ address: 'far' }));
    same((await asAda.call('describe_entities', { entity: 'document' })).fields.find((f) => f.name === 'kind')?.one_of, ['memo', 'appendix'], "a base's kinds");
    same((await asAda.call('find_records', { entity: 'document' })).total, 2, "a base's rows");
    same((await asAda.call('find_records', { entity: 'memo', query: 'pla' })).records.map((r) => [r.id, r['signedOn']]), [[memo.id, '2027-03-12']], 'a kind, by its own words');
    const sorted = await asAda.refused('sort-with-search', 'find_records', { entity: 'memo', query: 'pla', sort_by: 'signedOn' });
    assert(!sorted.detail.includes('document'), `the base is not named: ${sorted.detail}`);

    // Two workspaces see only their own rows, asked for at the same time.
    const roof = (await asAda.call('create_record', { entity: 'project', values: { title: 'roof' } })).record;
    const garden = (await asBen.call('create_record', { entity: 'project', values: { title: 'garden' } })).record;
    await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const [who, own] = i % 2 === 0 ? [asAda, 'roof'] : [asBen, 'garden'];
        same((await who!.call('find_records', { entity: 'project' })).records.map((r) => r['title']), [own], `request ${i} of 40 at once`);
        same((await who!.call('find_records', { entity: 'project', query: 'r' })).records.map((r) => r['title']), [own], `search ${i} of 40 at once`);
      }),
    );
    await asAda.refused('not-found', 'get_record', { entity: 'project', id: garden.id });
    await asAda.refused('not-found', 'update_record', { entity: 'project', id: garden.id, values: { title: 'mine' } });
    await asAda.refused('not-found', 'delete_record', { entity: 'project', id: garden.id });
    same((await asBen.call('get_record', { entity: 'project', id: garden.id })).record['title'], 'garden', "the other workspace's project is still there");
    await anotherWorkspaceOverMcp(asAda, asBen, south, garden.id);

    // One person's rows, and a day is a day.
    const draft = (await asAda.call('create_record', { entity: 'draft', values: { title: 'mine', dueOn: '2027-03-12', opensAt: '2027-03-12T09:30:00.000Z' } })).record;
    same([draft['priority'], draft['dueOn'], draft['opensAt']], ['low', '2027-03-12', '2027-03-12T09:30:00.000Z'], 'a default, a day and a moment');
    same(draft['userId'], ada, 'whose it is comes from who is asking');
    await asAda.refused('unknown-value', 'create_record', { entity: 'draft', values: { title: 'x', userId: ben } });
    same((await asAda.call('find_records', { entity: 'draft' })).records.map((d) => [d.id, d['dueOn']]), [[draft.id, '2027-03-12']], 'a day, in a page');
    same((await asBen.call('find_records', { entity: 'draft' })).records, [], "Ben's drafts are not Ada's");

    // A create takes its parts (PART-4): the description says what a row takes, and the draft and its notes are saved together or not at all.
    const takes = (await asAda.call('describe_entities', { entity: 'draft' })).tools['create_record'] as unknown as {
      takes_parts: unknown;
      values: { properties: { notes: { description: string; items: { properties: object; required: string[] } } } };
    };
    same(takes.takes_parts, [{ name: 'notes', entity: 'note', at_most: 100 }], 'the lists a draft takes');
    const { description, items } = takes.values.properties.notes;
    same([description, Object.keys(items.properties).sort(), items.required], ['Its note records, saved with it: all or nothing, at most 100. describe_entities says what each field means.', ['code', 'readOn', 'text'], ['text']], 'and what a row of one takes');
    const saved = async () => [(await asAda.call('find_records', { entity: 'draft' })).total, (await asAda.call('find_records', { entity: 'note' })).total];
    const before = await saved();
    const { record: noted } = await asAda.call('create_record', { entity: 'draft', values: { title: 'with notes', notes: [{ text: 'one', code: 'a' }, { text: 'two', readOn: '2027-03-12' }] } });
    same((noted['notes'] as Row[]).map((n) => [n['text'], n['draftId'], n['readOn']]), [['one', noted.id, null], ['two', noted.id, '2027-03-12']], 'a draft and its notes, in the order sent');
    const after = await saved();
    same(after, [before[0]! + 1, before[1]! + 2], 'both notes were saved');
    // Refused by the database, by the schema and by the tool itself: each says which row.
    const twice = await asAda.refused('unique-violation', 'create_record', { entity: 'draft', values: { title: 'refused', notes: [{ text: 'one', code: 'a' }, { text: 'two', code: 'a' }] } });
    assert(JSON.stringify(twice).includes('notes.1'), `which note was taken already: ${JSON.stringify(twice)}`);
    same((await asAda.refused('invalid-input', 'create_record', { entity: 'draft', values: { title: 'refused', notes: [{ text: 'one' }, {}] } })).issues[0]?.path, 'notes.1.text', 'which note lacks its text');
    same((await asAda.refused('unknown-value', 'create_record', { entity: 'draft', values: { title: 'refused', notes: [{ text: 'one' }, { text: 'two', colour: 'red' }] } })).detail, "notes.1: note has no value 'colour'", 'which note has a name of its own');
    const misread = await asAda.refused('invalid-input', 'create_record', { entity: 'draft', values: { title: 'refused', notes: [{ text: 'one', readOn: '2027-04-03' }, { text: 'two', readOn: '03/04/2027' }] } });
    same(misread.issues.map((i) => [i.path, i.message]), [['notes.1.readOn', 'expected a day, as 2027-03-12']], "which note's day is not written as one");
    same(await saved(), after, 'a refused note leaves nothing');

    // Nobody signed in gets 401 and no row, whatever they ask; another's workspace is 403.
    const raw = async (method: string, params: object, headers: Record<string, string>) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return { status: res.status, body: await res.text() };
    };
    for (const entity of ['draft', 'project', 'account']) {
      const { status, body } = await raw('tools/call', { name: 'find_records', arguments: { entity } }, {});
      assert(status === 401 && !body.includes('mine') && !body.includes('roof') && !body.includes('acme'), `${entity}, with nobody signed in: ${status} ${body}`);
    }
    same((await raw('tools/list', {}, {})).status, 401, 'the tools, with nobody signed in');
    same((await raw('tools/call', { name: 'find_records', arguments: { entity: 'project' } }, headersOf(ben, north))).status, 403, "another's workspace");
    // Neither identity tool answers either: a client that is nobody, or not a member, can't connect, so these are raw.
    const othersList = await raw('tools/call', { name: 'list_members', arguments: {} }, headersOf(ben, north));
    assert(othersList.status === 403 && !othersList.body.includes(ada), `another's members: ${othersList.status} ${othersList.body}`);
    const nobodyMe = await raw('tools/call', { name: 'get_me', arguments: {} }, {});
    assert(nobodyMe.status === 401 && !nobodyMe.body.includes('@'), `who you are, with nobody signed in: ${nobodyMe.status} ${nobodyMe.body}`);
    await as().then(
      () => assert(false, 'a client that is nobody should not connect'),
      () => undefined,
    );

    // Custom fields (FIELDS-2): what there is to fill in, then filling it in.
    const define = async (key: string, type: string) =>
      (await asAda.call('create_record', { entity: 'field_definition', values: { entityType: 'customer', key, type, label: key.toUpperCase() } })).record.id;
    const budget = await define('budget', 'number');
    const stage = await define('stage', 'option');
    await asAda.call('create_record', { entity: 'field_option', values: { fieldId: stage, key: 'won', position: 1, label: 'WON' } });
    // Without a position: after the last one.
    same((await asAda.call('create_record', { entity: 'field_option', values: { fieldId: stage, key: 'lost', label: 'LOST' } })).record['position'], 2, 'an option left without a position');
    const options = [{ key: 'won', label: 'WON' }, { key: 'lost', label: 'LOST' }];
    interface WithFields {
      readonly custom_fields?: unknown;
      readonly custom_fields_note?: string;
      readonly custom_fields_not_shown?: string;
      readonly fields: readonly { name: string }[];
      readonly tools: object;
    }
    const customerAs = async (client: typeof asAda) => (await client.call('describe_entities', { entity: 'customer' })) as unknown as WithFields;
    const shown = await customerAs(asAda);
    same(
      shown.custom_fields,
      [{ id: budget, key: 'budget', label: 'BUDGET', type: 'number' }, { id: stage, key: 'stage', label: 'STAGE', type: 'option', options }],
      'the fields, with their types and options',
    );
    assert(shown.custom_fields_note?.includes('create_record') && shown.custom_fields_note.includes('at most 20 values') && shown.custom_fields_not_shown === undefined, `how to fill them in: ${JSON.stringify(shown)}`);
    same((await customerAs(asBen)).custom_fields, [], "Ben's workspace has none");
    assert(!('custom_fields' in (await asAda.call('describe_entities', { entity: 'account' }))), 'an entity without custom fields says nothing about them');

    const customer = (await asAda.call('create_record', { entity: 'customer', values: { name: 'acme', fields: { budget: '10', stage: 'won' } } })).record;
    same(byKey(customer['fields']), { budget: '10', stage: 'won' }, 'create_record with fields');
    same((await asAda.call('update_record', { entity: 'customer', id: customer.id, values: { fields: { stage: null, budget: 11 } } })).record['fields'], { budget: '11' }, 'update_record with fields');
    same((await asAda.call('get_record', { entity: 'customer', id: customer.id })).record, await rest(`/customers/${customer.id}`, ada, north), 'get_record, beside REST');
    same((await asAda.call('find_records', { entity: 'customer' })).records.map((r) => r['fields']), [{ budget: '11' }], 'find_records holds them');
    for (const [fields, paths] of [
      [{ colour: 'red' }, ['fields.colour']],
      [{ budget: 'much', stage: 'maybe' }, ['fields.budget', 'fields.stage']],
    ] as const) {
      for (const [name, args] of [
        ['create_record', { entity: 'customer', values: { name: 'x', fields } }],
        ['update_record', { entity: 'customer', id: customer.id, values: { fields } }],
      ] as const) {
        const { issues } = await asAda.refused('invalid-input', name, args);
        same(issues.map((i) => i.path).sort(), paths, `what ${name} names`);
      }
    }
    await asBen.refused('not-found', 'update_record', { entity: 'customer', id: customer.id, values: { fields: { budget: '1' } } });
    await asBen.refused('invalid-input', 'create_record', { entity: 'customer', values: { name: 'x', fields: { budget: '1' } } });
    same((await asAda.call('find_records', { entity: 'customer' })).records.map((r) => r['fields']), [{ budget: '11' }], 'nothing refused was written');

    // Filter and sort by them. Every type but a reference, which the scaffold test and the parity gate hold.
    const tags = await define('tags', 'options');
    for (const [key, position] of [['rent', 1], ['food', 2]] as const) {
      await asAda.call('create_record', { entity: 'field_option', values: { fieldId: tags, key, position, label: key.toUpperCase() } });
    }
    for (const [type, key] of [['text', 'note'], ['boolean', 'vip'], ['date', 'start_day'], ['moment', 'seen_at']] as const) await define(key, type);
    for (const [name, fields] of [
      ['two', { budget: '10', tags: ['food', 'rent'], note: 'alpha', vip: true, start_day: '2027-01-02', seen_at: '2027-01-01T10:00:00+02:00', stage: 'won' }],
      ['three', { tags: ['food'] }],
      ['four', { budget: '2', tags: ['rent'] }],
    ] as const) {
      await asAda.call('create_record', { entity: 'customer', values: { name, fields } });
    }
    const names = async (args: Record<string, unknown>) => {
      const page = await asAda.call('find_records', { entity: 'customer', ...args });
      return [page.records.map((r) => r['name']), page.total];
    };
    for (const [fields, expected] of [
      [{ budget: 10 }, ['two']],
      [{ tags: ['food'] }, ['three', 'two']],
      [{ tags: ['food', 'rent'] }, ['two']],
      [{ note: 'alpha' }, ['two']],
      [{ vip: true }, ['two']],
      [{ start_day: '2027-01-02' }, ['two']],
      [{ seen_at: '2027-01-01T08:00:00Z' }, ['two']],
      [{ stage: 'won' }, ['two']],
    ] as const) {
      same(await names({ filters: { fields } }), [expected, expected.length], `find_records by ${JSON.stringify(fields)}`);
    }
    same(await names({ filters: { name: 'three', fields: { tags: ['food'] } } }), [['three'], 1], 'a tag and a column');
    same(await names({ sort_by: 'fields.budget', sort_order: 'asc' }), [['four', 'two', 'acme', 'three'], 4], 'sorted by a number, the empty one last');
    same(await names({ sort_by: 'fields.budget', sort_order: 'desc' }), [['acme', 'two', 'four', 'three'], 4], 'the other way, the empty one still last');
    same(await names({ filters: { fields: { tags: ['rent'] } }, sort_by: 'fields.budget', sort_order: 'asc' }), [['four', 'two'], 2], 'a tag, sorted');
    same(await names({ sort_by: 'fields.budget', sort_order: 'asc', page_size: 2, page: 1 }), [['four', 'two'], 4], 'page 1');
    same(await names({ sort_by: 'fields.budget', sort_order: 'asc', page_size: 2, page: 2 }), [['acme', 'three'], 4], 'page 2');
    for (const [args, path] of [
      [{ filters: { fields: { budget: 'much' } } }, 'fields.budget'],
      [{ filters: { fields: { colour: 'red' } } }, 'fields.colour'],
      [{ filters: { fields: { tags: ['nobodys'] } } }, 'fields.tags'],
      [{ filters: { fields: JSON.parse('{"__proto__":"x"}') as object } }, 'fields.__proto__'],
      [{ filters: { fields: { tags: Array.from({ length: 21 }, () => 'food') } } }, 'fields'],
      [{ sort_by: 'fields.colour' }, 'sort_by'],
      [{ sort_by: 'fields.tags' }, 'sort_by'],
    ] as const) {
      const { issues } = await asAda.refused('invalid-input', 'find_records', { entity: 'customer', ...args });
      same(issues.map((i) => i.path), [path], `what find_records names for ${JSON.stringify(args)}`);
    }
    // Ranges (RANGE-1). By now: acme 11, two 10, three nothing, four 2.
    for (const [name, visits] of [['two', 2], ['three', 3], ['four', 4]] as const) {
      const id = (await asAda.call('find_records', { entity: 'customer', filters: { name } })).records[0]!.id;
      await asAda.call('update_record', { entity: 'customer', id, values: { visits } });
    }
    for (const [filters, expected] of [
      [{ fields: { budget: { over: 2 } } }, ['two', 'acme']],
      [{ fields: { budget: { from: '2', under: '11' } } }, ['four', 'two']],
      [{ visits: { from: 3 } }, ['four', 'three']],
      [{ visits: { over: 3 } }, ['four']],
      [{ visits: { to: '3' }, fields: { budget: { from: 1 } } }, ['two']],
    ] as const) {
      same(await names({ filters }), [expected, expected.length], `find_records by ${JSON.stringify(filters)}`);
    }
    for (const [filters, path] of [
      [{ visits: { from: 1, over: 2 } }, 'visits'],
      [{ visits: { over: 'x' } }, 'visits'],
      [{ visits: { eq: 1 } }, 'visits'],
      [{ fields: { budget: { eq: 1 } } }, 'fields.budget'],
    ] as const) {
      const { issues } = await asAda.refused('invalid-input', 'find_records', { entity: 'customer', filters });
      same(issues.map((i) => i.path), [path], `what find_records names for ${JSON.stringify(filters)}`);
    }
    await asAda.refused('empty-filter', 'find_records', { entity: 'customer', filters: { visits: { over: '' } } });
    const searched = (await asAda.call('describe_entities', { entity: 'customer' })) as unknown as { tools: { find_records: { filters: Record<string, { takes_range?: boolean }> } } };
    const askable = searched.tools.find_records.filters;
    same([askable['visits']?.takes_range, askable['name']?.takes_range], [true, undefined], 'which filters take a range');

    // Ben's workspace: Ada's key is nobody's key, and Ben's own record is all they find and count.
    await asBen.refused('invalid-input', 'find_records', { entity: 'customer', filters: { fields: { budget: '10' } } });
    await asBen.refused('invalid-input', 'find_records', { entity: 'customer', sort_by: 'fields.budget' });
    await asBen.call('create_record', { entity: 'field_definition', values: { entityType: 'customer', key: 'budget', type: 'number', label: 'B' } });
    await asBen.call('create_record', { entity: 'customer', values: { name: 'theirs', fields: { budget: '10' } } });
    const theirs = await asBen.call('find_records', { entity: 'customer', filters: { fields: { budget: '10' } } });
    same([theirs.records.map((r) => r['name']), theirs.total], [['theirs'], 1], 'Ben finds their own');
    same(await names({ filters: { fields: { budget: '10' } } }), [['two'], 1], "and Ada's search has none of Ben's");

    // Without a workspace, or without read, the entity is still described: the list is left out, and why is said.
    const cleo = await person('cleo');
    const added = await fetch(`${base}/memberships`, {
      method: 'POST',
      headers: { ...headersOf(ada, north), 'content-type': 'application/json' },
      body: JSON.stringify({ userId: cleo, role: 'member' }),
    });
    same(added.status, 201, 'Cleo is a member');
    const member = await as(cleo, north);
    for (const [who, client] of [['with no workspace', newcomer], ['a member without read', member]] as const) {
      const said = await customerAs(client);
      same(said.custom_fields, [], `${who}: no list`);
      assert(typeof said.custom_fields_not_shown === 'string' && said.custom_fields_not_shown !== '', `${who}: why: ${JSON.stringify(said)}`);
      assert(said.fields.length > 0 && said.tools !== undefined, `${who}: the entity is still described`);
      assert(!JSON.stringify(said).includes('BUDGET'), `${who}: no field's label is in it`);
      if (who === 'a member without read') {
        await client.refused('forbidden', 'find_records', { entity: 'customer', filters: { fields: { budget: '10' } } });
        await client.refused('forbidden', 'find_records', { entity: 'customer', sort_by: 'fields.budget' });
        await client.refused('forbidden', 'find_records', { entity: 'customer', filters: { visits: { over: 1 } } });
        await client.refused('forbidden', 'find_records', { entity: 'customer', filters: { fields: { budget: { over: 1 } } } });
      }
    }

    await relatedRecords(asAda.call, exposed);

    await asAda.call('delete_record', { entity: 'project', id: roof.id });
    await asAda.refused('not-found', 'get_record', { entity: 'project', id: roof.id });
    // A row names its payer (PEOPLE-1): a second member of Ada's own, in a workspace of its own.
    const dana = await person('dana');
    const shared = await workspace(ada, 'mcp-names');
    await app.system('requester').runAs({ principalId: ada, workspaceId: shared }, () => app.module('workspaces').service.addMember({ userId: dana, role: 'member' }));
    const asOwner = await as(ada, shared);
    const bought = (await asOwner.call('create_record', { entity: 'purchase', values: { title: 'milk', paidById: dana } })).record.id as string;
    const read = (await asOwner.call('get_record', { entity: 'purchase', id: bought })).record as unknown as { paidById: string; paidBy: unknown };
    same([read.paidById, read.paidBy], [dana, { id: dana, displayName: 'dana' }], "a row's payer");
  } finally {
    for (const client of clients) await client.close();
    await new Promise((resolve) => server.close(resolve));
    await app.stop();
  }
}

type AsMcp = {
  call: (name: string, args?: Record<string, unknown>) => Promise<Answer>;
  refused: (reason: string, name: string, args: Record<string, unknown>) => Promise<Answer>;
};

/** TEN-2: a search from north finds nothing of south's, and south's id among the values writes nothing there. */
async function anotherWorkspaceOverMcp(asAda: AsMcp, asBen: AsMcp, south: string, garden: string): Promise<void> {
  same((await asAda.call('find_records', { entity: 'project', query: 'garden' })).records, [], "a search in north finds nothing of south's");
  await asAda.refused('unknown-value', 'create_record', { entity: 'project', values: { title: 'lamp', workspaceId: south } });
  same((await asBen.call('find_records', { entity: 'project' })).records.map((r) => [r.id, r['title']]), [[garden, 'garden']], "south's rows are as they were");
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/mcp-check.ts <postgres url>');
  await mcpCheck(url);
  console.log('mcp-check: OK');
}
