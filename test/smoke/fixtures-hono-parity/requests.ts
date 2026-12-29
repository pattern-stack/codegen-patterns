/**
 * The Hono parity gate's request script (H-1c, `docs/specs/H-1.md`): run once against the Nest target and once
 * against the pattern-stack + Hono app, each on its own empty database, which the script seeds itself (the same rows,
 * in the same order, so the masked ids line up). Every route's success path and each refusal: 404, 400 invalid input,
 * 409 unique, 409 still referenced, 422 foreign key, 422 a broken rule, an include not allowed, a malformed `:id`; then the answers Nest
 * gives outside any route (unknown route, too large, trailing slash). HTTP-1's steps state their own status (`stated`),
 * because two apps that are both wrong agree. `sql` runs a statement on the app's own database, for a state no route reaches yet (a
 * version is published through its service until LAYER-5 gives it a route). The steps whose bodies differ on purpose
 * (`known-differences.ts`) come last, so a differing body can't shift the id masks of a step after it.
 *
 * Step names are unique: the transcripts are compared by them.
 *
 * Between requests it states the events the last ones recorded (`recorded`, LAYER-3): each app is held to that list, and
 * the two apps' event rows are compared like any answer.
 *
 * The connect steps (AUTH-2) state their own answer too, and report it (`wrong`) instead of stopping, so that one run
 * names every step that was answered otherwise. No redirect is followed: the state and the cookie are read from the
 * answer and sent back by the step that needs them. `saved` puts the rows a connect left in the transcript.
 */
import type { Answer } from '../_parity-diff';
import { customFields } from './custom-fields';

/** Who sends a request: the API key it carries (`PEOPLE`), or null for nobody. Ann, unless a step says. */
export type Who = keyof typeof PEOPLE | null;
/** Somebody signed in to the app's own households, and the household their request names (TEN-2, `households.ts`). */
export interface Resident {
	readonly user: string;
	readonly household?: string;
}
/** `cookie` is the request's `Cookie` header. */
export type Send = (step: string, method: string, path: string, body?: { json: unknown } | { raw: string; type?: string | null }, as?: Who | Resident, cookie?: string) => Promise<Answer>;

const [A, B] = ['aaaaaaaa-0000-4000-8000-00000000000a', 'bbbbbbbb-0000-4000-8000-00000000000b'];
const [ANN, BOB, CY] = ['11111111-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002', '33333333-0000-4000-8000-000000000003'];
/** The keys the app knows (ACCESS-2b-2): the maker, the workspace it acts in, its role, and whether it is its maker's own. */
const PEOPLE = {
	ann: { maker: ANN, actsIn: A, role: 'owner', forItsMaker: true },
	bob: { maker: BOB, actsIn: B, role: 'member', forItsMaker: true },
	// The other person in each one's workspace (UNIQUE-1).
	'bob in A': { maker: BOB, actsIn: A, role: 'member', forItsMaker: true },
	'ann in B': { maker: ANN, actsIn: B, role: 'member', forItsMaker: true },
	// Somebody else in Ann's workspace.
	cy: { maker: CY, actsIn: A, role: 'member', forItsMaker: true },
	'ann in no workspace': { maker: ANN, actsIn: null, role: null, forItsMaker: true },
	'a key with no person': { maker: ANN, actsIn: A, role: 'member', forItsMaker: false },
	'a key with no person and no workspace': { maker: ANN, actsIn: null, role: 'member', forItsMaker: false },
	"a role of the app's own": { maker: BOB, actsIn: B, role: 'system', forItsMaker: true },
	// Ann again, holding nothing (`refusals.ts`).
	'a role that grants nothing': { maker: ANN, actsIn: A, role: 'visitor', forItsMaker: true },
	'no role at all': { maker: ANN, actsIn: A, role: null, forItsMaker: true },
} as const;

/** The sign-in's own rows, which no route writes: a statement for each of these people. */
export const keysFor = (people: readonly (keyof typeof PEOPLE)[]): string[] =>
	people.map((token) => {
		const { maker, actsIn, role, forItsMaker } = PEOPLE[token];
		const text = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);
		return `INSERT INTO api_keys (user_id, token, acts_in, role, for_its_maker) VALUES ('${maker}', '${token.replaceAll("'", "''")}', ${text(actsIn)}, ${text(role)}, ${forItsMaker})`;
	});

/** What the script can do to one app beside sending it a request. */
export interface AppDatabase {
	/** The types of the events recorded since the last call must be `types`, in any order; their rows join the transcript. */
	recorded: (step: string, types: string[]) => Promise<Record<string, unknown>[]>;
	/** The `connections` rows, which also join the transcript, their ciphertexts by presence. */
	saved: (step: string) => Promise<Record<string, unknown>[]>;
	/** A statement on the app's own database, and its rows. */
	sql: (statement: string) => Promise<Record<string, unknown>[]>;
	/** A step that was not answered as it states, beginning with the step's name in quotes. */
	wrong: (problem: string) => void;
}

const MISSING = '00000000-0000-4000-8000-000000000000';

export const idOf = (answer: Answer, what: string): string => {
	const id = (answer.body as { id?: unknown } | null)?.id;
	if (typeof id !== 'string') throw new Error(`requests: ${what} answered no id: ${JSON.stringify(answer)}`);
	return id;
};

/** Two apps that both answer 500 agree, so a refusal new to both is held to its status too. */
export const answers = (status: number, answer: Answer, step: string): void => {
	if (answer.status !== status) throw new Error(`requests: '${step}' answered ${answer.status}: ${JSON.stringify(answer.body)}`);
};

/** The words a refused input is answered with, one per problem. */
const words = (answer: Answer): string => ((answer.body as { issues?: { message: string }[] } | null)?.issues ?? []).map((i) => i.message).join(' | ');

/** An answer's words must be these: a refusal has to say what to do, not only that it refused. */
const says = (expected: string, answer: Answer, step: string): void => {
	if (words(answer) !== expected) throw new Error(`requests: '${step}' said ${JSON.stringify(words(answer))}, not ${JSON.stringify(expected)}`);
};

/** HTTP-1: the document files every operation, names it once, and says the status its route sends. */
const documents = ({ body }: Answer): void => {
	const { paths } = body as { paths: Record<string, Record<string, { operationId: string; tags?: string[]; responses: Record<string, unknown> }>> };
	const operations = Object.entries(paths).flatMap(([path, verbs]) => Object.entries(verbs).map(([verb, operation]) => ({ at: `${verb} ${path}`, verb, ...operation })));
	const sent: Record<string, string> = { get: '200', post: '201', patch: '200', delete: '204' };
	const wrong = operations.filter(({ verb, tags, responses }) => tags?.length !== 1 || !(sent[verb]! in responses));
	if (wrong.length > 0) throw new Error(`requests: the document has no tag or another status for ${wrong.map((o) => o.at).join(', ')}`);
	const ids = operations.map((o) => o.operationId);
	if (new Set(ids).size !== ids.length) throw new Error(`requests: two operations have one id: ${ids.join(', ')}`);
};

