/**
 * Custom field values over HTTP (FIELDS-2), part of the parity gate's request script (`requests.ts`): every request to
 * both targets. Two apps that are both wrong agree, so each step also says what it is to answer: its status, the `fields`
 * of the record, or the path of each problem.
 *
 * `customer.yaml` has the fields, `field_definition.yaml` defines them, `field_option.yaml` holds the options and
 * `warehouse.yaml` and `memo.yaml`, whose rows are one person's, are what a reference points at. Ann is in workspace A, Bob in B.
 */
import type { Answer } from '../_parity-diff';
import type { AppDatabase, Send, Who } from './requests';

const MISSING = '00000000-0000-4000-8000-000000000000';

type Row = Record<string, unknown> & { id: string; updatedAt: string; fields: Record<string, unknown> };
interface Refused {
	code?: string;
	message?: string;
	issues?: { path: string; code: string; message: string }[];
}

/** Keys in order, so a comparison doesn't hang on how an object was built. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, v: unknown) =>
		v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
	);

const same = (got: unknown, wanted: unknown, step: string): void => {
	if (canonical(got) !== canonical(wanted)) throw new Error(`custom fields: '${step}' got ${canonical(got)}, not ${canonical(wanted)}`);
};

export async function customFields(send: Send, { sql, recorded }: AppDatabase): Promise<void> {
	const ask = async (status: number, step: string, method: string, path: string, body?: Parameters<Send>[3], as?: Who): Promise<Answer> => {
		const answer = await send(`custom fields: ${step}`, method, path, body, as);
		if (answer.status !== status) throw new Error(`custom fields: '${step}' answered ${answer.status}, not ${status}: ${JSON.stringify(answer.body)}`);
		return answer;
	};
	const post = async (step: string, path: string, json: object, as?: Who): Promise<string> =>
		((await ask(201, step, 'POST', path, { json }, as)).body as { id: string }).id;

	// What a workspace defines, through the definitions' own routes.
	const define = (key: string, type: string, entityType = 'customer') =>
		post(`define ${entityType}.${key}`, '/field_definitions', { entityType, key, type, label: key.toUpperCase() });
	const field: Record<string, string> = {};
	for (const [key, type] of [
		['note', 'text'],
		['budget', 'number'],
		['vip', 'boolean'],
		['start_day', 'date'],
		['call', 'moment'],
		['stage', 'option'],
		['tags', 'options'],
		['main_warehouse', 'warehouse'],
		['other_warehouse', 'warehouse'],
		['diary', 'memo'],
	] as const) {
		field[key] = await define(key, type);
	}
	field.rating = await define('rating', 'number', 'warehouse');
	const option: Record<string, string> = {};
	const addOption = async (of: string, key: string, position: number) => {
		option[`${of}.${key}`] = await post(`add the option ${of}.${key}`, '/field_options', { fieldId: field[of], key, position, label: key.toUpperCase() });
	};
	await addOption('stage', 'won', 1);
	await addOption('stage', 'lost', 2);
	// By position, which is not the alphabet.
	await addOption('tags', 'rent', 1);
	await addOption('tags', 'travel', 2);
	// Without a position: after the last one.
	const last = await ask(201, 'add the option tags.food', 'POST', '/field_options', { json: { fieldId: field.tags, key: 'food', label: 'FOOD' } });
	same((last.body as { position: number }).position, 3, 'an option left without a position goes after the last one');
	option['tags.food'] = (last.body as { id: string }).id;
	await ask(409, 'a second field of one key', 'POST', '/field_definitions', { json: { entityType: 'customer', key: 'budget', type: 'text', label: 'x' } });
	await ask(400, 'a field of a type there is not', 'POST', '/field_definitions', { json: { entityType: 'customer', key: 'j', type: 'json', label: 'x' } });
	await ask(400, 'an option key of 300 characters', 'POST', '/field_options', { json: { fieldId: field.stage, key: 'k'.repeat(300), position: 9, label: 'x' } });
	await ask(409, 'an option key twice', 'POST', '/field_options', { json: { fieldId: field.stage, key: 'won', position: 9, label: 'x' } });

	const home = await post('create a warehouse', '/warehouses', { name: 'North' });
	const other = await post('create a second warehouse', '/warehouses', { name: 'South' });
	const theirs = await post("create Bob's warehouse", '/warehouses', { name: 'East' }, 'bob');
	const hers = await post('create a memo', '/memos', { title: 'of Ann' });
	const his = await post("create Bob's memo", '/memos', { title: 'of Bob' }, 'bob');

	// What fields there are.
	const options = (of: string, ...keys: string[]) => keys.map((key) => ({ id: option[`${of}.${key}`], key, label: key.toUpperCase() }));
	const described = (key: string, type: string, more: object = {}) => ({ id: field[key], key, label: key.toUpperCase(), type, ...more });
	const DESCRIBED = [
		described('budget', 'number'),
		described('call', 'moment'),
		described('diary', 'memo'),
		described('main_warehouse', 'warehouse'),
		described('note', 'text'),
		described('other_warehouse', 'warehouse'),
		described('stage', 'option', { options: options('stage', 'won', 'lost') }),
		described('start_day', 'date'),
		described('tags', 'options', { options: options('tags', 'rent', 'travel', 'food') }),
		described('vip', 'boolean'),
	];
	same((await ask(200, 'the fields of a customer', 'GET', '/customers/custom-fields')).body, DESCRIBED, 'the fields of a customer');
	same((await ask(200, 'the fields of a warehouse', 'GET', '/warehouses/custom-fields')).body, [described('rating', 'number')], 'the fields of a warehouse');
	same((await ask(200, 'the fields of a customer, for Bob', 'GET', '/customers/custom-fields', undefined, 'bob')).body, [], "Bob's workspace has none");
	await ask(400, 'the fields, with a query key they do not take', 'GET', '/customers/custom-fields?entityType=warehouse');

	await recorded('custom fields: events of what was defined', [
		...Array.from({ length: 11 }, () => 'field_definition.created'),
		...Array.from({ length: 5 }, () => 'field_option.created'),
		...Array.from({ length: 3 }, () => 'warehouse.created'),
		'memo.created',
		'memo.created',
	]);

	// A record with every type.
	const EVERY = {
		note: 'hello',
		budget: '1200.50',
		vip: false,
		start_day: '2027-03-12',
		call: '2027-03-12T11:30:00+02:00',
		stage: 'won',
		tags: ['food', 'rent'],
		main_warehouse: home,
		other_warehouse: other,
	};
	const KEPT = { ...EVERY, call: '2027-03-12T09:30:00.000Z', tags: ['rent', 'food'] };
	const created = (await ask(201, 'create with every type', 'POST', '/customers', { json: { name: 'Acme', status: 'open', fields: EVERY } })).body as Row;
	same(created.fields, KEPT, 'create with every type');
	const id = created.id;
	const at = `/customers/${id}`;
	for (const [step, json] of [
		['create with no fields', {}],
		['create with empty fields', { fields: {} }],
		['create with each field empty', { fields: { note: '', budget: null, tags: [], stage: null, main_warehouse: '' } }],
	] as const) {
		same(((await ask(201, step, 'POST', '/customers', { json: { name: step, status: 'open', ...json } })).body as Row).fields, {}, step);
	}

	const read = async (step: string): Promise<Row> => (await ask(200, step, 'GET', at)).body as Row;
	same((await read('find it')).fields, KEPT, 'find it');
	const listed = async (step: string): Promise<Row[]> => ((await ask(200, step, 'GET', '/customers?sort_by=name&sort_order=asc')).body as { items: Row[] }).items;
	const list = await listed('list them');
	same(list.length, 4, 'the records');
	same(list.map((row) => row.fields), list.map((row) => (row.id === id ? KEPT : {})), 'list them');

	/** The events of the writes so far, and what each `field_changed` of them says, by its field. */
	const changes = async (step: string, types: string[]): Promise<Record<string, { from: unknown; to: unknown }>> => {
		const rows = await recorded(`custom fields: ${step}`, types);
		return Object.fromEntries(
			rows
				.filter((row) => String(row.type) === 'customer.field_changed')
				.map((row) => {
					const { fieldName, oldValue, newValue } = row.payload as { fieldName: string; oldValue: unknown; newValue: unknown };
					return [fieldName, { from: oldValue, to: newValue }];
				}),
		);
	};
	const createdRows = await recorded('custom fields: events of the creates', Array.from({ length: 4 }, () => 'customer.created'));
	const heldByCreated = createdRows.find((row) => row.aggregate_id === id)!.payload as { snapshot: Row };
	same(heldByCreated.snapshot.fields, KEPT, 'the created event holds the fields');

	// Changed, one of each, the rest left as they are.
	const patch = async (step: string, json: object): Promise<Row> => (await ask(200, step, 'PATCH', at, { json })).body as Row;
	const changed = await patch('update every type', {
		fields: {
			note: 'bye',
			budget: 42,
			vip: true,
			start_day: '2028-02-29',
			call: '2027-12-31T23:30:00-01:00',
			stage: 'lost',
			tags: ['travel'],
			main_warehouse: other,
			other_warehouse: home,
		},
	});
	const CHANGED = {
		note: 'bye',
		budget: '42',
		vip: true,
		start_day: '2028-02-29',
		call: '2028-01-01T00:30:00.000Z',
		stage: 'lost',
		tags: ['travel'],
		main_warehouse: other,
		other_warehouse: home,
	};
	same(changed.fields, CHANGED, 'update every type');
	same((await read('find the updated')).fields, CHANGED, 'find the updated');
	if (!(changed.updatedAt > created.updatedAt)) throw new Error(`custom fields: an update of fields alone left updatedAt at ${changed.updatedAt}`);
	const told = await changes('events of the update', ['customer.updated', ...Object.keys(CHANGED).map(() => 'customer.field_changed')]);
	same(Object.keys(told).sort(), Object.keys(CHANGED).map((key) => `fields.${key}`).sort(), 'a change for each field');
	same(told['fields.budget'], { from: '1200.50', to: '42' }, 'from and to of a number');
	same(told['fields.tags'], { from: ['rent', 'food'], to: ['travel'] }, 'from and to of choices');

	const renamed = await patch('update a column alone', { name: 'Acme 2' });
	same([renamed.name, renamed.fields], ['Acme 2', CHANGED], 'update a column alone');
	same(Object.keys(await changes('events of the column', ['customer.updated', 'customer.field_changed'])), ['name'], 'no change about fields');

	// An update that asks for nothing changes nothing.
	for (const [step, json] of [
		['update with no field', {}],
		['update with empty fields', { fields: {} }],
	] as const) {
		const asked = await patch(step, json);
		same([asked.fields, asked.updatedAt], [CHANGED, renamed.updatedAt], step);
	}
	await changes('events of the empty updates', []);

	// Empty is no row.
	const cleared = await patch('clear with null, an empty text and an empty list', {
		fields: { note: '', budget: null, vip: null, tags: [], stage: '', main_warehouse: null },
	});
	const LEFT = { start_day: CHANGED.start_day, call: CHANGED.call, other_warehouse: home };
	same(cleared.fields, LEFT, 'clear');
	same((await read('find the cleared')).fields, LEFT, 'find the cleared');
	await changes('events of the clears', ['customer.updated', ...Array.from({ length: 6 }, () => 'customer.field_changed')]);
	const full = await patch('set them again', { fields: EVERY });
	same(full.fields, KEPT, 'set them again');
	await changes('events of setting them again', ['customer.updated', ...Array.from({ length: 9 }, () => 'customer.field_changed')]);

	// What is refused: by the path of each problem, and nothing saved.
	const before = await read('find before the refusals');
	const total = (await listed('list before the refusals')).length;
	/** A create and an update with these `fields`, each a 400 that names these keys. */
	const refused = async (step: string, fields: Record<string, unknown>, keys: string[], unsaid: string[] = []): Promise<string[]> => {
		let words: string[] = [];
		for (const [verb, method, path, more] of [
			['create', 'POST', '/customers', { name: 'refused', status: 'open' }],
			['update', 'PATCH', at, { name: 'refused' }],
		] as const) {
			const named = `${verb}: ${step}`;
			const body = (await ask(400, named, method, path, { json: { ...more, fields } })).body as Refused;
			same((body.issues ?? []).map((i) => i.path).sort(), keys.map((key) => `fields.${key}`).sort(), named);
			for (const value of unsaid) {
				if (JSON.stringify(body).includes(value)) throw new Error(`custom fields: '${named}' repeats the value: ${JSON.stringify(body)}`);
			}
			words = (body.issues ?? []).map((i) => i.message);
		}
		return words;
	};
	await refused('a key nobody defined', { colour: 'red' }, ['colour']);
	await refused('a field of another entity', { rating: 1 }, ['rating']);
	await refused('the key constructor', { constructor: 'x' }, ['constructor']);
	// Zod drops this one from a body before anything can refuse it, and no field can have it: it asks for nothing.
	same((await ask(200, 'the key __proto__', 'PATCH', at, { raw: '{"fields":{"__proto__":"x"}}' })).body, before, 'the key __proto__');
	await refused('text in a number', { budget: 'twelve-thousand' }, ['budget'], ['twelve-thousand']);
	await refused('a number past every double', { budget: '1e400' }, ['budget'], ['1e400']);
	await refused('text in a boolean', { vip: 'yes' }, ['vip']);
	await refused('a number in a text', { note: 5 }, ['note']);
	await refused('a text too long', { note: 'n'.repeat(10_001) }, ['note'], ['nnnnnnnnnn']);
	await refused('a zero byte', { note: 'a\u0000b' }, ['note']);
	await refused('a day that does not exist', { start_day: '2027-02-30' }, ['start_day']);
	await refused('a moment with no offset', { call: '2027-03-12T09:30:00' }, ['call']);
	// An option is named, with what to add: an agent can offer to make it.
	for (const [step, fields, key] of [
		['an option that is not there', { stage: 'zzz-unknown' }, 'stage'],
		['one known option and one not', { tags: ['food', 'zzz-unknown'] }, 'tags'],
	] as const) {
		const [words] = await refused(step, fields, [key]);
		if (!words?.includes("'zzz-unknown'") || !words.includes('field_option')) throw new Error(`custom fields: '${step}' doesn't say what is missing: ${words}`);
	}
	await refused('an option of another field', { stage: 'rent' }, ['stage']);
	await refused('a list for one option', { stage: ['won'] }, ['stage']);
	await refused('one option twice', { tags: ['food', 'food'] }, ['tags']);
	await refused('one key for a list', { tags: 'food' }, ['tags']);
	const nothing = await refused('a reference to nothing', { main_warehouse: MISSING }, ['main_warehouse'], [MISSING]);
	const elsewhere = await refused("a reference to another workspace's row", { main_warehouse: theirs }, ['main_warehouse'], [theirs]);
	same(elsewhere, nothing, "the words for another workspace's row");
	same(await refused('a reference that is no id', { main_warehouse: 'north' }, ['main_warehouse']), nothing, 'the words for no id');
	// A memo has no workspace, so only whose it is hides Bob's.
	const noMemo = await refused('a memo that is not there', { diary: MISSING }, ['diary'], [MISSING]);
	same(await refused("a reference to somebody else's row", { diary: his }, ['diary'], [his]), noMemo, "the words for somebody else's row");
	for (const [which, memo] of [['a memo', hers], ['no memo', MISSING]] as const) {
		const step = `a key with no person names ${which}`;
		const body = (await ask(403, step, 'POST', '/customers', { json: { name: 'x', status: 'open', fields: { diary: memo } } }, 'a key with no person')).body as Refused;
		same(body.code, 'person_required', step);
	}
	await refused('one of two references wrong', { main_warehouse: home, other_warehouse: MISSING }, ['other_warehouse']);
	await refused(
		'all wrong at once',
		{ note: 1, budget: 'x', vip: 'x', start_day: 'x', call: 'x', stage: 'x', tags: ['x'], main_warehouse: MISSING, other_warehouse: 'x', colour: 'x' },
		['note', 'budget', 'vip', 'start_day', 'call', 'stage', 'tags', 'main_warehouse', 'other_warehouse', 'colour'],
	);
	for (const [step, method, path, raw] of [
		['create: a JSON number of 20 digits', 'POST', '/customers', '{"name":"big","status":"open","fields":{"budget":12345678901234567890}}'],
		['update: a JSON number of 20 digits', 'PATCH', at, '{"fields":{"budget":12345678901234567890}}'],
		['update: a JSON number of 17 decimals', 'PATCH', at, '{"fields":{"budget":0.12345678901234567}}'],
	] as const) {
		const body = (await ask(400, step, method, path, { raw })).body as Refused;
		same((body.issues ?? []).map((i) => i.path), ['fields.budget'], step);
	}
	const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, 'x']));
	await ask(400, 'more than 200 fields', 'PATCH', at, { json: { fields: tooMany } });
	await ask(400, 'fields that are no object', 'PATCH', at, { json: { fields: 'budget' } });
	await ask(400, 'a field that is an object', 'PATCH', at, { json: { fields: { note: { a: 1 } } } });
	await ask(400, 'choices that are numbers', 'PATCH', at, { json: { fields: { tags: [1] } } });
	await ask(404, 'a missing record, whatever else is wrong', 'PATCH', `/customers/${MISSING}`, { json: { fields: { colour: 'x' } } });
	same(await read('find after the refusals'), before, 'a refused update saved nothing');
	same((await listed('list after the refusals')).length, total, 'a refused create saved nothing');
	await changes('events of what was refused', []);

	const big = '12345678901234567890.000000000000000001';
	same((await patch('a long number, as text', { fields: { budget: big } })).fields.budget, big, 'every digit of a number sent as text');
	same((await read('find the long number')).fields.budget, big, 'every digit, read back');
	await changes('events of the long number', ['customer.updated', 'customer.field_changed']);

	// Another workspace: the record is not there, and A's key is a key nobody defined.
	await ask(404, 'Bob reads the record', 'GET', at, undefined, 'bob');
	await ask(404, 'Bob sets a field of the record', 'PATCH', at, { json: { fields: { budget: '1' } } }, 'bob');
	const keyOfA = (await ask(400, "Bob names Ann's key", 'POST', '/customers', { json: { name: 'B', status: 'open', fields: { budget: '1' } } }, 'bob')).body as Refused;
	same(keyOfA.issues?.map((i) => i.path), ['fields.budget'], "Bob names Ann's key");
	same(((await ask(200, "Bob's list", 'GET', '/customers', undefined, 'bob')).body as { items: Row[] }).items, [], "Bob's list");

	// A definition that changes under its values.
	const defined = (of: string) => `/field_definitions/${field[of]}`;
	for (const [step, of, type] of [
		['a number field becomes text while it has values', 'budget', 'text'],
		['an option field becomes a multiple choice', 'stage', 'options'],
	] as const) {
		const body = (await ask(409, step, 'PATCH', defined(of), { json: { type } })).body as Refused;
		same(body.code, 'still_referenced', step);
	}
	const inUse = (await ask(409, 'a chosen option is deleted', 'DELETE', `/field_options/${option['stage.won']}`)).body as Refused;
	same(inUse.code, 'still_referenced', 'a chosen option is deleted');
	await ask(409, 'one of several chosen options is deleted', 'DELETE', `/field_options/${option['tags.food']}`);
	await ask(200, 'a label is changed', 'PATCH', defined('note'), { json: { label: 'REMARK' } });
	await ask(200, 'a key is changed', 'PATCH', defined('note'), { json: { key: 'remark' } });
	const { note, ...rest } = KEPT;
	same((await read('find under the new key')).fields, { ...rest, budget: big, remark: note }, 'the value is under the new key');
	await ask(400, 'the old key', 'PATCH', at, { json: { fields: { note: 'x' } } });
	await ask(200, 'the key is changed back', 'PATCH', defined('note'), { json: { key: 'note' } });

	// Retired: unknown to a write, out of answers, its values kept. No route restores, so the database does.
	await ask(204, 'retire a field', 'DELETE', defined('budget'));
	const { budget: _retired, ...unretired } = KEPT;
	same((await read('find without the retired field')).fields, unretired, 'out of the answer');
	const gone = (await ask(400, 'a retired field is set', 'PATCH', at, { json: { fields: { budget: '1' } } })).body as Refused;
	same(gone.issues?.map((i) => i.path), ['fields.budget'], 'a retired field is set');
	const without = (await ask(200, 'the fields without the retired one', 'GET', '/customers/custom-fields')).body as { key: string }[];
	same(without.map((f) => f.key), DESCRIBED.map((f) => f.key).filter((key) => key !== 'budget'), 'the fields without the retired one');
	await sql(`UPDATE field_definitions SET deleted_at = NULL WHERE id = '${field.budget}'`);
	same((await read('find with the restored field')).fields, { ...KEPT, budget: big }, 'its value is back');

	// Ann's own memo, and she can delete it although a record names it.
	same((await patch('name her own memo', { fields: { diary: hers } })).fields.diary, hers, 'name her own memo');
	await ask(204, 'delete the memo the record names', 'DELETE', `/memos/${hers}`);
	same((await read('find without the memo')).fields, { ...KEPT, budget: big }, 'the value went with the memo');
	await ask(204, "delete Bob's memo", 'DELETE', `/memos/${his}`, undefined, 'bob');

	// An option nobody chose goes.
	await patch('choose one option', { fields: { tags: ['rent'] } });
	await ask(204, 'an option nobody chose is deleted', 'DELETE', `/field_options/${option['tags.travel']}`);

	await recorded('custom fields: events of the changes to definitions', [
		'customer.updated',
		'customer.field_changed',
		'memo.deleted',
		'memo.deleted',
		'customer.updated',
		'customer.field_changed',
		'field_definition.deleted',
		...['updated', 'field_changed', 'updated', 'field_changed', 'updated', 'field_changed'].map((write) => `field_definition.${write}`),
		'field_option.deleted',
	]);

	// ------------------------------------------------------------------------
	// Filter and sort by custom fields, over the records of this block alone.
	await sql('DELETE FROM customers');
	option['tags.travel'] = await post('add the option travel again', '/field_options', { fieldId: field.tags, key: 'travel', position: 2, label: 'TRAVEL' });
	const mine = await post('create a memo to file', '/memos', { title: 'to file' });
	const bobs = await post("create another memo of Bob's", '/memos', { title: 'kept by Bob' }, 'bob');
	// Made in this order, so the default order (newest first) is the same on both targets.
	const RECORDS: [name: string, status: string, fields: object][] = [
		['one', 'open', { budget: '10', tags: ['rent', 'food'], note: 'alpha', vip: true, start_day: '2027-01-03', call: '2027-01-01T10:00:00+02:00', stage: 'won', main_warehouse: home, diary: mine }],
		['two', 'won', { budget: '9', tags: ['food'], note: 'bravo', vip: false, start_day: '2027-01-02', call: '2027-01-01T09:00:00Z', stage: 'lost', main_warehouse: other }],
		['three', 'open', { budget: '100', tags: ['rent'], note: 'alphabet', start_day: '2027-01-04', stage: 'won' }],
		['four', 'open', {}],
		['five', 'lost', { budget: '50', tags: ['travel', 'food', 'rent'], note: 'Alpha', start_day: '2027-01-01' }],
	];
	for (const [name, status, fields] of RECORDS) await post(`create the record ${name}`, '/customers', { name, status, fields });

	type Found = { items: (Row & { name: string })[]; total: number };
	/** The names on a page, in the order they came, and how many there are in all. */
	const found = async (step: string, query: string, names: string[], total = names.length, path = '/customers/search', as?: Who): Promise<void> => {
		const body = (await ask(200, step, 'GET', `${path}?${query}`, undefined, as)).body as Found;
		same([body.items.map((row) => row.name), body.total], [names, total], step);
	};
	const NEWEST = ['five', 'four', 'three', 'two', 'one'];
	await found('search with nothing', '', NEWEST);
	await found('by text, exactly', 'fields.note=alpha', ['one']);
	await found('by a text that is not there', 'fields.note=alph', []);
	await found('by a number, however its zeros are written', 'fields.budget=10.00', ['one']);
	await found('by a number nobody has', 'fields.budget=11', []);
	await found('by true', 'fields.vip=true', ['one']);
	await found('by false', 'fields.vip=false', ['two']);
	await found('by a day', 'fields.start_day=2027-01-04', ['three']);
	await found('by a moment in another offset', 'fields.call=2027-01-01T08%3A00%3A00Z', ['one']);
	await found('by an option', 'fields.stage=won', ['three', 'one']);
	await found('by one tag', 'fields.tags=food', ['five', 'two', 'one']);
	await found('by two tags, both there', 'fields.tags=food&fields.tags=rent', ['five', 'one']);
	await found('by three tags', 'fields.tags=food&fields.tags=rent&fields.tags=travel', ['five']);
	await found('by a list written with brackets', 'fields.tags%5B%5D=food&fields.tags%5B%5D=rent', ['five', 'one']);
	await found('by a row', `fields.main_warehouse=${other}`, ['two']);
	await found('by a tag and a column', 'fields.tags=food&status=open', ['one']);
	await found('by two fields', 'fields.stage=won&fields.budget=100', ['three']);
	await found('a column alone', 'status=won', ['two']);

	// A range: the value itself is in `from` and `to`, out of `over` and `under`; a record with no value is in none.
	await found('a number over', 'fields.budget.over=10', ['five', 'three']);
	await found('a number from', 'fields.budget.from=10', ['five', 'three', 'one']);
	await found('a number under', 'fields.budget.under=10', ['two']);
	await found('a number to', 'fields.budget.to=10', ['two', 'one']);
	await found('a number, both ends', 'fields.budget.from=10&fields.budget.to=50', ['five', 'one']);
	await found('a day, both ends', 'fields.start_day.from=2027-01-02&fields.start_day.under=2027-01-04', ['two', 'one']);
	await found('a moment from', 'fields.call.from=2027-01-01T08%3A00%3A00Z', ['two', 'one']);
	await found('a moment over', 'fields.call.over=2027-01-01T08%3A00%3A00Z', ['two']);
	await found('a range, a column, a tag and a sort', 'fields.budget.over=1&status=open&fields.tags=rent&sort_by=fields.budget&sort_order=asc', ['one', 'three']);

	const BY_BUDGET = ['two', 'one', 'five', 'three', 'four'];
	await found('by number, up', 'sort_by=fields.budget&sort_order=asc', BY_BUDGET);
	await found('by number, down, the empty one still last', 'sort_by=fields.budget&sort_order=desc', ['three', 'five', 'one', 'two', 'four']);
	await found('by number, the way left out', 'sort_by=fields.budget', ['three', 'five', 'one', 'two', 'four']);
	await found('the list by number', 'sort_by=fields.budget&sort_order=asc', BY_BUDGET, 5, '/customers');
	await found('by a key with an underscore', 'sort_by=fields.start_day&sort_order=asc', ['five', 'two', 'one', 'three', 'four']);
	await found('a tag, by number up', 'fields.tags=rent&sort_by=fields.budget&sort_order=asc', ['one', 'five', 'three']);
	await found('a tag, by number down', 'fields.tags=rent&sort_by=fields.budget&sort_order=desc', ['three', 'five', 'one']);
	await found('by text, one tag', 'fields.tags=rent&sort_by=fields.note&sort_order=asc&fields.budget=10', ['one']);
	// won is first by position and last by its letters; the tag leaves one record of each, and one without.
	await found('by option, by position', 'fields.tags=food&sort_by=fields.stage&sort_order=asc', ['one', 'two', 'five']);
	await found('by option, down', 'fields.tags=food&sort_by=fields.stage&sort_order=desc', ['two', 'one', 'five']);
	for (const [page, names] of [[1, ['two', 'one']], [2, ['five', 'three']], [3, ['four']], [4, []]] as const) {
		await found(`page ${page} by number`, `sort_by=fields.budget&sort_order=asc&pageSize=2&page=${page}`, [...names], 5);
	}
	await found('a tag, page 2 of 1', 'fields.tags=food&pageSize=1&page=2', ['two'], 3);

	/** A search refused: a 400 that names these paths, with what it said. */
	const no = async (step: string, query: string, paths: string[], path = '/customers/search', as?: Who): Promise<string> => {
		const body = (await ask(400, step, 'GET', `${path}?${query}`, undefined, as)).body as Refused;
		same((body.issues ?? []).map((i) => i.path).sort(), [...paths].sort(), step);
		return (body.issues ?? []).map((i) => i.message).join(' ');
	};
	for (const [step, query, key] of [
		['text in a number', 'fields.budget=many', 'budget'],
		['text in a boolean', 'fields.vip=yes', 'vip'],
		['a day that is none', 'fields.start_day=2027-02-30', 'start_day'],
		['a moment without its offset', 'fields.call=2027-01-01T08%3A00%3A00', 'call'],
		['an option there is not', 'fields.stage=maybe', 'stage'],
		['one tag there is not', 'fields.tags=food&fields.tags=maybe', 'tags'],
		['two values for a text', 'fields.note=alpha&fields.note=bravo', 'note'],
		['a zero byte', 'fields.note=a%00b', 'note'],
		['a row that is no id', 'fields.main_warehouse=north', 'main_warehouse'],
		['an empty text', 'fields.note=', 'note'],
		['an empty number', 'fields.budget=', 'budget'],
		['a key nobody defined', 'fields.colour=red', 'colour'],
		['the key __proto__', 'fields.__proto__=x', '__proto__'],
		['the key constructor', 'fields.constructor=x', 'constructor'],
	] as const) {
		await no(`search: ${step}`, query, [`fields.${key}`]);
	}
	for (const [step, query, key] of [
		['from and over', 'fields.budget.from=1&fields.budget.over=2', 'budget'],
		['a word there is not', 'fields.budget.eq=1', 'budget'],
		['a range of text', 'fields.note.over=a', 'note'],
		['a range of a choice', 'fields.stage.from=won', 'stage'],
		['a day for a moment', 'fields.call.from=2027-01-01', 'call'],
		['a wrong end', 'fields.budget.over=many', 'budget'],
	] as const) {
		await no(`range: ${step}`, query, [`fields.${key}`]);
	}
	// This search has no column that takes a range, so it knows no such name.
	const unknown = await no('range: of a column with no order', 'status.over=open', ['']);
	if (!unknown.includes('status.over')) throw new Error(`custom fields: a range of a column with no order is refused without its name: ${unknown}`);
	await no('search: every wrong filter at once', 'fields.budget=x&fields.colour=y&sort_by=fields.nothing', ['fields.budget', 'fields.colour', 'sort_by']);
	for (const [step, query] of [
		['fields[stage]', 'fields%5Bstage%5D=won'],
		['fields alone', 'fields=won'],
		['a bracket inside a key', 'fields.stage%5Ba%5D=won'],
	] as const) {
		await no(`search: ${step}`, query, ['fields']);
		// The list takes no filter, so it refuses these as it does any key; both targets must say it alike.
		await ask(400, `list: ${step}`, 'GET', `/customers?${query}`);
	}
	await ask(400, 'the list takes no filter by a custom field', 'GET', '/customers?fields.budget=10');
	const tags = (n: number) => Array.from({ length: n }, () => 'fields.tags=food').join('&');
	const cap = await no('search: 21 values', tags(21), ['fields']);
	if (!cap.includes('at most 20')) throw new Error(`custom fields: 21 values are refused without the limit: ${cap}`);
	// 20 pass the limit, and are refused for saying one option twice.
	await no('search: 20 values, all one option', tags(20), ['fields.tags']);
	for (const [step, query, path] of [
		['an unknown field', 'sort_by=fields.colour', '/customers/search'],
		['a field of several options', 'sort_by=fields.tags', '/customers/search'],
		['the key __proto__', 'sort_by=fields.__proto__', '/customers/search'],
		['no key', 'sort_by=fields.', '/customers/search'],
		['on the list, an unknown field', 'sort_by=fields.colour', '/customers'],
		['on the list, a field of several options', 'sort_by=fields.tags', '/customers'],
	] as const) {
		const words = await no(`sort: ${step}`, query, ['sort_by'], path);
		if (words === '') throw new Error(`custom fields: 'sort: ${step}' says nothing`);
	}

	// What a filter names that the caller may not see is told like what nobody has.
	const alike = async (step: string, key: string, theirs: string, nobodys: string): Promise<void> => {
		const told = async (named: string, value: string): Promise<string> =>
			(await no(named, `fields.${key}=${value}`, [`fields.${key}`])).replaceAll(value, '<asked>');
		same(await told(`${step}: theirs`, theirs), await told(`${step}: nobody's`, nobodys), step);
	};
	await alike("another workspace's row as a filter", 'main_warehouse', theirs, MISSING);
	await alike("somebody else's private row as a filter", 'diary', bobs, MISSING);
	// A record names it, and then it is Bob's: a filter must not find the record.
	await found('a memo of her own', `fields.diary=${mine}`, ['one']);
	await sql(`UPDATE memos SET user_id = (SELECT user_id FROM memos WHERE id = '${bobs}') WHERE id = '${mine}'`);
	await alike("a named row that is now somebody else's", 'diary', mine, '00000000-0000-4000-8000-0000000000fe');

	// Another workspace, with the same keys and records of its own.
	const bobField = async (key: string, type: string) =>
		post(`Bob defines ${key}`, '/field_definitions', { entityType: 'customer', key, type, label: key }, 'bob');
	const bobTags = await bobField('tags', 'options');
	await bobField('budget', 'number');
	await bobField('only_bob', 'text');
	for (const [key, position] of [['food', 1], ['rail', 2]] as const) {
		await post(`Bob adds the option ${key}`, '/field_options', { fieldId: bobTags, key, position, label: key }, 'bob');
	}
	await post("create Bob's record", '/customers', { name: 'six', status: 'open', fields: { tags: ['food'], budget: '10' } }, 'bob');
	await found('the same tag is each their own', 'fields.tags=food', ['five', 'two', 'one']);
	await found("Bob's own tag", 'fields.tags=food', ['six'], 1, '/customers/search', 'bob');
	await found('the same number', 'fields.budget=10', ['one']);
	await found("Bob's number", 'fields.budget=10', ['six'], 1, '/customers/search', 'bob');
	await found("Bob's sorted list", 'sort_by=fields.budget', ['six'], 1, '/customers', 'bob');
	await found('Ann, by number, without Bob', 'sort_by=fields.budget&sort_order=asc', BY_BUDGET);
	same(
		(await no("Bob's key, to Ann", 'fields.only_bob=x', ['fields.only_bob'])).replaceAll('only_bob', '<asked>'),
		(await no('no key, to Ann', 'fields.no_ones=x', ['fields.no_ones'])).replaceAll('no_ones', '<asked>'),
		"the words for another workspace's key",
	);
	same(
		(await no("Bob's option, to Ann", 'fields.tags=rail', ['fields.tags'])).replaceAll('rail', '<asked>'),
		(await no('no option, to Ann', 'fields.tags=none', ['fields.tags'])).replaceAll('none', '<asked>'),
		"the words for another workspace's option",
	);
	await no("Ann's key, to Bob", 'fields.stage=won', ['fields.stage'], '/customers/search', 'bob');
	await no("sort by Ann's key, to Bob", 'sort_by=fields.stage', ['sort_by'], '/customers', 'bob');

	for (const query of ['fields.budget=10', 'fields.budget.over=10', 'sort_by=fields.budget', 'fields.colour=x']) {
		await ask(403, `without read, search?${query}`, 'GET', `/customers/search?${query}`, undefined, 'a role that grants nothing');
	}
	// A name the search doesn't know is refused before the permission is asked, for a range as for any other.
	await no('without read, a name there is not', 'status.over=1', [''], '/customers/search', 'a role that grants nothing');
	await ask(403, 'without read, the sorted list', 'GET', '/customers?sort_by=fields.budget', undefined, 'a role that grants nothing');

	// Steps after this one count the memos.
	await sql('DELETE FROM customers');
	await sql("DELETE FROM memos WHERE title IN ('to file', 'kept by Bob')");

	await recorded('custom fields: events of the filters and sorts', [
		'field_option.created',
		'memo.created',
		'memo.created',
		...RECORDS.map(() => 'customer.created'),
		...Array.from({ length: 3 }, () => 'field_definition.created'),
		...Array.from({ length: 2 }, () => 'field_option.created'),
		'customer.created',
	]);
}
