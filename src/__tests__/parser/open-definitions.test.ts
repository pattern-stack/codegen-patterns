/**
 * The definitions of a tenant's custom fields (`defines_custom_fields:`) are a tenant's too, or no way in writes them
 * (`validateCustomFields`, FIELDS-1). Whose the custom fields are, against every way to write the definitions; the entities a
 * definition is changed or deleted through; and each message followed to the letter, over every check of `entity validate`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { parse, stringify } from 'yaml';

import { cascadeSteps, takenWith } from '../../derived/cascades/index';
import { analyzeDomain } from '../../index';
import { validateCustomFields } from '../../parser/validate-custom-fields';
import { withCustomFieldColumns } from '../../schema/custom-fields';
import { type EntityDefinition, EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { RELATIONSHIP_KINDS } from '../../schema/relationship-kinds';
import { exampleDocuments } from '../_custom-fields';
import { waysOut, written } from '../_follow-message';

type Doc = Record<string, any>;
type Edit = (docs: Doc) => void;

const TENANT: Doc = { tenant_scoped: true };
const USER: Doc = { behaviors: ['user_tracking'] };
const NO_WRITES: Doc = { generate: { writes: false } };
const ALL_WAYS = '(REST, tRPC, MCP, the commands table)';

const entity = (name: string, over: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields: { total: { type: 'integer' } }, ...over });
const base = (name: string, kinds: string[], over: Doc = {}): Doc =>
	entity(name, { discriminator: 'kind', fields: { kind: { type: 'enum', choices: kinds, required: true } }, ...over });
const kindOf = (name: string, of: string, over: Doc = {}): Doc => entity(name, { inherits: of, ...over });
/** A part of `owner`, or a version of it. */
const partOf = (doc: Doc, owner: string, type = 'part_of'): Doc => ({
	...doc,
	relationships: { ...doc.relationships, [owner]: { type, target: owner, foreign_key: `${owner}_id`, inverse: doc.entity.plural } },
});
/** Points at `target`, which it is no part of. */
const refersTo = (doc: Doc, target: string, over: Doc = {}): Doc => ({
	...doc,
	relationships: { ...doc.relationships, [target]: { type: 'belongs_to', target, foreign_key: `${target}_id`, ...over } },
});

/** The example, in which only the customer is a tenant's, and its fields point at nothing. */
function documents(edit: Edit = () => {}): Doc[] {
	const docs = exampleDocuments((d) => {
		delete d.warehouse;
		d.customer.custom_fields = true;
		for (const doc of Object.values(d) as Doc[]) delete doc.fields.tenant_id;
		for (const name of ['field_definition', 'field_option']) delete d[name].tenant_scoped;
	});
	edit(docs);
	return Object.values(docs);
}
const add = (docs: Doc, ...more: Doc[]) => more.forEach((doc) => (docs[doc.entity.name] = doc));
const say = (over: Doc, ...names: string[]): Edit => (d) => names.forEach((name) => Object.assign(d[name], over));
/** The definitions and their options, with `over`. */
const both = (over: Doc): Edit => say(over, 'field_definition', 'field_option');
const all = (...edits: Edit[]): Edit => (d) => edits.forEach((edit) => edit(d));

const PROJECT = { tenancyColumn: 'tenant_id', tablePrefix: '' };
const parsed = (docs: Doc[]): EntityDefinition[] => {
	const definitions = docs.map((doc) => EntityDefinitionSchema.parse(doc));
	return definitions.map((d) => withCustomFieldColumns(d, definitions));
};
const issuesOf = (edit?: Edit) =>
	validateCustomFields(parsed(documents(edit)).map((definition) => ({ definition, filePath: `${definition.entity.name}.yaml` })), PROJECT);
const openIssuesOf = (edit?: Edit) => issuesOf(edit).filter((i) => i.type === 'custom_fields_open_definition_entity');
const said = (edit?: Edit): string => {
	const [issue, ...more] = openIssuesOf(edit);
	expect([issue?.entity, more]).toEqual(['field_definition', []]);
	return issue!.message;
};

