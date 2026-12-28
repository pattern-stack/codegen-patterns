/**
 * EAV-1 — a custom-field value table left open while what it holds is somebody's, and EAV-2 — the definitions left open
 * for writing while what they define is a tenant's (`validateCustomFields`).
 *
 * One table each: whose the custom fields are, against every way the entity can be written. What each way leaves open is
 * the derivations' own answer (`custom-field-feeds.test.ts`, `custom-field-table-closed.test.ts`, `exposure.test.ts`).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cascadeSteps, takenWith } from '../../derived/cascades/index';
import { transformToEntity } from '../../parser/load-entities';
import { validateCustomFields } from '../../parser/validate-custom-fields';
import { validateInheritance } from '../../parser/validate-inheritance';
import { validateParts } from '../../parser/validate-parts';
import { validateReferences } from '../../parser/validate-references';
import { validateTenancy } from '../../parser/validate-tenancy';
import { validateVersions } from '../../parser/validate-versions';
import { RELATIONSHIP_KINDS } from '../../schema/relationship-kinds';
import { loadEntityFromYaml } from '../../utils/yaml-loader';
import { safeValidateEntityDefinition } from '../../schema/entity-definition.schema';
import { waysOut, written, type WayOut } from '../_follow-message';

type Raw = Record<string, unknown>;

const entity = (name: string, over: Raw = {}): Raw => ({
	entity: { name, plural: `${name}s` },
	fields: { name: { type: 'string', required: true } },
	...over,
});
const TENANT: Raw = { tenant_scoped: true };
const USER: Raw = { behaviors: ['user_tracking'] };
const lead = (over: Raw = {}): Raw =>
	entity('lead', { eav: true, fields: { name: { type: 'string', required: true }, user_id: { type: 'uuid', required: true } }, ...over });
const definitions = (over: Raw = {}): Raw =>
	entity('field_definition', { fields: { entity_type: { type: 'string', required: true }, key: { type: 'string', required: true } }, ...over });
const values = (over: Raw = {}, name = 'field_value'): Raw =>
	entity(name, {
		eav_value_table: true,
		eav_definition_table: 'field_definition',
		fields: {
			entity_type: { type: 'string', required: true },
			entity_id: { type: 'uuid', required: true },
			field_definition_id: { type: 'uuid', required: true },
			user_id: { type: 'uuid', required: true },
			value: { type: 'json', required: true },
		},
		...over,
	});
/** A part of `owner`, or a version of it. */
const partOf = (raw: Raw, owner: string, type = 'part_of'): Raw => ({
	...raw,
	relationships: { [owner]: { type, target: owner, foreign_key: `${owner}_id`, inverse: `${(raw.entity as { name: string }).name}s` } },
});
/** Points at `target`, which it is no part of. */
const refersTo = (raw: Raw, target: string, over: Raw = {}): Raw => ({
	...raw,
	relationships: { ...(raw.relationships as Raw), [target]: { type: 'belongs_to', target, foreign_key: `${target}_id`, ...over } },
});
const baseOf = (name: string, kind: string | string[], over: Raw = {}): Raw =>
	entity(name, { discriminator: 'kind', fields: { kind: { type: 'enum', choices: [kind].flat(), required: true } }, ...over });

/** The tenant itself (TEN-2), and what says so. A part of it has no tenant column, and its rows are still each one tenant's. */
const theTenant = (): Raw[] => [entity('tenant'), refersTo(entity('task', TENANT), 'tenant')];

/** A person seen through a membership (PEOPLE-1), and the entity that says in which tenants they are. */
const SEEN: Raw = { seen_through: 'member' };
const member = (person: string): Raw => refersTo(entity('member', TENANT), person);

const sourcesOf = (set: Raw[]) =>
	set.map((raw) => {
		const parsed = safeValidateEntityDefinition(raw);
		if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
		return { definition: parsed.data, filePath: `${parsed.data.entity.name}.yaml` };
	});
const PROJECT = { tenancyColumn: 'tenant_id', tablePrefix: '' };
/** The issues of a set, each at its entity and file. */
const allIssuesOf = (...set: Raw[]) => validateCustomFields(sourcesOf(set), PROJECT);
/** What each rule says of a set: about the value entity (EAV-1), about the definitions (EAV-2). */
const issuesOf = (...set: Raw[]) => allIssuesOf(...set).filter((i) => i.type === 'custom_fields_open_value_entity');
const definitionIssuesOf = (...set: Raw[]) => allIssuesOf(...set).filter((i) => i.type === 'custom_fields_open_definition_entity');

/** Each way to write the value entity. */
const WAYS: Record<string, Raw> = {
	open: {},
	'only `api: false`': { api: false },
	'only `commands: false`': { generate: { commands: false } },
	'`tenant_scoped`, open': TENANT,
	closed: { api: false, generate: { commands: false } },
	'closed, the other spelling': { api: { enabled: false }, generate: { commands: false } },
};
const CLOSED: Raw = WAYS.closed!;
const NO_WRITES: Raw = { generate: { writes: false } };
const NOBODYS = 'generates, whatever the table says';
const TENANTS = 'refused, unless the table is closed or has a tenant';
const USERS = 'refused, unless the table is closed';
/** The ways that are refused for each. */
const REFUSED: Record<string, string[]> = {
	[NOBODYS]: [],
	[TENANTS]: ['open', 'only `api: false`', 'only `commands: false`'],
	[USERS]: ['open', 'only `api: false`', 'only `commands: false`', '`tenant_scoped`, open'],
};

