/**
 * The Hono parity gate's request script (H-1c, `docs/specs/H-1.md`): run once against the Nest target and once
 * against the pattern-stack + Hono app, each on its own empty database, which the script seeds itself (the same rows,
 * in the same order, so the masked ids line up). Every route's success path and each refusal: 404, 400 invalid input,
 * 409 unique, 409 still referenced, 422 foreign key, 422 a broken rule, an include not allowed, a malformed `:id`; then the answers Nest
 * gives outside any route (unknown route, too large, trailing slash). `exec` runs SQL on the app's own database, for a
 * state no route reaches yet (a version is published through its service until LAYER-5 gives it a route). The steps whose bodies differ on purpose
 * (`known-differences.ts`) come last, so a differing body can't shift the id masks of a step after it.
 *
 * Step names are unique: the transcripts are compared by them.
 *
 * Between requests it states the events the last ones recorded (`recorded`, LAYER-3): each app is held to that list, and
 * the two apps' event rows are compared like any answer.
 */
import type { Answer } from '../_parity-diff';

export type Send = (step: string, method: string, path: string, body?: { json: unknown } | { raw: string; type?: string }) => Promise<Answer>;

/** What the script can do to one app beside sending it a request. */
export interface AppDatabase {
	/** The types of the events recorded since the last call must be `types`, in any order; their rows join the transcript. */
	recorded: (step: string, types: string[]) => Promise<void>;
	/** A statement on the app's own database. */
	sql: (statement: string) => Promise<void>;
}

const MISSING = '00000000-0000-4000-8000-000000000000';

const idOf = (answer: Answer, what: string): string => {
	const id = (answer.body as { id?: unknown } | null)?.id;
	if (typeof id !== 'string') throw new Error(`requests: ${what} answered no id: ${JSON.stringify(answer)}`);
	return id;
};

/** Two apps that both answer 500 agree, so a refusal new to both is held to its status too. */
const answers = (status: number, answer: Answer, step: string): void => {
	if (answer.status !== status) throw new Error(`requests: '${step}' answered ${answer.status}: ${JSON.stringify(answer.body)}`);
};