/** Each way to write the definitions and their options. */
const WAYS: Record<string, { over: Doc; open: boolean }> = {
	open: { over: {}, open: true },
	'`tenant_scoped: false`': { over: { tenant_scoped: false }, open: true },
	'only `api: false`': { over: { api: false }, open: true },
	'`writes: false`': { over: NO_WRITES, open: false },
	'`commands: false`, whose feed only reads': { over: { generate: { commands: false } }, open: false },
};

const seen: Edit = (d) => {
	delete d.customer.tenant_scoped;
	d.customer.seen_through = 'member';
	add(d, refersTo(entity('member', TENANT), 'customer'));
};
const usersOwn: Edit = (d) => {
	delete d.customer.tenant_scoped;
	Object.assign(d.customer, USER);
};
const everybodys: Edit = (d) => delete d.customer.tenant_scoped;
const inTheTenant: Edit = (d) => {
	delete d.customer.tenant_scoped;
	d.customer = partOf(d.customer, 'tenant');
	add(d, entity('tenant'), refersTo(entity('task', TENANT), 'tenant'));
};
const withTenanted: Edit = (d) => add(d, entity('contact', TENANT));

/** Whose the custom fields are, and the names the issue gives; none, and the definitions may stay open. */
const SERVED: Record<string, { edit: Edit; names: string[]; tenantIsAWayOut?: false }> = {
	"a tenant's": { edit: () => {}, names: ['customer'] },
	"a tenant's and a user's": { edit: say(USER, 'customer'), names: ['customer'] },
	"a tenant's, and those of an entity every tenant shares": { edit: (d) => add(d, entity('order', { custom_fields: true })), names: ['customer', 'order'] },
	"a tenant's, and those of a part of a shared row": { edit: (d) => add(d, entity('cart'), partOf(entity('order', { custom_fields: true }), 'cart')), names: ['customer', 'cart', 'order'] },
	'of a part of the tenant itself': { edit: inTheTenant, names: ['customer'], tenantIsAWayOut: false },
	"a user's, in an app where something else has a tenant": { edit: all(usersOwn, withTenanted), names: ['customer', 'contact'] },
	'of a person seen through a membership': { edit: seen, names: ['customer', 'member'], tenantIsAWayOut: false },
	'of a part of such a person': {
		edit: (d) => {
			delete d.customer.tenant_scoped;
			d.customer = partOf(d.customer, 'client');
			add(d, entity('client', { seen_through: 'member' }), refersTo(entity('member', TENANT), 'client'));
		},
		names: ['customer', 'client'],
		tenantIsAWayOut: false,
	},
	"everybody's, in an app without tenants": { edit: everybodys, names: [] },
	"a user's, in an app without tenants": { edit: usersOwn, names: [] },
	"everybody's, where something else has a tenant": { edit: all(everybodys, withTenanted), names: [] },
};

describe("open definitions, by whose the custom fields are", () => {
	for (const [served, { edit, names }] of Object.entries(SERVED)) {
		for (const [way, { over, open }] of Object.entries(WAYS)) {
			const stops = open && names.length > 0;
			it(`${served}; ${way}: ${stops ? 'refused' : 'passes'}`, () => {
				const issues = issuesOf(all(both(over), edit));
				expect(issues.map((i) => [i.type, i.severity, i.entity, i.path])).toEqual(
					stops ? [['custom_fields_open_definition_entity', 'error', 'field_definition', 'field_definition.yaml']] : [],
				);
				for (const name of stops ? names : []) expect(issues[0]!.message).toContain(`'${name}'`);
			});
		}
	}

	it("a tenant's definitions pass, open", () => {
		expect(issuesOf(both(TENANT))).toEqual([]);
	});

	it('two entities that define them: the one mistake, said once', () => {
		const twice = issuesOf((d) => add(d, { ...structuredClone(d.field_definition), entity: { name: 'label', plural: 'labels' } }));
		expect(twice.map((i) => i.type)).toEqual(['custom_fields_set']);
	});
});

/** What the issue says is open: for writing, then `deletes:` what takes them along. Null when there is no issue. */
const openFor = (edit: Edit): string | null => {
	const message = openIssuesOf(edit)[0]?.message;
	if (message === undefined) return null;
	const list = (lead: string) => new RegExp(`${lead}: (.*?\\))\\. `).exec(message)?.[1];
	const [writes, deletes] = [list('Open for writing'), list('Open, and deleting a row there deletes its definitions')];
	if (writes === undefined && deletes === undefined) throw new Error(`names nothing that is open: ${message}`);
	return [writes, ...(deletes === undefined ? [] : [`deletes: ${deletes}`])].filter((x) => x !== undefined).join('; ');
};
/** The definitions and the options closed, with `more` beside them. */
const closedWith = (...more: Doc[]): Edit => all(both(NO_WRITES), (d) => add(d, ...more));