/** Whose the custom fields are: the set beside the value entity, and the names the issue has to give. */
const CASES: Record<string, { set: Raw[]; result: string; names: string[] }> = {
	"nobody's": { set: [lead(), definitions()], result: NOBODYS, names: [] },
	"nobody's, a lead that is deleted softly": { set: [lead({ behaviors: ['soft_delete'] }), definitions({ behaviors: ['soft_delete'] })], result: NOBODYS, names: [] },
	'a lead with a tenant': { set: [lead(TENANT), definitions()], result: TENANTS, names: ['lead'] },
	'a lead with a user': { set: [lead(USER), definitions()], result: USERS, names: ['lead'] },
	'a lead with a tenant and a user': { set: [lead({ ...TENANT, ...USER }), definitions()], result: USERS, names: ['lead'] },
	'a lead that is a part of a row with a user': { set: [entity('account', USER), partOf(lead(), 'account'), definitions()], result: USERS, names: ['lead'] },
	'a lead that is a part of a kind whose base has a user': {
		set: [baseOf('party', 'person', USER), entity('person', { inherits: 'party' }), partOf(lead(), 'person'), definitions()],
		result: USERS,
		names: ['lead'],
	},
	'a lead that is a person seen through a membership': { set: [lead(SEEN), member('lead'), definitions()], result: USERS, names: ['lead'] },
	'a lead that is a part of such a person': {
		set: [entity('client', SEEN), member('client'), partOf(lead(), 'client'), definitions()],
		result: USERS,
		names: ['lead'],
	},
	"a person's lead with a tenant's definitions": { set: [lead(SEEN), member('lead'), definitions(TENANT)], result: USERS, names: ['lead'] },
	'a lead that is a part of the tenant itself': { set: [...theTenant(), partOf(lead(), 'tenant'), definitions()], result: TENANTS, names: ['lead'] },
	'definitions with a tenant, on a lead every tenant shares': { set: [lead(), definitions(TENANT)], result: TENANTS, names: ['field_definition'] },
	'definitions that are a kind of a base with a tenant': {
		set: [lead(), baseOf('setting', 'field_definition', TENANT), definitions({ inherits: 'setting' })],
		result: TENANTS,
		names: ['field_definition'],
	},
	'definitions with a user': { set: [lead(), definitions(USER)], result: USERS, names: ['field_definition'] },
	'definitions that are a part of a row with a user': { set: [lead(), entity('form', USER), partOf(definitions(), 'form')], result: USERS, names: ['field_definition'] },
	'definitions with a tenant, and no entity with custom fields': { set: [definitions(TENANT)], result: TENANTS, names: ['field_definition'] },
	'definitions with a user, and no entity with custom fields': { set: [definitions(USER)], result: USERS, names: ['field_definition'] },
	"a tenant's definitions and a user's lead": { set: [lead(USER), definitions(TENANT)], result: USERS, names: ['lead'] },
};

describe('a value table that holds what belongs to somebody', () => {
	for (const [whose, { set, result, names }] of Object.entries(CASES)) {
		describe(`${whose}: ${result}`, () => {
			for (const [way, over] of Object.entries(WAYS)) {
				const refused = REFUSED[result]!.includes(way);
				it(`${way}: ${refused ? 'refused' : 'generates'}`, () => {
					const issues = issuesOf(...set, values(over));
					expect(issues.map((i) => [i.severity, i.type, i.entity, i.path])).toEqual(
						refused ? [['error', 'custom_fields_open_value_entity', 'field_value', 'field_value.yaml']] : [],
					);
					for (const name of refused ? names : []) expect(issues[0]!.message).toContain(`'${name}'`);
				});
			}
		});
	}

	it('is `field_value` for an entity with custom fields, whether or not that YAML says it is a value table', () => {
		const plain = values({ eav_value_table: false, eav_definition_table: undefined });
		expect(issuesOf(lead(TENANT), plain)).toHaveLength(1);
		expect(issuesOf(lead({ ...TENANT, eav: false }), plain)).toEqual([]);
	});

	it('is a value table of any name for its own definitions, and an owner is not one of its', () => {
		const other = (over: Raw = {}) => values(over, 'attribute_value');
		expect(issuesOf(lead(TENANT), other(), definitions())).toEqual([]);
		expect(issuesOf(other(), definitions(TENANT)).map((i) => i.entity)).toEqual(['attribute_value']);
	});
});

describe('a closed value table, reached through the entities beside it', () => {
	const VALUE_KINDS = { discriminator: 'kind', fields: { ...(values().fields as Raw), kind: { type: 'enum', choices: ['long_value', 'plain'], required: true } } };
	/** Each entity whose write or read reaches a value row, by what the message says of it. */
	const BESIDE: Record<string, { set: (over: Raw) => Raw[]; closed: Raw; stillOpen: Raw; says: string }> = {
		'a kind of it': {
			set: (over) => [values({ ...CLOSED, ...VALUE_KINDS }), entity('long_value', { inherits: 'field_value', ...over })],
			closed: CLOSED,
			stillOpen: NO_WRITES,
			says: "reached through 'long_value' (REST, tRPC, MCP, a feed, the commands table) too: close it with 'api: false' and 'generate: { commands: false }'.",
		},
		'a part of it': {
			set: (over) => [values(CLOSED), partOf(entity('value_note', over), 'field_value')],
			closed: CLOSED,
			stillOpen: NO_WRITES,
			says: "reached through 'value_note' (REST, tRPC, MCP, a feed, the commands table) too: close it with",
		},
		'what it is a part of': {
			set: (over) => [partOf(values(CLOSED), 'batch'), entity('batch', over)],
			closed: NO_WRITES,
			stillOpen: { api: false },
			says: "Deleting a row of 'batch' (REST, tRPC, MCP, the commands table) deletes its rows: add 'generate: { writes: false }' to 'batch'.",
		},
	};
	for (const [beside, { set, closed, stillOpen, says }] of Object.entries(BESIDE)) {
		it(`${beside}: refused while it is open, for a tenant's and a user's, and for nobody's not`, () => {
			for (const whose of [TENANT, USER]) {
				const issues = issuesOf(lead(whose), definitions(TENANT), ...set({}));
				expect(issues.map((i) => i.entity)).toEqual(['field_value']);
				expect(issues[0]!.message).toContain(says);
				expect(issuesOf(lead(whose), definitions(TENANT), ...set(stillOpen))).toHaveLength(1);
				expect(issuesOf(lead(whose), definitions(TENANT), ...set(closed))).toEqual([]);
			}
			expect(issuesOf(lead(), definitions(), ...set({}))).toEqual([]);
		});
	}

	it('an open part of it that is one person’s is refused too: the table can’t say whose a value is', () => {
		const issues = issuesOf(lead(TENANT), definitions(TENANT), values(CLOSED), partOf(entity('value_note', USER), 'field_value'));
		expect(issues.map((i) => i.message)).toEqual([expect.stringContaining("reached through 'value_note'")]);
	});

	it('passes with a tenant on all of them, and offers that for a tenant’s and never for a user’s', () => {
		const set = (whose: Raw, over: Raw) => [lead(whose), definitions(TENANT), partOf(values({ ...CLOSED, ...over }), 'batch'), entity('batch', over)];
		expect(issuesOf(...set(TENANT, TENANT))).toEqual([]);
		expect(issuesOf(...set(TENANT, {}))[0]!.message).toEndWith("Or add 'tenant_scoped: true' to 'batch' and 'field_value'.");
		// Somebody else of the tenant deletes the batch.
		expect(issuesOf(...set(USER, TENANT))).toHaveLength(1);
		expect(issuesOf(...set(USER, TENANT))[0]!.message).not.toContain('tenant_scoped');
		// A person's batch holds only that person's values.
		expect(issuesOf(lead(USER), definitions(TENANT), partOf(values(CLOSED), 'batch'), entity('batch', USER))).toEqual([]);
	});
});

