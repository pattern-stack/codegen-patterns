/**
 * PEOPLE-1 over a set of YAML files, as `entity validate` and `entity new` read it: each refusal of the spec's section 7 by its message,
 * what the key on a person changes for the other rules, and who a lone render brings along.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import { analyzeDomain } from '../../index';
import { loadEntities } from '../../parser/load-entities';
import { scopeFollowers } from '../../parser/scope-steps';
import { inheritanceCounterparts } from '../../parser/validate-inheritance';
import { hasSeenThrough, hasTenantAxis, hasUserAxis, scopeOfEntity } from '../../emitters/relations/scope';
import type { PatternDefinition } from '../../patterns/pattern-definition';
import { _unregisterLibraryPatternForTests, getPattern, registerLibraryPattern } from '../../patterns/registry';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { personIssues } from '../../schema/people';

type Doc = Record<string, any>;
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const doc = (name: string, rest: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields: { name: { type: 'string', required: true } }, ...rest });
const to = (target: string, foreign_key = `${target}_id`, rest: Doc = {}) => ({ type: 'belongs_to', target, foreign_key, ...rest });

const household = doc('household');
const user = doc('user', { seen_through: 'member', api: false, shapes: { reference: ['name'] } });
const member = doc('member', { tenant_scoped: true, relationships: { household: to('household'), user: to('user') } });
const purchase = doc('purchase', { tenant_scoped: true, relationships: { household: to('household'), paid_by: to('user', 'paid_by_id', { nullable: true }) } });
const SET = [household, user, member, purchase];

/** The set with some entities replaced by name, or added. */
const withDocs = (...changed: Doc[]): Doc[] => {
	const byName = new Map([...SET, ...changed].map((d) => [d.entity.name, d]));
	return [...byName.values()];
};

function written(docs: Doc[], links: ReadonlyArray<readonly [string, string]> = []) {
	const dir = mkdtempSync(join(tmpdir(), 'people-'));
	dirs.push(dir);
	mkdirSync(join(dir, 'entities'));
	mkdirSync(join(dir, 'junctions'));
	for (const d of docs) writeFileSync(join(dir, 'entities', `${d.entity.name}.yaml`), yaml.stringify(d));
	for (const between of links) writeFileSync(join(dir, 'junctions', `${between.join('_')}.yaml`), yaml.stringify({ pattern: 'Junction', between }));
	return { entities: join(dir, 'entities'), junctionsDir: join(dir, 'junctions') };
}

async function issuesOf(docs: Doc[], opts: { tenancyColumn?: string; links?: ReadonlyArray<readonly [string, string]> } = {}) {
	const { entities, junctionsDir } = written(docs, opts.links);
	const { issues } = await analyzeDomain(entities, { nonEntityDirs: [], tenancyColumn: opts.tenancyColumn ?? 'household_id', junctionsDir });
	return issues.filter((i) => i.severity !== 'info');
}
const people = async (...args: Parameters<typeof issuesOf>) => (await issuesOf(...args)).filter((i) => i.type === 'people_membership').map((i) => i.message);

/** What the schema says of one file. */
const refused = (d: Doc): string[] => {
	const parsed = EntityDefinitionSchema.safeParse(d);
	return parsed.success ? [] : parsed.error.issues.filter((i) => i.path[0] === 'seen_through').map((i) => i.message);
};

