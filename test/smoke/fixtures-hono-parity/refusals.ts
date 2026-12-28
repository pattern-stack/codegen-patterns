/**
 * Every route the app's document lists, asked for by somebody who holds nothing (ACCESS-2c-2, gate 5): a 403 that names the
 * permission the route needs, and nothing saved.
 *
 * They act as Ann, in her workspace, on the rows she made: the rows are theirs to reach and the requests are good ones, which
 * Ann then proves by sending the same. So only the check stands in the way. The routes are the document's (`/docs-json`): one with
 * no request here is a problem by its name. The permission a route needs is written here by hand, and read from nothing codegen made.
 *
 * It fills an empty database and leaves it empty, so the request script starts as it always did.
 */
import { keysFor, type Who } from './requests';

/** What one refused request was answered, as it came over the wire: the two targets' must be the same bytes. */
export interface Refusal {
	readonly at: string;
	readonly status: number;
	readonly contentType: string | null;
	readonly text: string;
}

/** What this can do to one app: send it a request, and read and write its database. */
export interface App {
	readonly fetch: (method: string, path: string, as: Who, json?: object) => Promise<Omit<Refusal, 'at'>>;
	readonly query: (statement: string) => Promise<Record<string, unknown>[]>;
}

const HOLD_NOTHING = ['a role that grants nothing', 'no role at all'] as const satisfies readonly Who[];

interface RoutesOf {
	/** Whose permission its routes need: its own, or its owner's when its rows are parts. */
	readonly entity: string;
	readonly part?: true;
	/** A row Ann may read, change and, once its own parts are gone, delete. */
	readonly id: string;
	readonly create: object;
	readonly update: object;
	/** The query of its search route, when it has one. */
	readonly search?: string;
	/** It has custom fields, so a route that lists them. */
	readonly customFields?: true;
}

const ACTION = { GET: 'read', POST: 'create', PATCH: 'update', DELETE: 'delete' } as const;
type Method = keyof typeof ACTION;

interface Route {
	readonly method: Method;
	readonly path: string;
	readonly json?: object;
	readonly permission: string;
}

/** The household Ann's key acts in (`PEOPLE`), which she could not make under an id of her own choosing: a statement does (TEN-2). */
const HOUSEHOLD = 'aaaaaaaa-0000-4000-8000-00000000000a';