describe('what it says', () => {
	const said = (...set: Raw[]) => issuesOf(...set)[0]!.message;

	it("a tenant's: what is wrong, what is open, and both ways out", () => {
		expect(said(lead(TENANT), definitions(), values())).toBe(
			"'lead' belongs to a tenant, and 'field_value' doesn't: whoever reaches it has every tenant's custom fields. " +
				'Its YAML leaves open: REST, tRPC, MCP, a feed, the commands table. ' +
				"Add 'tenant_scoped: true' to 'field_value', and fill the new column for the rows there are before the new code runs. " +
				"Or close it: add 'api: false' and 'generate: { commands: false }'. Whatever calls 'field_value' itself then stops working.",
		);
	});

	it("a person's: closing it is the only way out, and a tenant is not offered", () => {
		const message = issuesOf(lead(SEEN), member('lead'), definitions(), values())[0]!.message;
		expect(message).toStartWith(
			"The rows of 'lead' are people seen through a membership ('seen_through'), and a value table can't say whose colleagues they are: " +
				"whoever reaches 'field_value' has the custom fields of everybody in every tenant. Its YAML leaves open: ",
		);
		expect(message).toContain("Close it: add 'api: false' and 'generate: { commands: false }'.");
		expect(message).not.toContain('tenant_scoped');
	});

	it("a user's: closing it is the only way out, and a tenant is not offered", () => {
		const message = said(lead({ ...TENANT, ...USER }), definitions(TENANT), values());
		expect(message).toBe(
			"'lead' belongs to a user, and a value table can't say which one: whoever reaches 'field_value' has everybody's custom fields. " +
				"'field_definition' belongs to a tenant, and 'field_value' doesn't: whoever reaches it has every tenant's custom fields. " +
				'Its YAML leaves open: REST, tRPC, MCP, a feed, the commands table. ' +
				"Close it: add 'api: false' and 'generate: { commands: false }'. Whatever calls 'field_value' itself then stops working.",
		);
		expect(said(lead(USER), definitions(), values(TENANT))).not.toContain('tenant');
	});

	it('names only what is still open, and only the line that is missing', () => {
		expect(said(lead(USER), definitions(), values({ generate: { commands: false } }))).toMatch(/leaves open: a feed\. Close it: add 'api: false'\. /);
		expect(said(lead(USER), definitions(), values({ api: false }))).toMatch(/leaves open: the commands table\. Close it: add 'generate: \{ commands: false \}'\. /);
		const listed = { ...values(), entity: { name: 'field_value', plural: 'field_values', expose: ['rest'] } };
		expect(said(lead(USER), definitions(), listed)).toContain('leaves open: REST, a feed, the commands table.');
	});

	it('several of them, the definitions first', () => {
		const task = { ...lead(TENANT), entity: { name: 'task', plural: 'tasks' } };
		expect(said(lead(TENANT), task, definitions(TENANT), values())).toStartWith("'field_definition', 'lead' and 'task' belong to a tenant, and");
	});
});

describe("a scope that can't be worked out is reported, never taken for none", () => {
	const cases: Record<string, { set: Raw[]; why: string }> = {
		'a base nobody has': { set: [lead(), definitions({ inherits: 'setting' })], why: "inherits 'setting', which is not in the entity set" },
		'an owner nobody has': { set: [partOf(lead(), 'account'), definitions()], why: "part_of 'account', which is not in the entity set" },
		'definitions nobody has': { set: [lead()], why: "entity 'field_definition'" },
		'a pattern nobody registered': { set: [lead({ entity: { name: 'lead', plural: 'leads', pattern: 'Nobodys' } }), definitions()], why: 'Nobodys' },
	};
	for (const [name, { set, why }] of Object.entries(cases)) {
		it(name, () => {
			for (const over of [{}, TENANT]) {
				const issues = issuesOf(...set, values(over));
				expect(issues).toHaveLength(1);
				expect(issues[0]!.message).toContain("can't be worked out");
				expect(issues[0]!.message).toContain(why);
			}
			// Closed, whose they are makes no difference here. What is missing is another rule's to say.
			expect(issuesOf(...set, values(WAYS.closed))).toEqual([]);
		});
	}
});

// ============================================================================
// EAV-2: the definitions
// ============================================================================

/** Each way to write the definition entity. */
const DEFINITION_WAYS: Record<string, { over: Raw; refused: boolean }> = {
	open: { over: {}, refused: true },
	'only `api: false`': { over: { api: false }, refused: true },
	'rows only added (`insert_only`)': { over: { insert_only: true }, refused: true },
	'`writes: false`': { over: { generate: { writes: false } }, refused: false },
	'`commands: false`, whose feed only reads': { over: { generate: { commands: false } }, refused: false },
	'`tenant_scoped`': { over: TENANT, refused: false },
	"a person's (`user_tracking`), so nobody else reaches it": { over: USER, refused: false },
};