/** Who is asking (ACCESS-2b-2), on every kind of route: the same answer on both targets, and never another's rows. */
async function whoIsAsking(send: Send, { recorded, sql }: AppDatabase): Promise<void> {
	await sql(`INSERT INTO tickets (household_id, title) VALUES ('${A}', 'in A'), ('${B}', 'in B')`);
	await sql(`INSERT INTO memos (user_id, title) VALUES ('${ANN}', 'of Ann'), ('${BOB}', 'of Bob')`);
	const titles = (answer: Answer) => (answer.body as { items: { title?: string; name?: string }[] }).items.map((row) => row.title ?? row.name).join();
	const held = async (step: string, path: string, as: Who, status: number, said: string) => {
		const answer = await send(step, 'GET', path, undefined, as);
		answers(status, answer, step);
		const got = status === 200 ? titles(answer) : (answer.body as { code?: string }).code;
		if (got !== said) throw new Error(`requests: '${step}' said '${got}', not '${said}': ${JSON.stringify(answer.body)}`);
	};
	for (const [where, prefix] of [['', ''], [' (a public route)', '/public']] as const) {
		await held(`tickets for Ann${where}`, `${prefix}/tickets`, 'ann', 200, 'in A');
		await held(`tickets for Bob${where}`, `${prefix}/tickets`, 'bob', 200, 'in B');
		await held(`memos for Ann${where}`, `${prefix}/memos`, 'ann', 200, 'of Ann');
		await held(`memos for Bob${where}`, `${prefix}/memos`, 'bob', 200, 'of Bob');
		// The role `system` in a sign-in is nobody's: whoever claims it holds nothing (ACCESS-2c-2).
		await held(`memos for somebody who claims the app's own role${where}`, `${prefix}/memos`, "a role of the app's own", 403, 'not_granted');
		await held(`tickets in no workspace${where}`, `${prefix}/tickets`, 'ann in no workspace', 400, 'workspace_required');
		await held(`memos in no workspace${where}`, `${prefix}/memos`, 'ann in no workspace', 400, 'workspace_required');
		// A ticket's list brings its memo, and a memo is one person's.
		await held(`tickets for a key with no person${where}`, `${prefix}/tickets`, 'a key with no person', 403, 'person_required');
		await held(`memos for a key with no person${where}`, `${prefix}/memos`, 'a key with no person', 403, 'person_required');
		await held(`tickets for a key with no person and no workspace${where}`, `${prefix}/tickets`, 'a key with no person and no workspace', 400, 'workspace_required');
		await held(`tickets for nobody${where}`, `${prefix}/tickets`, null, 401, 'unauthenticated');
		await held(`memos for nobody${where}`, `${prefix}/memos`, null, 401, 'unauthenticated');
	}
	// The workspace's own rows are the key's to read: those of A that `custom-fields.ts` made, and not Bob's.
	await held('warehouses for a key with no person', '/warehouses?sort_by=name&sort_order=asc', 'a key with no person', 200, 'North,South');
	// Nobody, on every other kind of route.
	await held('a list nobody owns, for nobody', '/accounts', null, 401, 'unauthenticated');
	for (const [step, method, path, status, body] of [
		['create for nobody', 'POST', '/memos', 401, { title: 'x' }],
		['find for nobody', 'GET', `/tickets/${MISSING}`, 401, undefined],
		['find by a malformed id for nobody', 'GET', '/tickets/nope', 401, undefined],
		['update for nobody', 'PATCH', `/memos/${MISSING}`, 401, { title: 'x' }],
		['delete for nobody', 'DELETE', `/memos/${MISSING}`, 401, undefined],
		['a public route that reads nothing, for nobody', 'GET', '/public/open', 200, undefined],
		['an unknown route for nobody', 'GET', '/nope', 404, undefined],
		['the OpenAPI document for nobody', 'GET', '/docs-json', 200, undefined],
	] as const) {
		answers(status, await send(step, method, path, body === undefined ? undefined : { json: body }, null), step);
	}
	const created = 'create a ticket in no workspace';
	answers(400, await send(created, 'POST', '/tickets', { json: { title: 'x' } }, 'ann in no workspace'), created);
	// The tenant's own table asks for no tenant: whoever may create one makes one, and its event is the new one's (TEN-2).
	const founded = 'create a household in no workspace';
	const household = await send(founded, 'POST', '/households', { json: { name: 'Nobody home', slug: 'nobody-home' } }, 'a key with no person and no workspace');
	answers(201, household, founded);
	const [event] = await recorded('events: a household made in no workspace', ['household.created']);
	if (event!.tenant_id !== idOf(household, founded)) throw new Error(`requests: the event of '${founded}' is in ${String(event!.tenant_id)}`);
}

/**
 * UNIQUE-1: two people in two workspaces each hold "Taxes"; one person holds it once, and a `code` is one for both. A deleted
 * row's name and code are free again.
 */
async function onePerPerson(send: Send, { recorded }: AppDatabase): Promise<void> {
	const wish = async (status: number, step: string, as: Who, method: string, path: string, json?: object): Promise<Answer> => {
		const answer = await send(step, method, path, json === undefined ? undefined : { json }, as);
		answers(status, answer, step);
		return answer;
	};
	for (const as of ['ann', 'bob in A', 'ann in B', 'bob'] as const) {
		const id = idOf(await wish(201, `wish "Taxes" for ${as}`, as, 'POST', '/wishes', { name: 'Taxes' }), 'a wish');
		await wish(200, `update the wish of ${as}`, as, 'PATCH', `/wishes/${id}`, { name: 'Taxes' });
		await wish(200, `the wishes of ${as}`, as, 'GET', '/wishes');
	}
	await wish(409, 'wish: a name Ann holds already is 409', 'ann', 'POST', '/wishes', { name: 'Taxes' });
	const rent = idOf(await wish(201, 'wish with a code', 'ann', 'POST', '/wishes', { name: 'Rent', code: 'K1' }), 'a wish');
	await wish(409, 'wish: an update to a name Ann holds is 409', 'ann', 'PATCH', `/wishes/${rent}`, { name: 'Taxes' });
	await wish(409, "wish: a code of another person's is 409", 'bob in A', 'POST', '/wishes', { name: 'Car', code: 'K1' });
	await wish(201, 'wish: the code in another workspace', 'bob', 'POST', '/wishes', { name: 'Car', code: 'K1' });
	await wish(204, 'delete the wish with a code', 'ann', 'DELETE', `/wishes/${rent}`);
	await wish(201, "wish: a deleted row's name and code are free again", 'ann', 'POST', '/wishes', { name: 'Rent', code: 'K1' });
	const written = ['created', 'updated'].map((write) => `wish.${write}`);
	await recorded('events: the wishes made and updated, and none for a 409', [
		...[1, 2, 3, 4].flatMap(() => written),
		'wish.created',
		'wish.created',
		'wish.deleted',
		'wish.created',
	]);
}

/**
 * DATE-1: a moment names its zone and a time on a wall has none, whatever zone the app runs in (`serve` starts the two in
 * two). The transcript masks a timestamp, so what each must be is stated here.
 */
