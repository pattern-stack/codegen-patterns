/**
 * The tRPC router (TRPC-1), as a client sees it: tRPC's own client, typed by `AppRouter` alone, over a real port and
 * Postgres, beside the same calls over REST. Copied into the smoke project's `src/`; the compile half type-checks it (each
 * promise a real assignment, each error a real `@ts-expect-error`), `--postgres <url>` runs it.
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { createTRPCClient, httpBatchLink, httpLink, TRPCClientError } from '@trpc/client';
import { composeApp } from './compose';
import { createApp } from './generated/http';
import { ROLE_GRANTS } from './generated/permissions';
import { systemActor } from './shared/base-classes/tenant-context';
import type { AppRouter } from './generated/trpc';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`trpc-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);

/** Custom fields in the order of their keys: the order in an answer is no promise. */
const byKey = (fields: unknown) => Object.fromEntries(Object.entries(fields as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));

type Client = ReturnType<typeof createTRPCClient<AppRouter>>;

/** What a client is promised, held by `tsc` (never called). */
export async function types(trpc: Client): Promise<void> {
  // A field with a default may be left out; a result has it. A date is a string, going in and coming out.
  const draft = await trpc.drafts.create.mutate({ title: 'a', dueOn: '2027-03-12' });
  const written: { id: string; title: string; priority: 'low' | 'high'; dueOn: string | null; opensAt: string | null; createdAt: string } = draft;
  await trpc.drafts.create.mutate({ title: written.title, dueOn: '2027-03-13', priority: 'high' });
  // @ts-expect-error: a date is its text, so a `Date` is not one (DATE-1).
  await trpc.drafts.create.mutate({ title: 'a', dueOn: new Date(0) });
  const page = await trpc.accounts.list.query({ page: 1, sort_by: 'name' });
  const names: string[] = page.items.map((account) => account.name);
  // Every field of a list's input is optional, so there may be none at all.
  await trpc.accounts.list.query();
  await trpc.accounts.search.query({ search: names[0], status: 'active' });
  // A filter takes the value or the text a query string would carry.
  await trpc.drafts.search.query({ pinned: false, dueOn: '2027-03-12' });
  await trpc.drafts.search.query({ pinned: 'false' });
  const contact = await trpc.contacts.find.query({ id: draft.id });
  const accountId: string | undefined = contact.account?.id;
  await trpc.memberships.add.mutate({ userId: accountId ?? '', role: 'member' });

  // Custom fields go in and come back by key, and the list of them is a read.
  const customer = await trpc.customers.create.mutate({ name: 'a', fields: { budget: '1', tags: ['x'], vip: true, note: null } });
  // A decimal is sent as its text or a number, and comes back as text; an integer is a number (NUM-1).
  await trpc.customers.update.mutate({ id: customer.id, spend: '12.50', visits: 3 });
  await trpc.customers.update.mutate({ id: customer.id, spend: 12.5 });
  const spent: string | null = customer.spend;
  // @ts-expect-error: a decimal is no boolean.
  await trpc.customers.update.mutate({ id: customer.id, spend: true });
  // @ts-expect-error: an integer is no text.
  await trpc.customers.update.mutate({ id: customer.id, visits: '3' });
  // A field with no value isn't there, and the type says so.
  const held: Record<string, string | boolean | string[] | undefined> = customer.fields;
  await trpc.customers.update.mutate({ id: customer.id, fields: { budget: 2 } });
  const described: { key: string; type: string; options?: readonly { key: string }[] }[] = await trpc.customers.customFields.query();

  // A search filters and sorts by them, beside the columns its YAML names.
  const hits = await trpc.customers.search.query({ name: 'a', fields: { budget: '1', tags: ['x', 'y'], vip: true }, sort_by: 'fields.budget', sort_order: 'asc', page: 2, pageSize: 5 });
  const found: Record<string, string | boolean | string[] | undefined> | undefined = hits.items[0]?.fields;
  await trpc.customers.list.query({ sort_by: 'fields.budget' });
  // A filter whose type has an order takes a range too, a column's and a custom field's (RANGE-1).
  await trpc.customers.search.query({ visits: { over: 1, to: '9' }, fields: { budget: { over: 1 } } });
  await trpc.drafts.search.query({ dueOn: { from: '2027-03-01', to: '2027-03-31' }, createdAt: { over: '2027-03-01T00:00:00Z' } });
  // @ts-expect-error: a range has the four words alone.
  await trpc.customers.search.query({ fields: { budget: { amount: 1 } } });
  // @ts-expect-error: a range has the four words alone.
  await trpc.drafts.search.query({ dueOn: { eq: '2027-03-01' } });
  // @ts-expect-error: a day's end is a string, as the day is.
  await trpc.drafts.search.query({ dueOn: { from: 12 } });
  // @ts-expect-error: a type with no order takes no range.
  await trpc.drafts.search.query({ pinned: { over: true } });
  // @ts-expect-error: the filters are an object, by key.
  await trpc.customers.search.query({ fields: 'budget' });
  // @ts-expect-error: a list takes no filter.
  await trpc.customers.list.query({ fields: { budget: '1' } });
  // @ts-expect-error: a custom field's value is never an object.
  await trpc.customers.create.mutate({ name: 'a', fields: { budget: { amount: 1 } } });
  // @ts-expect-error: `fields` is an object, by key.
  await trpc.customers.update.mutate({ id: customer.id, fields: ['budget'] });
  // @ts-expect-error: `title` is required.
  await trpc.drafts.create.mutate({ priority: 'low' });
  // @ts-expect-error: whose row it is comes from who is asking, never from the caller.
  await trpc.drafts.create.mutate({ title: 'a', userId: written.id });
  // @ts-expect-error: a date is a string, not a number.
  await trpc.drafts.create.mutate({ title: 'a', dueOn: 12 });
  // @ts-expect-error: `urgent` is not one of the choices.
  await trpc.drafts.create.mutate({ title: 'a', priority: 'urgent' });
  // @ts-expect-error: a misspelt filter.
  await trpc.accounts.search.query({ statsu: 'active' });
  // @ts-expect-error: a day to filter by is a string, not a number.
  await trpc.drafts.search.query({ dueOn: 12 });
  // @ts-expect-error: a boolean, or its text, not a number.
  await trpc.drafts.search.query({ pinned: 0 });
  // @ts-expect-error: a date in a result is a string.
  const moment: Date = draft.createdAt;
  // @ts-expect-error: no such procedure.
  await trpc.accounts.archive.mutate({ id: String(moment) });
  // @ts-expect-error: a read is a query, not a mutation.
  await trpc.accounts.list.mutate({});
  // @ts-expect-error: `ledger` says `expose: [rest]`.
  await trpc.ledgers.list.query();
  // A row names its people by their reference shape, or null (PEOPLE-1).
  const purchase = await trpc.purchases.find.query({ id: draft.id });
  const payer: string | null | undefined = purchase.paidBy?.displayName;
  const payerId: string = purchase.paidById;
  // @ts-expect-error: the reference may be null, though the key is required.
  const always: string = purchase.paidBy.id;
  // @ts-expect-error: a person's reference has no email.
  const theirs = purchase.paidBy?.email;
  // Who is in the workspace and who you are (ID-1): their results are the generated shapes.
  const member = (await trpc.memberships.list.query())[0]!;
  const memberName: string | null = member.user.displayName;
  // @ts-expect-error: a member is their reference shape, which has no email.
  const theirEmail = member.user.email;
  const own = await trpc.users.me.query();
  const ownEmail: string = own.email;
  // @ts-expect-error: identity's own entities have no way in.
  await trpc.users.list.query();
}