/** The rows, written by Ann, and a request for each route of theirs. An owner comes before its parts. */
async function seed(create: (path: string, json: object) => Promise<string>): Promise<Record<string, RoutesOf>> {
	const account = await create('/accounts', { name: 'Initech', status: 'active' });
	const accountOfNobody = await create('/accounts', { name: 'Initrode', status: 'inactive' });
	const contact = await create('/contacts', { email: 'c@initech.test', accountId: account });
	const contactInNoNote = await create('/contacts', { email: 'd@initech.test', accountId: account });
	const note = await create('/notes', { body: 'call back', contactId: contact });
	const list = await create('/price_lists', { name: 'Retail' });
	// A list has one draft at most, so the new version goes to a list without one.
	const listWithNoDraft = await create('/price_lists', { name: 'Trade' });
	const version = await create('/price_list_versions', { priceListId: list, currency: 'EUR' });
	const member = (user: string) => ({ userId: `00000000-0000-4000-8000-0000000000${user}`, role: 'member' });
	const warehouse = await create('/warehouses', { name: 'North' });
	const definition = await create('/field_definitions', { entityType: 'customer', key: 'stage', type: 'option', label: 'Stage' });
	await create('/field_definitions', { entityType: 'customer', key: 'note', type: 'text', label: 'Note' });
	const option = await create('/field_options', { fieldId: definition, key: 'won', position: 1, label: 'Won' });
	const customer = await create('/customers', { name: 'Initech', status: 'open', fields: { stage: 'won', note: 'x' } });
	// A person is seen, changed and deleted only while they live in Ann's household (PEOPLE-1), so each has a `resident` row of their own.
	const payer = await create('/people', { displayName: 'Ann' });
	const payersPlace = await create('/residents', { personId: payer });
	const person = await create('/people', { displayName: 'Cy' });
	await create('/residents', { personId: person });
	const newcomer = await create('/people', { displayName: 'Dee' });
	return {
		households: { entity: 'household', id: HOUSEHOLD, create: { name: 'The cabin', slug: 'cabin' }, update: { name: 'Home 2' }, search: 'slug=home' },
		members: { entity: 'member', id: await create('/members', member('c1')), create: member('c2'), update: { role: 'owner' } },
		rooms: {
			entity: 'household',
			part: true,
			id: await create('/rooms', { name: 'attic', householdId: HOUSEHOLD }),
			create: { name: 'cellar', householdId: HOUSEHOLD },
			update: { name: 'loft' },
		},
		residents: { entity: 'resident', id: payersPlace, create: { personId: newcomer }, update: { roomName: 'attic' } },
		people: { entity: 'person', id: person, create: { displayName: 'Eve' }, update: { displayName: 'Cy 2' } },
		expenses: { entity: 'expense', id: await create('/expenses', { title: 'milk', paidById: payer }), create: { title: 'bread', paidById: payer }, update: { title: 'oat milk' } },
		gifts: { entity: 'gift', id: await create('/gifts', { title: 'a lamp', toHouseholdId: HOUSEHOLD }), create: { title: 'a rug', toHouseholdId: HOUSEHOLD }, update: { title: 'two lamps' } },
		warehouses: { entity: 'warehouse', id: warehouse, create: { name: 'South' }, update: { name: 'North 2' }, customFields: true, search: 'sort_by=name' },
		field_definitions: {
			entity: 'field_definition',
			id: definition,
			create: { entityType: 'customer', key: 'budget', type: 'number', label: 'Budget' },
			update: { label: 'Stage 2' },
		},
		field_options: {
			entity: 'field_definition',
			part: true,
			id: option,
			create: { fieldId: definition, key: 'lost', position: 2, label: 'Lost' },
			update: { label: 'Won 2' },
		},
		customers: {
			entity: 'customer',
			id: customer,
			create: { name: 'Hooli', status: 'open', fields: { note: 'y' } },
			update: { fields: { note: 'z', stage: null } },
			customFields: true,
			search: 'fields.stage=won&status=open',
		},
		accounts: { entity: 'account', id: accountOfNobody, create: { name: 'Hooli', status: 'active' }, update: { name: 'Initrode 2' }, search: 'status=active' },
		contacts: { entity: 'contact', id: contactInNoNote, create: { email: 'e@initech.test', accountId: account }, update: { email: 'f@initech.test' } },
		notes: { entity: 'note', id: note, create: { body: 'write', contactId: contact }, update: { body: 'called' } },
		note_lines: {
			entity: 'note',
			part: true,
			id: await create('/note_lines', { text: 'one', noteId: note }),
			create: { text: 'two', noteId: note },
			update: { text: 'three' },
		},
		price_lists: { entity: 'price_list', id: list, create: { name: 'Export' }, update: { name: 'Retail 2' } },
		price_list_versions: { entity: 'price_list', part: true, id: version, create: { priceListId: listWithNoDraft, currency: 'EUR' }, update: { currency: 'USD' } },
		price_list_lines: {
			entity: 'price_list',
			part: true,
			id: await create('/price_list_lines', { priceListVersionId: version, code: 'A1' }),
			create: { priceListVersionId: version, code: 'B2' },
			update: { code: 'C3' },
		},
		messages: { entity: 'message', id: await create('/messages', { kind: 'call', subject: 'Hello' }), create: { kind: 'call', subject: 'Again' }, update: { subject: 'Bye' } },
		letters: { entity: 'letter', id: await create('/letters', { subject: 'Offer', pages: 2 }), create: { subject: 'Reply', pages: 1 }, update: { pages: 3 }, search: 'pages=2' },
		memos: { entity: 'memo', id: await create('/memos', { title: 'mine' }), create: { title: 'also mine' }, update: { title: 'still mine' } },
		wishes: { entity: 'wish', id: await create('/wishes', { name: 'mine' }), create: { name: 'also mine' }, update: { name: 'still mine' } },
		plans: { entity: 'plan', id: await create('/plans', { title: 'mine' }), create: { title: 'also mine' }, update: { title: 'still mine' } },
		reminders: { entity: 'reminder', id: await create('/reminders', { title: 'mine' }), create: { title: 'also mine' }, update: { title: 'still mine' } },
		tickets: { entity: 'ticket', id: await create('/tickets', { title: 'in A' }), create: { title: 'in A too' }, update: { title: 'still in A' } },
	};
}

/** The rows' routes by the document's names for them, in an order in which every one of Ann's succeeds: deletes last, parts before owners. */
function routesOf(rows: Record<string, RoutesOf>): Map<string, Route> {
	const all = Object.entries(rows);
	const route = (method: Method, { entity, part }: RoutesOf, path: string, json?: object): Route => ({
		method,
		path,
		json,
		// Changing what an owner is made of is changing the owner.
		permission: `${entity}.${part && method !== 'GET' ? 'update' : ACTION[method]}`,
	});
	return new Map([
		...all.flatMap(([plural, row]): [string, Route][] => [
			[`GET /${plural}`, route('GET', row, `/${plural}`)],
			...(row.search === undefined ? [] : [[`GET /${plural}/search`, route('GET', row, `/${plural}/search?${row.search}`)] as [string, Route]]),
			...(row.customFields === undefined ? [] : [[`GET /${plural}/custom-fields`, route('GET', row, `/${plural}/custom-fields`)] as [string, Route]]),
			[`GET /${plural}/{id}`, route('GET', row, `/${plural}/${row.id}`)],
			[`PATCH /${plural}/{id}`, route('PATCH', row, `/${plural}/${row.id}`, row.update)],
			[`POST /${plural}`, route('POST', row, `/${plural}`, row.create)],
		]),
		...[...all].reverse().map(([plural, row]): [string, Route] => [`DELETE /${plural}/{id}`, route('DELETE', row, `/${plural}/${row.id}`)]),
	]);
}