async function times(send: Send, stated: (status: number, ...request: Parameters<Send>) => Promise<Answer>): Promise<void> {
	const holds = (step: string, answer: Answer, expected: Record<string, unknown>): void => {
		const row = answer.body as Record<string, unknown>;
		for (const [key, value] of Object.entries(expected)) {
			if (row[key] !== value) throw new Error(`requests: '${step}' answered ${key} ${JSON.stringify(row[key])}, not ${JSON.stringify(value)}`);
		}
	};
	const found = async (step: string, query: string, names: string): Promise<void> => {
		const { items } = (await stated(200, step, 'GET', `/accounts/search?${query}&sort_by=name&sort_order=asc`)).body as { items: { name: string }[] };
		if (items.map((row) => row.name).join() !== names) throw new Error(`requests: '${step}' found ${JSON.stringify(items.map((row) => row.name))}, not '${names}'`);
	};
	const WALL_CLOCK = 'expected a time with no zone, as 2027-03-12T09:30:00';
	const MOMENT = 'expected a moment with its zone, as 2027-03-12T09:30:00Z';
	const create = (name: string, more: object) => ({ json: { name, status: 'active', ...more } });
	// The gate's self-test makes the Hono app answer a create of an account with 200, which the comparison names. So the 201
	// isn't stated here, only that the account was made.
	const make = async (step: string, name: string, more: object): Promise<Answer> => {
		const answer = await send(step, 'POST', '/accounts', create(name, more));
		if (answer.status !== 200) answers(201, answer, step);
		return answer;
	};

	const written = 'create: a time on a wall and a moment with an offset';
	const timed = await make(written, 'Timed', { opensAt: '2027-03-12T09:30', signedAt: '2027-03-12T23:00:00-05:00' });
	const read = { opensAt: '2027-03-12T09:30:00.000Z', signedAt: '2027-03-13T04:00:00.000Z' };
	holds(written, timed, read);
	const again = 'create: a moment and a time on a wall read and sent back are the same';
	holds(again, await make(again, 'Sent back', read), read);
	for (const [step, more, said] of [
		['create: a null where a moment is required is 400', { signedAt: null }, MOMENT],
		['create: a moment with no zone is 400', { signedAt: '2027-03-12T09:30:00' }, MOMENT],
		['create: a day for a moment is 400', { signedAt: '2027-03-12' }, MOMENT],
		['create: an offset for a time on a wall is 400', { opensAt: '2027-03-12T09:30:00+01:00' }, WALL_CLOCK],
	] as const) {
		says(said, await stated(400, step, 'POST', '/accounts', create('Refused', more)), step);
	}

	await found('search: the time on a wall', 'opensAt=2027-03-12T09:30:00', 'Sent back,Timed');
	await found('search: the moment a row was made', `createdAt=${encodeURIComponent((timed.body as { createdAt: string }).createdAt)}`, 'Timed');
	says(MOMENT, await stated(400, 'search: a day is no moment', 'GET', '/accounts/search?createdAt=2027-03-12'), 'search: a day is no moment');

	// A day goes out as it came in: created, found, listed, filtered and updated, in both zones.
	const DAY = 'expected a day, as 2027-03-12';
	const made = 'create: a day';
	const day = await make(made, 'Dated', { openedOn: '2027-03-12' });
	holds(made, day, { openedOn: '2027-03-12' });
	const id = (day.body as { id: string }).id;
	holds('find: a day', await stated(200, 'find: a day', 'GET', `/accounts/${id}`), { openedOn: '2027-03-12' });
	const listed = (await stated(200, 'list: a day', 'GET', '/accounts?pageSize=100')).body as { items: { id: string; openedOn: string }[] };
	holds('list: a day', { ...day, body: listed.items.find((row) => row.id === id) }, { openedOn: '2027-03-12' });
	await found('search: the day', 'openedOn=2027-03-12', 'Dated');
	says(DAY, await stated(400, 'search: a moment is no day', 'GET', '/accounts/search?openedOn=2027-03-12T23:00:00-05:00'), 'search: a moment is no day');
	holds('update: a day', await stated(200, 'update: a day', 'PATCH', `/accounts/${id}`, { json: { openedOn: '2027-03-28' } }), { openedOn: '2027-03-28' });
	for (const [step, openedOn] of [
		['create: a null where a day is required is 400', null],
		['create: a day in another order is 400', '03/04/2027'],
		['create: a moment for a day is 400', '2027-03-12T00:00:00Z'],
		['create: the 30th of February is 400', '2027-02-30'],
	] as const) {
		says(DAY, await stated(400, step, 'POST', '/accounts', create('Refused', { openedOn })), step);
	}

	// A range: `from` and `to` take the value, `over` and `under` leave it out, and a row with no value is in none.
	const wall = '2027-03-12T09:30:00';
	for (const [word, names] of [['from', 'Sent back,Timed'], ['to', 'Sent back,Timed'], ['over', ''], ['under', '']] as const) {
		await found(`search: a time on a wall ${word}`, `opensAt.${word}=${wall}`, names);
	}
	await found('search: a time on a wall, both ends', 'opensAt.over=2027-03-12T09:00:00&opensAt.under=2027-03-12T10:00:00', 'Sent back,Timed');
	await found('search: a day, from and to', 'openedOn.from=2027-03-28&openedOn.to=2027-03-28', 'Dated');
	const at = encodeURIComponent((timed.body as { createdAt: string }).createdAt);
	await found('search: a moment, from and to', `createdAt.from=${at}&createdAt.to=${at}`, 'Timed');
	await found('search: a moment over', `createdAt.over=${at}`, 'Dated,Sent back');
	await found('search: ranges on two columns and an exact filter', 'status=active&opensAt.from=2027-03-01T00:00:00&openedOn.from=2000-01-01', 'Sent back,Timed');
	await found('search: a range that can hold nothing', 'opensAt.from=2027-03-13T00:00:00&opensAt.to=2027-03-01T00:00:00', '');
	for (const [step, query, said] of [
		['from and over', `opensAt.from=${wall}&opensAt.over=${wall}`, "A range takes 'from' or 'over', not both."],
		['a word there is not', `opensAt.eq=${wall}`, "A range has no 'eq': it takes from, to, over and under."],
		['a day is no end of a moment', 'createdAt.from=2027-03-01', 'expected a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999'],
		['a value and a range', `opensAt=${wall}&opensAt.over=${wall}`, 'Give this filter a value to match or a range, not both.'],
		['a type with no order', 'status.over=active', 'Invalid option: expected one of "active"|"inactive"'],
	] as const) {
		says(said, await stated(400, `search: ${step} is 400`, 'GET', `/accounts/search?${query}`), step);
	}
	for (const query of ['page.from=1', `opensAt%5Bover%5D=${wall}`, '__proto__.over=1', 'name.over=a', 'sort_by.over=x']) {
		await stated(400, `search: ${query} is 400`, 'GET', `/accounts/search?${query}`);
	}
}

/**
 * NUM-1: a decimal and an integer are read by their type, range or not: a body, a flat child's, a part's and a filter.
 * Each refusal names the field and writes nothing. An exponent comes back as Postgres writes it, and a NUL, which only
 * the database refuses, is a 400 too.
 */
async function numbers(send: Send, stated: (status: number, ...request: Parameters<Send>) => Promise<Answer>, { recorded }: AppDatabase): Promise<void> {
	const DECIMAL = 'expected a number, as 12.50';
	const ROUNDED = 'expected a number; one this long or this large goes as text, "1200.50"';
	const INTEGER = 'expected a whole number from -2147483648 to 2147483647';
	const refused = async (step: string, method: string, path: string, json: object | undefined, field: string, said: string) => {
		const answer = await stated(400, step, method, path, json && ('raw' in json ? (json as { raw: string }) : { json }));
		says(said, answer, step);
		const named = (answer.body as { issues: { path?: unknown }[] }).issues.map((issue) => [issue.path].flat().join('.')).join();
		if (named !== field) throw new Error(`requests: '${step}' named '${named}', not '${field}'`);
	};
	const holds = (step: string, answer: Answer, expected: Record<string, unknown>): string => {
		const row = answer.body as Record<string, unknown>;
		for (const [key, value] of Object.entries(expected)) {
			if (row[key] !== value) throw new Error(`requests: '${step}' answered ${key} ${JSON.stringify(row[key])}, not ${JSON.stringify(value)}`);
		}
		return row.id as string;
	};
	const create = (more: object) => ({ name: 'Refused', status: 'active', ...more });

	const made = 'numbers: create with a decimal as a JSON number';
	// Its status isn't stated: the gate's self-test answers this create with 200, and the comparison names that.
	const id = holds(made, await send(made, 'POST', '/accounts', { json: { name: 'Counted', status: 'active', amount: 12.5, seats: 2 } }), { amount: '12.5', seats: 2 });
	const small = 'numbers: an update with a small number, which JSON writes with an exponent';
	holds(small, await stated(200, small, 'PATCH', `/accounts/${id}`, { json: { amount: 0.0000001 } }), { amount: '0.0000001' });
	for (const query of ['amount=1e-7', 'amount.from=1e-7&amount.to=1E-7']) {
		const step = `numbers: search ${query}`;
		const { items } = (await stated(200, step, 'GET', `/accounts/search?${query}`)).body as { items: { id: string }[] };
		if (items.map((row) => row.id).join() !== id) throw new Error(`requests: '${step}' found ${JSON.stringify(items)}`);
	}
	const long = 'numbers: an update with more digits than a number holds, as text';
	holds(long, await stated(200, long, 'PATCH', `/accounts/${id}`, { json: { amount: '12345678901234567890.12' } }), { amount: '12345678901234567890.12' });

	for (const [what, amount, said] of [
		['letters', 'abc', DECIMAL],
		['NaN', 'NaN', DECIMAL],
		['Infinity', 'Infinity', DECIMAL],
		['a hexadecimal', '0x10', DECIMAL],
		['an underscore', '1_000', DECIMAL],
		['a comma', '12,50', DECIMAL],
		['no text', '', DECIMAL],
		['a list', ['1'], DECIMAL],
		['a boolean', true, DECIMAL],
		['an object', {}, DECIMAL],
		['null', null, DECIMAL],
		['101 digits', '9'.repeat(101), 'expected a number of at most 100 digits'],
		['past every double', '1e400', 'expected a number up to 1.7e308'],
	] as const) {
		await refused(`numbers: create, a decimal that is ${what}, is 400`, 'POST', '/accounts', create({ amount }), 'amount', said);
		await refused(`numbers: update, a decimal that is ${what}, is 400`, 'PATCH', `/accounts/${id}`, { amount }, 'amount', said);
	}
	await refused('numbers: a JSON number a double has rounded is 400', 'POST', '/accounts', { raw: '{"name":"Refused","status":"active","amount":12345678901234567890.12}' }, 'amount', ROUNDED);
	await refused('numbers: a ranged decimal that is NaN is 400', 'POST', '/accounts', create({ discountPercent: 'NaN' }), 'discountPercent', DECIMAL);
	await refused('numbers: search by NaN is 400', 'GET', '/accounts/search?amount=NaN', undefined, 'amount', DECIMAL);

	// An integer: a letter's, a family child's flat body, with no range.
	const letter = holds('numbers: create a letter', await stated(201, 'numbers: create a letter', 'POST', '/letters', { json: { subject: 'Count', pages: 2147483647 } }), { pages: 2147483647 });
	for (const [what, pages] of [['a fraction', 1.5], ['past 32 bits', 2147483648], ['a text', '7'], ['null', null], ['a list', [1]]] as const) {
		await refused(`numbers: create a letter, pages that are ${what}, is 400`, 'POST', '/letters', { subject: 'Refused', pages }, 'pages', INTEGER);
		await refused(`numbers: update a letter, pages that are ${what}, is 400`, 'PATCH', `/letters/${letter}`, { pages }, 'pages', INTEGER);
	}
	await refused('numbers: past the lower limit of a ranged integer', 'POST', '/accounts', create({ seats: 1.5 }), 'seats', INTEGER);
	const below = 'numbers: a declared bound keeps the words that name it';
	says('Too small: expected number to be >=0', await stated(400, below, 'POST', '/accounts', { json: create({ seats: -1 }) }), below);

	// A part's own create and update are the way into its numbers.
	const contact = idOf(await stated(201, 'numbers: create a contact', 'POST', '/contacts', { json: { email: 'counted@initech.test', accountId: id } }), 'create a contact');
	const note = idOf(await stated(201, 'numbers: create a note', 'POST', '/notes', { json: { body: 'counted', contactId: contact } }), 'create a note');
	const lined = 'numbers: create a line with an exponent';
	const line = holds(lined, await stated(201, lined, 'POST', '/note_lines', { json: { text: 'one', noteId: note, quantity: '1e3' } }), { quantity: '1000' });
	await refused('numbers: create a line with NaN is 400', 'POST', '/note_lines', { text: 'two', noteId: note, quantity: 'NaN' }, 'quantity', DECIMAL);
	await refused('numbers: update a line with a comma is 400', 'PATCH', `/note_lines/${line}`, { quantity: '1,5' }, 'quantity', DECIMAL);
	const cleared = 'numbers: null where the column takes none';
	holds(cleared, await stated(200, cleared, 'PATCH', `/note_lines/${line}`, { json: { quantity: null } }), { quantity: null });

	// A NUL is found by Postgres, in a text, in JSON and in a search.
	for (const [step, method, path, json] of [
		['numbers: a NUL in a name is 400', 'POST', '/accounts', create({ name: 'a\u0000b' })],
		['numbers: a NUL in a JSON value is 400', 'PATCH', `/accounts/${id}`, { extra: { a: 'b\u0000' } }],
		['numbers: a NUL in a search is 400', 'GET', '/accounts/search?search=%00', undefined],
	] as const) {
		const { body } = await stated(400, step, method, path, json && { json });
		if ((body as { code?: string }).code !== 'invalid_character') throw new Error(`requests: '${step}' answered ${JSON.stringify(body)}`);
	}
	const row = 'numbers: what was refused wrote nothing';
	holds(row, await stated(200, row, 'GET', `/accounts/${id}`), { amount: '12345678901234567890.12', seats: 2, name: 'Counted', extra: null });
	await recorded('events: numbers, and none for what was refused', [
		'account.created',
		'account.updated',
		'account.field_changed',
		'account.updated',
		'account.field_changed',
		'letter.created',
		'message.created',
		'contact.created',
		'contact_created',
		'note.created',
		'note_line.created',
		'note_line.updated',
		'note_line.field_changed',
	]);
}