/** What the definitions serve, beside them, and the names the issue gives as a tenant's: none, and they may stay open. */
const SERVED: Record<string, { set: Raw[]; names: string[] }> = {
	'a lead with a tenant, its values closed': { set: [lead(TENANT), values(CLOSED)], names: ['lead'] },
	'a lead with a tenant and a user': { set: [lead({ ...TENANT, ...USER }), values(CLOSED)], names: ['lead'] },
	'a lead that is a part of the tenant itself': { set: [...theTenant(), partOf(lead(), 'tenant'), values(CLOSED)], names: ['lead'] },
	'values with a tenant, and no entity with custom fields': { set: [values(TENANT)], names: ['field_value'] },
	'values with a tenant, in a table of another name': { set: [values(TENANT, 'attribute_value')], names: ['attribute_value'] },
	"nobody's": { set: [lead(), values()], names: [] },
	"a user's, in an app where nothing has a tenant": { set: [lead(USER), entity('contact'), values(CLOSED)], names: [] },
	'of a person seen through a membership': { set: [lead(SEEN), member('lead'), values(CLOSED)], names: ['lead', 'member'] },
	"a user's, in an app where something else has a tenant": { set: [lead(USER), entity('contact', TENANT), values(CLOSED)], names: ['lead', 'contact'] },
	'a lead with a tenant, and a value table that is not where its values are': { set: [lead(TENANT), values({}, 'attribute_value')], names: [] },
	'a contact with a tenant and no custom fields': { set: [lead(), entity('contact', TENANT), values()], names: [] },
};

