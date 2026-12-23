/**
 * EAV-1 — a custom-field value table left open while what it holds is somebody's (`validateCustomFields`).
 *
 * One table: whose the custom fields are, against every way the value entity can be written. What each way leaves open is
 * the sync derivation's and the exposure reader's own answer (`custom-field-feeds.test.ts`, `exposure.test.ts`).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateCustomFields } from '../../parser/validate-custom-fields';
import { loadEntityFromYaml } from '../../utils/yaml-loader';
import { safeValidateEntityDefinition } from '../../schema/entity-definition.schema';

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
/** A part of `owner`. */
const partOf = (raw: Raw, owner: string): Raw => ({
	...raw,
	relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse: `${(raw.entity as { name: string }).name}s` } },
});
const baseOf = (name: string, kind: string, over: Raw = {}): Raw =>
	entity(name, { discriminator: 'kind', fields: { kind: { type: 'enum', choices: [kind], required: true } }, ...over });

/** The issues of a set, each at its entity and file. */
function issuesOf(...set: Raw[]) {
	const sources = set.map((raw) => {
		const parsed = safeValidateEntityDefinition(raw);
		if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
		return { definition: parsed.data, filePath: `${parsed.data.entity.name}.yaml` };
	});
	return validateCustomFields(sources, { tenancyColumn: 'tenant_id' });
}

/** Each way to write the value entity. */
const WAYS: Record<string, Raw> = {
	open: {},
	'only `api: false`': { api: false },
	'only `commands: false`': { generate: { commands: false } },
	'`tenant_scoped`, open': TENANT,
	closed: { api: false, generate: { commands: false } },
	'closed, the other spelling': { api: { enabled: false }, generate: { commands: false } },
};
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

describe('what it says', () => {
	const said = (...set: Raw[]) => issuesOf(...set)[0]!.message;

	it("a tenant's: what is wrong, what is open, and both ways out", () => {
		expect(said(lead(TENANT), definitions(), values())).toBe(
			"'lead' belongs to a tenant, and 'field_value' doesn't: whoever reaches it has every tenant's custom fields. " +
				'Its YAML leaves open: REST, tRPC, MCP, a feed, the commands table. ' +
				"Add 'tenant_scoped: true' to it, and fill the new column for the rows it has before the new code runs. " +
				"Or close it: add 'api: false' and 'generate: { commands: false }'. Whatever calls 'field_value' itself then stops working.",
		);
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
		expect(validateCustomFields([...starter(), owner], { tenancyColumn: 'tenant_id' })).toEqual([]);
	});

	it('…and with either line taken out, it does not', () => {
		for (const line of [/^api: false\n/m, /^generate:\n  commands: false\n/m]) {
			const without = starter((f, text) => (f === 'field_value.yaml' ? text.replace(line, '') : text));
			expect(validateCustomFields([...without, owner], { tenancyColumn: 'tenant_id' })).toHaveLength(1);
		}
	});
});