/**
 * A write names only a row its writer can read (REF-2). Cy, in Ann's workspace, and Bob, in another, each point a row of
 * their own at one they can't see: Ann's, another workspace's, a deleted one. Each is answered as an id that names nothing
 * is, nothing is written, and Ann can still delete hers. Bob does it from a row that is in no workspace.
 */
async function namingAnothersRow(send: Send, { recorded, sql }: AppDatabase): Promise<void> {
	const ask = async (status: number, step: string, method: string, path: string, json: object | undefined, as: Who): Promise<Answer> => {
		const at = `naming a row: ${step}`;
		const answer = await send(at, method, path, json && { json }, as);
		answers(status, answer, at);
		return answer;
	};
	const make = async (step: string, path: string, json: object, as: Who) => idOf(await ask(201, step, 'POST', path, json, as), step);
	const memo = await make('Ann makes a memo', '/memos', { title: 'for Ann alone' }, 'ann');
	const hers = await make('Ann makes a plan', '/plans', { title: 'for Ann alone' }, 'ann');
	const elsewhere = await make('Bob makes a plan', '/plans', { title: 'in B' }, 'bob');
	const deleted = await make('Cy makes a plan', '/plans', { title: 'dropped' }, 'cy');
	await ask(204, 'Cy deletes a plan of their own', 'DELETE', `/plans/${deleted}`, undefined, 'cy');
	const ticket = await make('Cy makes a ticket', '/tickets', { title: 'of Cy' }, 'cy');
	const reminder = await make('Bob makes a reminder', '/reminders', { title: 'of Bob' }, 'bob');
	await recorded('events: the rows somebody will point at another', [
		'memo.created',
		'plan.created',
		'plan.created',
		'plan.created',
		'plan.deleted',
		'ticket.created',
		'reminder.created',
	]);

	for (const [who, path, row, key, hidden] of [
		['cy', '/tickets', ticket, 'memoId', [["Ann's memo", memo]]],
		['cy', '/tickets', ticket, 'planId', [["Ann's plan", hers], ["another workspace's plan", elsewhere], ['a deleted plan', deleted]]],
		['bob', '/reminders', reminder, 'memoId', [["Ann's memo", memo]]],
	] as const) {
		for (const [does, method, at, more] of [['makes', 'POST', path, { title: 'x' }], ['points', 'PATCH', `${path}/${row}`, {}]] as const) {
			const refused = async (what: string, named: string) => {
				const { body } = await ask(422, `${who} ${does} ${path} at ${what} by ${key}`, method, at, { ...more, [key]: named }, who);
				if (JSON.stringify(body).includes(named)) throw new Error(`requests: ${who} is told the id of ${what}: ${JSON.stringify(body)}`);
				return JSON.stringify(body);
			};
			const unknown = await refused('a row that is not there', MISSING);
			if (!unknown.includes('foreign_key_violation')) throw new Error(`requests: an unknown ${key} was refused as something else: ${unknown}`);
			for (const [what, named] of hidden) {
				const said = await refused(what, named);
				if (said !== unknown) throw new Error(`requests: ${what} was answered ${said}, and an id that names nothing ${unknown}`);
			}
		}
	}
	await recorded('events: none for a row that could not be named', []);
	const [pointing] = await sql(
		'SELECT (SELECT count(*) FROM tickets WHERE memo_id IS NOT NULL OR plan_id IS NOT NULL) + (SELECT count(*) FROM reminders WHERE memo_id IS NOT NULL) AS n',
	);
	if (Number(pointing!.n) !== 0) throw new Error(`requests: ${String(pointing!.n)} rows point at one their writer can't read`);

	await ask(204, 'Ann deletes her memo', 'DELETE', `/memos/${memo}`, undefined, 'ann');
	await recorded('events: Ann could delete her memo', ['memo.deleted']);
}

/**
 * Asked of the Hono app alone, outside the comparison: `connect` runs behind the requester step, which answers a sign-in
 * that fails. Without the step the request reads as nobody's and is a 401, which is what the Nest target answers to a
 * sign-in that fails on any route, so no answer of the two is compared here.
 */
export async function connectRunsBehindItsStep(base: string, signal: AbortSignal): Promise<string[]> {
	const step = 'connect: a sign-in that fails is a 500';
	// The key `usage/api-keys.ts` throws on: the same text there, which is copied into the projects and can't be imported here.
	const res = await fetch(`${base}/auth/acme-mail/connect`, { headers: { 'x-api-key': 'a key the sign-in fails on' }, redirect: 'manual', signal });
	return res.status === 500 ? [] : [`'${step}' should answer 500, and was answered ${res.status} ${await res.text()}`];
}

/** A connect that started: the `state` the provider will send back, and the cookie the browser was given. */
interface Started {
	readonly state: string;
	/** `name=value`, as the browser sends it back. */
	readonly cookie: string;
	readonly name: string;
	readonly value: string;
}

/**
 * Connecting an outside account (AUTH-2), against a made-up provider: Ann and Bob connect it, and every way a connect or
 * its callback is refused. The starter's `connection` belongs to a person, so nothing here says anything of a workspace's
 * connections.
 */
