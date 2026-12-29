/**
 * UNIQUE-1: every text of the spec's "What is refused", word for word, and every `<fix>` they print applied to
 * the YAML: the validator then says nothing and the backend generates.
 */

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml, stringify } from 'yaml';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { analyzeDomain } from '../../index';
import { transformToEntity } from '../../parser/load-entities';
import { validateUniques } from '../../parser/validate-uniques';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { withEntities } from '../backend/_entity-lookup';

type Doc = Record<string, any>;
const parsed = (def: Doc) =>
	transformToEntity({ success: true, definition: EntityDefinitionSchema.parse({ fields: {}, ...def }), filePath: `${def.entity.name}.yaml` }, '');
const check = (...docs: Doc[]) =>
	validateUniques(docs.map(parsed), { tenancyColumn: 'tenant_id', tablePrefix: '' }).map(({ severity, type, entity, message }) => ({ severity, type, entity, message }));
const only = (...docs: Doc[]) => {
	const issues = check(...docs);
	expect(issues).toHaveLength(1);
	return issues[0]!;
};

/** Every check `entity validate` runs, over the set written as YAML files. */
const everyCheck = async (docs: Doc[]) => {
	const dir = mkdtempSync(join(tmpdir(), 'uniques-'));
	try {
		for (const doc of docs) writeFileSync(join(dir, `${doc.entity.name}.yaml`), stringify({ fields: {}, ...doc }));
		return (await analyzeDomain(dir, { nonEntityDirs: [] })).issues;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

/** No validator refuses the set, this one warns of nothing, and every entity of it generates. */
const generates = async (...docs: Doc[]) => {
	const issues = await everyCheck(docs);
	expect(issues.filter((i) => i.severity === 'error').map((i) => i.message)).toEqual([]);
	expect(check(...docs)).toEqual([]);
	const definitions = docs.map((d) => EntityDefinitionSchema.parse({ fields: {}, ...d }));
	const entityLookup = entityLookupFrom(definitions.map((d) => d.entity), { definitions });
	for (const doc of docs) buildBackendLocals(doc, { ...withEntities(), entityLookup: entityLookup as never });
};

/** Every entry a message tells its author to write, in the order it prints them. */
const fixesOf = (message: string): Doc[] => {
	const found: Doc[] = [];
	for (const match of message.matchAll(/(unique_indexes: \[)?\{ fields: /g)) {
		const start = match.index + (match[1]?.length ?? 0);
		let depth = 0;
		let end = start;
		do {
			if (message[end] === '{') depth++;
			if (message[end] === '}') depth--;
			end++;
		} while (depth > 0);
		found.push(parseYaml(message.slice(start, end)) as Doc);
	}
	return found;
};
/** The last one, for a message with one fix. */
const fixOf = (message: string): Doc => fixesOf(message).at(-1)!;

const entity = (name: string, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, ...extra });
const OWN = { behaviors: ['user_tracking'] };
const required = (type = 'string') => ({ type, required: true });
const part = (name: string, of: string, extra: Doc = {}) =>
	entity(name, { relationships: { [of]: { type: 'part_of', target: of, foreign_key: `${of}_id`, inverse: `${name}s` } }, ...extra });

const NOTE = entity('note', OWN);
const DOCUMENT = entity('document', { ...OWN, discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo'], required: true } } });

describe('unique_person_on_owner', () => {
	const line = (rule: Doc) => part('note_line', 'note', { fields: { code: required() }, ...rule });
	const text = (at: string, fix: string) =>
		`'note_line' ${at} (code): these rows are one person's, by their owner 'note', and nothing in the rule says whose. Another person ` +
		`could take the value. Add 'note_id' to it for one per note, or write 'user: false' for one value for everybody: ${fix}.`;

	it('on an entry, the author`s own keys kept', async () => {
		const issue = only(NOTE, line({ unique_indexes: [{ fields: ['code'], name: 'line_code' }] }));
		expect(issue).toEqual({ severity: 'error', type: 'unique_person_on_owner', entity: 'note_line', message: text('unique_indexes[0]', '{ fields: [code], name: line_code, user: false }') });
		await generates(NOTE, line({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('the owner`s key added, as the other way says', async () => {
		await generates(NOTE, line({ unique_indexes: [{ fields: ['note_id', 'code'], name: 'line_code' }] }));
	});

	it('on a field`s `unique: true`, which moves to an entry either way', async () => {
		const issue = only(NOTE, line({ fields: { code: { ...required(), unique: true } } }));
		expect(issue.message).toBe(
			"'note_line' fields.code.unique (code): these rows are one person's, by their owner 'note', and nothing in the rule says whose. " +
				"Another person could take the value. Write unique_indexes: [{ fields: [note_id, code] }] in place of 'unique: true' for one " +
				"per note, or write 'user: false' for one value for everybody: take 'unique: true' off 'fields.code' and write " +
				'unique_indexes: [{ fields: [code], user: false }].',
		);
		for (const fix of fixesOf(issue.message)) await generates(NOTE, line({ unique_indexes: [fix] }));
	});

	it('over the tenant column alone, where the owner`s key takes its place', async () => {
		const scoped = (rule: Doc) => part('note_line', 'note', { tenant_scoped: true, ...rule });
		const note = entity('note', { ...OWN, tenant_scoped: true });
		for (const rule of [{ unique_indexes: [{ fields: ['tenant_id'] }] }, { fields: { tenant_id: { ...required('uuid'), unique: true } } }]) {
			const fixes = fixesOf(only(note, scoped(rule)).message);
			expect(fixes.map((f) => f.fields)).toEqual([['note_id'], ['tenant_id']]);
			for (const fix of fixes) await generates(note, scoped({ unique_indexes: [fix] }));
		}
	});

	it('says nothing of a rule that lists the owner`s key, or is for every tenant', async () => {
		await generates(NOTE, line({ unique_indexes: [{ fields: ['note_id', 'code'] }] }));
		expect(check(NOTE, line({ tenant_scoped: true, fields: { code: required(), tenant_id: required('uuid') }, unique_indexes: [{ fields: ['code'], tenant: false }] }))).toEqual([]);
	});
});

describe('unique_person_elsewhere', () => {
	const memo = (rule: Doc) => entity('memo', { inherits: 'document', fields: { code: required() }, ...rule });

	it('on a kind, with the way to move it to the base', async () => {
		const issue = only(DOCUMENT, memo({ unique_indexes: [{ fields: ['code'] }] }));
		expect(issue).toEqual({
			severity: 'error',
			type: 'unique_person_elsewhere',
			entity: 'memo',
			message:
				"'memo' unique_indexes[0] (code): these rows are one person's, but the person is not on this table, so the rule can't be per " +
				"person. Write 'user: false' for one value for everybody: { fields: [code], user: false }. Or move the field and its unique to 'document'.",
		});
		await generates(DOCUMENT, memo({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('on a kind, the unique moved to the base', async () => {
		await generates(entity('document', { ...DOCUMENT, fields: { ...DOCUMENT.fields, code: required() }, unique_indexes: [{ fields: ['code'] }] }), entity('memo', { inherits: 'document' }));
	});

	it('on a field`s `unique: true`', async () => {
		const issue = only(DOCUMENT, memo({ fields: { code: { ...required(), unique: true } } }));
		expect(issue.message).toContain("take 'unique: true' off 'fields.code' and write unique_indexes: [{ fields: [code], user: false }]. Or");
		await generates(DOCUMENT, memo({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('on a base with owned kinds, without that', async () => {
		const item = (rule: Doc) =>
			entity('item', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['clip'], required: true }, code: required() }, ...rule });
		const clip = part('clip', 'note', { inherits: 'item' });
		const issue = only(NOTE, item({ unique_indexes: [{ fields: ['code'] }] }), clip);
		expect(issue.message.endsWith('{ fields: [code], user: false }.')).toBe(true);
		await generates(NOTE, item({ unique_indexes: [fixOf(issue.message)] }), clip);
	});

	it('on a kind of a base that is one person`s by its owner, without that: the base would refuse the unique too', async () => {
		const base = part('document', 'note', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo'], required: true } } });
		const issue = only(NOTE, base, memo({ unique_indexes: [{ fields: ['code'] }] }));
		expect(issue.type).toBe('unique_person_elsewhere');
		expect(issue.message.endsWith('{ fields: [code], user: false }.')).toBe(true);
		await generates(NOTE, base, memo({ unique_indexes: [fixOf(issue.message)] }));
	});
});

describe('unique_user_false', () => {
	const project = (extra: Doc, entry: Doc) => entity('project', { fields: { code: required() }, ...extra, unique_indexes: [entry] });
	const scoped = { ...OWN, tenant_scoped: true, fields: { code: required(), tenant_id: required('uuid') } };
	const refused = async (extra: Doc, entry: Doc, said: string, ...written: Doc[]) => {
		expect(only(project(extra, entry)).message).toBe(`'project' unique_indexes[0]: ${said}`);
		for (const fix of written) await generates(project(extra, fix));
	};

	it('on rows that are nobody`s', async () => {
		await refused({}, { fields: ['code'], user: false }, "'user: false' leaves out the person, and these rows are nobody's own: remove it.", {
			fields: ['code'],
		});
	});
	it('beside `tenant: false`', async () => {
		await refused(
			scoped,
			{ fields: ['code'], user: false, tenant: false },
			"'tenant: false' is one value for everybody already: remove 'user: false'.",
			{ fields: ['code'], tenant: false },
		);
	});
	it('beside `user_id` in the fields', async () => {
		await refused(
			OWN,
			{ fields: ['code', 'user_id'], user: false },
			"lists 'user_id', so it is per person: remove one of the two.",
			{ fields: ['code', 'user_id'] },
			{ fields: ['code'], user: false },
		);
	});
	it('beside `user_id` alone, which can only lose the `user: false`', async () => {
		await refused(OWN, { fields: ['user_id'], user: false }, "lists only 'user_id', so it is one per person already: remove 'user: false'.", {
			fields: ['user_id'],
		});
	});
});

describe('unique_pointed_at', () => {
	const contact = (extra: Doc = {}) => entity('contact', { fields: { code: required() }, ...extra });
	const points = (column = 'code', type = 'string') =>
		entity('order', { fields: { contact_code: { type, required: true, foreign_key: `contacts.${column}` } } });
	const order = points();
	const text = (write: string) =>
		"'order' fields.contact_code: 'foreign_key: contacts.code' needs a unique over exactly 'code' that covers every row of 'contact', " +
		`and there is none. Point it at 'contacts.id', or write on 'contact': ${write}.`;

	for (const [label, extra, entry] of [
		['rows of nobody', {}, '{ fields: [code] }'],
		['one person`s rows', OWN, '{ fields: [code], user: false }'],
	] as const) {
		it(`on ${label}`, async () => {
			const issue = only(contact(extra), order);
			expect(issue).toEqual({ severity: 'error', type: 'unique_pointed_at', entity: 'order', message: text(`unique_indexes: [${entry}]`) });
			await generates(contact({ ...extra, unique_indexes: [fixOf(issue.message)] }), order);
		});
	}

	it('pointed at `id` instead', async () => {
		await generates(contact(OWN), entity('order', { fields: { contact_code: { type: 'uuid', required: true, foreign_key: 'contacts.id' } } }));
	});

	it('over an entry that is there: the entry, every key kept', async () => {
		const there = { fields: ['code'], name: 'contact_code', natural_key: true };
		const issue = only(contact({ ...OWN, unique_indexes: [there] }), order);
		expect(issue.message).toBe(text('unique_indexes[0] as { fields: [code], name: contact_code, natural_key: true, user: false }'));
		await generates(contact({ ...OWN, unique_indexes: [fixOf(issue.message)] }), order);
	});

	it('over a field`s `unique: true`, which comes off', async () => {
		const issue = only(contact({ ...OWN, fields: { code: { ...required(), unique: true } } }), order);
		expect(issue.message).toBe(text("take 'unique: true' off 'fields.code' and write unique_indexes: [{ fields: [code], user: false }]"));
		await generates(contact({ ...OWN, unique_indexes: [fixOf(issue.message)] }), order);
	});

	it('beside a partial one, which stays', async () => {
		const partial = { fields: ['code'], name: 'live_code', where: 'code IS NOT NULL' };
		const issue = only(contact({ ...OWN, unique_indexes: [partial] }), order);
		expect(issue.message).toBe(text('unique_indexes: [{ fields: [code], user: false }]'));
		await generates(contact({ ...OWN, unique_indexes: [partial, fixOf(issue.message)] }), order);
	});

	it('at `user_id`, which is left as written', async () => {
		const issue = only(contact(OWN), points('user_id', 'uuid'));
		expect(issue.message.endsWith("write on 'contact': unique_indexes: [{ fields: [user_id] }].")).toBe(true);
		await generates(contact({ ...OWN, unique_indexes: [fixOf(issue.message)] }), points('user_id', 'uuid'));
	});

	it('at a row under a version, where no such unique can be written', async () => {
		const list = entity('price_list');
		const version = entity('price_list_version', {
			behaviors: ['timestamps'],
			relationships: { price_list: { type: 'version_of', target: 'price_list', foreign_key: 'price_list_id', inverse: 'versions' } },
		});
		const price = part('price', 'price_list_version', { fields: { code: required() } });
		const at = entity('order', { fields: { price_code: { type: 'string', required: true, foreign_key: 'prices.code' } } });
		const issue = only(list, version, price, at);
		expect(issue.message.endsWith("and there is none. Point it at 'prices.id'.")).toBe(true);
		await generates(list, version, price, entity('order', { fields: { price_code: { type: 'uuid', required: true, foreign_key: 'prices.id' } } }));
	});

	it('a per-person unique does not serve it; a key at `id` needs none', () => {
		expect(only(contact({ ...OWN, unique_indexes: [{ fields: ['code'] }] }), order).type).toBe('unique_pointed_at');
		expect(check(contact(), entity('order', { fields: { contact_id: { type: 'uuid', foreign_key: 'contacts.id' } } }))).toEqual([]);
	});
});

describe('has_one_several_people', () => {
	const project = (type = 'has_one') => entity('project', { relationships: { setting: { type, target: 'setting', foreign_key: 'project_id' } } });
	const setting = (extra: Doc = {}) =>
		entity('setting', { ...OWN, relationships: { project: { type: 'belongs_to', target: 'project', foreign_key: 'project_id' } }, ...extra });
	const text = (write: string) =>
		"'project' relationships.setting: has_one onto 'setting', whose rows are each one person's: a project can have one from " +
		`each, and a job would read any of them. Make it has_many, or hold it to one for everybody on 'setting': ${write}.`;

	it('is refused unless one value for everybody holds its key', async () => {
		const issue = only(project(), setting());
		expect(issue).toEqual({
			severity: 'error',
			type: 'has_one_several_people',
			entity: 'project',
			message: text('unique_indexes: [{ fields: [project_id], user: false }]'),
		});
		await generates(project(), setting({ unique_indexes: [fixOf(issue.message)] }));
		await generates(project('has_many'), setting());
	});

	it('over an entry that is there, every key kept', async () => {
		const issue = only(project(), setting({ unique_indexes: [{ fields: ['project_id'], natural_key: true }] }));
		expect(issue.message).toBe(text('unique_indexes[0] as { fields: [project_id], natural_key: true, user: false }'));
		await generates(project(), setting({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('over a field`s `unique: true`, which comes off', async () => {
		const issue = only(project(), setting({ fields: { project_id: { type: 'uuid', required: true, unique: true } } }));
		expect(issue.message).toBe(
			text("take 'unique: true' off 'fields.project_id' and write unique_indexes: [{ fields: [project_id], user: false }]"),
		);
		await generates(project(), setting({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('is not refused by the target`s own user column: that is one person`s row', async () => {
		const user = entity('user', { relationships: { preference: { type: 'has_one', target: 'preference', foreign_key: 'user_id' } } });
		await generates(user, entity('preference', OWN));
		await generates(user, entity('preference', { ...OWN, unique_indexes: [{ fields: ['user_id'] }] }));
	});

	it('by the tenant column: one per tenant for everybody', async () => {
		const workspace = entity('workspace', { relationships: { setting: { type: 'has_one', target: 'setting', foreign_key: 'tenant_id' } } });
		const scoped = (extra: Doc = {}) => entity('setting', { ...OWN, tenant_scoped: true, ...extra });
		for (const rule of [{}, { unique_indexes: [{ fields: ['tenant_id'] }] }, { fields: { tenant_id: { ...required('uuid'), unique: true } } }]) {
			const issue = only(workspace, scoped(rule));
			expect(issue.type).toBe('has_one_several_people');
			expect(fixOf(issue.message)).toEqual({ fields: ['tenant_id'], user: false });
			await generates(workspace, scoped({ unique_indexes: [fixOf(issue.message)] }));
		}
	});

	it('onto a part, and onto a kind', async () => {
		const owner = entity('note', OWN);
		const attached = (extra: Doc = {}) =>
			part('pin', 'note', { relationships: { note: { type: 'part_of', target: 'note', foreign_key: 'note_id', inverse: 'pins' }, project: { type: 'belongs_to', target: 'project', foreign_key: 'project_id' } }, ...extra });
		const by = (target: string) => entity('project', { relationships: { [target]: { type: 'has_one', target, foreign_key: 'project_id' } } });
		const issue = only(by('pin'), owner, attached());
		await generates(by('pin'), owner, attached({ unique_indexes: [fixOf(issue.message)] }));

		const memo = (extra: Doc = {}) =>
			entity('memo', { inherits: 'document', relationships: { project: { type: 'belongs_to', target: 'project', foreign_key: 'project_id' } }, ...extra });
		const onKind = only(by('memo'), DOCUMENT, memo());
		await generates(by('memo'), DOCUMENT, memo({ unique_indexes: [fixOf(onKind.message)] }));
	});
});

describe('a unique over the tenant column alone', () => {
	const setting = (extra: Doc) => entity('setting', { ...OWN, tenant_scoped: true, ...extra });
	const printed = (doc: Doc) => {
		const definition = EntityDefinitionSchema.parse({ fields: {}, ...doc });
		const entityLookup = entityLookupFrom([definition.entity], { definitions: [definition] });
		const locals = buildBackendLocals(doc, { ...withEntities(), entityLookup: entityLookup as never }) as any;
		return locals.tableConstraints.map((c: any) => c.expr);
	};
	const entry = (extra: Doc = {}) => setting({ unique_indexes: [{ fields: ['tenant_id'], ...extra }] });

	it('is what `unique: true` on it is', () => {
		expect(printed(entry())).toEqual(printed(setting({ fields: { tenant_id: { ...required('uuid'), unique: true } } })));
	});
	it('is one per tenant for everybody with `user: false`', async () => {
		await generates(entry({ user: false }));
		expect(printed(entry({ user: false })).join()).toContain("unique('settings_tenant_id_uniq').on(tCols.tenantId)");
	});
	it('is refused beside another field, as a natural key, and as a partial rule with rows of no tenant', () => {
		expect(() => printed(setting({ fields: { code: required() }, unique_indexes: [{ fields: ['tenant_id', 'code'] }] }))).toThrow(
			"'tenant_id' must not be listed in fields",
		);
		expect(() => printed(entry({ natural_key: true }))).toThrow(/tenant_id/);
		expect(() =>
			printed(entity('setting', { tenant_scoped: { nullable: true }, unique_indexes: [{ fields: ['tenant_id'], name: 'one', where: 'id IS NOT NULL' }] })),
		).toThrow("a 'where:' over the tenant column alone");
	});
});

describe('unique_lookup_per_person', () => {
	const key = (extra: Doc = {}) =>
		entity('api_key', { ...OWN, fields: { token: required() }, queries: [{ by: ['token'], unique: true }], ...extra });
	const text = (at: string, fix: string) =>
		`'api_key' queries (by: [token]): 'unique: true' says one row at most, and ${at} is per person, so two people can now hold ` +
		`the same value, and a reader who sees everybody's rows gets an error when two do. For one value for everybody, ${fix}. If ` +
		"the finder is only for one person's own rows, nothing has to change.";

	it('warns of a field`s `unique: true`, and the entry it prints ends it', async () => {
		const issue = only(key({ fields: { token: { ...required(), unique: true } } }));
		expect(issue).toEqual({
			severity: 'warning',
			type: 'unique_lookup_per_person',
			entity: 'api_key',
			message: text('fields.token.unique', "take 'unique: true' off 'fields.token' and write unique_indexes: [{ fields: [token], user: false }]"),
		});
		await generates(key({ unique_indexes: [fixOf(issue.message)] }));
	});

	it('warns of an entry, every key kept, also over a tenant', async () => {
		const scoped = {
			tenant_scoped: true,
			fields: { token: required(), tenant_id: required('uuid') },
			queries: [{ by: ['tenant_id', 'token'], unique: true }],
		};
		const issue = only(key({ ...scoped, unique_indexes: [{ fields: ['token'], natural_key: true }] }));
		expect(issue.message).toContain("queries (by: [tenant_id, token])");
		expect(issue.message).toContain('write { fields: [token], natural_key: true, user: false }');
		await generates(key({ ...scoped, unique_indexes: [fixOf(issue.message)] }));
	});

	it('says nothing where one value for everybody holds the columns, or the finder names the person', async () => {
		const own = { fields: ['token'] };
		await generates(key({ unique_indexes: [{ fields: ['token'], user: false }] }));
		await generates(key({ tenant_scoped: true, unique_indexes: [{ fields: ['token'], tenant: false }] }));
		await generates(key({ unique_indexes: [own], queries: [{ by: ['user_id', 'token'], unique: true }] }));
		await generates(key({ unique_indexes: [own], queries: [{ by: ['token'] }] }));
		await generates(key({ behaviors: [], unique_indexes: [own] }));
		await generates(
			key({ fields: { token: required(), label: required() }, unique_indexes: [{ fields: ['token', 'label'] }] }),
		);
	});
});

describe('unique_empties_on_delete', () => {
	const PLACE = entity('place');
	const child = (on_delete: string, target: Doc = PLACE) => [
		target,
		entity('shelf', {
			fields: { name: required() },
			relationships: { parent: { type: 'belongs_to', target: 'place', foreign_key: 'parent_id', nullable: true, on_delete } },
			unique_indexes: [{ fields: ['parent_id', 'name'], nulls_not_distinct: true }],
		}),
	];

	it('warns of `set_null` under `nulls_not_distinct: true`', async () => {
		expect(only(...child('set_null'))).toEqual({
			severity: 'warning',
			type: 'unique_empties_on_delete',
			entity: 'shelf',
			message:
				"'shelf' relationships.parent: deleting a 'place' empties 'parent_id' here, and unique_indexes[0] (parent_id, name) counts two " +
				"empty ones as equal, so the delete is refused (409) when the name is there already. Write 'on_delete: restrict' to say so " +
				"before anything moves, or drop 'nulls_not_distinct: true'.",
		});
	});
	it('is ended by `restrict`, or by dropping the word', async () => {
		await generates(...child('restrict'));
		const [target, shelf] = child('set_null') as [Doc, Doc];
		await generates(target, { ...shelf, unique_indexes: [{ fields: ['parent_id', 'name'] }] });
	});
	it('offers a natural key only `restrict`, as its empty column needs the word', async () => {
		const natural = (on_delete: string) => {
			const [target, shelf] = child(on_delete) as [Doc, Doc];
			return [target, { ...shelf, unique_indexes: [{ fields: ['parent_id', 'name'], nulls_not_distinct: true, natural_key: true }] }] as const;
		};
		expect(only(...natural('set_null')).message.endsWith("before anything moves.")).toBe(true);
		await generates(...natural('restrict'));
	});
	it('says nothing under `restrict`, or of a target whose delete empties nothing', async () => {
		await generates(...child('restrict'));
		expect(check(...child('set_null', entity('place', { behaviors: ['soft_delete'] })))).toEqual([]);
	});
});

const SOFT = { behaviors: ['soft_delete'] };
const BOTH = { behaviors: ['user_tracking', 'soft_delete'] };

/** Each entry any of the messages says to write, written alone, passes every validator and generates. */
const everyFixPasses = async (messages: { message: string }[], written: (entry: Doc) => Doc[]) => {
	for (const { message } of messages) for (const fix of fixesOf(message)) await generates(...written(fix));
};

describe('unique_after_delete', () => {
	const project = (entry: Doc) =>
		entity('project', { ...SOFT, fields: { parent_id: { type: 'uuid', nullable: true }, name: required() }, unique_indexes: [entry] });
	const rule = { fields: ['parent_id', 'name'], nulls_not_distinct: true };

	it('refuses nulls_not_distinct over the live rows, and prints the entry that keeps them taken', async () => {
		const issue = only(project(rule));
		expect(issue.message).toBe(
			"'project' unique_indexes[0] (parent_id, name): 'nulls_not_distinct: true' can't be written for the live rows alone, so a " +
				"deleted row keeps its value. Say so: { fields: [parent_id, name], nulls_not_distinct: true, after_delete: taken }.",
		);
		await everyFixPasses([issue], (fix) => [project(fix)]);
	});

	it('on a part of one person`s rows, every fix of both refusals passes alone', async () => {
		const note = entity('note', OWN);
		const line = (entry: Doc) => part('note_line', 'note', { ...SOFT, fields: { code: required() }, unique_indexes: [entry] });
		const issues = check(note, line({ fields: ['code'], nulls_not_distinct: true }));
		expect(issues.map((i) => i.type)).toEqual(['unique_after_delete', 'unique_person_on_owner']);
		expect(issues[0]!.message).toEndWith('Say so: { fields: [code], nulls_not_distinct: true, user: false, after_delete: taken }.');
		expect(issues[1]!.message).toContain('Write unique_indexes: [{ fields: [note_id, code], nulls_not_distinct: true, after_delete: taken }]');
		await everyFixPasses(issues, (fix) => [note, line(fix)]);
	});
});

describe('unique_deleted_elsewhere', () => {
	const line = (entry: Doc, extra: Doc = {}) => part('note_line', 'note', { fields: { code: required() }, unique_indexes: [entry], ...extra });
	const gone = entity('note', SOFT);

	it('on a part: prints the rule per owner, and the rule kept taken', async () => {
		const issue = only(gone, line({ fields: ['code'] }));
		expect(issue.type).toBe('unique_deleted_elsewhere');
		expect(issue.message).toBe(
			"'note_line' unique_indexes[0] (code): a row here is deleted with its 'note' and doesn't say so itself, so its value stays " +
				'taken. Write { fields: [note_id, code] } for one per note, or keep the value taken: ' +
				'{ fields: [code], after_delete: taken }.',
		);
		await everyFixPasses([issue], (fix) => [gone, line(fix)]);
		await generates(gone, line({ fields: ['code'], natural_key: true }));
	});

	it('on a field`s `unique: true`, which moves to an entry either way', async () => {
		const field = (extra: Doc) => part('note_line', 'note', extra);
		const issue = only(gone, field({ fields: { code: { ...required(), unique: true } } }));
		expect(issue.message).toEndWith(
			"Take 'unique: true' off 'fields.code' and write unique_indexes: [{ fields: [note_id, code] }] for one per note, or " +
				"keep the value taken: take 'unique: true' off 'fields.code' and write unique_indexes: [{ fields: [code], after_delete: taken }].",
		);
		await everyFixPasses([issue], (fix) => [gone, field({ fields: { code: required() }, unique_indexes: [fix] })]);
	});

	it('over the tenant column alone, where the owner`s key takes its place', async () => {
		const note = entity('note', { ...SOFT, tenant_scoped: true });
		const scoped = (entry: Doc) => part('note_line', 'note', { tenant_scoped: true, unique_indexes: [entry] });
		const issue = only(note, scoped({ fields: ['tenant_id'] }));
		expect(fixesOf(issue.message).map((f) => f.fields)).toEqual([['note_id'], ['tenant_id']]);
		await everyFixPasses([issue], (fix) => [note, scoped(fix)]);
	});

	it('on a part with a soft_delete of its own, a where: that names deleted_at will do', async () => {
		await generates(gone, line({ fields: ['code'], name: 'code_live', where: 'deleted_at IS NULL' }, SOFT));
	});

	const kinds = { type: 'enum', choices: ['memo'], required: true };
	const memo = (entry: Doc) => entity('memo', { inherits: 'document', fields: { code: required() }, unique_indexes: [entry] });
	const movedTo = (base: Doc) => [
		entity('document', { ...base, fields: { ...base.fields, code: required() }, unique_indexes: [{ fields: ['code'] }] }),
		entity('memo', { inherits: 'document' }),
	];

	it('on a kind: keep it taken, or move it to the base', async () => {
		const base = entity('document', { ...SOFT, discriminator: 'kind', fields: { kind: kinds } });
		const issue = only(base, memo({ fields: ['code'] }));
		expect(issue.message).toBe(
			"'memo' unique_indexes[0] (code): a row here is deleted with its 'document' and doesn't say so itself, so its value stays " +
				"taken. Keep the value taken: { fields: [code], after_delete: taken }. Or move the field and its unique to 'document'.",
		);
		await everyFixPasses([issue], (fix) => [base, memo(fix)]);
		await generates(...movedTo(base));
	});

	it('on a kind of one person`s soft-deleted rows, every fix of both refusals passes alone', async () => {
		const base = entity('document', { ...BOTH, discriminator: 'kind', fields: { kind: kinds } });
		const issues = check(base, memo({ fields: ['code'] }));
		expect(issues.map((i) => i.type)).toEqual(['unique_deleted_elsewhere', 'unique_person_elsewhere']);
		expect(issues[0]!.message).toContain('{ fields: [code], user: false, after_delete: taken }');
		await everyFixPasses(issues, (fix) => [base, memo(fix)]);
		await generates(...movedTo(base));
	});

	it('on a kind whose base goes with another row, the move is not offered: the base would refuse it too', async () => {
		const base = part('document', 'note', { discriminator: 'kind', fields: { kind: kinds } });
		const issue = only(gone, base, memo({ fields: ['code'] }));
		expect(issue.message).not.toContain('move the field');
		await everyFixPasses([issue], (fix) => [gone, base, memo(fix)]);
	});

	it('the <fix> of a per-person refusal says taken too, so that it generates', async () => {
		const note = entity('note', BOTH);
		const issues = check(note, line({ fields: ['code'] }));
		expect(issues.map((i) => i.type)).toEqual(['unique_deleted_elsewhere', 'unique_person_on_owner']);
		expect(issues[1]!.message).toEndWith('{ fields: [code], user: false, after_delete: taken }.');
		await everyFixPasses(issues, (fix) => [note, line(fix)]);
	});
});

describe('unique_after_delete_nothing', () => {
	const tag = (extra: Doc, rule: Doc) => entity('tag', { fields: { code: required() }, unique_indexes: [rule], ...extra });

	it('where no row is soft-deleted', async () => {
		expect(only(tag({}, { fields: ['code'], after_delete: 'taken' })).message).toBe(
			"'tag' unique_indexes[0]: 'after_delete: taken' says nothing here, because no row is soft-deleted: remove it.",
		);
		await generates(tag({}, { fields: ['code'] }));
	});

	it('on a natural_key', async () => {
		expect(only(tag(SOFT, { fields: ['code'], natural_key: true, after_delete: 'taken' })).message).toBe(
			"'tag' unique_indexes[0]: 'after_delete: taken' says nothing here, because a natural_key always stays taken: remove it.",
		);
		await generates(tag(SOFT, { fields: ['code'], natural_key: true }));
	});
});

describe('a soft-deleted entity`s unique and what reads it', () => {
	const contact = (rule: Doc) => entity('contact', { ...SOFT, fields: { code: required() }, unique_indexes: [rule] });
	const order = entity('order', { fields: { contact_code: { type: 'string', foreign_key: 'contacts.code' } } });

	it('a key can`t point at a partial one: the <fix> says taken', async () => {
		const issue = only(contact({ fields: ['code'] }), order);
		expect(issue.type).toBe('unique_pointed_at');
		expect(issue.message).toEndWith('unique_indexes[0] as { fields: [code], after_delete: taken }.');
		await generates(contact(fixOf(issue.message)), order);
	});

	it('a has_one onto a person`s rows is held by a unique over the live ones', async () => {
		const project = entity('project', { relationships: { setting: { type: 'has_one', target: 'setting', foreign_key: 'project_id' } } });
		const setting = entity('setting', { ...BOTH, fields: { project_id: required('uuid') }, unique_indexes: [{ fields: ['project_id'], user: false }] });
		expect(check(project, setting)).toEqual([]);
	});
});