describe('the entities a definition is changed or deleted through', () => {
	it('the definitions and their options, each by itself', () => {
		expect(openFor(both({}))).toBe(`'field_definition' ${ALL_WAYS}, 'field_option' ${ALL_WAYS}`);
		expect(openFor(say(NO_WRITES, 'field_definition'))).toBe(`'field_option' ${ALL_WAYS}`);
		expect(openFor(say(NO_WRITES, 'field_option'))).toBe(`'field_definition' ${ALL_WAYS}`);
		expect(openFor(both(NO_WRITES))).toBeNull();
	});

	it('any other part of theirs, a part of an option, and a version', () => {
		const parts: Record<string, (over: Doc) => Doc> = {
			note: (over) => partOf(entity('note', over), 'field_definition'),
			option_label: (over) => partOf(entity('option_label', over), 'field_option'),
			definition_version: (over) => partOf(entity('definition_version', over), 'field_definition', 'version_of'),
		};
		for (const [name, part] of Object.entries(parts)) {
			expect(openFor(closedWith(part({})))).toBe(`'${name}' ${ALL_WAYS}`);
			expect(openFor(closedWith(part(NO_WRITES)))).toBeNull();
		}
		// Adding a part changes what it is a part of.
		expect(openFor(closedWith(parts.note!({ insert_only: true })))).toBe(`'note' ${ALL_WAYS}`);
	});

	it('the base of a part, and the parts of that base', () => {
		const withHint = (text: Doc, line: Doc = NO_WRITES) =>
			closedWith(base('text', ['hint'], text), partOf(kindOf('hint', 'text', NO_WRITES), 'field_definition'), partOf(entity('text_line', line), 'text'));
		expect(openFor(withHint({}))).toBe(`'text' ${ALL_WAYS}`);
		expect(openFor(withHint(NO_WRITES, {}))).toBe(`'text_line' ${ALL_WAYS}`);
		expect(openFor(withHint(NO_WRITES))).toBeNull();
	});

	const inForm = (...more: Doc[]): Edit => all(closedWith(...more), (d) => (d.field_definition = partOf(d.field_definition, 'form')));

	it('what they are a part of, and what that is, for a delete', () => {
		expect(openFor(inForm(entity('form')))).toBe(`deletes: 'form' ${ALL_WAYS}`);
		expect(openFor(inForm(entity('form', NO_WRITES)))).toBeNull();
		const inSite = (site: Doc) => inForm(partOf(entity('form', NO_WRITES), 'site'), entity('site', site));
		expect(openFor(inSite({}))).toBe(`deletes: 'site' ${ALL_WAYS}`);
		expect(openFor(inSite(NO_WRITES))).toBeNull();
	});

	it('its family: its base, its kinds, and what a kind is a part of', () => {
		const document = (over: Doc) => inForm(kindOf('form', 'document', NO_WRITES), base('document', ['form', 'letter'], over), kindOf('letter', 'document'));
		expect(openFor(document({}))).toBe(`deletes: 'document' ${ALL_WAYS}`);
		// `letter`, open in both, is another row.
		expect(openFor(document(NO_WRITES))).toBeNull();
		const survey = (over: Doc, campaign: Doc) => inForm(base('form', ['survey', 'plain'], NO_WRITES), partOf(kindOf('survey', 'form', over), 'campaign'), entity('campaign', campaign));
		expect(openFor(survey({}, NO_WRITES))).toBe(`deletes: 'survey' ${ALL_WAYS}`);
		expect(openFor(survey(NO_WRITES, {}))).toBe(`deletes: 'campaign' ${ALL_WAYS}`);
		expect(openFor(survey(NO_WRITES, NO_WRITES))).toBeNull();
	});

	it('not a row that is only added, another part of it, or one person’s', () => {
		expect(openFor(inForm(entity('form', { insert_only: true })))).toBeNull();
		expect(openFor(inForm(entity('form', NO_WRITES), partOf(entity('page'), 'form')))).toBeNull();
		expect(openFor(closedWith(partOf(entity('note', USER), 'field_definition')))).toBeNull();
	});

	/** Every way one entity points at another, each from the definitions at an open `other`, and whether deleting an `other` deletes them. */
	it('every open entity whose delete takes a definition along', () => {
		const pointing: Record<string, Edit> = {
			part_of: (d) => (add(d, entity('other')), (d.field_definition = partOf(d.field_definition, 'other'))),
			version_of: (d) => (add(d, entity('other')), (d.field_definition = partOf(d.field_definition, 'other', 'version_of'))),
			belongs_to: (d) => (add(d, entity('other')), (d.field_definition = refersTo(d.field_definition, 'other'))),
			has_many: (d) => {
				add(d, refersTo(entity('other'), 'field_definition'));
				d.field_definition.relationships = { others: { type: 'has_many', target: 'other', foreign_key: 'field_definition_id' } };
			},
			has_one: (d) => {
				add(d, refersTo(entity('other'), 'field_definition'));
				d.field_definition.relationships = { other: { type: 'has_one', target: 'other', foreign_key: 'field_definition_id' } };
			},
		};
		// A type the table gains has to be placed here.
		expect(Object.keys(pointing).sort()).toEqual(Object.keys(RELATIONSHIP_KINDS).sort());
		for (const [type, edit] of Object.entries(pointing)) {
			const closed = all(both(NO_WRITES), edit);
			const takes = takenWith([{ name: 'other' }], cascadeSteps(parsed(documents(closed)))).has('field_definition');
			expect([type, openFor(closed)?.includes("'other'") ?? false]).toEqual([type, takes]);
		}
	});
});