describe('what a person is seen through (PEOPLE-1 §7)', () => {
	it('an own user and member have nothing wrong with them', async () => {
		expect(await issuesOf(SET)).toEqual([]);
	});

	it('nor has a membership that is not tenant_scoped and has a key onto the tenant, as identity has', async () => {
		expect(await people(withDocs({ ...member, tenant_scoped: false }))).toEqual([]);
	});

	it('nor a membership with soft_delete, or one that is a part of the tenant', async () => {
		expect(await people(withDocs({ ...member, behaviors: ['soft_delete'] }))).toEqual([]);
		const part = doc('member', { tenant_scoped: false, relationships: { household: to('household', 'household_id', { type: 'part_of', inverse: 'members' }), user: to('user') } });
		expect(await people(withDocs(part))).toEqual([]);
	});

	it('no such entity', async () => {
		expect(await people(withDocs({ ...user, seen_through: 'membership' }))).toEqual([
			"'user' seen_through: 'membership': no entity has that name. Entities: household, member, purchase.",
		]);
	});

	it('a link', async () => {
		expect(await people(withDocs({ ...user, seen_through: 'household_user' }), { links: [['household', 'user']] })).toEqual([
			"'user' seen_through: 'household_user' is a link. Its rows are read only with the person, who would be read only with it. Make it an entity with a belongs_to to each.",
		]);
	});

	it('a kind', async () => {
		const base = doc('seat', { discriminator: 'kind', tenant_scoped: true, fields: { kind: { type: 'enum', choices: ['member', 'other'], required: true } }, relationships: { household: to('household') } });
		const kind = doc('member', { inherits: 'seat', relationships: { user: to('user') } });
		expect(await people(withDocs(base, kind))).toEqual(["'user' seen_through: 'member' is a kind of 'seat': name an entity with a table of its own."]);
	});

	it('the tenant itself', async () => {
		const owned = doc('household', { relationships: { owner: to('user', 'owner_id') } });
		expect(await people(withDocs(owned, { ...user, seen_through: 'household' }))).toEqual([
			"'user' seen_through: 'household' is the tenant itself, so it says nothing of who belongs to it. Name the entity that has a row for each member.",
		]);
	});

	it('no key onto the person, two, or one that can be NULL', async () => {
		const relationships = member.relationships;
		expect(await people(withDocs({ ...member, relationships: { household: relationships.household } }))).toEqual([
			"'user' seen_through: 'member' has no belongs_to to 'user', so it says of nobody that they belong.",
		]);
		expect(await people(withDocs({ ...member, relationships: { ...relationships, invited_by: to('user', 'invited_by_id') } }))).toEqual([
			"'user' seen_through: 'member' has two ('user', 'invited_by'), and one must say who the member is. Make the other a plain uuid field.",
		]);
		expect(await people(withDocs({ ...member, relationships: { ...relationships, user: to('user', 'user_id', { nullable: true }) } }))).toEqual([
			"'user' seen_through: 'member' says who the member is by 'user_id', and 'user_id' can be NULL: remove 'nullable: true'.",
		]);
	});

	it('no tenant column, and where no entity is the tenant, the line that says which is', async () => {
		const noTenant = { ...member, tenant_scoped: false, relationships: { user: to('user') } };
		const say = "doesn't say whose member somebody is. Write 'tenant_scoped: true' on it, or give it a belongs_to to the tenant's entity.";
		expect(await people(withDocs(noTenant))).toEqual([`'user' seen_through: 'member' ${say}`]);
		// Identity in an app whose tenant column is another one.
		const asIdentity = [household, user, { ...member, tenant_scoped: false }, doc('task', { tenant_scoped: true })];
		expect(await people(asIdentity, { tenancyColumn: 'tenant_id' })).toEqual([
			`'user' seen_through: 'member' ${say} If 'household' is the tenant, write 'tenancy: { column: household_id }' in codegen.config.yaml.`,
		]);
	});

	it('a tenant column that can be NULL', async () => {
		const none = "'user' seen_through: 'member' says whose member somebody is by 'household_id', and some of its rows are in no workspace (nullable: true): remove it.";
		const nullable = { ...member, relationships: { ...member.relationships, household: to('household', 'household_id', { nullable: true }) } };
		expect(await people(withDocs(nullable))).toEqual([none]);
		expect(await people(withDocs({ ...nullable, tenant_scoped: false }))).toEqual([none]);
	});

	it('rows read by one person each, by its own user_tracking or that of a row it is read with', async () => {
		const says = (issues: string[]) => expect(issues).toEqual([expect.stringContaining('each of its rows is read by one person, so everybody would see only themselves.')]);
		says(await people(withDocs({ ...member, behaviors: ['user_tracking'], relationships: { household: member.relationships.household, person: to('user', 'person_id') } })));
		const seat = doc('seat', { tenant_scoped: true, behaviors: ['user_tracking'], relationships: { household: to('household') } });
		says(await people(withDocs(seat, { ...member, relationships: { ...member.relationships, seat: to('seat', 'seat_id', { type: 'part_of', inverse: 'members' }) } })));
	});

	it('a part of the person, at any depth, and two people each read through the other', async () => {
		const read = (name: string, person: string) => `'${person}' seen_through: '${name}' is read only with '${person}', which would be read only with it.`;
		const partOfUser = { ...member, tenant_scoped: false, relationships: { household: member.relationships.household, user: to('user', 'user_id', { type: 'part_of', inverse: 'members' }) } };
		expect(await people(withDocs(partOfUser))).toEqual([read('member', 'user')]);
		const profile = doc('profile', { tenant_scoped: false, relationships: { user: to('user', 'user_id', { type: 'part_of', inverse: 'profiles' }) } });
		const deep = {
			...member,
			tenant_scoped: false,
			relationships: { ...member.relationships, profile: to('profile', 'profile_id', { type: 'part_of', inverse: 'members' }) },
		};
		expect(await people(withDocs(profile, deep))).toEqual([read('member', 'user')]);
	});

	it('on an entity that already says who reads it', () => {
		const already = (line: string) => [`'user' seen_through: 'member': 'user' already says who reads it ('${line}'): remove 'seen_through'.`];
		expect(refused({ ...user, tenant_scoped: true })).toEqual(already('tenant_scoped: true'));
		expect(refused({ ...user, behaviors: ['user_tracking'] })).toEqual(already('user_tracking'));
		expect(refused({ ...user, relationships: { household: to('household', 'household_id', { type: 'part_of', inverse: 'users' }) } })).toEqual(already('part_of household'));
		expect(refused({ ...user, tenant_scoped: false })).toEqual([]);
	});

	it('on a kind, and on what a sync writes', () => {
		expect(refused(doc('staff', { inherits: 'user', seen_through: 'member' }))).toEqual([
			"'staff' seen_through: 'member': 'staff' is a kind of 'user': write it on its base 'user', whose rows its rows are.",
		]);
		const [message, ...rest] = refused({ ...user, entity: { ...user.entity, pattern: 'Integrated' } });
		expect(rest).toEqual([]);
		expect(message).toStartWith("'user' seen_through: 'member': 'user' is synced from another system (pattern: Integrated).");
		expect(message).toContain('would lose them');
	});

	it("on what an app's own pattern syncs, at any depth", () => {
		const names = ['PeopleTestSynced', 'PeopleTestDirectory'];
		registerLibraryPattern({ ...(getPattern('Integrated') as PatternDefinition), name: names[0]!, extends: ['Integrated'] });
		registerLibraryPattern({ ...(getPattern('Integrated') as PatternDefinition), name: names[1]!, extends: [names[0]!] });
		try {
			for (const pattern of names) expect(personIssues({ ...user, entity: { ...user.entity, pattern } } as never)).toHaveLength(1);
			expect(personIssues(user as never)).toEqual([]);
		} finally {
			for (const name of names) _unregisterLibraryPatternForTests(name);
		}
	});

	it('on the tenant itself', async () => {
		// The household: a key over the tenant column says so, and its own id is then its scope.
		const issues = await issuesOf(withDocs({ ...household, seen_through: 'member' }));
		expect(issues.filter((i) => i.entity === 'household').map((i) => i.message)).toEqual([
			"'household' seen_through: 'member': 'household' already says who reads it (it is the tenant itself): remove 'seen_through'.",
		]);
	});
});