describe('definitions of what belongs to a tenant (EAV-2)', () => {
	for (const [served, { set, names }] of Object.entries(SERVED)) {
		describe(served, () => {
			for (const [way, { over, refused }] of Object.entries(DEFINITION_WAYS)) {
				const stops = refused && names.length > 0;
				it(`${way}: ${stops ? 'refused' : 'generates'}`, () => {
					const issues = definitionIssuesOf(...set, definitions(over));
					expect(issues.map((i) => [i.severity, i.entity, i.path])).toEqual(stops ? [['error', 'field_definition', 'field_definition.yaml']] : []);
					for (const name of stops ? names : []) expect(issues[0]!.message).toContain(`'${name}'`);
				});
			}
		});
	}

	it('are one issue, however many value tables name them', () => {
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), values(TENANT, 'attribute_value'), definitions()).map((i) => i.entity)).toEqual(['field_definition']);
	});

	it('are the entity a value table names, whatever it is called', () => {
		const named = entity('attribute_definition');
		const issues = definitionIssuesOf(lead(TENANT), values({ ...CLOSED, eav_definition_table: 'attribute_definition' }), named, definitions());
		expect(issues.map((i) => i.entity)).toEqual(['attribute_definition']);
	});

	const served = [lead(TENANT), values(CLOSED)];
	/** What the issue says is open: for writing, then `deletes:` what takes them along. Null when there is no issue. */
	const openFor = (...set: Raw[]): string | null => {
		const message = definitionIssuesOf(...served, ...set)[0]?.message;
		if (message === undefined) return null;
		const said = (lead: string) => new RegExp(`${lead}: (.*?\\))\\. `).exec(message)?.[1];
		const [writes, deletes] = [said('Open for writing'), said('Open, and deleting a row there deletes its definitions')];
		if (writes === undefined && deletes === undefined) throw new Error(`names nothing that is open: ${message}`);
		return [writes, ...(deletes === undefined ? [] : [`deletes: ${deletes}`])].filter((x) => x !== undefined).join('; ');
	};
	const ALL_WAYS = '(REST, tRPC, MCP, the commands table)';

	it('that are a kind: changed and deleted through their base, so the base is asked', () => {
		const kindOf = (base: Raw, over: Raw = NO_WRITES) => [baseOf('setting', 'field_definition', base), definitions({ inherits: 'setting', ...over })];
		expect(openFor(...kindOf({}))).toBe(`'setting' ${ALL_WAYS}`);
		expect(openFor(...kindOf(NO_WRITES))).toBeNull();
		// The base's tenant is theirs.
		expect(openFor(...kindOf(TENANT, {}))).toBeNull();
	});

	it('that are a base: added, changed and deleted through a kind, so the kinds are asked', () => {
		const withKind = (over: Raw) => [baseOf('field_definition', 'crm_field', NO_WRITES), entity('crm_field', { inherits: 'field_definition', ...over })];
		expect(openFor(...withKind({}))).toBe(`'crm_field' ${ALL_WAYS}`);
		expect(openFor(...withKind(NO_WRITES))).toBeNull();
	});

	it('that have parts: changing a part changes what it is a part of, so the parts are asked, and theirs', () => {
		const withPart = (over: Raw, under: Raw = NO_WRITES) => [
			definitions(NO_WRITES),
			partOf(entity('field_option', over), 'field_definition'),
			partOf(entity('option_label', under), 'field_option'),
		];
		expect(openFor(...withPart({}))).toBe(`'field_option' ${ALL_WAYS}`);
		expect(openFor(...withPart(NO_WRITES, {}))).toBe(`'option_label' ${ALL_WAYS}`);
		expect(openFor(...withPart(NO_WRITES))).toBeNull();
	});

	it('that have versions: a version is a part too', () => {
		const withVersion = (over: Raw) => [definitions(NO_WRITES), partOf(entity('definition_version', over), 'field_definition', 'version_of')];
		expect(openFor(...withVersion({}))).toBe(`'definition_version' ${ALL_WAYS}`);
		expect(openFor(...withVersion(NO_WRITES))).toBeNull();
	});

	it('that are a kind: a part of their base is a part of them', () => {
		const withNote = (over: Raw) => [baseOf('setting', 'field_definition', NO_WRITES), definitions({ inherits: 'setting', ...NO_WRITES }), partOf(entity('setting_note', over), 'setting')];
		expect(openFor(...withNote({}))).toBe(`'setting_note' ${ALL_WAYS}`);
		expect(openFor(...withNote(NO_WRITES))).toBeNull();
	});

	it('whose part is a kind: the base of a part, and the parts of that base, are asked', () => {
		const withOption = (note: Raw, line: Raw = NO_WRITES) => [
			definitions(NO_WRITES),
			baseOf('note', 'field_option', note),
			partOf(entity('field_option', { inherits: 'note', ...NO_WRITES }), 'field_definition'),
			partOf(entity('note_line', line), 'note'),
		];
		expect(openFor(...withOption({}))).toBe(`'note' ${ALL_WAYS}`);
		expect(openFor(...withOption(NO_WRITES, {}))).toBe(`'note_line' ${ALL_WAYS}`);
		expect(openFor(...withOption(NO_WRITES))).toBeNull();
	});

	it('are not reached through another kind of their base, nor through its parts or what it is a part of', () => {
		const withTheme = (over: Raw, theme: Raw) => [
			baseOf('setting', ['field_definition', 'theme'], over),
			partOf(entity('theme', { inherits: 'setting', ...theme }), 'site'),
			partOf(entity('theme_colour', theme), 'theme'),
			entity('site', theme),
			definitions({ inherits: 'setting', ...NO_WRITES }),
		];
		expect(openFor(...withTheme(NO_WRITES, {}))).toBeNull();
		expect(openFor(...withTheme({}, {}))).toBe(`'setting' ${ALL_WAYS}`);
	});

	describe('go with the row they are a part of', () => {
		const inForm = (...above: Raw[]) => [partOf(definitions(NO_WRITES), 'form'), ...above];

		it('so that one is asked, and what it is a part of', () => {
			expect(openFor(...inForm(entity('form')))).toBe(`deletes: 'form' ${ALL_WAYS}`);
			expect(openFor(...inForm(entity('form', NO_WRITES)))).toBeNull();
			const inSite = (over: Raw) => inForm(partOf(entity('form', NO_WRITES), 'site'), entity('site', over));
			expect(openFor(...inSite({}))).toBe(`deletes: 'site' ${ALL_WAYS}`);
			expect(openFor(...inSite(NO_WRITES))).toBeNull();
		});

		it('and definitions that are versions of a row go with it', () => {
			const versionsOf = (over: Raw) => [partOf(definitions(NO_WRITES), 'form', 'version_of'), entity('form', over)];
			expect(openFor(...versionsOf({}))).toBe(`deletes: 'form' ${ALL_WAYS}`);
			expect(openFor(...versionsOf(NO_WRITES))).toBeNull();
		});

		it('through its family: its base, its kinds, and what a kind is a part of', () => {
			const kindOfDocument = (over: Raw) => inForm(entity('form', { inherits: 'document', ...NO_WRITES }), baseOf('document', ['form', 'letter'], over), entity('letter', { inherits: 'document' }));
			expect(openFor(...kindOfDocument({}))).toBe(`deletes: 'document' ${ALL_WAYS}`);
			// `letter`, open in both, is another row.
			expect(openFor(...kindOfDocument(NO_WRITES))).toBeNull();
			const withSurvey = (survey: Raw, campaign: Raw) =>
				inForm(baseOf('form', ['survey', 'plain'], NO_WRITES), partOf(entity('survey', { inherits: 'form', ...survey }), 'campaign'), entity('campaign', campaign));
			expect(openFor(...withSurvey({}, NO_WRITES))).toBe(`deletes: 'survey' ${ALL_WAYS}`);
			expect(openFor(...withSurvey(NO_WRITES, {}))).toBe(`deletes: 'campaign' ${ALL_WAYS}`);
			expect(openFor(...withSurvey(NO_WRITES, NO_WRITES))).toBeNull();
		});

		it('and with what their base, a kind of theirs or a part’s base is a part of', () => {
			const base = (site: Raw) => [partOf(baseOf('setting', 'field_definition', NO_WRITES), 'site'), definitions({ inherits: 'setting', ...NO_WRITES }), entity('site', site)];
			const kind = (site: Raw) => [baseOf('field_definition', ['crm_field', 'plain'], NO_WRITES), partOf(entity('crm_field', { inherits: 'field_definition', ...NO_WRITES }), 'site'), entity('site', site)];
			const partsBase = (site: Raw) => [
				definitions(NO_WRITES),
				partOf(entity('field_option', { inherits: 'note', ...NO_WRITES }), 'field_definition'),
				partOf(baseOf('note', 'field_option', NO_WRITES), 'site'),
				entity('site', site),
			];
			for (const set of [base, kind, partsBase]) {
				expect(openFor(...set({}))).toBe(`deletes: 'site' ${ALL_WAYS}`);
				expect(openFor(...set(NO_WRITES))).toBeNull();
			}
		});

		it('but not with one whose rows are only added, nor with another part of it', () => {
			expect(openFor(...inForm(entity('form', { insert_only: true })))).toBeNull();
			expect(openFor(...inForm(entity('form', NO_WRITES), partOf(entity('page'), 'form')))).toBeNull();
			expect(openFor(...inForm(entity('form'), partOf(entity('page'), 'form')))).toBe(`deletes: 'form' ${ALL_WAYS}`);
		});
	});

	it('are not asked for where every row is one person’s: a write there reaches only that person’s', () => {
		const kindInForm = (form: Raw) => [baseOf('field_definition', ['crm_field', 'plain'], NO_WRITES), partOf(entity('crm_field', { inherits: 'field_definition', ...NO_WRITES }), 'form'), entity('form', form)];
		expect(openFor(...kindInForm(USER))).toBeNull();
		expect(openFor(...kindInForm({}))).toBe(`deletes: 'form' ${ALL_WAYS}`);
		const withOption = (over: Raw) => [definitions(NO_WRITES), partOf(entity('field_option', over), 'field_definition')];
		expect(openFor(...withOption(USER))).toBeNull();
		expect(openFor(...withOption({}))).toBe(`'field_option' ${ALL_WAYS}`);
	});

	it('that are one person’s still go with a row that isn’t: that one is asked, and nothing else', () => {
		const inForm = (form: Raw, over: Raw = USER) => [lead(TENANT), values(CLOSED), partOf(definitions(over), 'form'), entity('form', form)];
		expect(definitionIssuesOf(...inForm({})).map((i) => i.message)).toEqual([
			"'field_definition' defines custom fields. Each row of it is one person's, and it goes with a row that isn't. " +
				"Open, and deleting a row there deletes its definitions: 'form' (REST, tRPC, MCP, the commands table). " +
				"Add 'generate: { writes: false }' to 'form': then only the app's own code deletes one.",
		]);
		for (const form of [NO_WRITES, USER, { insert_only: true }]) expect(definitionIssuesOf(...inForm(form))).toEqual([]);
		// Nor does anything else open beside them reach another person's.
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), definitions(USER), partOf(entity('field_option'), 'field_definition'))).toEqual([]);
		// `note` holds the row of an option, and is in scope only while that option's owner is (FAM-2).
		const option = [baseOf('note', 'field_option'), partOf(entity('field_option', { inherits: 'note' }), 'field_definition')];
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), definitions(USER), ...option)).toEqual([]);
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), definitions(NO_WRITES), ...option)).toHaveLength(1);
	});

	it('that are one person’s are asked so whatever they serve: with a tenant of their own, with none in the app, and where nobody’s records have the fields', () => {
		const both = { ...TENANT, ...USER };
		const apps: Record<string, { defs: Raw; form: Raw; rest: Raw[] }> = {
			'a colleague of the same tenant deletes the form': { defs: both, form: TENANT, rest: [lead(both)] },
			'no tenant in the app': { defs: USER, form: {}, rest: [lead(USER)] },
			'the records are everybody’s, and another entity has a tenant': { defs: USER, form: {}, rest: [lead(), entity('contact', TENANT)] },
		};
		for (const [app, { defs, form, rest }] of Object.entries(apps)) {
			const issues = (over: Raw) => definitionIssuesOf(...rest, values(CLOSED), partOf(definitions(defs), 'form'), entity('form', over)).map((i) => i.message);
			expect([app, issues(form)]).toEqual([app, [expect.stringContaining("Add 'generate: { writes: false }' to 'form'")]]);
			for (const closed of [NO_WRITES, both]) expect([app, issues({ ...form, ...closed })]).toEqual([app, []]);
			expect([app, definitionIssuesOf(...rest, values(CLOSED), definitions(defs))]).toEqual([app, []]);
		}
	});

	/** Every way one entity points at another, each from the definitions at an open `other`, and whether deleting an `other` deletes them. */
	it('asks of every open entity whose delete takes a definition along, except by a cascade its author wrote', () => {
		const inherits = [baseOf('other', 'field_definition'), definitions({ inherits: 'other', ...NO_WRITES })];
		const pointing: Record<string, Raw[]> = {
			inherits,
			part_of: [entity('other'), partOf(definitions(NO_WRITES), 'other')],
			version_of: [entity('other'), partOf(definitions(NO_WRITES), 'other', 'version_of')],
			belongs_to: [entity('other'), refersTo(definitions(NO_WRITES), 'other')],
			has_many: [refersTo(entity('other'), 'field_definition'), { ...definitions(NO_WRITES), relationships: { others: { type: 'has_many', target: 'other', foreign_key: 'field_definition_id' } } }],
			has_one: [refersTo(entity('other'), 'field_definition'), { ...definitions(NO_WRITES), relationships: { other: { type: 'has_one', target: 'other', foreign_key: 'field_definition_id' } } }],
		};
		// A type the table gains has to be placed here.
		expect(Object.keys(pointing).sort()).toEqual([...Object.keys(RELATIONSHIP_KINDS), 'inherits'].sort());
		for (const [type, set] of Object.entries(pointing)) {
			const takes = takenWith([{ name: 'other' }], cascadeSteps(set as never)).has('field_definition');
			expect([type, openFor(...set)?.includes("'other'") ?? false]).toEqual([type, takes]);
		}
	});

	it("are not a person's when only some of their kinds are", () => {
		// `crm_field` is a part of somebody's form, so the base's scope has a user in it; its other rows have none.
		const set = [
			lead(TENANT),
			values(CLOSED),
			{ ...baseOf('field_definition', 'crm_field'), fields: { kind: { type: 'enum', choices: ['crm_field', 'plain'], required: true } } },
			partOf(entity('crm_field', { inherits: 'field_definition' }), 'form'),
			entity('form', USER),
		];
		expect(definitionIssuesOf(...set)).toHaveLength(1);
		// A person's base, or owner, makes every one of them that person's.
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), baseOf('setting', 'field_definition', USER), definitions({ inherits: 'setting' }))).toEqual([]);
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), entity('form', USER), partOf(definitions(), 'form'))).toEqual([]);
	});
});