describe('definitions that are each one person’s, through what they are a part of', () => {
	const inProfile = (profile: Doc, ...more: Doc[]): Edit => (d) => {
		d.field_definition = partOf(d.field_definition, 'profile');
		add(d, partOf(entity('profile', { ...USER, ...profile }), 'form'), ...more);
	};

	it('pass, open: a write there reaches only that person’s', () => {
		expect(openIssuesOf((d) => ((d.field_definition = partOf(d.field_definition, 'profile')), add(d, entity('profile', USER))))).toEqual([]);
	});

	it('still go with a row that isn’t that person’s, in every app', () => {
		for (const app of [() => {}, usersOwn, everybodys]) {
			expect(said(all(app, inProfile({}, entity('form'))))).toBe(
				"'field_definition' defines custom fields. Each row of it is one person's, and it goes with a row that isn't. " +
					`Open, and deleting a row there deletes its definitions: 'form' ${ALL_WAYS}. ` +
					"Add 'generate: { writes: false }' to 'form': then only the app's own code deletes one.",
			);
			for (const form of [NO_WRITES, USER, { insert_only: true }]) expect(openIssuesOf(all(app, inProfile({}, entity('form', form))))).toEqual([]);
		}
	});
});

describe('what it says', () => {
	it('what is wrong, what is open for writing, and both ways out', () => {
		expect(said()).toBe(
			"'customer' belongs to a tenant, and 'field_definition', which defines its custom fields, doesn't: every tenant reads and changes everybody's definitions. " +
				`Open for writing: 'field_definition' ${ALL_WAYS}, 'field_option' ${ALL_WAYS}. ` +
				"Add 'tenant_scoped: true' to 'field_definition' and 'field_option'. Give every row there its tenant before the new code runs: " +
				'a definition that several tenants use becomes a copy for each, with their values pointed at it. ' +
				"Or, if every tenant is meant to share one set, add 'generate: { writes: false }' to 'field_definition' and 'field_option': " +
				"then only the app's own code changes them, and every tenant still reads all of them.",
		);
	});

	it('a person’s custom fields in an app with tenants', () => {
		expect(said(all(usersOwn, withTenanted))).toStartWith(
			"'customer' belongs to a person, and 'field_definition', which defines its custom fields, to nobody. This app has tenants ('contact' belongs to one): " +
				"the people of each read and change everybody's definitions. Open for writing: ",
		);
	});

	it('gives a tenant to each entity that lacks one: what a definition is a part of, and whatever else has custom fields', () => {
		expect(said((d) => ((d.field_definition = partOf(d.field_definition, 'form')), add(d, entity('form'), entity('order', { custom_fields: true }))))).toContain(
			"Add 'tenant_scoped: true' to 'field_definition', 'field_option', 'form' and 'order'. Give",
		);
		expect(said(say(TENANT, 'field_option'))).toContain("Add 'tenant_scoped: true' to 'field_definition'. Give");
	});

	it('offers no tenant where an entity with custom fields can’t have one, and says why', () => {
		const only = "Add 'generate: { writes: false }' to 'field_definition' and 'field_option': then only";
		expect(said(seen)).toContain(`They can't be each tenant's own: 'customer' can't be 'tenant_scoped' (its rows are people, who can be in several tenants). ${only}`);
		expect(said(inTheTenant)).toContain(`They can't be each tenant's own: 'customer' can't be 'tenant_scoped' (it is a part of the tenant itself). ${only}`);
	});

	it('names only the ways that are open, and never a feed, which writes nothing', () => {
		expect(said((d) => (d.field_definition.entity.expose = ['rest']))).toContain("Open for writing: 'field_definition' (REST, the commands table), ");
		expect(said(both({ api: false }))).toContain("Open for writing: 'field_definition' (the commands table), 'field_option' (the commands table).");
	});

	it('never says that only the app’s own code changes them where an `on_delete` on a reference still does', () => {
		const pointing = (over: Doc, group: Doc = {}): Edit => (d) => ((d.field_definition = refersTo(d.field_definition, 'group', over)), add(d, entity('group', group)));
		const except = "then only the app's own code changes them, except that deleting a row of 'group' still deletes or changes the definitions that point at it ('on_delete')";
		const onlyYours = "then only the app's own code changes them, and every tenant";
		expect(said(pointing({ on_delete: 'cascade' }))).toContain(except);
		expect(said(pointing({ on_delete: 'set_null', nullable: true }))).toContain(except);
		expect(said(pointing({}))).toContain(onlyYours);
		expect(said(pointing({ on_delete: 'cascade' }, NO_WRITES))).toContain(onlyYours);
		// It is said, and not refused: a tenant on the definitions wouldn't stop that delete.
		expect(openIssuesOf(all(both(NO_WRITES), pointing({ on_delete: 'cascade' })))).toEqual([]);
	});
});

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** What `entity validate` refuses of these files, by every check it runs. */
async function refused(docs: Doc[], tenancyColumn = 'tenant_id'): Promise<string[]> {
	const root = mkdtempSync(join(tmpdir(), 'open-definitions-'));
	dirs.push(root);
	const entities = join(root, 'entities');
	mkdirSync(entities);
	for (const doc of docs) writeFileSync(join(entities, `${doc.entity.name}.yaml`), stringify(doc));
	const { issues } = await analyzeDomain(entities, { tablePrefix: '', tenancyColumn, nonEntityDirs: [] });
	return issues.filter((i) => i.severity === 'error').map((i) => i.message);
}