type Rest = (method: string, path: string, options?: { who?: string; workspace?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>;
type Refused = (code: string, call: Promise<unknown>, answered: ReturnType<Rest>, what: string) => Promise<void>;

/** Custom fields (FIELDS-2): defined, written, read and refused over tRPC, beside REST. */
async function customFields(
  asAda: Client,
  asBen: Client,
  asCleo: Client,
  { ada, ben, cleo, north, south }: Record<'ada' | 'ben' | 'cleo' | 'north' | 'south', string>,
  rest: Rest,
  refused: Refused,
): Promise<void> {
  const nothing = '00000000-0000-4000-8000-000000000000';
  const define = async (key: string, type: 'number' | 'options' | 'project') =>
    (await asAda.fieldDefinitions.create.mutate({ entityType: 'customer', key, type, label: key })).id;
  await define('budget', 'number');
  const tags = await define('tags', 'options');
  await define('site', 'project');
  await asAda.fieldOptions.create.mutate({ fieldId: tags, key: 'food', position: 1, label: 'FOOD' });
  // Without a position: after the last one.
  same((await asAda.fieldOptions.create.mutate({ fieldId: tags, key: 'rent', label: 'RENT' })).position, 2, 'an option left without a position');
  const site = (await asAda.projects.create.mutate({ title: 'the site' })).id;
  const theirSite = (await asBen.projects.create.mutate({ title: 'their site' })).id;

  same(
    await asAda.customers.customFields.query(),
    (await rest('GET', '/customers/custom-fields', { who: ada, workspace: north })).body,
    'the fields there are, beside REST',
  );
  same(
    (await asAda.customers.customFields.query()).map((f) => [f.key, f.type, f.options?.map((o) => o.key)]),
    [['budget', 'number', undefined], ['site', 'project', undefined], ['tags', 'options', ['food', 'rent']]],
    'the fields there are',
  );
  same(await asBen.customers.customFields.query(), [], "Ben's workspace has none");

  const kept = { budget: '1200.50', site, tags: ['food', 'rent'] };
  const made = await asAda.customers.create.mutate({ name: 'acme', fields: { budget: '1200.50', site, tags: ['rent', 'food'] } });
  same(byKey(made.fields), kept, 'create with fields');
  same(byKey((await asAda.customers.find.query({ id: made.id })).fields), kept, 'find');
  same((await asAda.customers.list.query()).items.map((c) => byKey(c.fields)), [kept], 'list');
  same(await asAda.customers.find.query({ id: made.id }), (await rest('GET', `/customers/${made.id}`, { who: ada, workspace: north })).body, 'find, beside REST');
  const changed = await asAda.customers.update.mutate({ id: made.id, fields: { budget: 7, tags: [] } });
  same(byKey(changed.fields), { budget: '7', site }, 'update: one changed, one cleared, one left');
  same((await asAda.customers.update.mutate({ id: made.id, fields: {} })).updatedAt, changed.updatedAt, 'an update with no field changes nothing');

  type Fields = Parameters<Client['customers']['create']['mutate']>[0]['fields'];
  /** A create and an update with these fields: a 400 naming these keys, with the body REST sends. */
  const wrong = async (what: string, fields: Fields, keys: string[]): Promise<void> => {
    await refused('BAD_REQUEST', asAda.customers.create.mutate({ name: 'x', fields }), rest('POST', '/customers', { who: ada, workspace: north, body: { name: 'x', fields } }), `a create with ${what}`);
    await refused('BAD_REQUEST', asAda.customers.update.mutate({ id: made.id, fields }), rest('PATCH', `/customers/${made.id}`, { who: ada, workspace: north, body: { fields } }), `an update with ${what}`);
    const error = await asAda.customers.update.mutate({ id: made.id, fields }).then(
      () => null,
      (err: TRPCClientError<AppRouter>) => err.data?.refusal?.body as { issues?: { path: string }[] } | undefined,
    );
    same(error?.issues?.map((i) => i.path).sort(), keys.map((key) => `fields.${key}`).sort(), `what ${what} names`);
  };
  await wrong('a key nobody defined', { colour: 'red' }, ['colour']);
  await wrong('two wrong values', { budget: 'x', tags: ['nobodys'] }, ['budget', 'tags']);
  await wrong("another workspace's row", { site: theirSite }, ['site']);
  await wrong('a row that is not there', { site: nothing }, ['site']);
  await refused(
    'BAD_REQUEST',
    asBen.customers.create.mutate({ name: 'x', fields: { budget: '1' } }),
    rest('POST', '/customers', { who: ben, workspace: south, body: { name: 'x', fields: { budget: '1' } } }),
    "Ben names Ada's key",
  );
  await refused('NOT_FOUND', asBen.customers.update.mutate({ id: made.id, fields: { budget: '1' } }), rest('PATCH', `/customers/${made.id}`, { who: ben, workspace: south, body: { fields: { budget: '1' } } }), "Ben writes Ada's record");
  same(byKey((await asAda.customers.find.query({ id: made.id })).fields), { budget: '7', site }, 'nothing refused was written');
  same((await asAda.customers.list.query()).items.length, 1, 'nothing refused was created');

  // Filter and sort. Newest first, unless a sort says otherwise.
  for (const [name, fields] of [['two', { budget: '10', tags: ['food', 'rent'] }], ['three', { tags: ['food'] }], ['four', { budget: '2', tags: ['rent'] }]] as const) {
    await asAda.customers.create.mutate({ name, fields: { ...fields, tags: [...fields.tags] } });
  }
  type Search = Parameters<Client['customers']['search']['query']>[0];
  const restSearch = (query: string, who = ada, workspace = north, path = '/customers/search') => rest('GET', `${path}?${query}`, { who, workspace });
  const names = async (what: string, input: Search, query: string, expected: string[], total = expected.length): Promise<void> => {
    const got = await asAda.customers.search.query(input);
    same([got.items.map((c) => c.name), got.total], [expected, total], what);
    // By key: the order of the keys in `fields` is no promise.
    const read = (page: unknown) => {
      const { items, ...rest } = page as { items: { fields: unknown }[] };
      return { ...rest, items: items.map((item) => ({ ...item, fields: byKey(item.fields) })) };
    };
    same(read(got), read((await restSearch(query)).body), `${what}, beside REST`);
  };
  await names('a number', { fields: { budget: 10 } }, 'fields.budget=10', ['two']);
  await names('one tag', { fields: { tags: ['food'] } }, 'fields.tags=food', ['three', 'two']);
  await names('two tags', { fields: { tags: ['food', 'rent'] } }, 'fields.tags=food&fields.tags=rent', ['two']);
  await names('a tag and a column', { name: 'three', fields: { tags: ['food'] } }, 'name=three&fields.tags=food', ['three']);
  await names('a row', { fields: { site } }, `fields.site=${site}`, ['acme']);
  await names('up, the empty one last', { sort_by: 'fields.budget', sort_order: 'asc' }, 'sort_by=fields.budget&sort_order=asc', ['four', 'acme', 'two', 'three']);
  await names('down, the empty one last', { sort_by: 'fields.budget', sort_order: 'desc' }, 'sort_by=fields.budget&sort_order=desc', ['two', 'acme', 'four', 'three']);
  await names('a tag, sorted', { fields: { tags: ['rent'] }, sort_by: 'fields.budget', sort_order: 'asc' }, 'fields.tags=rent&sort_by=fields.budget&sort_order=asc', ['four', 'two']);
  await names('page 1', { sort_by: 'fields.budget', sort_order: 'asc', pageSize: 2, page: 1 }, 'sort_by=fields.budget&sort_order=asc&pageSize=2&page=1', ['four', 'acme'], 4);
  await names('page 2', { sort_by: 'fields.budget', sort_order: 'asc', pageSize: 2, page: 2 }, 'sort_by=fields.budget&sort_order=asc&pageSize=2&page=2', ['two', 'three'], 4);
  same(
    (await asAda.customers.list.query({ sort_by: 'fields.budget', sort_order: 'asc' })).items.map((c) => c.name),
    ['four', 'acme', 'two', 'three'],
    'the list, sorted',
  );

  const no = (what: string, input: Search, query: string): Promise<void> => refused('BAD_REQUEST', asAda.customers.search.query(input), restSearch(query), `a search with ${what}`);
  await no('a wrong number', { fields: { budget: 'many' } }, 'fields.budget=many');
  await no('an unknown key', { fields: { colour: 'red' } }, 'fields.colour=red');
  await no('an unknown option', { fields: { tags: ['nobodys'] } }, 'fields.tags=nobodys');
  await no('the key __proto__', { fields: JSON.parse('{"__proto__":"x"}') as Record<string, string> }, 'fields.__proto__=x');
  await no('21 values', { fields: { tags: Array.from({ length: 21 }, () => 'food') } }, Array.from({ length: 21 }, () => 'fields.tags=food').join('&'));
  await no('a sort by no field', { sort_by: 'fields.colour' }, 'sort_by=fields.colour');
  await no('a sort by several options', { sort_by: 'fields.tags' }, 'sort_by=fields.tags');
  await no("another workspace's row", { fields: { site: theirSite } }, `fields.site=${theirSite}`);
  const told = async (value: string): Promise<string> =>
    asAda.customers.search.query({ fields: { site: value } }).then(
      () => 'answered',
      (err: TRPCClientError<AppRouter>) => JSON.stringify(err.data?.refusal?.body).replaceAll(value, '<asked>'),
    );
  same(await told(theirSite), await told(nothing), "another workspace's row is told like no row");

  // Ben, with the same key and a record of his own: each finds and counts their own.
  await refused('BAD_REQUEST', asBen.customers.search.query({ fields: { budget: '10' } }), restSearch('fields.budget=10', ben, south), "Ben filters by Ada's key");
  await asBen.fieldDefinitions.create.mutate({ entityType: 'customer', key: 'budget', type: 'number', label: 'budget' });
  await asBen.customers.create.mutate({ name: 'theirs', fields: { budget: '10' } });
  const theirs = await asBen.customers.search.query({ fields: { budget: '10' } });
  same([theirs.items.map((c) => c.name), theirs.total], [['theirs'], 1], 'Ben finds their own');
  await names("without Ben's", { fields: { budget: '10' } }, 'fields.budget=10', ['two']);

  // A member without read on the record.
  await refused('FORBIDDEN', asCleo.customers.search.query({ fields: { budget: '10' } }), restSearch('fields.budget=10', cleo), 'a search without read');
  await refused('FORBIDDEN', asCleo.customers.search.query({ visits: { over: 1 } }), restSearch('visits.over=1', cleo), 'a search by a range of a column, without read');
  await refused('FORBIDDEN', asCleo.customers.search.query({ fields: { budget: { over: 1 } } }), restSearch('fields.budget.over=1', cleo), 'a search by a range of a custom field, without read');
  await refused('FORBIDDEN', asCleo.customers.list.query({ sort_by: 'fields.budget' }), restSearch('sort_by=fields.budget', cleo, north, '/customers'), 'a sorted list without read');

  // Ranges (RANGE-1), answered as REST answers `name.from`. By now: acme 7, two 10, three nothing, four 2.
  await names('a custom number over', { fields: { budget: { over: 2 } } }, 'fields.budget.over=2', ['two', 'acme']);
  await names('a custom number, both ends', { fields: { budget: { from: '2', under: '10' } } }, 'fields.budget.from=2&fields.budget.under=10', ['four', 'acme']);
  for (const [name, visits] of [['two', 2], ['three', 3], ['four', 4]] as const) {
    const id = (await asAda.customers.search.query({ name })).items[0]!.id;
    await asAda.customers.update.mutate({ id, visits });
  }
  await names('a column from', { visits: { from: 3 } }, 'visits.from=3', ['four', 'three']);
  await names('a column over', { visits: { over: 3 } }, 'visits.over=3', ['four']);
  await names('a column and a custom field', { visits: { to: '3' }, fields: { budget: { from: 1 } } }, 'visits.to=3&fields.budget.from=1', ['two']);
  await no('a range of both lower words', { visits: { from: 1, over: 2 } }, 'visits.from=1&visits.over=2');
  await no('a range with a wrong end', { visits: { over: 'x' } }, 'visits.over=x');

  await asAda.projects.delete.mutate({ id: site });
  same((await asAda.customers.find.query({ id: made.id })).fields, { budget: '7' }, 'a row deleted for good takes the references to it along');
}

export async function trpcCheck(url: string): Promise<void> {
  // A member who may not read customers (FIELDS-2), so that one caller is refused a search by their custom fields.
  delete (ROLE_GRANTS.member as Record<string, unknown>)['customer.read'];
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const server = await new Promise<ServerType>((resolve) => {
    const s: ServerType = serve({ fetch: createApp(app, { listenOn: '127.0.0.1' }).fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headersOf = (who?: string, workspace?: string): Record<string, string> => ({
      ...(who === undefined ? {} : { 'X-Smoke-Principal': who }),
      ...(workspace === undefined ? {} : { 'X-Workspace': workspace }),
    });
    const as = (who?: string, workspace?: string, link: typeof httpLink | typeof httpBatchLink = httpLink): Client =>
      createTRPCClient<AppRouter>({ links: [link({ url: `${base}/trpc`, headers: headersOf(who, workspace) })] });
    const rest = async (method: string, path: string, { who, workspace, body }: { who?: string; workspace?: string; body?: unknown } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...headersOf(who, workspace), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
    };
    /** Both ways in refuse the call: the same status and, from tRPC, the body REST sends beside its reason and way out. */
    const refused = async (code: string, call: Promise<unknown>, answered: ReturnType<typeof rest>, what: string): Promise<void> => {
      const error = await call.then(
        (result) => {
          throw new Error(`trpc-check: ${what} should be refused: ${JSON.stringify(result)}`);
        },
        (err: unknown) => err as TRPCClientError<AppRouter>,
      );
      const { status, body } = await answered;
      const data = error.data;
      assert(data?.code === code && data.httpStatus === status, `${what} is ${code}, as REST's ${status}: ${error.message} ${JSON.stringify(data)}`);
      same(data?.refusal?.body, body, `${what}: the body REST sends`);
      assert(data?.refusal?.reason !== '' && data?.refusal?.instead !== '', `${what} says why and what to do instead: ${JSON.stringify(data?.refusal)}`);
      assert(!('stack' in (data ?? {})), `${what} carries no stack`);
    };

    const users = app.module('identity').user.useCases;
    const asTheApp = <T>(fn: () => Promise<T>) => app.system('access').runAs(systemActor(null), fn);
    const person = async (name: string) => (await asTheApp(() => users.create.execute({ email: `${name}@trpc.test`, displayName: name }))).id;
    const [ada, ben, cleo] = [await person('ada'), await person('ben'), await person('cleo')];
    const nothing = '00000000-0000-4000-8000-000000000000';

    // The workspace commands, under the names they give themselves.
    const north = (await as(ada).workspaces.create.mutate({ name: 'north', slug: 'trpc-north' })).workspace.id;
    const south = (await as(ben).workspaces.create.mutate({ name: 'south', slug: 'trpc-south' })).workspace.id;
    same((await as(ada).workspaces.listMine.query()).map((m) => m.workspace.id), [north], "Ada's workspaces");
    for (const named of [south, 'north']) {
      same((await as(ada, named).workspaces.listMine.query()).map((m) => m.workspace.id), [north], `Ada's workspaces, naming '${named}': another's, or no id`);
    }
    await as(ada, north).memberships.add.mutate({ userId: cleo, role: 'member' });

    // Who is in the workspace, and who you are (ID-1), as REST answers them: typed by the shapes, and no email but your own.
    const members = await as(cleo, north).memberships.list.query();
    const named: (string | null)[] = members.map((m) => m.user.displayName);
    same(members, [{ user: { id: ada, displayName: 'ada' }, role: 'owner' }, { user: { id: cleo, displayName: 'cleo' }, role: 'member' }], 'the members');
    same(members, (await rest('GET', '/memberships', { who: cleo, workspace: north })).body, 'the members, beside REST');
    same(named, ['ada', 'cleo'], 'their names');
    // A row names its payer (PEOPLE-1), as REST does.
    const bought = await as(ada, north).purchases.create.mutate({ title: 'milk', paidById: cleo });
    const read = await as(ada, north).purchases.find.query({ id: bought.id });
    same([read.paidById, read.paidBy], [cleo, { id: cleo, displayName: 'cleo' }], "a row's payer");
    same(read, (await rest('GET', `/purchases/${bought.id}`, { who: ada, workspace: north })).body, "a row's payer, beside REST");
    same(await as(ben, south).memberships.list.query(), [{ user: { id: ben, displayName: 'ben' }, role: 'owner' }], "another workspace's members are its own");
    const me = await as(ada).users.me.query();
    const email: string = me.email;
    same(me, { id: ada, displayName: 'ada', email: 'ada@trpc.test' }, 'who you are');
    same(me, (await rest('GET', '/users/me', { who: ada })).body, 'who you are, beside REST');
    assert(email !== '', 'your own email');
    await refused('UNAUTHORIZED', as().users.me.query(), rest('GET', '/users/me'), 'who you are, with nobody signed in');
    await refused('BAD_REQUEST', as(ada).memberships.list.query(), rest('GET', '/memberships', { who: ada }), 'the members of no workspace');
    await refused('FORBIDDEN', as(ben, north).memberships.list.query(), rest('GET', '/memberships', { who: ben, workspace: north }), "another's members");
    for (const sent of [as(ada).users.me.query({ id: ben } as never), as(ben, south).memberships.list.query({ workspaceId: north } as never)]) {
      const code = await sent.then((r) => JSON.stringify(r), (err: TRPCClientError<AppRouter>) => err.data?.code);
      same(code, 'BAD_REQUEST', 'an id or a workspace sent to a read that takes none');
    }

    // Every operation, and the row it left is the one REST reads.
    const asAda = as(ada, north);
    const account = await asAda.accounts.create.mutate({ name: 'acme', status: 'active' });
    const contact = await asAda.contacts.create.mutate({ email: 'one@acme.test', accountId: account.id });
    same(await asAda.accounts.find.query({ id: account.id }), (await rest('GET', `/accounts/${account.id}`, { who: ada, workspace: north })).body, 'find, beside REST');
    same((await asAda.contacts.find.query({ id: contact.id })).account?.id, account.id, 'a read carries its reference');
    same(await asAda.accounts.list.query(), (await rest('GET', '/accounts', { who: ada, workspace: north })).body, 'list, beside REST');
    same(
      await asAda.accounts.search.query({ search: 'acm', status: 'active' }),
      (await rest('GET', '/accounts/search?search=acm&status=active', { who: ada, workspace: north })).body,
      'search, beside REST',
    );
    same((await asAda.accounts.update.mutate({ id: account.id, status: 'inactive' })).status, 'inactive', 'update');

    // Every refusal, beside REST's for the same call.
    await refused('NOT_FOUND', asAda.accounts.find.query({ id: nothing }), rest('GET', `/accounts/${nothing}`, { who: ada, workspace: north }), 'a row that is not there');
    await refused('NOT_FOUND', asAda.accounts.update.mutate({ id: nothing, name: 'x' }), rest('PATCH', `/accounts/${nothing}`, { who: ada, workspace: north, body: { name: 'x' } }), 'an update of one');
    await refused(
      'BAD_REQUEST',
      asAda.accounts.create.mutate({ name: 7 as unknown as string, status: 'active' }),
      rest('POST', '/accounts', { who: ada, workspace: north, body: { name: 7, status: 'active' } }),
      'an input the schema refuses',
    );
    await refused('BAD_REQUEST', asAda.accounts.list.query({ include: 'contacts' }), rest('GET', '/accounts?include=contacts', { who: ada, workspace: north }), 'an include nothing allows');
    await refused(
      'UNPROCESSABLE_CONTENT',
      asAda.contacts.create.mutate({ email: 'x', accountId: nothing }),
      rest('POST', '/contacts', { who: ada, workspace: north, body: { email: 'x', accountId: nothing } }),
      'a reference to nothing',
    );
    await refused('CONFLICT', asAda.accounts.delete.mutate({ id: account.id }), rest('DELETE', `/accounts/${account.id}`, { who: ada, workspace: north }), 'a delete of what is still referred to');
    await refused('CONFLICT', asAda.memberships.add.mutate({ userId: cleo, role: 'member' }), rest('POST', '/memberships', { who: ada, workspace: north, body: { userId: cleo, role: 'member' } }), 'a second membership');
    await refused(
      'FORBIDDEN',
      as(cleo, north).memberships.add.mutate({ userId: ben, role: 'member' }),
      rest('POST', '/memberships', { who: cleo, workspace: north, body: { userId: ben, role: 'member' } }),
      'a member adding a member',
    );
    await refused('UNAUTHORIZED', as(undefined, north).projects.list.query(), rest('GET', '/projects', { workspace: north }), 'nobody signed in');
    await refused('FORBIDDEN', as(ben, north).projects.list.query(), rest('GET', '/projects', { who: ben, workspace: north }), "another's workspace");
    await refused('BAD_REQUEST', as(ada).projects.list.query(), rest('GET', '/projects', { who: ada }), 'a list in no workspace');

    // HTTP-1, which holds for a call that isn't HTTP too: a read takes the keys it has and a sort by a column of the answer, and an
    // update with nothing to set changes nothing. (`as never`: none of it compiles.)
    await refused('BAD_REQUEST', asAda.accounts.list.query({ status: 'active' } as never), rest('GET', '/accounts?status=active', { who: ada, workspace: north }), 'a filter on a list');
    await refused('BAD_REQUEST', asAda.accounts.search.query({ stauts: 'active' } as never), rest('GET', '/accounts/search?stauts=active', { who: ada, workspace: north }), 'a misspelt filter');
    await refused('BAD_REQUEST', asAda.accounts.list.query({ sort_by: 'nmae' }), rest('GET', '/accounts?sort_by=nmae', { who: ada, workspace: north }), 'a sort by no column');
    await refused('BAD_REQUEST', asAda.accounts.create.mutate({ name: 'x', status: 'active', nmae: 'y' } as never), rest('POST', '/accounts', { who: ada, workspace: north, body: { name: 'x', status: 'active', nmae: 'y' } }), 'a misspelt field');
    const strange = await asAda.accounts.delete.mutate({ id: nothing, hard: true } as never).then(() => null, (err: TRPCClientError<AppRouter>) => err.data?.code);
    same(strange, 'BAD_REQUEST', "a delete with a key it doesn't take, before the row is looked for");
    const asItIs = await asAda.accounts.find.query({ id: account.id });
    await asAda.accounts.update.mutate({ id: account.id });
    same(await asAda.accounts.find.query({ id: account.id }), asItIs, 'an update with nothing to set, `updatedAt` included');

    // Two workspaces see only their own rows.
    await asAda.projects.create.mutate({ title: 'roof' });
    const garden = await as(ben, south).projects.create.mutate({ title: 'garden' });
    const titles = async (client: Client) => (await client.projects.list.query()).items.map((p) => p.title);
    same([await titles(asAda), await titles(as(ben, south))], [['roof'], ['garden']], "each workspace's projects");
    await refused('NOT_FOUND', asAda.projects.find.query({ id: garden.id }), rest('GET', `/projects/${garden.id}`, { who: ada, workspace: north }), "the other workspace's project");

    // A number is a number (NUM-1): the same refusal as REST's, and a NUL, which Postgres finds.
    const payer = await asAda.customers.create.mutate({ name: 'counted', spend: 1e-7 });
    same(payer.spend, '0.0000001', 'a small number, which JSON writes with an exponent');
    for (const more of [{ spend: 'abc' }, { spend: '1e400' }, { spend: 'NaN' }, { spend: '12,50' }, { spend: '' }, { spend: ['1'] }, { visits: 1.5 }, { visits: 3000000000 }, { visits: '7' }, { name: 'a\u0000b' }]) {
      const what = JSON.stringify(more);
      await refused('BAD_REQUEST', asAda.customers.create.mutate({ name: 'x', ...more } as never), rest('POST', '/customers', { who: ada, workspace: north, body: { name: 'x', ...more } }), `a create with ${what}`);
      await refused('BAD_REQUEST', asAda.customers.update.mutate({ id: payer.id, ...more } as never), rest('PATCH', `/customers/${payer.id}`, { who: ada, workspace: north, body: more }), `an update with ${what}`);
    }
    // What a client is told: the field and the words, the whole answer printed.
    for (const [more, path, code, message] of [
      [{ spend: 'abc' }, 'spend', 'custom', 'expected a number, as 12.50'],
      [{ spend: '1e400' }, 'spend', 'custom', 'expected a number up to 1.7e308'],
      [{ visits: 3000000000 }, 'visits', 'too_big', 'expected a whole number from -2147483648 to 2147483647'],
      [{ visits: -1 }, 'visits', 'too_small', 'Too small: expected number to be >=0'],
    ] as const) {
      const error = await asAda.customers.create.mutate({ name: 'x', ...more }).then(() => null, (err: TRPCClientError<AppRouter>) => err);
      console.log(`trpc-check: ${JSON.stringify(more)} was answered ${JSON.stringify({ message: error?.message, data: error?.data })}`);
      same((error?.data?.refusal?.body as { issues?: unknown } | undefined)?.issues, [{ path, code, message }], `what ${JSON.stringify(more)} names`);
    }
    await asAda.customers.delete.mutate({ id: payer.id });

    await anotherWorkspaceOverTrpc(asAda, as(ben, south), south, garden.id);

    // One person's rows: nobody signed in gets none of them, and nobody else does either. A day is a day.
    const draft = await asAda.drafts.create.mutate({ title: 'mine', dueOn: '2027-03-12', opensAt: '2027-03-12T09:30:00.000Z' });
    same([draft.priority, draft.dueOn, draft.opensAt], ['low', '2027-03-12', '2027-03-12T09:30:00.000Z'], 'a default, a day and a moment');
    same(draft.userId, ada, "the draft belongs to who is asking");
    same((await asAda.drafts.find.query({ id: draft.id })).dueOn, '2027-03-12', 'a day, read back');
    same((await asAda.drafts.list.query()).items.map((d) => [d.id, d.dueOn]), [[draft.id, '2027-03-12']], 'a day, in a page');
    // Each filter given is applied: `false` is false, and a day is that day.
    const pinned = await asAda.drafts.create.mutate({ title: 'pinned', pinned: true, dueOn: '2027-03-13' });
    const found = async (filters: Parameters<Client['drafts']['search']['query']>[0]) => (await asAda.drafts.search.query(filters)).items.map((d) => d.id);
    same(await found({ pinned: false }), [draft.id], 'the drafts that are not pinned');
    same(await found({ dueOn: '2027-03-13' }), [pinned.id], 'the drafts due on a day');
    await refused('BAD_REQUEST', asAda.drafts.search.query({ dueOn: 'soon' }), rest('GET', '/drafts/search?dueOn=soon', { who: ada, workspace: north }), 'a day that is not one');
    same(await found({ id: draft.id }), [draft.id], 'the draft with an id');
    await refused('BAD_REQUEST', asAda.drafts.search.query({ id: 'mine' }), rest('GET', '/drafts/search?id=mine', { who: ada, workspace: north }), 'an id that is not one');
    same(await found({ createdAt: '2001-01-01T00:00:00Z' }), [], 'the drafts made at a moment');
    await refused('BAD_REQUEST', asAda.drafts.search.query({ createdAt: '2001-01-01' }), rest('GET', '/drafts/search?createdAt=2001-01-01', { who: ada, workspace: north }), 'a day is no moment');
    await refused('BAD_REQUEST', asAda.drafts.search.query({ createdAt: 'soon' }), rest('GET', '/drafts/search?createdAt=soon', { who: ada, workspace: north }), 'a moment that is not one');
    await asAda.drafts.delete.mutate({ id: pinned.id });
    await refused('UNAUTHORIZED', as().drafts.list.query(), rest('GET', '/drafts'), "one person's rows, with nobody signed in");
    same((await as(ben, south).drafts.list.query()).items, [], "Ben's drafts are not Ada's");

    // A write of a row that isn't there is not found, whichever way it isn't: it never was, it is deleted, it is somebody
    // else's (LAYER-3). A part's owner has to be one its writer can read, and a deleted one isn't.
    await refused('NOT_FOUND', asAda.accounts.delete.mutate({ id: nothing }), rest('DELETE', `/accounts/${nothing}`, { who: ada, workspace: north }), 'a delete of a row that is not there');
    await refused('NOT_FOUND', asAda.drafts.delete.mutate({ id: pinned.id }), rest('DELETE', `/drafts/${pinned.id}`, { who: ada, workspace: north }), 'a second delete');
    await refused('NOT_FOUND', as(ben, south).drafts.update.mutate({ id: draft.id, title: 'taken' }), rest('PATCH', `/drafts/${draft.id}`, { who: ben, workspace: south, body: { title: 'taken' } }), "an update of another's draft");
    await refused('NOT_FOUND', as(ben, south).drafts.delete.mutate({ id: draft.id }), rest('DELETE', `/drafts/${draft.id}`, { who: ben, workspace: south }), "a delete of another's draft");
    const note = await asAda.notes.create.mutate({ draftId: draft.id, text: 'first' });
    await refused(
      'UNPROCESSABLE_CONTENT',
      as(ben, south).notes.create.mutate({ draftId: draft.id, text: 'x' }),
      rest('POST', '/notes', { who: ben, workspace: south, body: { draftId: draft.id, text: 'x' } }),
      "a note in another's draft",
    );
    await refused(
      'UNPROCESSABLE_CONTENT',
      asAda.notes.update.mutate({ id: note.id, draftId: pinned.id }),
      rest('PATCH', `/notes/${note.id}`, { who: ada, workspace: north, body: { draftId: pinned.id } }),
      'a note moved to a deleted draft',
    );
    await refused(
      'NOT_FOUND',
      asAda.notes.update.mutate({ id: nothing, draftId: pinned.id }),
      rest('PATCH', `/notes/${nothing}`, { who: ada, workspace: north, body: { draftId: pinned.id } }),
      'a note that is not there, moved to a deleted draft',
    );
    same([(await asAda.notes.find.query({ id: note.id })).draftId, (await asAda.drafts.find.query({ id: draft.id })).title], [draft.id, 'mine'], 'nothing refused was written');

    // PART-4: a draft and its notes in one request. A third note the database refuses leaves no draft and no note.
    // A code is taken only inside its own draft.
    const three = await rest('POST', '/drafts', { who: ada, workspace: north, body: { title: 'three', notes: [{ text: 'b', code: 'N1' }, { text: 'a' }, { text: 'c' }] } });
    same([three.status, (three.body as { notes: { text: string }[] }).notes.map((n) => n.text)], [201, ['b', 'a', 'c']], 'a draft saved with three notes');
    const again = await rest('POST', '/drafts', { who: ada, workspace: north, body: { title: 'four', notes: [{ text: 'd', code: 'N1' }] } });
    same(again.status, 201, "a second draft may use 'N1' as well");
    const counted = async () => [(await asAda.drafts.list.query()).items.length, (await asAda.notes.list.query()).items.length];
    const before = await counted();
    const taken = await rest('POST', '/drafts', { who: ada, workspace: north, body: { title: 'none', notes: [{ text: 'x', code: 'N2' }, { text: 'y' }, { text: 'z', code: 'N2' }] } });
    const { code, fields } = taken.body as { code: string; fields: string };
    same([taken.status, code, fields.startsWith('notes.2.')], [409, 'unique_violation', true], `a taken value on the third note: ${fields}`);
    const misread = await rest('POST', '/drafts', { who: ada, workspace: north, body: { title: 'none', notes: [{ text: 'x', readOn: '2027-04-03' }, { text: 'y', readOn: '03/04/2027' }] } });
    same([misread.status, (misread.body as { issues: { path: string }[] }).issues.map((i) => i.path)], [400, ['notes.1.readOn']], "the second note's day is not written as one");
    same(await counted(), before, 'nothing of a draft with a refused note is stored');

    await customFields(asAda, as(ben, south), as(cleo, north), { ada, ben, cleo, north, south }, rest, refused);

    // An entity hidden from tRPC has no procedure, whatever a client asks for; REST has it.
    const hidden = await fetch(`${base}/trpc/ledgers.list`, { headers: headersOf(ada) });
    const said = (await hidden.json()) as { error?: { data?: { code?: string } } };
    assert(hidden.status === 404 && said.error?.data?.code === 'NOT_FOUND', `ledgers.list is no procedure: ${hidden.status} ${JSON.stringify(said)}`);
    assert((await rest('GET', '/ledgers', { who: ada, workspace: north })).status === 200, 'GET /ledgers answers');

    // Two calls in one request.
    const both = as(ada, north, httpBatchLink);
    const [projects, accounts] = await Promise.all([both.projects.list.query(), both.accounts.list.query()]);
    same([projects.items.length, accounts.items.length], [1, 1], 'a batch of two');

    await asAda.contacts.delete.mutate({ id: contact.id });
    await asAda.accounts.delete.mutate({ id: account.id });
    same((await asAda.accounts.list.query()).items, [], 'deleted');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await app.stop();
  }
}

/** TEN-2: what Ada, of north, can't do to south's rows, and what south's id in her input doesn't do. */
async function anotherWorkspaceOverTrpc(asAda: Client, asBen: Client, south: string, garden: string): Promise<void> {
  const code = (call: Promise<unknown>) => call.then(() => 'answered', (err: TRPCClientError<AppRouter>) => err.data?.code);
  same((await asAda.projects.search.query({ search: 'garden' })).items, [], "a search in north finds nothing of south's");
  same(await code(asAda.projects.update.mutate({ id: garden, title: 'taken' })), 'NOT_FOUND', "an update of south's project");
  same(await code(asAda.projects.delete.mutate({ id: garden })), 'NOT_FOUND', "a delete of south's project");
  same(await code(asAda.projects.create.mutate({ title: 'lamp', workspaceId: south } as never)), 'BAD_REQUEST', "a project sent with south's id");
  same(await code(asAda.workspaces.create.mutate({ name: 'attic', slug: 'trpc-attic', id: south } as never)), 'BAD_REQUEST', "a workspace sent with south's id");
  same((await asBen.projects.list.query()).items.map((p) => [p.id, p.title]), [[garden, 'garden']], "south's rows are as they were");
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/trpc-check.ts <postgres url>');
  await trpcCheck(url);
  console.log('trpc-check: OK');
}