describe('what it says of the definitions', () => {
	const said = (...set: Raw[]) => definitionIssuesOf(...set)[0]!.message;

	it('what is wrong, what is open for writing, and both ways out', () => {
		expect(said(lead(TENANT), values(CLOSED), definitions())).toBe(
			"'lead' belongs to a tenant, and 'field_definition', which defines its custom fields, doesn't: every tenant reads and changes everybody's definitions. " +
				"Open for writing: 'field_definition' (REST, tRPC, MCP, the commands table). " +
				"Add 'tenant_scoped: true' to 'field_definition' and 'field_value'. Give every row there its tenant before the new code runs: " +
				'a definition that several tenants use becomes a copy for each, with their values pointed at it. ' +
				"Or, if every tenant is meant to share one set, add 'generate: { writes: false }' to 'field_definition': " +
				"then only the app's own code changes them, and every tenant still reads all of them.",
		);
	});

	it('a person’s custom fields in an app with tenants: the same, and both ways out are enough', () => {
		const set = [lead(USER), entity('contact', TENANT), values(CLOSED)];
		expect(said(...set, definitions())).toStartWith(
			"'lead' belongs to a person, and 'field_definition', which defines its custom fields, to nobody. This app has tenants ('contact' belongs to one): " +
				"the people of each read and change everybody's definitions. Open for writing: 'field_definition' (REST, tRPC, MCP, the commands table). " +
				"Add 'tenant_scoped: true' to 'field_definition' and 'field_value'. Give",
		);
		for (const over of [TENANT, NO_WRITES]) expect(allIssuesOf(...set, definitions(over))).toEqual([]);
	});

	it('names what they are a part of, and says that a delete there is what reaches them', () => {
		expect(said(lead(TENANT), values(CLOSED), entity('form'), partOf(definitions(NO_WRITES), 'form'))).toContain(
			"Open, and deleting a row there deletes its definitions: 'form' (REST, tRPC, MCP, the commands table). Add 'tenant_scoped: true' to 'field_definition', 'field_value' and 'form'.",
		);
	});

	it('never says that only the app’s own code changes them where an `on_delete` on a reference still does', () => {
		const ONLY_YOURS = "then only the app's own code changes them, and every tenant";
		const EXCEPT = (name: string) => `then only the app's own code changes them, except that deleting a row of ${name} still deletes or changes the definitions that point at it ('on_delete')`;
		const pointing = (group: Raw, over: Raw, ...more: Raw[]) => said(lead(TENANT), values(CLOSED), entity('group', group), refersTo(definitions(), 'group', over), ...more);
		expect(pointing({}, { on_delete: 'cascade' })).toContain(EXCEPT("'group'"));
		expect(pointing({}, { on_delete: 'set_null', nullable: true })).toContain(EXCEPT("'group'"));
		expect(pointing({}, {})).toContain(ONLY_YOURS);
		expect(pointing(NO_WRITES, { on_delete: 'cascade' })).toContain(ONLY_YOURS);
		// What takes the group along, and a role, which is a reference too.
		const inRegion = said(lead(TENANT), values(CLOSED), entity('region'), partOf(entity('group', NO_WRITES), 'region'), refersTo(definitions(), 'group', { on_delete: 'cascade' }));
		expect(inRegion).toContain(EXCEPT("'region'"));
		const byRole = { ...definitions(), entity: { name: 'field_definition', plural: 'field_definitions', patterns: ['Communication'] }, roles: { keeper: { target: 'person', cardinality: 'one', on_delete: 'cascade' } } };
		expect(said(lead(TENANT), values(CLOSED), entity('person'), byRole)).toContain(EXCEPT("'person'"));
		// It is said, and not refused: a tenant on the definitions wouldn't stop that delete.
		expect(definitionIssuesOf(lead(TENANT), values(CLOSED), entity('group'), refersTo(definitions(NO_WRITES), 'group', { on_delete: 'cascade' }))).toEqual([]);
	});

	it('names only the ways that are open, and never a feed, which writes nothing', () => {
		const listed = (over: Raw) => ({ ...definitions(over), entity: { name: 'field_definition', plural: 'field_definitions', expose: ['rest'] } });
		expect(said(lead(TENANT), values(CLOSED), listed({}))).toContain("Open for writing: 'field_definition' (REST, the commands table).");
		expect(said(lead(TENANT), values(CLOSED), definitions({ api: false }))).toContain("Open for writing: 'field_definition' (the commands table).");
	});

	it('names every entity the line is missing from, and only those', () => {
		const kind = [lead(TENANT), values(CLOSED), baseOf('setting', 'field_definition')];
		expect(said(...kind, definitions({ inherits: 'setting' }))).toContain("add 'generate: { writes: false }' to 'field_definition' and 'setting'");
		expect(said(...kind, definitions({ inherits: 'setting', ...NO_WRITES }))).toContain("add 'generate: { writes: false }' to 'setting'");
	});

	it('puts the tenant where a family and a row with its parts keep it', () => {
		const inFamily = said(lead(TENANT), values(CLOSED), baseOf('setting', 'field_definition'), definitions({ inherits: 'setting' }));
		expect(inFamily).toContain("Add 'tenant_scoped: true' to 'field_value' and 'setting'.");
		const withParts = said(lead(TENANT), values(CLOSED), entity('form'), partOf(definitions(), 'form'), partOf(entity('field_option'), 'field_definition'));
		expect(withParts).toContain("Add 'tenant_scoped: true' to 'field_definition', 'field_option', 'field_value' and 'form'.");
	});

	it('names each value table that has no tenant yet: a value is in its definition’s', () => {
		expect(said(lead(TENANT), values(TENANT), values({}, 'attribute_value'), definitions())).toContain("Add 'tenant_scoped: true' to 'attribute_value' and 'field_definition'. Give");
		expect(said(lead(TENANT), values(TENANT), definitions())).toContain("Add 'tenant_scoped: true' to 'field_definition'. Give");
	});
});