describe('what the key changes for the other rules', () => {
	it('an entity that says seen_through is not asked whose its rows are, and its reference is not called unshown', async () => {
		const plain = { ...user };
		delete plain.seen_through;
		const types = (await issuesOf(withDocs(plain))).map((i) => i.type);
		expect(types).toContain('tenant_unsaid');
		expect((await issuesOf(withDocs(plain))).filter((i) => i.type === 'reference_unshown').map((i) => `${i.severity}: ${i.message}`)).toEqual([
			"warning: member.user: 'user' is api: false, so no answer shows it. If its rows are people, 'seen_through:' on 'user' shows their reference.",
			"warning: purchase.paid_by: 'user' is api: false, so no answer shows it. If its rows are people, 'seen_through:' on 'user' shows their reference.",
		]);
	});

	it('a key onto the tenant itself is not called unshown: whoever reads the row is in it, and it can not say seen_through', async () => {
		const unshown = (await issuesOf(withDocs({ ...household, api: false }))).filter((i) => i.type === 'reference_unshown');
		expect(unshown).toEqual([]);
	});

	it('a link onto a person needs no user_tracking and no tenant (hasUserAxis, hasTenantAxis)', async () => {
		const project = doc('project');
		const defs = new Map(withDocs(project).map((d) => [d.entity.name, EntityDefinitionSchema.parse(d)]));
		const input = { definitions: () => defs.values(), definitionOf: (n: string) => defs.get(n), pluralOf: (n: string) => defs.get(n)?.entity.plural, tenancyColumn: 'household_id', tablePrefix: '' };
		// Even where the membership's own scope has a user's row in it, which the rules refuse.
		const scope = scopeOfEntity('user', input)!;
		expect([hasUserAxis(scope), hasTenantAxis(scope), hasSeenThrough(scope)]).toEqual([false, false, true]);
		const worse = { ...scope, seenThrough: { ...scope.seenThrough!, scope: { ...scope.seenThrough!.scope, userTracking: true } } };
		expect(hasUserAxis(worse)).toBe(false);
		const issues = await issuesOf(withDocs({ ...project, tenant_scoped: false }), { links: [['project', 'user']] });
		expect(issues.map((i) => i.type).filter((t) => t.startsWith('link_'))).toEqual([]);
	});
});