async function connecting(send: Send, { recorded, saved, sql, wrong }: AppDatabase): Promise<void> {
	const PROVIDER = '/auth/acme-mail';
	/** Where the provider sends the browser back: `AUTH_REDIRECT_URI_BASE`'s. */
	const REDIRECT_URI = 'https://app.example.test/auth/acme-mail/callback';
	const ATTRIBUTES = '; Path=/; HttpOnly; SameSite=Lax; Max-Age=';
	const check = (step: string, right: boolean, expected: string, answer: Answer) => {
		if (!right) wrong(`'${step}' should ${expected}, and was answered ${answer.status} ${JSON.stringify(answer)}`);
	};
	/** A request held to its status and to what its body says. */
	const told = async (status: number, says: Record<string, string>, step: string, path: string, as: Who = 'ann', cookie?: string): Promise<Answer> => {
		const answer = await send(step, 'GET', path, undefined, as, cookie);
		const body = (answer.body ?? {}) as Record<string, unknown>;
		check(step, answer.status === status && Object.entries(says).every(([key, value]) => body[key] === value), `answer ${status} ${JSON.stringify(says)}`, answer);
		return answer;
	};
	/** A refused connect gives no cookie. */
	const refused = async (status: number, says: Record<string, string>, step: string, path: string, as: Who = 'ann') => {
		const answer = await told(status, says, step, path, as);
		check(step, answer.setCookie.length === 0, 'give no cookie', answer);
	};
	/** A connect that starts: a 302 to the provider's consent page, and one cookie for this state. */
	const started = async (step: string, query = '', as: Who = 'ann'): Promise<Started> => {
		const answer = await send(step, 'GET', `${PROVIDER}/connect${query}`, undefined, as);
		const to = URL.canParse(answer.location ?? '') ? new URL(answer.location!) : null;
		const state = to?.searchParams.get('state') ?? '';
		check(
			step,
			answer.status === 302 && to?.origin === 'https://provider.example.test' && to.pathname === '/authorize' && state !== '' && to.searchParams.get('redirect_uri') === REDIRECT_URI,
			"send the browser to the provider's consent page, with a state and the callback's address",
			answer,
		);
		const [, name = '', value = '', age = '0'] = /^(__Host-oauth-connect-[0-9a-f]+)=([\w-]+); Path=\/; HttpOnly; SameSite=Lax; Max-Age=(\d+); Secure$/.exec(answer.setCookie[0] ?? '') ?? [];
		check(step, answer.setCookie.length === 1 && name !== '' && Number(age) > 0, 'give one cookie, HttpOnly, Lax and Secure', answer);
		return { state, cookie: `${name}=${value}`, name, value };
	};
	const callback = (query: Record<string, string>) => `${PROVIDER}/callback?${new URLSearchParams(query)}`;
	/** Every callback that names a state takes its cookie back, refused or not. */
	const forgot = (step: string, answer: Answer, name?: string) => {
		const [line = ''] = answer.setCookie;
		const removes = name === undefined ? line.startsWith('__Host-oauth-connect-') && line.includes(`=${ATTRIBUTES}0; Secure`) : line === `${name}=${ATTRIBUTES}0; Secure`;
		check(step, answer.setCookie.length === 1 && removes, 'remove the cookie of its state', answer);
	};
	const nothingSaved = async (step: string, answer: Answer) => {
		const [{ count } = {}] = await sql('SELECT count(*)::int AS count FROM connections');
		check(step, count === 0, 'save nothing', answer);
	};
	/** A callback refused with a 403, after which nothing is saved. */
	const turnedAway = async (step: string, state: string, cookie: string | undefined, name?: string, as: Who = 'ann') => {
		const answer = await told(403, { code: 'oauth_connect_refused' }, step, callback({ code: 'c1', state }), as, cookie);
		forgot(step, answer, name);
		await nothingSaved(step, answer);
	};

	// Starting. Ann's first connect is finished at the end, so it names no page of the app.
	const first = await started('connect: Ann is sent to the provider');
	await refused(401, { code: 'unauthenticated' }, 'connect: nobody is a 401', `${PROVIDER}/connect`, null);
	await refused(403, { code: 'person_required' }, 'connect: a key with a role and no person is a 403', `${PROVIDER}/connect`, 'a key with no person');
	await refused(404, { error: 'Not Found' }, 'connect: an unknown provider is a 404', '/auth/nobody-mail/connect');
	const offSite = { code: 'redirect_not_a_path' };
	await refused(400, offSite, 'connect: a redirect to another site is a 400', `${PROVIDER}/connect?redirect=${encodeURIComponent('https://evil.example/page')}`);
	await refused(400, offSite, 'connect: a redirect to //another host is a 400', `${PROVIDER}/connect?redirect=${encodeURIComponent('//evil.example')}`);
	await refused(400, offSite, 'connect: a repeated redirect is a 400', `${PROVIDER}/connect?redirect=/a&redirect=/b`);
	const paged = await started('connect: a redirect to a page of the app', `?redirect=${encodeURIComponent('/settings/mail')}`);

	// Callbacks that are refused. Each takes a state of its own, because a state works once.
	const noState = 'callback: no state is a 400';
	const unnamed = await told(400, { message: "Missing 'state' query param" }, noState, callback({ code: 'c1' }), 'ann', first.cookie);
	check(noState, unnamed.setCookie.length === 0, 'give no cookie line', unnamed);
	await nothingSaved(noState, unnamed);
	const cancelled = 'callback: a cancelled sign-in, with no code, is a 400';
	const gaveUp = await told(400, { message: "Missing 'code' query param" }, cancelled, callback({ error: 'access_denied', state: first.state }), 'ann', first.cookie);
	forgot(cancelled, gaveUp, first.name);
	await nothingSaved(cancelled, gaveUp);
	await turnedAway('callback: an unknown state is a 403', 'not-a-state', first.cookie);
	const bare = await started('connect: for a callback with no cookie');
	await turnedAway('callback: no cookie is a 403', bare.state, undefined, bare.name);
	const elsewhere = await started("connect: for a callback with another connect's cookie");
	await turnedAway("callback: another connect's cookie is a 403", elsewhere.state, first.cookie, elsewhere.name);
	const forged = await started("connect: for a callback with another connect's key");
	await turnedAway("callback: another connect's key under this cookie's name is a 403", forged.state, `${forged.name}=${first.value}`, forged.name);
	const bobs = await started('connect: for a callback that Bob makes');
	await turnedAway("callback: Bob signed in on Ann's connect is a 403", bobs.state, bobs.cookie, bobs.name, 'bob');
	const stranger = 'callback: an unknown provider is a 404';
	const nowhere = await told(404, { error: 'Not Found' }, stranger, `/auth/nobody-mail/callback?${new URLSearchParams({ code: 'c1', state: first.state })}`, 'ann', first.cookie);
	await nothingSaved(stranger, nowhere);
	const thrown = await started('connect: for a callback the provider throws on');
	const threw = 'callback: a provider that throws is a 500';
	const failed = await told(500, { message: 'Internal server error' }, threw, callback({ code: 'broken', state: thrown.state }), 'ann', thrown.cookie);
	forgot(threw, failed, thrown.name);
	await nothingSaved(threw, failed);

	// Connects that finish. One account, Ann's, whose tokens are kept as ciphertext.
	const finished = async (step: string, connect: Started, code: string, as: Who, to: string) => {
		const answer = await send(step, 'GET', callback({ code, state: connect.state }), undefined, as, connect.cookie);
		check(step, answer.status === 302 && answer.location === to, `send the browser to ${to}`, answer);
		forgot(step, answer, connect.name);
		const rows = await saved(`${step}: what is saved`);
		const row = rows[0] ?? {};
		check(
			step,
			rows.length === 1 && row.user_id === ANN && row.provider === 'acme-mail' && row.external_account_id === `account-of-${code}` && typeof row.access_token_encrypted === 'string' && row.access_token_encrypted !== '' && !/(access|refresh)-for-/.test(JSON.stringify(rows)),
			`leave one connection, Ann's, of the account ${code} names, with no token in it as text (${JSON.stringify(rows)})`,
			answer,
		);
		return rows;
	};
	const kept = JSON.stringify(await finished('callback: Ann finishes the connect', paged, 'c2', 'ann', '/settings/mail'));
	const again = 'callback: a used state is a 403';
	const used = await told(403, { code: 'oauth_connect_refused' }, again, callback({ code: 'c3', state: paged.state }), 'ann', paged.cookie);
	forgot(again, used, paged.name);
	check(again, JSON.stringify(await sql('SELECT * FROM connections ORDER BY created_at, provider')) === kept, 'leave the connection as it was', used);
	await finished('callback: nobody signed in finishes the connect Ann started', first, 'c4', null, '/settings/connections?connected=acme-mail');
	const inA = await started('connect: Ann starts in her workspace');
	// Saved as hers: a connection belongs to a person, whatever workspace she was in.
	await finished('callback: Ann comes back signed in with no workspace, and the account is saved as hers', inA, 'c5', 'ann in no workspace', '/settings/connections?connected=acme-mail');
	await recorded('events: none for connecting an account', []);
}