describe('what a message says to write is written, and every rule that reads a tenant passes', () => {
	const RULES = { tenancyColumn: 'tenant_id', tenantEntity: null };
	const PREFIX = 'app_';
	/** What all of them refuse, as `entity validate` runs them, for a project whose tables have a prefix. The question to a shared table (`tenant_unsaid`) is a warning of its own. */
	const refused = (set: Raw[]): string[] => {
		const entities = sourcesOf(set).map(({ definition, filePath }) => transformToEntity({ success: true, definition, filePath }, PREFIX));
		return [
			...validateInheritance(entities, { ...RULES, syncMode: 'api' }),
			...validateTenancy(sourcesOf(set), { ...RULES, tablePrefix: PREFIX }).issues.filter((i) => i.type !== 'tenant_unsaid'),
			...validateParts(entities, { ...RULES, definitions: sourcesOf(set).map((s) => s.definition) }),
			...validateVersions(entities, { junctions: [], ...RULES }),
			...validateReferences(entities, RULES),
			...validateCustomFields(sourcesOf(set), { ...RULES, tablePrefix: PREFIX }),
		].map((i) => i.message);
	};
	/** A value table that holds its definition by a key, as the starter's does. */
	const holding = (over: Raw = {}, name = 'field_value') => refersTo(values(over, name), 'field_definition');
	/** …and by a field's own `foreign_key:`, which names the SQL table. */
	const byField = (table: string, over: Raw = {}): Raw => {
		const raw = values(over);
		return { ...raw, fields: { ...(raw.fields as Raw), field_definition_id: { type: 'uuid', required: true, foreign_key: `${table}.id` } } };
	};
	const inBatch = (over: Raw = {}): Raw => {
		const raw = holding(over);
		return { ...raw, relationships: { ...(raw.relationships as Raw), ...(partOf(values(), 'batch').relationships as Raw) } };
	};
	const setting = baseOf('setting', 'field_definition');

	const cases: Record<string, { set: Raw[]; messages: number }> = {
		'the definitions have no tenant': { set: [lead(TENANT), holding(CLOSED), definitions()], messages: 1 },
		'…and a second value table is open': { set: [lead(TENANT), holding(CLOSED), values({}, 'attribute_value'), definitions()], messages: 1 },
		'…and are a kind of a base': { set: [lead(TENANT), values(CLOSED), setting, definitions({ inherits: 'setting' })], messages: 1 },
		'…and are a part, with parts': {
			set: [lead(TENANT), holding(CLOSED), entity('form'), partOf(definitions(), 'form'), partOf(entity('field_option'), 'field_definition')],
			messages: 1,
		},
		'…of a user’s custom fields': { set: [lead(USER), entity('contact', TENANT), holding(CLOSED), definitions()], messages: 1 },
		'the value table has no tenant': { set: [lead(TENANT), holding(CLOSED), definitions(TENANT)], messages: 1 },
		'…and is open': { set: [lead(TENANT), holding(), definitions(TENANT)], messages: 1 },
		'…and is open, for a tenant’s definitions alone': { set: [holding(), definitions(TENANT)], messages: 1 },
		'…and names them by a field': { set: [lead(TENANT), byField('app_field_definitions'), definitions(TENANT)], messages: 1 },
		'…and holds no key': { set: [lead(TENANT), values(), definitions(TENANT)], messages: 1 },
		'…and is a part of a row that has none': { set: [lead(TENANT), inBatch(), entity('batch', CLOSED), definitions(TENANT)], messages: 1 },
		'…and is a part of a row that has one': { set: [lead(TENANT), inBatch(), entity('batch', { ...TENANT, ...CLOSED }), definitions(TENANT)], messages: 1 },
		'…and holds no key, a part of a row that has none': { set: [lead(TENANT), partOf(values(), 'batch'), entity('batch', NO_WRITES), definitions(TENANT)], messages: 1 },
		'a user’s, open, in a table with a tenant': { set: [lead({ ...TENANT, ...USER }), holding(TENANT), definitions(TENANT)], messages: 1 },
		// Two mistakes: a tenant wouldn't say which user's, and closing the table wouldn't hold the key.
		'a user’s, open, in a table with none': { set: [lead({ ...TENANT, ...USER }), holding(), definitions(TENANT)], messages: 2 },
		// Two files, each with its own way out.
		'both are open, and neither has a tenant': { set: [lead(TENANT), holding(), definitions()], messages: 2 },
	};
	for (const [name, { set, messages }] of Object.entries(cases)) {
		it(name, () => {
			const said = refused(set);
			expect(said).toHaveLength(messages);
			// Every choice of one way out of each message.
			const choices = said.map(waysOut).reduce<WayOut[][]>((all, ways) => all.flatMap((chosen) => ways.map((way) => [...chosen, way])), [[]]);
			for (const chosen of choices) {
				const names = new Set(set.map((raw) => (raw.entity as { name: string }).name));
				expect(chosen.flatMap((way) => Object.keys(way)).filter((n) => !names.has(n))).toEqual([]);
				expect(refused(set.map((raw) => chosen.reduce((at, way) => written(at, way), raw)))).toEqual([]);
			}
		});
	}

	it('the value table’s own rule is silent only where another refuses the table', () => {
		const rule = (set: Raw[]) => validateCustomFields(sourcesOf(set), { ...RULES, tablePrefix: PREFIX }).map((i) => i.type);
		const OPEN = ['custom_fields_open_value_entity'];
		// The field names a table nobody has, so no other rule knows what it points at.
		expect(rule([lead(TENANT), byField('field_definitions'), definitions(TENANT)])).toEqual(OPEN);
		// It says it may leave the tenant, so its key is refused by nobody.
		expect(rule([lead(TENANT), refersTo(values(), 'field_definition', { cross_tenant: true }), definitions(TENANT)])).toEqual(OPEN);
		// What it points at is shared.
		expect(rule([lead(TENANT), holding(), definitions(NO_WRITES)])).toEqual(OPEN);
	});
});