/** Every table's rows, whole. */
async function rowsOf(query: App['query']): Promise<Map<string, string>> {
	const tables = await tablesOf(query);
	const [row] = await query(`SELECT ${tables.map((t) => `(SELECT coalesce(jsonb_agg(r ORDER BY r::text), '[]') FROM (SELECT to_jsonb(t) AS r FROM "${t}" t) s)::text AS "${t}"`).join(', ')}`);
	return new Map(Object.entries(row as Record<string, string>));
}

const tablesOf = async (query: App['query']): Promise<string[]> =>
	(await query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).map((r) => String(r.tablename));

/** What each request was answered, and what is wrong with it, each problem under its route's name. */
export async function refusals({ fetch, query }: App): Promise<{ answers: Refusal[]; problems: string[] }> {
	for (const insert of keysFor(['ann', ...HOLD_NOTHING])) await query(insert);
	await query(`INSERT INTO households (id, name, slug) VALUES ('${HOUSEHOLD}', 'Home', 'home')`);
	const rows = await seed(async (path, json) => {
		const { status, text } = await fetch('POST', path, 'ann', json);
		if (status >= 300) throw new Error(`refusals: the seed's POST ${path} answered ${status}: ${text}`);
		return (JSON.parse(text) as { id: string }).id;
	});
	const routes = routesOf(rows);
	const problems: string[] = [];

	const { paths } = JSON.parse((await fetch('GET', '/docs-json', null)).text) as { paths: Record<string, Record<string, unknown>> };
	const documented = Object.entries(paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`));
	if (documented.length === 0) problems.push('the document lists no route');
	for (const at of documented) if (!routes.has(at)) problems.push(`${at}: the document lists it, and there is no valid request for it here (refusals.ts)`);
	for (const at of routes.keys()) if (!documented.includes(at)) problems.push(`${at}: there is a request for it here, and the document lists no such route`);

	// The app marks an event as sent when it gets to it, which is a change nobody asked for. So none is there before a request,
	// and one that is there after it is what a refused write recorded.
	const withNoEvents = async () => {
		await query('TRUNCATE domain_events');
		return await rowsOf(query);
	};
	const answers: Refusal[] = [];
	let before = await withNoEvents();
	for (const who of HOLD_NOTHING) {
		for (const [route, { method, path, json, permission }] of routes) {
			const at = `${route}, for ${who}`;
			const answer = await fetch(method, path, who, json);
			answers.push({ at, ...answer });
			const said = `${answer.status} ${answer.text}`;
			const { code, permission: named } = (answer.status === 403 ? JSON.parse(answer.text) : {}) as { code?: string; permission?: string };
			if (code !== 'not_granted' || named !== permission) problems.push(`${at}: should be a 403 not_granted that names ${permission}, and was ${said}`);
			const after = await rowsOf(query);
			const changed = [...after].filter(([table, content]) => content !== before.get(table)).map(([table]) => table);
			if (changed.length === 0) continue;
			problems.push(`${at}: was answered ${answer.status}, and changed ${changed.join(', ')}`);
			before = await withNoEvents();
		}
	}

	for (const [at, { method, path, json }] of routes) {
		const { status, text } = await fetch(method, path, 'ann', json);
		if (status >= 300) problems.push(`${at}: the request is no valid one, for Ann got ${status} ${text}`);
	}
	await query(`TRUNCATE ${(await tablesOf(query)).map((t) => `"${t}"`).join(', ')} RESTART IDENTITY`);
	return { answers, problems };
}

/** Where the two targets refused the same request in other bytes. */
export function refusedDifferently(nest: readonly Refusal[], hono: readonly Refusal[]): string[] {
	const bytes = ({ at, ...answer }: Refusal) => JSON.stringify(answer);
	const other = new Map(hono.map((r) => [r.at, bytes(r)]));
	return nest.filter((r) => bytes(r) !== other.get(r.at)).map((r) => `${r.at}: the two targets answer differently\n    nest: ${bytes(r)}\n    hono: ${other.get(r.at)}`);
}