export async function requests(send: Send, database: AppDatabase): Promise<void> {
	const { recorded, sql } = database;
	// Every request below is Ann's unless it says whose.
	for (const insert of keysFor(Object.keys(PEOPLE) as (keyof typeof PEOPLE)[])) await sql(insert);

	/** A request held to its status, whatever the other app answers. */
	const stated = async (status: number, ...request: Parameters<Send>): Promise<Answer> => {
		const answer = await send(...request);
		answers(status, answer, request[0]);
		return answer;
	};

	// Accounts: create, and each create refusal.
	const initech = idOf(await send('create an account', 'POST', '/accounts', { json: { name: 'Initech', status: 'active' } }), 'create');
	const initrode = idOf(await send('create a second account', 'POST', '/accounts', { json: { name: 'Initrode', status: 'inactive' } }), 'create');
	await send('create: a taken name is 409 unique', 'POST', '/accounts', { json: { name: 'Initech', status: 'active' } });
	await recorded('events: two creates, and none for the 409', ['account.created', 'account.created']);

	await onePerPerson(send, database);
	await send('create: no name is 400', 'POST', '/accounts', { json: { status: 'active' } });
	await send('create: an unknown enum value is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'gone' } });
	const broken = 'create: values that break a rule are 422';
	answers(422, await send(broken, 'POST', '/accounts', { json: { name: 'Hooli', status: 'inactive', seats: 3 } }), broken);
	await send('create: a number outside its range is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'active', seats: 501 } });
	await send('create: a decimal outside its range is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'active', discountPercent: '100.5' } });
	await send('create: an array body is 400', 'POST', '/accounts', { json: [] });
	await send('create: malformed JSON is 400', 'POST', '/accounts', { raw: '{"name":' });
	const saysJson = async (step: string, method: string, path: string, body: { raw: string; type?: string | null }) => {
		const { message } = (await stated(400, step, method, path, body)).body as { message: string };
		if (message !== 'Send the body as JSON, with the header content-type: application/json.') throw new Error(`requests: '${step}' said ${message}`);
	};
	await saysJson('create: not JSON is 400', 'POST', '/accounts', { raw: 'name=Hooli', type: 'text/plain' });
	await saysJson('create: a form is 400', 'POST', '/accounts', { raw: 'name=Hooli&status=active', type: 'application/x-www-form-urlencoded' });

	// Reads.
	await send('find', 'GET', `/accounts/${initech}`);
	await send('find: include allowed', 'GET', `/accounts/${initech}?include=contacts`);
	await send('find: include not allowed', 'GET', `/accounts/${initech}?include=owner`);
	await send('find: a malformed id is 400', 'GET', '/accounts/not-a-uuid');
	await send('find: a missing row is 404', 'GET', `/accounts/${MISSING}`);
	await send('list', 'GET', '/accounts');
	await send('list: paged and sorted', 'GET', '/accounts?page=2&pageSize=1&sort_by=name&sort_order=asc');
	await send('list: include allowed', 'GET', '/accounts?include=contacts');
	await send('list: include not allowed', 'GET', '/accounts?include=owner');
	await stated(200, 'list: a page size over the cap is clamped', 'GET', '/accounts?pageSize=500');
	await send('list: a trailing slash lists', 'GET', '/accounts/');
	await send('search: by a filter', 'GET', '/accounts/search?status=inactive');
	await send('search: by text', 'GET', '/accounts/search?search=Init');
	await send('search: a bad filter value is 400', 'GET', '/accounts/search?status=gone');

	// HTTP-1: a read takes the keys its route declares, and says so.
	const LIST = 'page, cursor, pageSize, sort_by, sort_order';
	const filtered = 'list: a key it does not take is 400, and named';
	says(`Unknown 'status'. This request takes ${LIST}, include. Its filters are on its search: status, createdAt, opensAt, openedOn, amount, search.`, await stated(400, filtered, 'GET', '/accounts?status=active'), filtered);
	const misspelt = 'search: a key it does not take is 400, and named';
	says(`Unknown 'stauts'. This request takes ${LIST}, status, createdAt, opensAt, openedOn, amount, search.`, await stated(400, misspelt, 'GET', '/accounts/search?stauts=inactive'), misspelt);
	const stray = 'find: a key it does not take is 400, and named';
	says(`Unknown 'status', 'id'. This request takes include.`, await stated(400, stray, 'GET', `/accounts/${initech}?status=active&id=${initrode}`), stray);
	const unsearched = 'list contacts: a key it does not take, with no search to name';
	says(`Unknown 'email'. This request takes ${LIST}, include.`, await stated(400, unsearched, 'GET', '/contacts?email=x'), unsearched);
	await stated(400, 'list: a repeated include is 400', 'GET', '/accounts?include=contacts&include=owner');
	await stated(400, 'find: a repeated include is 400', 'GET', `/accounts/${initech}?include=contacts&include=owner`);
	await stated(400, 'find: a malformed id and a stray key', 'GET', '/accounts/not-a-uuid?status=active');
	await stated(400, 'update: a malformed id and a bad value', 'PATCH', '/accounts/not-a-uuid', { json: { status: 'gone' } });
	await stated(400, 'list: a sort by no column is 400', 'GET', '/accounts?sort_by=nmae');
	await stated(400, 'search: a sort by no column is 400', 'GET', '/accounts/search?status=inactive&sort_by=nmae');
	await stated(200, 'list: an empty sort is none', 'GET', '/accounts?sort_by=');

	// Updates.
	await send('update', 'PATCH', `/accounts/${initech}`, { json: { name: 'Initech 2' } });
	await send('update: a taken name is 409 unique', 'PATCH', `/accounts/${initech}`, { json: { name: 'Initrode' } });
	await send('update: an unknown enum value is 400', 'PATCH', `/accounts/${initech}`, { json: { status: 'gone' } });
	await send('update: values that break a rule are 422', 'PATCH', `/accounts/${initech}`, { json: { status: 'inactive', seats: 3 } });
	await send('update: a malformed id is 400', 'PATCH', '/accounts/not-a-uuid', { json: { name: 'x' } });
	await send('update: a missing row is 404', 'PATCH', `/accounts/${MISSING}`, { json: { name: 'x' } });
	await recorded('events: one update', ['account.updated', 'account.field_changed']);

	// HTTP-1: an update that asks for nothing changes nothing, `updated_at` and the events included.
	const asIs = async (step: string, answer: Answer): Promise<void> => {
		const found = await send(`${step}: the row as it was`, 'GET', `/accounts/${initech}`);
		if (JSON.stringify(found.body) !== JSON.stringify(untouched)) throw new Error(`requests: '${step}' (${answer.status}) changed the row: ${JSON.stringify(found.body)}`);
	};
	const { body: untouched } = await stated(200, 'find the updated account', 'GET', `/accounts/${initech}`);
	const empty = await stated(200, 'update: with no field is the row as it is', 'PATCH', `/accounts/${initech}`, { json: {} });
	if ((empty.body as { updatedAt: string }).updatedAt !== (untouched as { updatedAt: string }).updatedAt) throw new Error('requests: an empty update moved updated_at');
	await asIs('an empty update', empty);
	await stated(200, 'update: with no body is the same', 'PATCH', `/accounts/${initech}`);
	await stated(404, 'update: with no field, of a missing row, is 404', 'PATCH', `/accounts/${MISSING}`, { json: {} });
	const unknown = await send('update: that knows none of its keys', 'PATCH', `/accounts/${initech}`, { json: { nmae: 'x' } });
	if (unknown.status >= 500) throw new Error(`requests: an update that knows none of its keys crashed: ${unknown.status}`);
	await asIs('an update that knows none of its keys', unknown);
	// `fetch` sends text without a content type as text/plain: read as nothing, it was a 200 that changed nothing.
	await saysJson('update: JSON with no content type is 400', 'PATCH', `/accounts/${initech}`, { raw: '{"name":"Lost"}', type: null });
	await saysJson('update: a form is 400', 'PATCH', `/accounts/${initech}`, { raw: 'name=Lost', type: 'application/x-www-form-urlencoded' });
	await saysJson('update: not JSON, under a malformed id', 'PATCH', '/accounts/not-a-uuid', { raw: 'x', type: 'text/plain' });
	await asIs('a refused body', unknown);
	// HTTP-1: a body holds the keys its route takes, and says so: a misspelt one, and those the server owns.
	const ACCOUNT_KEYS = 'name, status, seats, discountPercent, opensAt, signedAt, openedOn, amount, extra';
	const refusesKeys = async (step: string, method: string, path: string, json: object, unknownKeys: string, takes: string): Promise<void> => {
		says(`Unknown ${unknownKeys}. This request takes ${takes}.`, await stated(400, step, method, path, { json }), step);
	};
	await refusesKeys('create: a misspelt field is 400, and named', 'POST', '/accounts', { name: 'Hooli', status: 'active', saets: 3 }, "'saets'", ACCOUNT_KEYS);
	await refusesKeys('update: one key known and one not is 400', 'PATCH', `/accounts/${initech}`, { name: 'Lost', nmae: 'x' }, "'nmae'", ACCOUNT_KEYS);
	await refusesKeys('update: an id in the body is 400', 'PATCH', `/accounts/${initech}`, { id: initrode, name: 'Lost' }, "'id'", ACCOUNT_KEYS);
	await refusesKeys('update: the row sent back whole is 400', 'PATCH', `/accounts/${initech}`, untouched as object, "'id', 'createdAt', 'updatedAt'", ACCOUNT_KEYS);
	await asIs('a body with a key it does not take', unknown);
	await recorded('events: none for an update of nothing, or a refused one', []);

	// HTTP-1: an answer holds the keys the document lists for it, and a contact's vendor columns are in none.
	const { components } = (await stated(200, 'the document the answers are held to', 'GET', '/docs-json')).body as { components: { schemas: Record<string, { properties: object }> } };
	const holds = (step: string, row: unknown, dto: string): void => {
		const [has, lists] = [Object.keys(row as object).sort().join(), Object.keys(components.schemas[dto]!.properties).sort().join()];
		if (has !== lists) throw new Error(`requests: '${step}' holds ${has}, and ${dto} lists ${lists}`);
	};
	const itemsOf = ({ body }: Answer): unknown[] => (body as { items: unknown[] }).items;

	// Contacts: a foreign key, an entity with no include allowlist.
	await send('create a contact: a missing account is 422', 'POST', '/contacts', { json: { email: 'o@x.test', accountId: MISSING } });
	const made = await send('create a contact', 'POST', '/contacts', { json: { email: 'c@initech.test', accountId: initech } });
	const contact = idOf(made, 'create a contact');
	holds('create a contact', made.body, 'ContactOutputDto');
	await sql(`UPDATE contacts SET provider = 'crm', provider_metadata = '{"raw":"what the vendor sent"}' WHERE id = '${contact}'`);
	holds('find a contact', (await stated(200, 'find a contact', 'GET', `/contacts/${contact}`)).body, 'ContactDetailedDto');
	await send('find a contact: any include is 400', 'GET', `/contacts/${contact}?include=account`);
	const withContacts = await stated(200, 'find an account with its contacts', 'GET', `/accounts/${initech}?include=contacts`);
	holds('find an account with its contacts', (withContacts.body as { contacts: unknown[] }).contacts[0], 'ContactOutputDto');
	const listed = (await stated(200, 'list accounts with their contacts', 'GET', '/accounts?include=contacts&sort_by=name&sort_order=asc')).body as { items: { contacts: unknown[] }[] };
	holds('list accounts with their contacts', listed.items.find((a) => a.contacts.length > 0)!.contacts[0], 'ContactOutputDto');
	holds('update a contact', (await stated(200, 'update a contact with nothing', 'PATCH', `/contacts/${contact}`, { json: {} })).body, 'ContactOutputDto');
	await stated(400, 'list contacts: a sort by a column no answer holds is 400', 'GET', '/contacts?sort_by=provider');
	const note = idOf(await send('create a note about the contact', 'POST', '/notes', { json: { body: 'call back', contactId: contact } }), 'create a note');
	await stated(200, 'find a note: its contact is a reference', 'GET', `/notes/${note}`);
	const widened = (await stated(200, 'find a note with its contact', 'GET', `/notes/${note}?include=contact`)).body as { contact: unknown };
	holds('find a note with its contact', widened.contact, 'ContactOutputDto');
	const page = itemsOf(await stated(200, 'list notes with their contact', 'GET', '/notes?include=contact')) as { contact: unknown }[];
	holds('list notes with their contact', page[0]!.contact, 'ContactOutputDto');

	// HTTP-1: an update with nothing to set, on a table without `updated_at` to set for it. Each names what it leaves alone.
	const same = async (step: string, path: string, json: object | undefined, row: object): Promise<void> => {
		const { body } = await stated(200, step, 'PATCH', path, json && { json });
		const wrong = Object.entries(row).filter(([key, value]) => JSON.stringify((body as Record<string, unknown>)[key]) !== JSON.stringify(value));
		if (wrong.length > 0) throw new Error(`requests: '${step}' answered ${JSON.stringify(body)}, not ${JSON.stringify(row)}`);
	};
	const asked = { id: note, body: 'call back', contactId: contact };
	await same('no timestamps: an update with no field is the row as it is', `/notes/${note}`, {}, asked);
	await same('no timestamps: an update with no body is too', `/notes/${note}`, undefined, asked);
	const strange = await send('no timestamps: an update that knows none of its keys', 'PATCH', `/notes/${note}`, { json: { bdoy: 'x' } });
	if (strange.status >= 500) throw new Error(`requests: an update that knows none of its keys crashed: ${strange.status}`);
	await same('no timestamps: and it changed nothing', `/notes/${note}`, {}, asked);
	await stated(404, 'no timestamps: an update with no field, of a missing row, is 404', 'PATCH', `/notes/${MISSING}`, { json: {} });
	await stated(422, 'no timestamps: an update that names only a missing contact is 422', 'PATCH', `/notes/${note}`, { json: { contactId: MISSING } });
	await refusesKeys('no timestamps: an unknown key is 400, and named', 'PATCH', `/notes/${note}`, { bdoy: 'x' }, "'bdoy'", 'contactId, body');

	// A part under an owner that is deleted (LAYER-3): it can't be put there, and one that is there is gone with it.
	const other = idOf(await send('create a second note', 'POST', '/notes', { json: { body: 'gone soon', contactId: contact } }), 'create a second note');
	const noteLine = idOf(await stated(201, 'create a line of the note', 'POST', '/note_lines', { json: { text: 'one', noteId: note } }), 'create a line');
	// In SQL: a delete's empty answer is a known difference already, and once is enough.
	await sql(`UPDATE notes SET deleted_at = now() WHERE id = '${other}'`);
	const refusedOwner = (answer: Answer, step: string): void => {
		if ((answer.body as { code?: string }).code !== 'foreign_key_violation') throw new Error(`requests: '${step}' answered ${JSON.stringify(answer.body)}`);
	};
	refusedOwner(await stated(422, 'create a line under a deleted note is 422', 'POST', '/note_lines', { json: { text: 'two', noteId: other } }), 'create a line under a deleted note');
	refusedOwner(await stated(422, 'move a line under a deleted note is 422', 'PATCH', `/note_lines/${noteLine}`, { json: { noteId: other } }), 'move a line under a deleted note');
	await stated(404, 'a missing line, moved under a deleted note, is 404', 'PATCH', `/note_lines/${MISSING}`, { json: { noteId: other } });
	await same('a part: an update with no field is the row as it is', `/note_lines/${noteLine}`, {}, { id: noteLine, text: 'one', noteId: note, code: null, contactId: null });
	await sql(`UPDATE notes SET deleted_at = now() WHERE id = '${note}'`);
	await stated(404, 'a part of a deleted owner: an update with no field is 404', 'PATCH', `/note_lines/${noteLine}`, { json: {} });
	await sql(`DELETE FROM notes WHERE id IN ('${note}', '${other}')`);

	// The same of a family child, whose row is two: empty means that neither half has anything to set.
	const sent = await stated(201, 'create a letter', 'POST', '/letters', { json: { subject: 'Offer', pages: 2 } });
	const letter = idOf(sent, 'create a letter');
	holds('create a letter', sent.body, 'LetterOutputDto');
	await sql(`UPDATE messages SET provider = 'crm', provider_metadata = '{"raw":"what the vendor sent"}' WHERE id = '${letter}'`);
	const flat = { id: letter, kind: 'letter', subject: 'Offer', pages: 2 };
	await same('a family child: an update with no field is the flat row as it is', `/letters/${letter}`, {}, flat);
	await same("a family child: an update of the base's half alone", `/letters/${letter}`, { subject: 'Reply' }, { ...flat, subject: 'Reply' });
	await same("a family child: an update of its own half alone", `/letters/${letter}`, { pages: 3 }, { ...flat, subject: 'Reply', pages: 3 });
	await stated(404, 'a family child: an update with no field, of a missing row, is 404', 'PATCH', `/letters/${MISSING}`, { json: {} });
	await same('a base with no timestamps: an update with no field is the row as it is', `/messages/${letter}`, {}, { id: letter, kind: 'letter', subject: 'Reply' });
	holds('find a letter', (await stated(200, 'find a letter', 'GET', `/letters/${letter}`)).body, 'LetterOutputDto');
	holds('list letters', itemsOf(await stated(200, 'list letters', 'GET', '/letters?sort_by=subject'))[0], 'LetterOutputDto');
	holds('search letters', itemsOf(await stated(200, 'search letters', 'GET', '/letters/search?pages=3'))[0], 'LetterOutputDto');
	await stated(400, 'list letters: a sort by a column its base keeps back is 400', 'GET', '/letters?sort_by=provider');
	await refusesKeys('a family child: a kind in the body is 400', 'PATCH', `/letters/${letter}`, { pages: 4, kind: 'call' }, "'kind'", 'subject, pages');
	await sql(`DELETE FROM messages WHERE id = '${letter}'`);
	await send('update a contact: a missing account is 422', 'PATCH', `/contacts/${contact}`, { json: { accountId: MISSING } });
	await recorded('events: a contact, with its declared one, a note, and a letter under both its names', [
		'contact.created',
		'contact_created',
		'note.created',
		'note.created',
		'note_line.created',
		// One create and two updates of three: an update with nothing to set records nothing. A changed field of the base is
		// announced under both names, one of the letter's own under its own.
		...['created', 'updated', 'updated', 'field_changed'].flatMap((write) => [`letter.${write}`, `message.${write}`]),
		'letter.field_changed',
	]);
	// The database refuses the declared event only. The lifecycle one was accepted before it, and goes with the row.
	await sql("ALTER TABLE domain_events ADD CONSTRAINT no_contact_created CHECK (type <> 'contact_created') NOT VALID");
	await send('create a contact: its event is refused, so the create is a 500', 'POST', '/contacts', { json: { email: 'lost@initech.test', accountId: initech } });
	await sql('ALTER TABLE domain_events DROP CONSTRAINT no_contact_created');
	await recorded('events: none for a create that failed', []);

	// PART-4: a note and its lines in one request. Each refusal says which line, and leaves no note, line or event.
	const withLines = (...lines: object[]) => ({ json: { body: 'with lines', contactId: contact, lines } });
	const saved = (await stated(201, 'create a note with three lines', 'POST', '/notes', withLines({ text: 'b' }, { text: 'a', code: 'L1', contactId: contact }, { text: 'c' }))).body as {
		lines: { text: string }[];
	};
	if (saved.lines.map((l) => l.text).join() !== 'b,a,c') database.wrong(`"create a note with three lines" answered ${JSON.stringify(saved.lines)}`);
	await recorded('events: a note and its three lines', ['note.created', 'note_line.created', 'note_line.created', 'note_line.created']);
	const stored = async () => [await sql('SELECT count(*)::int AS n FROM notes'), await sql('SELECT count(*)::int AS n FROM note_lines')];
	const before = JSON.stringify(await stored());
	const at = async (status: number, step: string, fields: string, ...lines: object[]) => {
		const answer = await stated(status, step, 'POST', '/notes', withLines(...lines));
		const said = (answer.body as { fields?: string }).fields;
		if (said !== fields) database.wrong(`"${step}" said it was at ${JSON.stringify(said)}, not ${JSON.stringify(fields)}`);
	};
	await at(422, 'a third line that names no contact is 422 at that line', 'lines.2.contactId', { text: 'x' }, { text: 'y' }, { text: 'z', contactId: MISSING });
	await at(409, 'a line with a code another has is 409 at that line', 'lines.1.code', { text: 'x' }, { text: 'y', code: 'L1' });
	await stated(400, 'a line with no text is 400', 'POST', '/notes', withLines({ text: 'x' }, {}));
	await stated(400, 'a line that names its note is 400', 'POST', '/notes', withLines({ text: 'x', noteId: MISSING }));
	await stated(400, '101 lines is 400', 'POST', '/notes', withLines(...Array.from({ length: 101 }, () => ({ text: 'x' }))));
	if (JSON.stringify(await stored()) !== before) database.wrong('"a note with a refused line" stored a note or a line');
	await recorded('events: none for a note whose line was refused', []);
	// The saved note and its line name the contact, which is deleted below. The lines go with their note.
	await sql("DELETE FROM notes WHERE body = 'with lines'");
	holds('list contacts', itemsOf(await stated(200, 'list contacts', 'GET', '/contacts'))[0], 'ContactSummaryDto');

	// Deletes.
	await send('delete: a referenced account is 409', 'DELETE', `/accounts/${initech}`);
	await stated(204, 'delete a contact', 'DELETE', `/contacts/${contact}`);
	await stated(204, 'delete an account', 'DELETE', `/accounts/${initech}`);
	await send('delete: a deleted row again is 404', 'DELETE', `/accounts/${initech}`);
	await send('delete: a missing row is 404', 'DELETE', `/accounts/${MISSING}`);
	await send('delete: a malformed id is 400', 'DELETE', '/accounts/not-a-uuid');
	await send('find: a deleted row is 404', 'GET', `/accounts/${initech}`);
	await stated(204, 'delete the second account', 'DELETE', `/accounts/${initrode}`);
	await recorded('events: three deletes, and none for a refused, a repeated or a missing one', ['contact.deleted', 'account.deleted', 'account.deleted']);

	// Versions (VERSION-1): a draft is written like any row; a frozen version, and what is under it, answers 409.
	const list = idOf(await send('create a price list', 'POST', '/price_lists', { json: { name: 'Retail' } }), 'create a price list');
	const version = idOf(
		await send('create a version: a draft', 'POST', '/price_list_versions', { json: { priceListId: list, currency: 'EUR' } }),
		'create a version',
	);
	const owned = { priceListId: list, currency: 'EUR', number: 9, liveFrom: '2026-01-01T00:00:00Z' };
	await refusesKeys('create a version: its number and its times are never input', 'POST', '/price_list_versions', owned, "'number', 'liveFrom'", 'priceListId, currency, label, lines');
	await send('create a version: a second draft is 409 unique', 'POST', '/price_list_versions', { json: { priceListId: list, currency: 'USD' } });
	const line = idOf(
		await send('create a line in the draft', 'POST', '/price_list_lines', { json: { priceListVersionId: version, code: 'A1' } }),
		'create a line',
	);
	await same('update a draft version with no field is the row as it is', `/price_list_versions/${version}`, {}, { id: version, currency: 'EUR', number: null, frozenAt: null });
	await sql(`update price_list_versions set number = 1, frozen_at = '2026-01-01T00:00:00Z', live_from = '2026-01-01T00:00:00Z' where id = '${version}'`);
	await send('update a frozen version is 409', 'PATCH', `/price_list_versions/${version}`, { json: { currency: 'USD' } });
	// Nothing to set is an update all the same, and a frozen version takes none (HTTP-1 in LAYER-3's order).
	await stated(409, 'update a frozen version with no field is 409', 'PATCH', `/price_list_versions/${version}`, { json: {} });
	await stated(409, 'update a line of a frozen version with no field is 409', 'PATCH', `/price_list_lines/${line}`, { json: {} });
	await stated(404, 'update a version that is not there with no field is 404', 'PATCH', `/price_list_versions/${MISSING}`, { json: {} });
	await send('update a frozen version: its label alone', 'PATCH', `/price_list_versions/${version}`, { json: { label: 'Spring' } });
	await send('update a line of a frozen version is 409', 'PATCH', `/price_list_lines/${line}`, { json: { code: 'B2' } });
	await send('create a line in a frozen version is 409', 'POST', '/price_list_lines', { json: { priceListVersionId: version, code: 'C3' } });
	await send('delete a line of a frozen version is 409', 'DELETE', `/price_list_lines/${line}`);
	await send('delete a frozen version is 409', 'DELETE', `/price_list_versions/${version}`);
	await recorded('events: a list, its version, a line and a new label, and none for a refused write', [
		'price_list.created',
		'price_list_version.created',
		'price_list_line.created',
		'price_list_version.updated',
		'price_list_version.field_changed',
	]);
	await send('find a price list: its versions are not in it', 'GET', `/price_lists/${list}`);
	await send('find a price list with its live version', 'GET', `/price_lists/${list}?include=liveVersion.lines`);

	await times(send, stated);
	await recorded('events: three accounts with times and one update of a day, and none for a refused one', [
		'account.created',
		'account.created',
		'account.created',
		'account.updated',
		'account.field_changed',
	]);

	await numbers(send, stated, database);

	await customFields(send, database);

	await whoIsAsking(send, database);

	await namingAnothersRow(send, database);

	await connecting(send, database);

	await stated(400, 'search: a bracket query key', 'GET', '/accounts/search?status[in]=active');

	// Outside any route.
	await send('an unknown route is 404', 'GET', '/nope?x=1');
	await send('an unknown method is 404', 'PUT', '/accounts');
	await send('a body over 100kb is 413', 'POST', '/accounts', { raw: JSON.stringify({ name: 'x'.repeat(200 * 1024) }) });

	// The document: its examples hold fixed uuids, so it comes before any body that differs.
	documents(await stated(200, 'the OpenAPI document', 'GET', '/docs-json'));

	// The bodies that differ on purpose (`known-differences.ts`), last.
	await send('list: a path in another case', 'GET', '/ACCOUNTS');
	await send('search: a filter named __proto__', 'GET', '/accounts/search?__proto__=1');
}