describe("whose the definitions serve can't be worked out: reported, never taken for nobody's", () => {
	const cases: Record<string, { set: Raw[]; why: string }> = {
		'an owner nobody has': { set: [partOf(lead(), 'account'), definitions()], why: "part_of 'account', which is not in the entity set" },
		'a base nobody has': { set: [lead(), definitions({ inherits: 'setting' })], why: "inherits 'setting', which is not in the entity set" },
	};
	for (const [name, { set, why }] of Object.entries(cases)) {
		it(name, () => {
			const issues = definitionIssuesOf(...set, values(CLOSED));
			expect(issues).toHaveLength(1);
			expect(issues[0]!.message).toContain("can't be worked out");
			expect(issues[0]!.message).toContain(why);
			expect(issues[0]!.message).toContain("). Add 'generate: { writes: false }' to 'field_definition': ");
			expect(issues[0]!.message).not.toContain("'tenant_scoped");
		});
	}
	it('needs no answer once nothing writes them', () => {
		expect(definitionIssuesOf(partOf(lead(), 'account'), definitions(NO_WRITES), values(CLOSED))).toEqual([]);
	});
});

describe('the starter (`examples/eav`)', () => {
	const STARTER = join(import.meta.dirname, '../../../examples/eav');
	const dirs: string[] = [];
	afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

	const starter = (edit: (name: string, text: string) => string = (_, text) => text) =>
		readdirSync(STARTER)
			.filter((f) => f.endsWith('.yaml'))
			.map((f) => {
				const dir = mkdtempSync(join(tmpdir(), 'eav-starter-'));
				dirs.push(dir);
				const file = join(dir, f);
				writeFileSync(file, edit(f, readFileSync(join(STARTER, f), 'utf8')));
				const loaded = loadEntityFromYaml(file);
				if (!loaded.success) throw new Error(JSON.stringify(loaded));
				return loaded;
			});
	const owner = { definition: (safeValidateEntityDefinition(lead({ ...TENANT, ...USER })) as { data: never }).data };

	it('ships closed: an app whose custom fields are a user’s generates with it as it is', () => {
		expect(starter()).toHaveLength(2);
		expect(validateCustomFields([...starter(), owner], PROJECT)).toEqual([]);
	});

	it('…and with either line taken out, it does not', () => {
		for (const line of [/^api: false\n/m, /^generate:\n  commands: false\n/m]) {
			const without = starter((f, text) => (f === 'field_value.yaml' ? text.replace(line, '') : text));
			expect(validateCustomFields([...without, owner], PROJECT)).toHaveLength(1);
		}
	});

	it('…and with the definitions’ tenant taken out, it does not either', () => {
		const without = starter((f, text) => (f === 'field_definition.yaml' ? text.replace(/^tenant_scoped: true\n/m, '') : text));
		expect(validateCustomFields([...without, owner], PROJECT).map((i) => i.entity)).toEqual(['field_definition']);
	});
});