export async function requests(send: Send, { recorded, sql }: AppDatabase): Promise<void> {
	// Accounts: create, and each create refusal.
	const initech = idOf(await send('create an account', 'POST', '/accounts', { json: { name: 'Initech', status: 'active' } }), 'create');
	const initrode = idOf(await send('create a second account', 'POST', '/accounts', { json: { name: 'Initrode', status: 'inactive' } }), 'create');
	await send('create: a taken name is 409 unique', 'POST', '/accounts', { json: { name: 'Initech', status: 'active' } });
	await recorded('events: two creates, and none for the 409', ['account.created', 'account.created']);
	await send('create: no name is 400', 'POST', '/accounts', { json: { status: 'active' } });
	await send('create: an unknown enum value is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'gone' } });
	const broken = 'create: values that break a rule are 422';
	answers(422, await send(broken, 'POST', '/accounts', { json: { name: 'Hooli', status: 'inactive', seats: 3 } }), broken);
	await send('create: a number outside its range is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'active', seats: 501 } });
	await send('create: a decimal outside its range is 400', 'POST', '/accounts', { json: { name: 'Hooli', status: 'active', discountPercent: '100.5' } });
	await send('create: an array body is 400', 'POST', '/accounts', { json: [] });
	await send('create: malformed JSON is 400', 'POST', '/accounts', { raw: '{"name":' });
	await send('create: not JSON is an empty body (400)', 'POST', '/accounts', { raw: 'name=Hooli', type: 'text/plain' });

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
	await send('list: a page size over the cap is 400', 'GET', '/accounts?pageSize=500');
	await send('list: a trailing slash lists', 'GET', '/accounts/');
	await send('search: by a filter', 'GET', '/accounts/search?status=inactive');
	await send('search: by text', 'GET', '/accounts/search?search=Init');
	await send('search: a bad filter value is 400', 'GET', '/accounts/search?status=gone');

	// Updates.
	await send('update', 'PATCH', `/accounts/${initech}`, { json: { name: 'Initech 2' } });
	await send('update: a taken name is 409 unique', 'PATCH', `/accounts/${initech}`, { json: { name: 'Initrode' } });
	await send('update: an unknown enum value is 400', 'PATCH', `/accounts/${initech}`, { json: { status: 'gone' } });
	await send('update: values that break a rule are 422', 'PATCH', `/accounts/${initech}`, { json: { status: 'inactive', seats: 3 } });
	await send('update: a malformed id is 400', 'PATCH', '/accounts/not-a-uuid', { json: { name: 'x' } });
	await send('update: a missing row is 404', 'PATCH', `/accounts/${MISSING}`, { json: { name: 'x' } });
	await recorded('events: one update', ['account.updated', 'account.field_changed']);

	// Contacts: a foreign key, an entity with no include allowlist.
	await send('create a contact: a missing account is 422', 'POST', '/contacts', { json: { email: 'o@x.test', accountId: MISSING } });
	const contact = idOf(
		await send('create a contact', 'POST', '/contacts', { json: { email: 'c@initech.test', accountId: initech } }),
		'create a contact',
	);
	await send('find a contact', 'GET', `/contacts/${contact}`);
	await send('find a contact: any include is 400', 'GET', `/contacts/${contact}?include=account`);
	await send('find an account with its contacts', 'GET', `/accounts/${initech}?include=contacts`);
	await send('list accounts with their contacts', 'GET', '/accounts?include=contacts');
	await send('update a contact: a missing account is 422', 'PATCH', `/contacts/${contact}`, { json: { accountId: MISSING } });
	await recorded('events: a contact, with its declared one', ['contact.created', 'contact_created']);
	// The database refuses the declared event only. The lifecycle one was accepted before it, and goes with the row.
	await sql("ALTER TABLE domain_events ADD CONSTRAINT no_contact_created CHECK (type <> 'contact_created') NOT VALID");
	await send('create a contact: its event is refused, so the create is a 500', 'POST', '/contacts', { json: { email: 'lost@initech.test', accountId: initech } });
	await sql('ALTER TABLE domain_events DROP CONSTRAINT no_contact_created');
	await recorded('events: none for a create that failed', []);
	await send('list contacts', 'GET', '/contacts');

	// Deletes.
	await send('delete: a referenced account is 409', 'DELETE', `/accounts/${initech}`);
	await send('delete a contact', 'DELETE', `/contacts/${contact}`);
	await send('delete an account', 'DELETE', `/accounts/${initech}`);
	await send('delete: a deleted row again is 404', 'DELETE', `/accounts/${initech}`);
	await send('delete: a missing row is 404', 'DELETE', `/accounts/${MISSING}`);
	await send('delete: a malformed id is 400', 'DELETE', '/accounts/not-a-uuid');
	await send('find: a deleted row is 404', 'GET', `/accounts/${initech}`);
	await send('delete the second account', 'DELETE', `/accounts/${initrode}`);
	await recorded('events: three deletes, and none for a refused, a repeated or a missing one', ['contact.deleted', 'account.deleted', 'account.deleted']);

	// Versions (VERSION-1): a draft is written like any row; a frozen version, and what is under it, answers 409.
	const list = idOf(await send('create a price list', 'POST', '/price_lists', { json: { name: 'Retail' } }), 'create a price list');
	const version = idOf(
		await send('create a version: a draft, whatever the body says', 'POST', '/price_list_versions', {
			json: { priceListId: list, currency: 'EUR', number: 9, liveFrom: '2026-01-01T00:00:00Z' },
		}),
		'create a version',
	);
	await send('create a version: a second draft is 409 unique', 'POST', '/price_list_versions', { json: { priceListId: list, currency: 'USD' } });
	const line = idOf(
		await send('create a line in the draft', 'POST', '/price_list_lines', { json: { priceListVersionId: version, code: 'A1' } }),
		'create a line',
	);
	await sql(`update price_list_versions set number = 1, frozen_at = '2026-01-01T00:00:00Z', live_from = '2026-01-01T00:00:00Z' where id = '${version}'`);
	await send('update a frozen version is 409', 'PATCH', `/price_list_versions/${version}`, { json: { currency: 'USD' } });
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

	// Outside any route.
	await send('an unknown route is 404', 'GET', '/nope?x=1');
	await send('an unknown method is 404', 'PUT', '/accounts');
	await send('a body over 100kb is 413', 'POST', '/accounts', { raw: JSON.stringify({ name: 'x'.repeat(200 * 1024) }) });

	// The document: its examples hold fixed uuids, so it comes before any body that differs.
	await send('the OpenAPI document', 'GET', '/docs-json');

	// The bodies that differ on purpose (`known-differences.ts`), last.
	await send('list: a path in another case', 'GET', '/ACCOUNTS');
	await send('search: a bracket query key', 'GET', '/accounts/search?status[in]=active');
}