describe('each way out is written as the message says it, and every check passes', () => {
	const above = (form: Doc, ...more: Doc[]): Edit => (d) => ((d.field_definition = partOf(d.field_definition, 'form')), add(d, entity('form', form), ...more));
	const cases: Record<string, { edit: Edit; ways: number }> = {
		...Object.fromEntries(
			Object.entries(SERVED).flatMap(([served, { edit, names, tenantIsAWayOut }]) => (names.length === 0 ? [] : [[served, { edit, ways: tenantIsAWayOut === false ? 1 : 2 }]])),
		),
		'only the options are open': { edit: say(NO_WRITES, 'field_definition'), ways: 2 },
		'the definitions are a part': { edit: above({}), ways: 2 },
		'the definitions are a part, and closed': { edit: all(both(NO_WRITES), above({})), ways: 2 },
		'they have another part': { edit: (d) => add(d, partOf(entity('note'), 'field_definition')), ways: 2 },
		'they are a person’s, in an open form': {
			edit: (d) => ((d.field_definition = partOf(d.field_definition, 'profile')), add(d, partOf(entity('profile', USER), 'form'), entity('form'))),
			ways: 1,
		},
	};
	for (const [name, { edit, ways }] of Object.entries(cases)) {
		it(name, async () => {
			const docs = documents(edit);
			const messages = await refused(docs);
			expect(messages).toHaveLength(1);
			const offered = waysOut(messages[0]!);
			expect(offered).toHaveLength(ways);
			for (const way of offered) {
				expect(Object.keys(way).filter((n) => !docs.some((doc) => doc.entity.name === n))).toEqual([]);
				expect(await refused(docs.map((doc) => written(doc, way)))).toEqual([]);
			}
		});
	}
});