describe('who is rendered again', () => {
	const parsed = (docs: Doc[]) => loadEntities(written(docs).entities, { tablePrefix: '', nonEntityDirs: [] }).entities;
	const tenancy = { tenancyColumn: 'household_id', tenantEntity: 'household' };

	it("a changed membership brings the person, and what points at them; a person's part too", () => {
		const badge = doc('badge', { tenant_scoped: false, relationships: { user: to('user', 'user_id', { type: 'part_of', inverse: 'badges' }) } });
		const all = parsed(withDocs(badge));
		expect(scopeFollowers(all)('member').sort()).toEqual(['badge', 'user']);
		const again = inheritanceCounterparts(all, new Set(['member']), tenancy);
		for (const name of ['user', 'badge', 'purchase']) expect(again).toContain(name);
	});

	it("where the membership names the tenant by a key, whatever says who the tenant is brings the person, and a tenant_scoped one doesn't", () => {
		// The gift points at nobody: it only says, by its key over the tenant column, that the household is the tenant.
		const gift = doc('gift', { tenant_scoped: true, relationships: { household: to('household') } });
		const people = (scoped: boolean) => inheritanceCounterparts(parsed(withDocs(gift, { ...member, tenant_scoped: scoped })), new Set(['gift']), tenancy).includes('user');
		expect([people(false), people(true)]).toEqual([true, false]);
	});

	it('and without the key it does not', () => {
		const plain = { ...user };
		delete plain.seen_through;
		expect(scopeFollowers(parsed(withDocs(plain)))('member')).toEqual([]);
	});
});