/** The identity a project installs, and nothing of its own that says `tenant_scoped`: only the workspace shows that there are tenants. */
describe('an app with workspaces in which nothing says `tenant_scoped`', () => {
	const IDENTITY = join(import.meta.dir, '../../../examples/identity/definitions/entities/identity');
	const inWorkspaces = (edit: Edit): Doc[] =>
		documents((d) => {
			everybodys(d);
			delete d.customer.custom_fields;
			add(d, ...readdirSync(IDENTITY).map((file) => parse(readFileSync(join(IDENTITY, file), 'utf8')) as Doc));
			edit(d);
		});
	const lead = "to nobody. This app has tenants ('workspace' is one): the people of each read and change everybody's definitions. Open for writing: ";
	const cases: Record<string, { edit: Edit; of: string; ways: number }> = {
		'the people have custom fields': { edit: say({ custom_fields: true }, 'user'), of: 'user', ways: 1 },
		'each person’s notes have them': { edit: (d) => add(d, entity('note', { ...USER, custom_fields: true })), of: 'note', ways: 2 },
	};
	for (const [name, { edit, of, ways }] of Object.entries(cases)) {
		it(`${name}: refused while the definitions are open, and each way out passes`, async () => {
			const docs = inWorkspaces(edit);
			const messages = await refused(docs, 'workspace_id');
			expect(messages).toHaveLength(1);
			expect(messages[0]).toStartWith(`'${of}' belongs to a person, and 'field_definition', which defines its custom fields, ${lead}`);
			const offered = waysOut(messages[0]!);
			expect(offered).toHaveLength(ways);
			for (const way of offered) expect(await refused(docs.map((doc) => written(doc, way)), 'workspace_id')).toEqual([]);
		});
	}

	it('what every workspace shares may have shared definitions', async () => {
		expect(await refused(inWorkspaces(say({ custom_fields: true }, 'customer')), 'workspace_id')).toEqual([]);
	});
});

describe("whose the custom fields are can't be worked out: reported, never taken for nobody's", () => {
	const lost: Edit = (d) => (d.customer = partOf(d.customer, 'account'));

	it('and only closing the definitions is offered', () => {
		const message = said(lost);
		expect(message).toContain("can't be worked out");
		expect(message).toContain("part_of 'account', which is not in the entity set");
		expect(message).toContain("). Open for writing: ");
		expect(message).toContain("Add 'generate: { writes: false }' to 'field_definition' and 'field_option': ");
		expect(message).not.toContain("'tenant_scoped");
	});

	it('and needs no answer once nothing writes them', () => {
		expect(openIssuesOf(all(both(NO_WRITES), lost))).toEqual([]);
	});
});

describe('the example project (`examples/custom-fields`)', () => {
	const EXAMPLE = join(import.meta.dirname, '../../../examples/custom-fields/entities');
	const example = (edit: Edit = () => {}): Doc[] => {
		const docs = Object.fromEntries(readdirSync(EXAMPLE).map((file) => [file.replace('.yaml', ''), parse(readFileSync(join(EXAMPLE, file), 'utf8')) as Doc]));
		edit(docs);
		return Object.values(docs);
	};

	it('passes as it is, and as its README changes it for an app without workspaces', async () => {
		expect(await refused(example(), 'workspace_id')).toEqual([]);
		const without = example((d) => Object.values(d).forEach((doc: Doc) => (delete doc.tenant_scoped, delete doc.fields.workspace_id)));
		expect(await refused(without)).toEqual([]);
	});

	it('without the tenant of its definitions and options it is refused', async () => {
		const messages = await refused(example((d) => ['field_definition', 'field_option'].forEach((n) => (delete d[n].tenant_scoped, delete d[n].fields.workspace_id))), 'workspace_id');
		expect(messages).toEqual([expect.stringContaining("'purchase' belongs to a tenant, and 'field_definition'")]);
	});
});
